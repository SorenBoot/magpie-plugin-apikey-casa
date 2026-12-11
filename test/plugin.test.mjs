import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { ApiKeyCasaPlugin } from "../index.mjs"
import { nextBeijingDay, parseSession } from "../api.mjs"

async function fixture(t) {
  const state = {
    checkedIn: false,
    reward: 2.5,
    claimCalls: 0,
    failClaim: false,
    refreshCalls: 0,
    groups: [
      { id: 1, name: "标准组", platform: "openai", rate_multiplier: "1" },
      { id: 2, name: "低倍率组", platform: "openai", rate_multiplier: "0.5" },
      { id: 3, name: "Claude 组", platform: "anthropic", rate_multiplier: "1" },
    ],
    keys: [
      { id: 1, key: "sk-valid", group_id: 1, status: "active" },
      { id: 2, key: "sk-cheap", group_id: 2, status: "active" },
      { id: 3, key: "sk-claude", group_id: 3, status: "active" },
      { id: 4, key: "sk-inactive", group_id: 1, status: "inactive" },
    ],
    routed: [],
  }
  const calls = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const url = new URL(request.url, "http://localhost")
    calls.push({ method: request.method, path: url.pathname, query: url.searchParams, headers: request.headers, body })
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
    if (url.pathname.startsWith("/api/v1/") && request.headers.authorization !== "Bearer web-valid" && request.headers.authorization !== "Bearer web-new") {
      return json({ code: "UNAUTHORIZED", message: "expired" }, 401)
    }
    if (url.pathname === "/api/v1/auth/me") return panel({ id: 42, email: "jason@example.test", username: "jason", balance: "25.75" })
    if (url.pathname === "/api/v1/groups/available") return panel(state.groups)
    if (url.pathname === "/api/v1/keys") {
      const page = Number(url.searchParams.get("page"))
      const pageSize = Number(url.searchParams.get("page_size"))
      return panel({ page, page_size: pageSize, total: state.keys.length, pages: Math.max(1, Math.ceil(state.keys.length / pageSize)),
        items: state.keys.slice((page - 1) * pageSize, page * pageSize) })
    }
    if (url.pathname === "/v1/models") {
      const key = request.headers.authorization?.slice(7)
      if (!["sk-valid", "sk-cheap", "sk-inactive"].includes(key)) return json({ error: { message: "invalid key" } }, 401)
      const models = key === "sk-cheap" ? [
        { id: "model-b", display_name: "Model B" }, { id: "model-a", display_name: "Model A" },
      ] : [{ id: "model-a", display_name: "Model A" }, { id: "gpt-image-1" }]
      return json({ data: models })
    }
    if (url.pathname === "/v1/usage") {
      assert.equal(url.searchParams.get("timezone"), "Asia/Shanghai")
      return json({
        mode: "wallet", planName: "钱包余额", balance: 25.75,
        usage: { today: { actual_cost: 1.25, requests: 4, total_tokens: 850 } },
      })
    }
    if (url.pathname === "/api/v1/usage/dashboard/stats") {
      return panel({ today_actual_cost: 2.5, today_requests: 8, today_tokens: 1200 })
    }
    if (url.pathname === "/api/v1/redeem/checkin" && request.method === "GET") {
      return panel({ checked_in: state.checkedIn, reward: state.reward })
    }
    if (url.pathname === "/api/v1/redeem/checkin" && request.method === "POST") {
      state.claimCalls++
      if (state.failClaim) return json({ code: "UPSTREAM_ERROR", message: "upstream unavailable" }, 503)
      state.checkedIn = true
      return panel({ checked_in: true, reward: state.reward })
    }
    if (["/v1/responses", "/v1/chat/completions"].includes(url.pathname)) {
      state.routed.push({ key: request.headers.authorization?.slice(7), model: body.model })
      return json({ receivedModel: body.model })
    }
    return json({ message: "not found" }, 404)
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const auth = { type: "oauth", access: "sk-valid", panelToken: "web-valid", refresh: "refresh-valid", accountId: "jason@example.test" }
  const saved = []
  const plugin = await ApiKeyCasaPlugin({ client: { auth: { async set({ body }) { Object.assign(auth, body); saved.push(body) } } } },
    { baseUrl: `${origin}/v1`, panelBaseUrl: origin })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  return { state, calls, origin, auth, saved, plugin }
}

test("session parsing accepts browser and pasted token formats", () => {
  assert.deepEqual(parseSession('{"access_token":"web-valid","refresh_token":"refresh-valid","expires_at":2000000000000}'), {
    accessToken: "web-valid", refreshToken: "refresh-valid", expiresAt: 2000000000000,
  })
  assert.equal(parseSession("web-valid").accessToken, "web-valid")
  assert.throws(() => parseSession(""), /请填写网页登录令牌/)
  assert.throws(() => parseSession("{}"), /缺少 access_token/)
  assert.equal(nextBeijingDay(Date.parse("2026-12-11T01:00:00.000Z")), "2026-12-11T16:00:00.000Z")
})

test("API Key login validates the key and returns live OpenAI models", async t => {
  const f = await fixture(t)
  const login = f.plugin.auth.methods[0]
  const auth = await login.authorize({ apiKey: "sk-valid" })
  assert.equal(auth.type, "success")
  assert.equal(auth.key, "sk-valid")
  const models = await f.plugin.provider.models({ models: {} }, { auth })
  assert.equal(models["model-a"].name, "Model A")
  assert.equal(models["model-a"].api.npm, "@ai-sdk/openai")
  assert.equal(models["gpt-image-1"], undefined)
  assert.equal((await login.authorize({ apiKey: "wrong" })).type, "failed")
  assert.equal((await f.plugin.auth.checkin(async () => auth)).outcome, "ineligible")
})

