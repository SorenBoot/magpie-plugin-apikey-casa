import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

test("Magpie 宿主加载插件、保存网页登录、显示用量并完成签到与续期", {
  skip: !process.env.MAGPIE_HOST || !process.env.MAGPIE_BUN,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "apikey-casa-host-test-"))
  const target = await realpath(directory)
  const authPath = join(directory, "accounts.json")
  const state = { checkedIn: false, claimCalls: 0, refreshCalls: 0 }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const url = new URL(request.url, "http://localhost")
    const token = request.headers.authorization?.slice(7)
    const json = (value, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(value))
    }
    const panel = data => json({ code: 0, data })
    if (url.pathname === "/api/v1/auth/refresh") {
      state.refreshCalls++
      if (body.refresh_token !== "refresh-valid") return json({ code: "EXPIRED", message: "expired" }, 401)
      return panel({ access_token: "web-new", refresh_token: "refresh-new", expires_in: 3600 })
    }
    if (url.pathname.startsWith("/api/v1/") && !["web-valid", "web-new"].includes(token)) {
      return json({ code: "UNAUTHORIZED", message: "expired" }, 401)
    }
    if (url.pathname === "/api/v1/auth/me") return panel({ id: 42, email: "jason@example.test", username: "jason", balance: 25.75 })
    if (url.pathname === "/api/v1/groups/available") return panel([
      { id: 1, name: "标准组", platform: "openai", rate_multiplier: 1 },
      { id: 2, name: "低倍率组", platform: "openai", rate_multiplier: 0.5 },
    ])
    if (url.pathname === "/api/v1/keys") {
      const page = Number(url.searchParams.get("page"))
      const pageSize = Number(url.searchParams.get("page_size"))
      const items = [{ id: 1, key: "sk-model", group_id: 1, status: "active" }, { id: 2, key: "sk-cheap", group_id: 2, status: "active" }]
      return panel({ page, page_size: pageSize, total: items.length, pages: 1, items })
    }
    if (url.pathname === "/v1/models") {
      if (!["sk-model", "sk-cheap", "sk-direct"].includes(token)) return json({ error: { message: "invalid key" } }, 401)
      return json({ data: [{ id: "model-a", display_name: "Model A" }] })
    }
    if (url.pathname === "/v1/usage") return json({
      mode: "wallet", planName: "钱包余额", balance: 20,
      usage: { today: { actual_cost: 1, requests: 2, total_tokens: 300 } },
    })
    if (url.pathname === "/api/v1/usage/dashboard/stats") return panel({ today_actual_cost: 1, today_requests: 2, today_tokens: 300 })
    if (url.pathname === "/api/v1/redeem/checkin" && request.method === "GET") {
      return panel({ checked_in: state.checkedIn, reward: 2.5 })
    }
    if (url.pathname === "/api/v1/redeem/checkin" && request.method === "POST") {
      state.claimCalls++
      state.checkedIn = true
      return panel({ checked_in: true, reward: 2.5 })
    }
    return json({ message: "not found" }, 404)
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  let host
  let nextId = 0
  const pending = new Map()
  const logs = []
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`Magpie ${method} timed out\n${logs.join("")}`))
    }, 20000)
    pending.set(id, { resolve, reject, timer })
    host.stdin.write(JSON.stringify({ id, method, params }) + "\n")
  })
  const start = async () => {
    host = spawn(process.env.MAGPIE_BUN, ["run", process.env.MAGPIE_HOST], {
      cwd: directory,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    })
    createInterface({ input: host.stdout }).on("line", line => {
      const message = JSON.parse(line)
      const current = pending.get(message.id)
      if (!current) {
        if (message.event === "log") logs.push(message.message)
        return
      }
      clearTimeout(current.timer)
      pending.delete(message.id)
      if (message.error) {
        current.reject(new Error(message.error.message))
        return
      }
      current.resolve(message.result)
    })
    host.stderr.on("data", chunk => logs.push(chunk.toString()))
    const plugin = fileURLToPath(new URL("../", import.meta.url))
    const loaded = await rpc("init", {
      directory,
      authPath,
      plugins: [{ spec: plugin, target: plugin, options: { baseUrl: `${origin}/v1`, panelBaseUrl: origin } }],
    })
    assert.equal(loaded.plugins.length, 1)
    assert.equal(loaded.plugins[0].error, undefined, logs.join(""))
  }
  const stop = async () => {
    if (!host || host.exitCode !== null) return
    host.stdin.end()
    await new Promise(resolve => host.once("exit", resolve))
  }
  t.after(async () => {
    await stop()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    assert.equal(await realpath(directory), target)
    await rm(target, { recursive: true, force: true })
  })

  await start()
  const providers = await rpc("providers")
  const provider = providers.find(value => value.id === "apikey-casa")
  assert.ok(provider)
  assert.deepEqual(provider.methods.map(method => method.type), ["api", "api", "oauth"])
  assert.equal(provider.checkin, true)

  const direct = await rpc("apiKey", { provider: "apikey-casa", method: 0, inputs: { apiKey: "sk-direct" } })
  assert.equal(direct.ok, true, direct.error)
  const directUsage = await rpc("usage", { provider: "apikey-casa", account: direct.account })
  assert.equal(directUsage.balance, "20.00 USD")
  const directCheckin = await rpc("checkin", { provider: "apikey-casa", account: direct.account })
  assert.equal(directCheckin.outcome, "ineligible")

  const login = await rpc("apiKey", {
    provider: "apikey-casa",
    method: 1,
    inputs: { accessToken: JSON.stringify({ access_token: "web-valid", refresh_token: "refresh-valid", expires_at: Date.now() + 3600000 }) },
  })
  assert.equal(login.ok, true, login.error)
  assert.notEqual(login.account, direct.account)
  const usage = await rpc("usage", { provider: "apikey-casa", account: login.account })
  assert.equal(usage.error, "")
  assert.equal(usage.balance, "25.75 USD")
  const checkin = await rpc("checkin", { provider: "apikey-casa", account: login.account })
  assert.equal(checkin.outcome, "claimed")
  assert.equal(checkin.credit, 2.5)
  assert.equal(state.claimCalls, 1)

  await stop()
  const saved = JSON.parse(await readFile(authPath, "utf8"))
  assert.equal(saved[login.account].type, "oauth")
  saved[login.account].expires = Date.now() - 1
  await writeFile(authPath, JSON.stringify(saved))
  await start()
  await rpc("providers")
  await rpc("usage", { provider: "apikey-casa", account: login.account })
  const renewed = JSON.parse(await readFile(authPath, "utf8"))
  assert.equal(state.refreshCalls, 1)
  assert.equal(renewed[login.account].panelToken, "web-new")
  assert.equal(renewed[login.account].refresh, "refresh-new")
})
