// magpie-amd-token-factory
// Provider plugin for AMD Radeon Cloud Token Factory (China site: developer.amd.com.cn).
//
// Single default export → one provider (`amd-cloud`), avoiding double registration.
// - auth.usage: live /v1/usage with correct Beijing-midnight reset, pts precision (never rounds
//   tiny usage down to 0), RPM cap, today tokens/cache hit, top models, 30-day totals.
// - input.magpie.load: reports official model fleet load (0–100%) every 30s using the free
//   unauthenticated discovery endpoint (consumes NO API quota/RPM) so Magpie's model picker and
//   optional "busy models last" routing can steer away from congested models.
// - provider.models: live /v1/models mapped to Magpie capabilities/variants/tags/pricing,
//   exposes Qwen3-Embedding-8B via provider embedIds, hides internal decision-only routers.

import {
  PROVIDER_ID,
  DISPLAY_NAME,
  MODEL_API_BASE,
  TOKEN_FACTORY_PAGE,
  MAX_CONCURRENCY,
  USER_AGENT,
  fetchJSON,
  fmtPts,
  quotaFromHeaders,
} from "./lib/api.mjs"
import { usageToMagpie } from "./lib/usage.mjs"
import { FALLBACK_MODELS, catalogToModels, utilizationToLoads } from "./lib/catalog.mjs"

const CATALOG_TTL_MS = 60_000
const LOAD_POLL_MS = 30_000
const ICON_DATA_URI = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0MCA0MCIgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0Ij48cmVjdCB3aWR0aD0iNDAiIGhlaWdodD0iNDAiIHJ4PSI4IiBmaWxsPSIjZmZmZmZmIi8+PGcgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTAuODQsMTAuODQpIHNjYWxlKDAuNTUpIHRyYW5zbGF0ZSgtMTA2LjQsMCkiIGZpbGw9IiNFRDFDMjQiPjxwb2x5Z29uIHBvaW50cz0iMTMwLjY0IDkuMDggMTE1Ljc1IDkuMDggMTA2LjY4IDAgMTM5LjcyIDAgMTM5LjcyIDMzLjA1IDEzMC42NCAyMy45NyAxMzAuNjQgOS4wOCIvPjxwb2x5Z29uIHBvaW50cz0iMTE1Ljc0IDIzLjk4IDExNS43NCAxMC45IDEwNi40IDIwLjI0IDEwNi40IDMzLjMzIDExOS40OCAzMy4zMyAxMjguODIgMjMuOTggMTE1Ljc0IDIzLjk4Ii8+PC9nPjwvc3ZnPg=="
const LOAD_URL = "https://developer.amd.com.cn/radeon/api/tokenfactory/load"

function retryDelayMs(header, now) {
  const v = (header ?? "").trim()
  if (!v) return CATALOG_TTL_MS
  const secs = /^\d+$/.test(v) ? Number(v) : (Date.parse(v) - now) / 1000
  if (!Number.isFinite(secs)) return CATALOG_TTL_MS
  return Math.min(10 * 60_000, Math.max(60_000, secs * 1000))
}

function loadFromPublicShape(data) {
  if (data && data.models && typeof data.models === "object" && !Array.isArray(data.models)) {
    const out = {}
    for (const [id, v] of Object.entries(data.models)) {
      const u = Number(v?.utilization)
      out[id] = Number.isFinite(u) ? u : null
    }
    return out
  }
  return utilizationToLoads(data)
}