test("web-token login reuses active OpenAI group keys and ignores other platforms", async t => {
  const f = await fixture(t)
  const login = f.plugin.auth.methods[1]
  const result = await login.authorize({ accessToken: "web-valid", refreshToken: "refresh-valid" })
  assert.equal(result.type, "success")
  assert.equal(result.accountId, "jason@example.test")
  assert.equal(result.access, "sk-cheap")
  assert.deepEqual(result.metadata.groupKeys, { 1: "sk-valid", 2: "sk-cheap" })
  assert.equal(f.calls.filter(call => call.path === "/api/v1/keys").length, 1)
  assert.equal(f.state.keys.length, 4)
})

test("网页登录读取完整的分页 Key 列表且没有可用 Key 时不创建密钥", async t => {
  const f = await fixture(t)
  for (let id = 5; id <= 104; id++) f.state.keys.push({ id, key: `sk-unused-${id}`, group_id: 99, status: "active" })
  const result = await f.plugin.auth.methods[1].authorize({ accessToken: "web-valid" })
  assert.equal(result.type, "success")
  assert.deepEqual(f.calls.filter(call => call.path === "/api/v1/keys").map(call => call.query.get("page")), ["1", "2"])

  f.state.keys = []
  const unavailable = await f.plugin.auth.methods[1].authorize({ accessToken: "web-valid" })
  assert.equal(unavailable.type, "failed")
  assert.match(unavailable.error, /没有可用的 OpenAI 分组 API Key/)
  assert.equal(f.calls.filter(call => call.path === "/api/v1/keys" && call.method !== "GET").length, 0)
})

test("model refresh and both OpenAI endpoints route through the selected group Key", async t => {
  const f = await fixture(t)
  const result = await f.plugin.auth.methods[1].authorize({ accessToken: "web-valid" })
  Object.assign(f.auth, result)
  const models = await f.plugin.provider.models({ models: {} }, { auth: f.auth })
  assert.match(models["model-a"].name, /低倍率组/)
  assert.equal(f.auth.metadata.modelGroups["model-a"], 2)
  const loader = await f.plugin.auth.loader(async () => f.auth)
  await loader.fetch(`${f.origin}/v1/responses`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "model-a", input: [] }),
  })
  await loader.fetch(`${f.origin}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "model-a", messages: [] }),
  })
  assert.deepEqual(f.state.routed, [
    { key: "sk-cheap", model: "model-a" },
    { key: "sk-cheap", model: "model-a" },
  ])
})

test("usage reads API-key consumption, account balance and Beijing check-in state", async t => {
  const f = await fixture(t)
  const usage = await f.plugin.auth.usage(async () => f.auth)
  assert.ok(usage.windows.some(window => window.name === "账户余额" && window.balance === 25.75))
  assert.equal(usage.balance, "25.75 USD")
  assert.ok(usage.windows.some(window => window.name.includes("今日用量（API Key") && window.display.includes("850 tokens")))
  assert.ok(usage.windows.some(window => window.name === "今日账户用量" && window.display.includes("8 次请求")))
  assert.ok(usage.windows.some(window => window.name === "每日签到" && window.display.includes("2.50 USD")))
})

test("签到 reads status first, submits once, and confirms the reward", async t => {
  const f = await fixture(t)
  const result = await f.plugin.auth.checkin(async () => f.auth)
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 2.5)
  assert.equal(result.until, nextBeijingDay())
  assert.equal(f.state.claimCalls, 1)
  assert.deepEqual(f.calls.filter(call => call.path === "/api/v1/redeem/checkin").map(call => call.method), ["GET", "POST"])
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, "done")
  assert.equal(f.state.claimCalls, 1)
})

test("签到不提交时关闭或已完成，且不会重发失败的领取请求", async t => {
  const f = await fixture(t)
  f.state.reward = 0
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, "inactive")
  assert.equal(f.state.claimCalls, 0)
  f.state.reward = 2.5
  f.state.failClaim = true
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, "failed")
  assert.equal(f.state.claimCalls, 1)
})

test("过期网页登录会话只续期一次并写回 Magpie 账号", async t => {
  const f = await fixture(t)
  f.auth.panelToken = "expired"
  await f.plugin.auth.usage(async () => f.auth)
  assert.equal(f.state.refreshCalls, 1)
  assert.equal(f.auth.panelToken, "web-new")
  assert.equal(f.saved.length, 1)
})

test("model loader does not send the API Key to another origin", async t => {
  const f = await fixture(t)
  const external = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ authorization: Boolean(request.headers.authorization), apiKey: Boolean(request.headers["x-api-key"]) }))
  })
  await new Promise(resolve => external.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    external.closeAllConnections()
    await new Promise(resolve => external.close(resolve))
  })
  const loader = await f.plugin.auth.loader(async () => f.auth)
  const result = await loader.fetch(`http://127.0.0.1:${external.address().port}/check`, {
    headers: { authorization: "Bearer leaked", "x-api-key": "leaked" },
  })
  assert.deepEqual(await result.json(), { authorization: false, apiKey: false })
})

test("并发签到共享一次领取请求", async t => {
  const f = await fixture(t)
  const results = await Promise.all([
    f.plugin.auth.checkin(async () => f.auth),
    f.plugin.auth.checkin(async () => f.auth),
  ])
  assert.deepEqual(results.map(result => result.outcome), ["claimed", "claimed"])
  assert.equal(f.state.claimCalls, 1)
})


test("browser login registers as a Magpie OAuth method", async () => {
  const plugin = await ApiKeyCasaPlugin()
  assert.equal(plugin.auth.methods[2].type, "oauth")
  assert.equal(typeof plugin.auth.methods[2].authorize, "function")
})
