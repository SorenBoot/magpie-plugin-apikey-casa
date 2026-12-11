import { spawn, execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

const processes = new Set()
process.once("exit", () => {
  for (const child of processes) child.kill()
})

export function findBrowser(env = process.env, platform = process.platform) {
  const candidates = [
    env.APIKEY_CASA_BROWSER,
    ...(platform === "win32" ? [
      join(env.PROGRAMFILES ?? "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
      join(env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
      join(env.LOCALAPPDATA ?? tmpdir(), "Google/Chrome/Application/chrome.exe"),
      join(env.PROGRAMFILES ?? "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
    ] : platform === "darwin" ? [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ] : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]),
  ]
  return candidates.find(path => path && existsSync(path))
}

export function profileRoot(env = process.env, platform = process.platform) {
  if (env.APIKEY_CASA_PROFILE) return resolve(env.APIKEY_CASA_PROFILE)
  const parent = platform === "win32" ? env.LOCALAPPDATA ?? tmpdir() : env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  return join(parent, "magpie", "apikey-casa-browser")
}

async function reservePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const port = server.address().port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

export async function findPage(port, origin) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
  const targets = await response.json()
  return targets.find(target => target.type === "page" && new URL(target.url).origin === origin && target.webSocketDebuggerUrl)
}

async function closeBrowser(port) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const version = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) }).catch(() => undefined)
    if (version?.ok) {
      const { webSocketDebuggerUrl } = await version.json()
      await new Promise(resolve => {
        const socket = new WebSocket(webSocketDebuggerUrl)
        let finished = false
        const finish = () => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          socket.close()
          resolve()
        }
        const timer = setTimeout(finish, 1000)
        socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Browser.close" }))
        socket.onmessage = event => {
          if (JSON.parse(String(event.data)).id === 1) finish()
        }
        socket.onerror = finish
        socket.onclose = finish
      })
      return
    }
    await new Promise(done => setTimeout(done, 100))
  }
}

export function evaluateCdp(websocket, expression) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(websocket)
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.close()
      if (error) {
        reject(error)
        return
      }
      resolve(value)
    }
    const timer = setTimeout(() => finish(new Error("读取大肥鱼登录状态超时")), 3000)
    socket.onopen = () => socket.send(JSON.stringify({
      id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true },
    }))
    socket.onerror = () => finish(new Error("连接大肥鱼浏览器登录页失败"))
    socket.onmessage = event => {
      try {
        const payload = JSON.parse(String(event.data))
        if (payload.id !== 1) return
        if (payload.error || payload.result.exceptionDetails) {
          finish(new Error(payload.error?.message ?? payload.result.exceptionDetails.text))
          return
        }
        finish(undefined, payload.result.result.value)
      } catch (error) {
        finish(error)
      }
    }
  })
}

export async function openBrowserSession(url, { signal } = {}) {
  signal?.throwIfAborted()
  const executable = findBrowser()
  if (!executable) throw new Error("未找到 Chrome 或 Edge，请设置 APIKEY_CASA_BROWSER 或使用网页登录令牌")
  const origin = new URL(url).origin
  const root = profileRoot()
  await mkdir(root, { recursive: true, mode: 0o700 })
  const parent = await realpath(root)
  const profile = await mkdtemp(join(parent, "login-"))
  const port = await reservePort()
  const child = spawn(executable, [
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1",
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-background-mode", "--new-window", url,
  ], { stdio: "ignore", windowsHide: true })
  processes.add(child)
  let exited = false
  let launchError
  let closing
  let resolveExit
  const exitedPromise = new Promise(resolve => { resolveExit = resolve })
  const markExited = () => {
    exited = true
    processes.delete(child)
    resolveExit()
  }
  child.once("exit", markExited)
  child.once("error", error => {
    launchError = error
    markExited()
  })

  const close = () => {
    if (closing) return closing
    signal?.removeEventListener("abort", abort)
    closing = (async () => {
      if (!exited) {
        await closeBrowser(port)
        await Promise.race([exitedPromise, new Promise(done => setTimeout(done, 2000))])
      }
      if (!exited && process.platform === "win32" && child.pid) {
        await new Promise((resolve, reject) => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, error => error ? reject(error) : resolve()))
      }
      if (!exited) child.kill("SIGKILL")
      await exitedPromise
      const target = await realpath(profile)
      if (dirname(target) !== parent || !basename(target).startsWith("login-")) {
        throw new Error("大肥鱼浏览器临时目录超出本次登录目录")
      }
      await rm(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
    })()
    return closing
  }
  const abort = () => { void close().catch(() => {}) }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()

  return {
    close,
    async session(timeoutMs = 300000, callbackSignal = signal) {
      const deadline = Date.now() + timeoutMs
      while (!closing && !exited && Date.now() < deadline) {
        callbackSignal?.throwIfAborted()
        const page = await findPage(port, origin).catch(() => undefined)
        if (page) {
          const result = await evaluateCdp(page.webSocketDebuggerUrl,
            '({access_token:localStorage.getItem("auth_token"),refresh_token:localStorage.getItem("refresh_token"),expires_at:Number(localStorage.getItem("token_expires_at"))})',
          ).catch(() => undefined)
          if (typeof result?.access_token === "string" && result.access_token.trim()) return result
        }
        await new Promise(done => setTimeout(done, 500))
      }
      callbackSignal?.throwIfAborted()
      if (launchError) throw new Error(`大肥鱼浏览器启动失败：${launchError.message}`)
      throw new Error("未取得大肥鱼登录会话，请重新登录")
    },
  }
}
