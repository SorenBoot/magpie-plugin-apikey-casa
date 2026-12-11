export const SITE = "https://apikey.casa"

export class SiteError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = "SiteError"
    this.status = status
    this.code = code
  }
}

function number(value, field, { positive = false } = {}) {
  const parsed = typeof value === "number" || typeof value === "string" && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(parsed) || positive && parsed < 0) throw new Error(`大肥鱼返回的 ${field} 无效`)
  return parsed
}

function optionalNumber(value, field) {
  return value === undefined || value === null ? undefined : number(value, field, { positive: true })
}

function checkinState(data) {
  if (!data || typeof data.checked_in !== "boolean") throw new Error("大肥鱼签到状态格式异常")
  return { checkedIn: data.checked_in, reward: number(data.reward, "签到奖励", { positive: true }) }
}

export function parseSession(raw, refresh = "") {
  const text = String(raw ?? "").trim()
  if (!text) throw new Error("请填写网页登录令牌")
  const session = text.startsWith("{") ? JSON.parse(text) : { access_token: text }
  if (typeof session.access_token !== "string" || !session.access_token.trim()) {
    throw new Error("令牌 JSON 中缺少 access_token")
  }
  const accessToken = session.access_token.trim()
  let expiresAt = Number(session.expires_at ?? session.token_expires_at ?? 0)
  if (!expiresAt) {
    try {
      const claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString())
      expiresAt = Number(claims.exp) * 1000
    } catch {
      expiresAt = 0
    }
  }
  if (expiresAt && expiresAt < 10_000_000_000) expiresAt *= 1000
  return {
    accessToken,
    refreshToken: String(session.refresh_token ?? refresh).trim(),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
  }
}

export function nextBeijingDay(now = Date.now()) {
  return new Date((Math.floor((now + 28800000) / 86400000) + 1) * 86400000 - 28800000).toISOString()
}

