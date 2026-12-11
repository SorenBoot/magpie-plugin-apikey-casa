import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { openBrowserSession } from "./browser.mjs"
import { createSiteClient, nextBeijingDay, parseSession, SITE } from "./api.mjs"

const PROVIDER = "apikey-casa"

function apiKeyOf(auth) {
  return auth?.key ?? auth?.access ?? ""
}

function sessionTokenOf(auth) {
  return auth?.panelToken ?? ""
}

function modelEntry(model, baseUrl, group) {
  return {
    id: model.id,
    name: group ? `${model.display_name ?? model.name ?? model.id} · ${group.name}` : model.display_name ?? model.name ?? model.id,
    api: { id: model.id, url: baseUrl, npm: "@ai-sdk/openai" },
    limit: { context: 128000, output: 32768 },
    reasoning: false,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: { text: true },
      output: { text: true },
    },
    variants: {},
    ...(group ? { rate: group.rate } : {}),
  }
}

function formatMoney(value) {
  return `${Number(value).toFixed(2)} USD`
}

function todayUsage(value) {
  if (!value || typeof value !== "object") return ""
  const tokens = value.tokens ?? (value.inputTokens === undefined && value.outputTokens === undefined
    ? undefined : Number(value.inputTokens ?? 0) + Number(value.outputTokens ?? 0))
  return [
    value.cost === undefined ? "" : formatMoney(value.cost),
    value.requests === undefined ? "" : `${Number(value.requests).toLocaleString()} 次请求`,
    tokens === undefined ? "" : `${Number(tokens).toLocaleString()} tokens`,
  ].filter(Boolean).join(" · ")
}