export default async function AmdTokenFactoryPlugin(input = {}) {
  const magpie = input.magpie
  const cardActionsSupported = magpie?.cardActions === true

  // Per-key live quota snapshot harvested from response headers (free, zero extra requests).
  let latestHeaderQuota = null
  const catalogCache = { refreshAt: 0, pending: null, lastGood: null, lastError: "" }
  let lastUsageData = null

  async function listCatalog(key, options) {
    const now = Date.now()
    if (catalogCache.lastGood && now < catalogCache.refreshAt) return catalogCache.lastGood
    if (catalogCache.pending) return catalogCache.pending

    catalogCache.pending = (async () => {
      const res = await fetchJSON(`${MODEL_API_BASE}/models`, { key, timeoutMs: 10_000 })
      catalogCache.refreshAt = Date.now() + (res.status === 429 ? retryDelayMs(res.retryAfter, Date.now()) : CATALOG_TTL_MS)
      if (res.ok && res.data) {
        try {
          const { models, embedIds } = catalogToModels(res.data, {}, options)
          catalogCache.lastGood = { models, embedIds }
          catalogCache.lastError = ""
          return catalogCache.lastGood
        } catch (err) {
          catalogCache.lastError = String(err?.message ?? err)
        }
      } else {
        catalogCache.lastError = res.status === 429 ? "模型目录触发限流（429）" : (res.error || `HTTP ${res.status}`)
      }
      return catalogCache.lastGood
    })().finally(() => { catalogCache.pending = null })

    return catalogCache.pending
  }

  // Fleet load reporter (uses unauthenticated endpoint → consumes zero user RPM/pts).
  let loadTimer = null
  const reportLoad = async () => {
    if (!magpie?.load) return
    const res = await fetchJSON(LOAD_URL, { timeoutMs: 8_000 })
    if (res.ok && res.data) {
      const loads = loadFromPublicShape(res.data)
      if (loads) {
        try { magpie.load(PROVIDER_ID, loads) } catch { /* best effort */ }
      }
    }
  }
  // Kick off non-blocking initial load report and periodic refresh.
  setTimeout(reportLoad, 2_000)?.unref?.()
  loadTimer = setInterval(reportLoad, LOAD_POLL_MS)
  loadTimer.unref?.()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const existing = cfg.provider[PROVIDER_ID] ?? {}
      cfg.provider[PROVIDER_ID] = {
        ...existing,
        name: existing.name ?? DISPLAY_NAME,
        npm: existing.npm ?? "@ai-sdk/openai-compatible",
        api: existing.api ?? MODEL_API_BASE,
        models: existing.models ?? FALLBACK_MODELS,
        embedIds: existing.embedIds ?? ["Qwen3-Embedding-8B"],
      }
    },

    auth: {
      provider: PROVIDER_ID,
      icon: ICON_DATA_URI,
      website: "https://developer.amd.com.cn/radeon/tokenfactory",
      maxConcurrency: MAX_CONCURRENCY,
      methods: [
        {
          type: "api",
          label: "AMD Token Factory API key (developer.amd.com.cn)",
          placeholder: "rc-…",
          labels: { zh: "AMD Token Factory API Key（rc- 开头）" },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        return {
          baseURL: MODEL_API_BASE,
          async fetch(reqInput, init) {
            const headers = new Headers(init?.headers ?? ((typeof reqInput === "object" && reqInput?.headers) || undefined))
            headers.set("user-agent", USER_AGENT)
            // Must use globalThis.fetch (never closure variable named `fetch` recursively).
            const res = await globalThis.fetch(reqInput, { ...init, headers })
            try {
              const q = quotaFromHeaders(res.headers)
              if (q) latestHeaderQuota = q
            } catch { /* header bookkeeping never affects requests */ }
            return res
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) {
          return {
            plan: "Token Factory 免费",
            error: "尚未登录 AMD Token Factory：请粘贴以 rc- 开头的 API Key",
            windows: [],
            signIn: "kept",
          }
        }
        const res = await fetchJSON(`${MODEL_API_BASE}/usage`, { key: auth.key, timeoutMs: 12_000 })
        if (res.quota) latestHeaderQuota = res.quota

        if (!res.ok) {
          const msg = res.status === 401
            ? "API Key 无效或已轮换，请重新粘贴新 Key"
            : res.status === 429
              ? "用量查询被限流（429），请稍后刷新"
              : res.status === 0
                ? `连接 AMD Token Factory 失败：${res.error}`
                : `读取用量失败（HTTP ${res.status}）`
          return {
            plan: "Token Factory 免费",
            // Return previous good windows alongside error so user isn't left staring at blank 0.
            error: `${msg}${lastUsageData ? "（下方为最近一次成功读数）" : ""}`,
            windows: lastUsageData ? usageToMagpie(lastUsageData, { headerQuota: latestHeaderQuota }).windows : [],
            ...(cardActionsSupported ? { actions: [{ id: "open-console", label: "打开 Token Factory", labels: { zh: "打开控制台" } }] } : {}),
            signIn: res.status === 401 ? "expired" : "kept",
          }
        }

        lastUsageData = res.data
        return usageToMagpie(res.data, { headerQuota: latestHeaderQuota, cardActions: cardActionsSupported })
      },

      async action(getAuth, _provider, { id } = {}) {
        if (id === "open-console") return { url: TOKEN_FACTORY_PAGE }
        if (id === "credits-info") {
          const auth = await getAuth()
          if (auth?.type !== "api" || !auth.key) return { message: "未登录" }
          const res = await fetchJSON(`${MODEL_API_BASE}/usage`, { key: auth.key })
          if (!res.ok || !res.data) return { message: "暂时读不到积分兑换状态" }
          const u = res.data
          const tier = u.tf_credits_tier ?? "base"
          const msg = tier === "base"
            ? `当前为免费基础档：今日额度 ${fmtPts(u.daily_cost_limit_usd)} pts，未扣积分。每日首次调用是否扣积分可在 Token Factory 网页手动设置。`
            : `当前为积分兑换档：今日已扣积分=${u.tf_credits_paid_today ? "是" : "否（首次调用时扣）"}，当日额度 ${fmtPts(u.daily_cost_limit_usd)} pts。`
          return { message: msg }
        }
        return { message: "未知操作" }
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(providerModels, { auth } = {}) {
        const isHostShape = providerModels && providerModels.id === PROVIDER_ID && providerModels.models
        const defaults = isHostShape ? providerModels.models : (providerModels ?? {})
        if (auth?.type !== "api" || !auth.key) return defaults

        const got = await listCatalog(auth.key)
        if (got?.models) {
          const out = { ...got.models }
          // Mark fallback if this call served a stale cached list older than 5 minutes after an error.
          if (catalogCache.lastError) {
            Object.defineProperty(out, Symbol.for("magpie.fellBack"), { value: true, enumerable: false })
            Object.defineProperty(out, Symbol.for("magpie.fellBackWhy"), { value: catalogCache.lastError, enumerable: false })
          }
          return out
        }

        // Never throw bare for transient catalog failure — return lastGood/defaults with fellBack marker.
        const fallback = { ...defaults }
        Object.defineProperty(fallback, Symbol.for("magpie.fellBack"), { value: true, enumerable: false })
        Object.defineProperty(fallback, Symbol.for("magpie.fellBackWhy"), {
          value: catalogCache.lastError || "暂时无法连接 AMD Token Factory 模型目录，使用内置兜底模型表",
          enumerable: false,
        })
        return fallback
      },
    },
  }
}

