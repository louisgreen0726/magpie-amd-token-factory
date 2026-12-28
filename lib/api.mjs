// HTTP helpers and constants for AMD Radeon Cloud Token Factory (China site).
// Token Factory is only served on developer.amd.com.cn; Global TokenLab is a separate product.

export const PROVIDER_ID = "amd-cloud"
export const DISPLAY_NAME = "AMD Token Factory"
export const MODEL_API_BASE = "https://developer.amd.com.cn/radeon/api/v1"
export const TOKEN_FACTORY_PAGE = "https://developer.amd.com.cn/radeon/tokenfactory"
export const PROFILE_PAGE = "https://developer.amd.com.cn/radeon/profile"
export const PLUGIN_VERSION = "1.0.0"
export const USER_AGENT = `magpie-amd-token-factory/${PLUGIN_VERSION}`

// Documented platform caps (actual effective per-key values are reported by the server and
// the X-RateLimit-* headers; maxConcurrency stays conservative at 8 per key).
export const MAX_CONCURRENCY = 8

export function num(v) {
  if (v === null || v === undefined || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export function fmtPts(v, digits = 4) {
  const n = num(v)
  if (n == null) return "—"
  const a = Math.abs(n)
  if (a === 0) return "0"
  // Small non-zero usage (e.g. 1.77e-5 pts) must never round down to "0".
  if (a < 0.0001) return n.toExponential(2)
  if (a < 0.01) return String(Number(n.toPrecision(4)))
  if (a < 100) return String(Number(n.toFixed(digits)))
  return String(Math.round(n * 100) / 100)
}

export function fmtTokens(n) {
  const v = num(n) ?? 0
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(Math.round(v))
}

export function beijingTime(isoOrMs) {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs)
  if (!Number.isFinite(ms)) return null
  // Asia/Shanghai has been UTC+8 with no DST since 1991.
  const d = new Date(ms + 8 * 3600 * 1000)
  const pad = (x) => String(x).padStart(2, "0")
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} 北京时间`
}

// Parse X-RateLimit-* response headers. Despite "-USD" in their names, the values are
// Token Factory pts (confirmed by official docs and /v1/usage parity).
export function quotaFromHeaders(headers) {
  if (!headers?.get) return null
  const limit = num(headers.get("x-ratelimit-limit-user-daily-usd"))
  const used = num(headers.get("x-ratelimit-used-user-daily-usd"))
  const remaining = num(headers.get("x-ratelimit-remaining-user-daily-usd"))
  const reset = num(headers.get("x-ratelimit-reset-user-daily-usd"))
  const rpm = num(headers.get("x-ratelimit-limit-user-rpm"))
  const rpmRemaining = num(headers.get("x-ratelimit-remaining-user-rpm"))
  const out = {}
  if (limit != null && limit > 0) out.limit = limit
  if (used != null && used >= 0) out.used = used
  if (remaining != null && remaining >= 0) out.remaining = remaining
  if (reset != null && reset > 0) out.resetEpoch = reset
  if (rpm != null && rpm > 0) out.rpm = rpm
  if (rpmRemaining != null && rpmRemaining >= 0) out.rpmRemaining = rpmRemaining
  if (out.limit == null && out.used == null && out.rpm == null) return null
  out.seenAt = Date.now()
  return out
}

export async function fetchJSON(url, { key, timeoutMs = 12_000, headers = {}, method = "GET", body } = {}) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const init = {
      method,
      signal: ac.signal,
      headers: {
        accept: "application/json",
        "user-agent": USER_AGENT,
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
    }
    if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body)
    // Always call globalThis.fetch directly; never a loader-provided fetch (avoids recursion).
    const res = await globalThis.fetch(url, init)
    let data = null
    try {
      data = await res.json()
    } catch {
      // non-JSON body stays null
    }
    const quota = quotaFromHeaders(res.headers)
    return {
      ok: res.ok,
      status: res.status,
      data,
      quota,
      retryAfter: res.headers.get("retry-after"),
    }
  } catch (err) {
    const aborted = err?.name === "AbortError"
    return {
      ok: false,
      status: 0,
      data: null,
      error: aborted ? `请求超时（>${Math.round(timeoutMs / 1000)}s）` : String(err?.message ?? err),
    }
  } finally {
    clearTimeout(timer)
  }
}