export const ApiKeyCasaPlugin = async (input = {}, options = {}) => {
  const baseUrl = new URL(options.baseUrl ?? `${SITE}/v1`).href.replace(/\/+$/, "")
  const panelBase = new URL(options.panelBaseUrl ?? SITE).href.replace(/\/+$/, "")
  const api = createSiteClient(panelBase, baseUrl)
  const renewals = new Map()
  const renewedSessions = new Map()
  const persistedRenewals = new Set()
  const activeCheckins = new Map()

  async function authenticate(session, signal) {
    const profile = await api.profile(session.accessToken, signal)
    const routes = await api.groupKeys(session.accessToken, signal)
    routes.groups.sort((left, right) => left.rate - right.rate)
    const route = routes.groups.find(group => routes.groupKeys[group.id])
    if (!route) throw new Error("当前账号没有可用的 OpenAI 分组 API Key")
    await api.modelCatalog(routes.groupKeys[route.id], signal)
    const groupKeys = routes.groupKeys
    return {
      type: "success",
      access: groupKeys[route.id],
      panelToken: session.accessToken,
      refresh: session.refreshToken,
      expires: session.expiresAt,
      accountId: profile.accountId,
      metadata: {
        username: profile.profile.username ?? "",
        email: profile.profile.email ?? "",
        groups: routes.groups,
        groupKeys,
        primaryGroup: route.id,
      },
    }
  }

  async function refreshAuth(auth, signal) {
    if (!auth.refresh) throw new Error("大肥鱼网页会话已过期，请重新登录")
    const cached = renewedSessions.get(auth.refresh)
    if (cached?.expires > Date.now()) return { ...auth, ...cached }
    const existing = renewals.get(auth.refresh)
    if (existing) return existing
    const task = api.refresh(auth.refresh, signal).then(session => {
      renewedSessions.set(auth.refresh, session)
      return { ...auth, ...session }
    }).finally(() => renewals.delete(auth.refresh))
    renewals.set(auth.refresh, task)
    return task
  }

  async function withSession(auth, run, signal) {
    const token = sessionTokenOf(auth)
    try {
      return await run(token)
    } catch (error) {
      if (error.status !== 401) throw error
      if (sessionTokenOf(auth) !== token) return run(sessionTokenOf(auth))
      const renewed = await refreshAuth(auth, signal)
      if (!persistedRenewals.has(auth.refresh)) {
        persistedRenewals.add(auth.refresh)
        try {
          await input.client?.auth?.set({ path: { id: PROVIDER }, body: renewed })
        } catch (saveError) {
          persistedRenewals.delete(auth.refresh)
          throw saveError
        }
      }
      return run(sessionTokenOf(renewed))
    }
  }

  async function readUsage(auth, signal) {
    const snapshot = { ...auth }
    const windows = []
    const requests = []
    const keys = auth.metadata?.groupKeys ?? { primary: apiKeyOf(auth) }
    const groupUsage = [...new Set(Object.values(keys))].map((key, index) => api.keyUsage(key, signal).then(data => {
      if (data.balance !== undefined) {
        windows.push({ name: data.planName ?? `API Key ${index + 1} 余额`, balance: data.balance, unit: "USD" })
      }
      if (data.quota) windows.push({ name: `API Key ${index + 1} 总额度`, limit: data.quota.limit, used: data.quota.used, unit: "USD", aside: true })
      for (const limit of data.rateLimits ?? []) {
        windows.push({ name: `API Key ${index + 1} ${limit.window} 限额`, limit: limit.limit, used: limit.used, unit: "USD", resetsAt: limit.resetAt, aside: true })
      }
      for (const [period, label] of [["daily", "日"], ["weekly", "周"], ["monthly", "月"]]) {
        const subscription = data.subscription?.[period]
        if (subscription) windows.push({ name: `API Key ${index + 1} 订阅${label}用量`, limit: subscription.limit, used: subscription.used, unit: "USD", aside: true })
      }
      const usage = todayUsage(data.today)
      if (usage) windows.push({ name: `今日用量（API Key ${index + 1}）`, display: usage, aside: true })
    }).catch(error => windows.push({ name: `API Key ${index + 1} 用量`, display: error.message, aside: true })))
    requests.push(...groupUsage)
    if (sessionTokenOf(auth)) {
      requests.push(withSession(snapshot, token => api.profile(token, signal), signal).then(({ profile }) => {
        const balance = Number(profile.balance)
        if (Number.isFinite(balance)) {
          windows.unshift({ name: "账户余额", balance, unit: "USD" })
        }
      }).catch(error => windows.push({ name: "账户余额", display: error.message, aside: true })))
      requests.push(withSession(snapshot, token => api.dashboard(token, signal), signal).then(data => {
        const usage = todayUsage(data)
        if (usage) windows.push({ name: "今日账户用量", display: usage, aside: true })
      }).catch(error => windows.push({ name: "今日账户用量", display: error.message, aside: true })))
      requests.push(withSession(snapshot, token => api.checkinStatus(token, signal), signal).then(status => {
        windows.push({
          name: "每日签到",
          display: status.checkedIn ? "今日已签到" : status.reward > 0 ? `今日可领 ${formatMoney(status.reward)}` : "签到暂未开启",
          resetsAt: nextBeijingDay(),
          aside: true,
        })
      }).catch(error => windows.push({ name: "每日签到", display: error.message, aside: true })))
    }
    await Promise.all(requests)
    const balance = windows.find(window => typeof window.balance === "number")?.balance
    return { plan: "大肥鱼账户", ...(balance === undefined ? {} : { balance: formatMoney(balance) }), windows }
  }

  async function checkin(getAuth, signal) {
    const auth = { ...(await getAuth()) }
    if (!sessionTokenOf(auth)) return { outcome: "ineligible", message: "请使用网页或浏览器登录后签到" }
    const scope = auth.accountId ?? sessionTokenOf(auth)
    const pending = activeCheckins.get(scope)
    if (pending) return pending
    const task = (async () => {
      try {
        const state = await withSession(auth, token => api.checkinStatus(token, signal), signal)
        const until = nextBeijingDay()
        if (state.checkedIn) return { outcome: "done", until, message: "今日已签到" }
        if (state.reward <= 0) return { outcome: "inactive", until, message: "签到暂未开启" }
        const current = await getAuth()
        const result = await api.claimCheckin(sessionTokenOf(current), signal)
        const confirmed = result.checkedIn
          ? result
          : await withSession(await getAuth(), token => api.checkinStatus(token, signal), signal)
        if (!confirmed.checkedIn) return { outcome: "failed", until, message: "签到请求已提交，站点暂未确认结果" }
        return { outcome: "claimed", credit: confirmed.reward, until, message: `签到成功，获得 ${formatMoney(confirmed.reward)}` }
      } catch (error) {
        if (error.status === 409) {
          const state = await withSession(await getAuth(), token => api.checkinStatus(token, signal), signal).catch(() => undefined)
          if (state?.checkedIn) return { outcome: "done", until: nextBeijingDay(), message: "今日已签到" }
        }
        return { outcome: "failed", message: error.status === 401 ? "大肥鱼网页会话已过期，请重新登录" : error.message }
      }
    })()
    activeCheckins.set(scope, task)
    try {
      return await task
    } finally {
      if (activeCheckins.get(scope) === task) activeCheckins.delete(scope)
    }
  }

  async function authorizeApiKey(values, { signal } = {}) {
    try {
      const key = String(values.apiKey ?? "").trim()
      if (!key) throw new Error("请填写大肥鱼 API Key")
      await api.modelCatalog(key, signal)
      return { type: "success", key, metadata: { keyId: createHash("sha256").update(key).digest("hex") } }
    } catch (error) {
      return { type: "failed", error: error.message }
    }
  }

  async function authorizeWebToken(values, { signal } = {}) {
    try {
      return await authenticate(parseSession(values.accessToken, values.refreshToken), signal)
    } catch (error) {
      return { type: "failed", error: error.message }
    }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER],
        name: "大肥鱼",
        npm: "@ai-sdk/openai",
        api: baseUrl,
        models: {},
      }
    },
    auth: {
      provider: PROVIDER,
      icon: `data:image/jpeg;base64,${readFileSync(new URL("./icon.jpg", import.meta.url)).toString("base64")}`,
      refreshLead: 5 * 60 * 1000,
      async refresh(auth) { return auth.refresh ? refreshAuth(auth) : {} },
      loader: async getAuth => {
        const auth = await getAuth()
        const initialKey = apiKeyOf(auth)
        if (!initialKey) return {}
        return {
          baseURL: baseUrl,
          apiKey: initialKey,
          async fetch(target, init = {}) {
            const headers = new Headers(init.headers ?? (target instanceof Request ? target.headers : undefined))
            const url = new URL(target instanceof Request ? target.url : String(target), `${baseUrl}/`)
            if (url.origin !== new URL(baseUrl).origin) {
              headers.delete("authorization")
              headers.delete("x-api-key")
              headers.delete("x-goog-api-key")
              return fetch(target, { ...init, headers, redirect: "manual" })
            }
            const current = await getAuth()
            const key = apiKeyOf(current)
            if (/\/(responses|chat\/completions)\/?$/.test(url.pathname) && !headers.get("content-type")?.includes("multipart")) {
              const request = init.body ?? (target instanceof Request && target.body ? await target.clone().text() : undefined)
              const text = typeof request === "string" ? request : request instanceof ArrayBuffer || ArrayBuffer.isView(request)
                ? new TextDecoder().decode(request) : undefined
              if (text !== undefined) {
                let body
                try {
                  body = JSON.parse(text)
                } catch {
                  body = undefined
                }
                const groupId = body?.model ? current.metadata?.modelGroups?.[body.model] : undefined
                if (groupId !== undefined) {
                  headers.set("authorization", `Bearer ${current.metadata.groupKeys[groupId] ?? key}`)
                  headers.delete("x-api-key")
                  headers.delete("x-goog-api-key")
                  return fetch(target, { ...init, headers, body: request, redirect: "manual" })
                }
              }
            }
            headers.set("authorization", `Bearer ${key}`)
            headers.delete("x-api-key")
            headers.delete("x-goog-api-key")
            return fetch(target, { ...init, headers, redirect: "manual" })
          },
        }
      },
      methods: [
        {
          type: "api",
          label: "大肥鱼 API Key",
          prompts: [{ type: "password", key: "apiKey", message: "API Key", placeholder: "sk-…" }],
          authorize: authorizeApiKey,
        },
        {
          type: "api",
          label: "大肥鱼网页登录令牌",
          prompts: [
            { type: "password", key: "accessToken", message: "网页登录 access_token 或 JSON", placeholder: "浏览器 localStorage.auth_token" },
            { type: "password", key: "refreshToken", message: "refresh_token（可选，用于续期）" },
          ],
          authorize: authorizeWebToken,
        },
        {
          type: "oauth",
          label: "大肥鱼浏览器登录",
          async authorize(_inputs, { signal } = {}) {
            let browser
            try {
              browser = await openBrowserSession(`${panelBase}/login`, { signal })
            } catch (error) {
              return { type: "failed", error: error.message }
            }
            return {
              url: "",
              method: "auto",
              opened: true,
              instructions: "请在独立的 Chrome / Edge 窗口登录大肥鱼，完成后会自动载入现有 API Key。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const session = await browser.session(5 * 60 * 1000, callbackSignal ?? signal)
                  return await authenticate(parseSession(JSON.stringify(session)), callbackSignal ?? signal)
                } catch (error) {
                  return { type: "failed", error: error.message }
                } finally {
                  await browser.close()
                }
              },
            }
          },
        },
      ],      async usage(getAuth) {
        const auth = await getAuth()
        if (!apiKeyOf(auth)) return { error: "账号未登录", windows: [] }
        try {
          return await readUsage(auth)
        } catch (error) {
          return { error: error.message, windows: [] }
        }
      },
      async checkin(getAuth) {
        return checkin(getAuth)
      },
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        if (!apiKeyOf(auth)) return provider.models
        const routes = sessionTokenOf(auth)
          ? await withSession(auth, token => api.groupKeys(token, signal), signal) : undefined
        const models = {}
        const modelGroups = {}
        const groups = routes?.groups.sort((left, right) => left.rate - right.rate) ?? [{ id: 0, name: "默认分组", rate: 1 }]
        const groupKeys = routes?.groupKeys ?? { 0: apiKeyOf(auth) }
        for (const group of groups) {
          const key = groupKeys[group.id]
          if (!key) continue
          for (const model of await api.modelCatalog(key, signal)) {
            if (model.id.startsWith("gpt-image")) continue
            if (models[model.id]) continue
            models[model.id] = modelEntry(model, baseUrl, routes ? group : undefined)
            if (routes) modelGroups[model.id] = group.id
          }
        }
        const metadata = { ...auth.metadata, groups, groupKeys, modelGroups }
        if (routes && JSON.stringify(metadata) !== JSON.stringify(auth.metadata)) {
          const current = { ...auth, ...renewedSessions.get(auth.refresh) }
          await input.client?.auth?.set({ path: { id: PROVIDER }, body: { ...current, metadata } })
        }
        return models
      },
    },
  }
}