export function createSiteClient(panelBase, baseUrl) {
  async function requestJson(url, { token = "", method = "GET", body, signal, panel = false } = {}) {
    const response = await fetch(url, {
      method,
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(panel ? { "X-User-UI-Request": "1" } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      redirect: "error",
    })
    const text = await response.text()
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      throw new SiteError(`大肥鱼返回了非 JSON 响应（HTTP ${response.status}）`, response.status)
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new SiteError("大肥鱼返回的数据格式异常", response.status)
    }
    if (!response.ok || "code" in payload && payload.code !== 0) {
      throw new SiteError(payload.message ?? payload.error?.message ?? `大肥鱼 HTTP ${response.status}`,
        response.status, payload.error?.code ?? payload.code)
    }
    return "code" in payload ? payload.data : payload
  }

  const panel = (path, token, signal, method = "GET", body) =>
    requestJson(`${panelBase}/api/v1${path}`, { token, signal, method, body, panel: true })

  return {
    async profile(token, signal) {
      const data = await panel("/auth/me", token, signal)
      const profile = data?.user ?? data
      if (!profile || typeof profile !== "object") throw new Error("大肥鱼账号信息格式异常")
      const accountId = profile.email ?? profile.username ?? profile.id
      if (accountId === undefined || accountId === null || String(accountId) === "") {
        throw new Error("大肥鱼未返回账号标识")
      }
      return { accountId: String(accountId), profile }
    },
    async groups(token, signal) {
      const groups = await panel("/groups/available", token, signal)
      if (!Array.isArray(groups)) throw new Error("大肥鱼可用分组列表格式异常")
      return groups.filter(group => group.platform === "openai").map(group => {
        if (!Number.isSafeInteger(group.id) || typeof group.name !== "string") {
          throw new Error("大肥鱼 OpenAI 分组信息格式异常")
        }
        return {
          id: group.id,
          name: group.name,
          rate: number(group.rate_multiplier, "rate_multiplier", { positive: true }),
        }
      })
    },
    async keys(token, signal) {
      const keys = []
      const ids = new Set()
      let total
      let pages
      let pageSize
      for (let page = 1; ; page++) {
        const data = await panel(`/keys?page=${page}&page_size=100`, token, signal)
        if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.total) ||
            !Number.isSafeInteger(data.page_size) || data.page_size < 1 ||
            data.page !== page || data.pages !== Math.max(1, Math.ceil(data.total / data.page_size)) ||
            data.items.length !== Math.min(data.page_size, data.total - keys.length)) {
          throw new Error("大肥鱼 API Key 列表读取不完整")
        }
        if (page === 1) {
          total = data.total
          pages = data.pages
          pageSize = data.page_size
        }
        if (data.total !== total || data.pages !== pages || data.page_size !== pageSize) {
          throw new Error("大肥鱼 API Key 列表读取期间发生变化")
        }
        for (const key of data.items) {
          if (!Number.isSafeInteger(key.id) || ids.has(key.id) ||
              (key.group_id !== null && !Number.isSafeInteger(key.group_id)) ||
              typeof key.key !== "string" || !key.key) {
            throw new Error("大肥鱼 API Key 列表格式异常")
          }
          ids.add(key.id)
          keys.push({ groupId: key.group_id, key: key.key, active: key.status === "active" })
        }
        if (page >= data.pages) return keys
      }
    },
    async modelCatalog(key, signal) {
      const data = await requestJson(`${baseUrl}/models`, { token: key, signal })
      if (!Array.isArray(data?.data) || data.data.some(model => typeof model.id !== "string" || !model.id)) {
        throw new Error("大肥鱼模型列表格式异常")
      }
      return data.data
    },
    async groupKeys(token, signal) {
      const [groups, keys] = await Promise.all([this.groups(token, signal), this.keys(token, signal)])
      const groupKeys = Object.fromEntries(groups.flatMap(group => {
        const key = keys.find(item => item.active && item.groupId === group.id)
        return key ? [[group.id, key.key]] : []
      }))
      return { groups, groupKeys }
    },
    async refresh(refreshToken, signal) {
      const data = await panel("/auth/refresh", "", signal, "POST", { refresh_token: refreshToken })
      if (typeof data.access_token !== "string" || !data.access_token ||
          typeof data.refresh_token !== "string" || !data.refresh_token) {
        throw new Error("大肥鱼未返回有效的续期令牌")
      }
      const expiresIn = number(data.expires_in, "expires_in")
      if (expiresIn <= 0) throw new Error("大肥鱼会话有效期无效")
      return {
        panelToken: data.access_token,
        refresh: data.refresh_token,
        expires: Date.now() + expiresIn * 1000,
      }
    },
    async keyUsage(key, signal) {
      const data = await requestJson(`${baseUrl}/usage?timezone=Asia%2FShanghai`, { token: key, signal })
      const quota = data.quota
      const balanceValue = data.mode === "quota_limited" ? quota?.remaining : data.subscription ? undefined : data.balance
      const today = data.usage?.today
      return {
        ...(balanceValue === undefined || balanceValue === null ? {} : { balance: number(balanceValue, "balance", { positive: true }) }),
        ...(data.planName ? { planName: String(data.planName) } : {}),
        ...(quota ? {
          quota: {
            limit: number(quota.limit, "quota.limit", { positive: true }),
            used: number(quota.used, "quota.used", { positive: true }),
            remaining: number(quota.remaining, "quota.remaining", { positive: true }),
          },
        } : {}),
        ...(Array.isArray(data.rate_limits) ? {
          rateLimits: data.rate_limits.map(limit => ({
            window: String(limit.window),
            limit: number(limit.limit, `${limit.window}.limit`, { positive: true }),
            used: number(limit.used, `${limit.window}.used`, { positive: true }),
            resetAt: limit.reset_at,
          })),
        } : {}),
        ...(data.subscription ? { subscription: Object.fromEntries(["daily", "weekly", "monthly"].flatMap(period => {
          const used = optionalNumber(data.subscription[`${period}_usage_usd`], `subscription.${period}_usage_usd`)
          const limit = optionalNumber(data.subscription[`${period}_limit_usd`], `subscription.${period}_limit_usd`)
          return used === undefined || limit === undefined ? [] : [[period, { used, limit }]]
        })) } : {}),
        today: {
          cost: optionalNumber(today?.actual_cost, "usage.today.actual_cost"),
          requests: optionalNumber(today?.requests, "usage.today.requests"),
          tokens: optionalNumber(today?.total_tokens, "usage.today.total_tokens"),
        },
      }
    },
    async dashboard(token, signal) {
      const data = await panel("/usage/dashboard/stats", token, signal)
      return {
        cost: optionalNumber(data.today_actual_cost, "today_actual_cost"),
        requests: optionalNumber(data.today_requests, "today_requests"),
        tokens: optionalNumber(data.today_tokens, "today_tokens"),
      }
    },
    async checkinStatus(token, signal) {
      return checkinState(await panel("/redeem/checkin", token, signal))
    },
    async claimCheckin(token, signal) {
      return checkinState(await panel("/redeem/checkin", token, signal, "POST"))
    },
  }
}
