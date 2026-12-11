import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { basename, dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { findBrowser, openBrowserSession, profileRoot } from "../browser.mjs"

test("浏览器路径可覆盖，临时目录使用独立的大肥鱼名称", () => {
  assert.equal(profileRoot({ APIKEY_CASA_PROFILE: "C:/custom/browser" }, "win32"), resolve("C:/custom/browser"))
  assert.equal(profileRoot({ LOCALAPPDATA: "C:/local" }, "win32"), join("C:/local", "magpie", "apikey-casa-browser"))
  assert.equal(profileRoot({ XDG_CONFIG_HOME: "/tmp/config" }, "linux"), join("/tmp/config", "magpie", "apikey-casa-browser"))
  assert.equal(findBrowser({ APIKEY_CASA_BROWSER: fileURLToPath(import.meta.url) }, "linux"), fileURLToPath(import.meta.url))
})

test("真实浏览器登录隔离、会话捕获与取消后清理", { skip: process.env.APIKEY_CASA_BROWSER_TEST !== "1" }, async () => {
  const root = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, "browser-test-"))
  const previousProfile = process.env.APIKEY_CASA_PROFILE
  process.env.APIKEY_CASA_PROFILE = directory
  const visits = []
  const entered = Promise.withResolvers()
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost")
    if (url.pathname === "/capture") {
      visits.push(url.searchParams.get("previous"))
      response.end("OK")
      return
    }
    response.setHeader("content-type", "text/html; charset=utf-8")
    if (url.pathname === "/wait") {
      entered.resolve()
      response.end("<!doctype html><title>大肥鱼本地取消测试</title><p>正在验证取消登录后的清理。</p>")
      return
    }
    response.end('<!doctype html><title>大肥鱼本地登录测试</title><p>本地登录隔离验证。</p><script>fetch("/capture?previous="+Boolean(localStorage.getItem("auth_token"))).then(()=>{localStorage.setItem("auth_token","localhost-session");localStorage.setItem("refresh_token","localhost-refresh");localStorage.setItem("token_expires_at",String(Date.now()+3600000))})</script>')
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    for (let index = 0; index < 2; index++) {
      const browser = await openBrowserSession(origin)
      try {
        const session = await browser.session(20000)
        assert.equal(session.access_token, "localhost-session")
        assert.equal(session.refresh_token, "localhost-refresh")
        assert.ok(session.expires_at > Date.now())
      } finally {
        await browser.close()
      }
      assert.deepEqual(await readdir(directory), [])
    }
    assert.deepEqual(visits, ["false", "false"])
    const controller = new AbortController()
    const browser = await openBrowserSession(`${origin}/wait`, { signal: controller.signal })
    try {
      const cancelled = assert.rejects(browser.session(20000), { name: "AbortError" })
      await entered.promise
      controller.abort()
      await cancelled
    } finally {
      await browser.close()
    }
    assert.deepEqual(await readdir(directory), [])
  } finally {
    if (previousProfile === undefined) delete process.env.APIKEY_CASA_PROFILE
    if (previousProfile !== undefined) process.env.APIKEY_CASA_PROFILE = previousProfile
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    const target = await realpath(directory)
    assert.equal(dirname(target), await realpath(root))
    assert.ok(basename(target).startsWith("browser-test-"))
    await rm(target, { recursive: true, force: true })
  }
})
