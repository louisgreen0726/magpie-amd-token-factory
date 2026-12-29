import { test } from "node:test"
import assert from "node:assert/strict"
import { usageToMagpie } from "../lib/usage.mjs"
import { catalogToModels, utilizationToLoads } from "../lib/catalog.mjs"
import { fmtPts, quotaFromHeaders } from "../lib/api.mjs"
import AmdTokenFactoryPlugin from "../index.mjs"

// Sample mirrors the real GET /v1/usage response captured on 2026-12-29.
const sampleUsage = {
  organization_id: "oneclick-org-000000",
  rpm_limit: 60,
  tf_credits_tier: "base",
  tf_credits_plan_pro: false,
  tf_credits_paid_today: false,
  new_user_campaign_until: "2027-01-11T21:16:31.003Z",
  daily_cost_limit_usd: 5,
  daily_cost_used_usd: 1.7731259479347727e-05,
  daily_cost_remaining_usd: 4.999982268740521,
  daily_reset_timezone: "Asia/Shanghai",
  daily_reset_at: "2026-12-29T16:00:00.000Z",
  daily_reset_epoch: 1798560000,
  period_started_at: "2026-12-28T16:00:00.000Z",
  today: {
    requests: 18, errors: 1, total_tokens: 254, prompt_tokens: 188, completion_tokens: 66,
    reasoning_tokens: 81, cached_tokens: 128, kv_cache_hit_rate: 0.6808510638297872,
  },
  last_30_days: { requests: 120, total_tokens: 150000, cost: 1.23 },
  by_model: [
    { model: "DeepSeek-V4.1-Flash", cost: 0.000012, requests: 3 },
    { model: "Qwen4-35B-A3B", cost: 0.000004, requests: 5 },
  ],
}

test("usageToMagpie: tiny usage never rounds down to 0 and reset is labeled Beijing midnight", () => {
  const r = usageToMagpie(sampleUsage, { now: Date.parse("2026-12-29T06:00:00+08:00") })
  assert.equal(r.windows[0].name, "今日额度（北京时间 0 点重置）")
  assert.ok(r.windows[0].display.includes("1.77e-5"), `unexpected display: ${r.windows[0].display}`)
  assert.ok(r.windows[0].display.includes("剩 5 pts") || r.windows[0].display.includes("剩 4.99998 pts"))
  assert.equal(r.windows[0].resetsAt, "2026-12-29T16:00:00.000Z")
  // Beijing 00:00 -> 06:00 is 6h of 24h = 25%
  assert.ok(Math.abs(r.windows[0].marker - 25) < 0.2, `marker=${r.windows[0].marker}`)
  // info windows are aside so routing never treats token counts as quota
  for (const w of r.windows.slice(1)) {
    assert.equal(w.aside, true)
    assert.equal(w.limit, undefined)
  }
  const rpm = r.windows.find((w) => w.name === "每分钟速率上限")
  assert.ok(rpm.display.includes("60 RPM"))
})

test("usageToMagpie: error and non-ok status return error instead of fake zero usage", () => {
  const e1 = usageToMagpie(null)
  assert.ok(e1.error)
  assert.equal(e1.windows.length, 0)
  const e2 = usageToMagpie({ status: "not_available" })
  assert.match(e2.error, /暂不可用/)
  assert.equal(e2.windows.length, 0)
})

test("fmtPts formats edge values cleanly", () => {
  assert.equal(fmtPts(0), "0")
  assert.equal(fmtPts(0.000017731259), "1.77e-5")
  assert.equal(fmtPts(0.001234), "0.001234")
  assert.equal(fmtPts(4.5), "4.5")
})

test("catalogToModels: keeps chat + embedding, filters decision-only routers, correct units & modalities", () => {
  const payload = {
    data: [
      {
        id: "DeepSeek-V4.1-Flash", name: "DeepSeek-V4.1-Flash",
        output: ["text"], architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
        pricing: { prompt: "2.8e-7", completion: "5.6e-7", input_cache_read: "5.6e-9" },
        context_length: 1048576, supported_parameters: ["temperature", "tools", "reasoning_effort"],
        providers: [{ reasoning: true, tools: true }], free: false, stability: "experimental",
      },
      {
        id: "Qwen3-Embedding-8B", name: "Qwen3-Embedding-8B",
        output: ["embedding"], architecture: { input_modalities: ["text"], output_modalities: ["embedding"] },
        pricing: { prompt: "3.5e-8" }, context_length: 0, supported_parameters: [],
        providers: [{ reasoning: false, tools: false }],
      },
      {
        id: "Clef", name: "Clef",
        output: ["decision"], architecture: { input_modalities: ["text"], output_modalities: ["decision"] },
        context_length: 0, supported_parameters: [], providers: [],
      },
    ],
  }
  const { models, embedIds } = catalogToModels(payload)
  assert.ok(models["DeepSeek-V4.1-Flash"])
  assert.equal(models["DeepSeek-V4.1-Flash"].cost.input, 0.28)
  assert.equal(models["DeepSeek-V4.1-Flash"].cost.output, 0.56)
  assert.equal(models["DeepSeek-V4.1-Flash"].cost.cache_read, 0.0056)
  assert.equal(models["DeepSeek-V4.1-Flash"].capabilities.input.image, true)
  assert.equal(models["Clef"], undefined)
  assert.ok(models["Qwen3-Embedding-8B"])
  assert.deepEqual(embedIds, ["Qwen3-Embedding-8B"])
  assert.equal(models["Qwen3-Embedding-8B"].capabilities.output.text, false)
  assert.equal(models["Qwen3-Embedding-8B"].capabilities.output.embedding, true)
  assert.deepEqual(models["Qwen3-Embedding-8B"].modalities.output, ["embedding"])
  assert.deepEqual(models["DeepSeek-V4.1-Flash"].modalities.output, ["text"])
})

test("quotaFromHeaders parses rate-limit headers as pts", () => {
  const h = new Headers({
    "x-ratelimit-limit-user-daily-usd": "5",
    "x-ratelimit-used-user-daily-usd": "1.5",
    "x-ratelimit-remaining-user-daily-usd": "3.5",
    "x-ratelimit-limit-user-rpm": "60",
  })
  const q = quotaFromHeaders(h)
  assert.equal(q.limit, 5)
  assert.equal(q.used, 1.5)
  assert.equal(q.rpm, 60)
})

test("utilizationToLoads maps array and ignores nulls as null", () => {
  const loads = utilizationToLoads({ data: [{ id: "A", utilization: 52.7 }, { id: "B", utilization: null }] })
  assert.deepEqual(loads, { A: 52.7, B: null })
})

test("plugin factory registers single amd-cloud provider and hooks run with mocked fetch", async () => {
  const calls = []
  const fakeLoad = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    if (String(url).endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "DeepSeek-V4-Flash", output: ["text"], architecture: { input_modalities: ["text"], output_modalities: ["text"] }, context_length: 1048576, supported_parameters: ["tools"], pricing: { prompt: "1.4e-7", completion: "2.8e-7" }, providers: [{ tools: true }] }] }), { status: 200 })
    }
    if (String(url).endsWith("/usage")) {
      return new Response(JSON.stringify(sampleUsage), { status: 200 })
    }
    if (String(url).includes("tokenfactory/load")) {
      return new Response(JSON.stringify({ models: { "DeepSeek-V4-Flash": { utilization: 12.3 } } }), { status: 200 })
    }
    throw new Error("unexpected URL " + url)
  }
  try {
    const plugin = await AmdTokenFactoryPlugin({
      magpie: { cardActions: true, load: (p, l) => fakeLoad.push([p, l]) },
    })
    const cfg = {}
    await plugin.config(cfg)
    assert.equal(cfg.provider["amd-cloud"].api, "https://developer.amd.com.cn/radeon/api/v1")
    assert.deepEqual(cfg.provider["amd-cloud"].embedIds, ["Qwen3-Embedding-8B"])
    assert.equal(Object.keys(cfg.provider).length, 1)

    const u = await plugin.auth.usage(async () => ({ type: "api", key: "rc-test" }))
    assert.ok(u.actions?.some((a) => a.id === "open-console"))
    assert.ok(u.windows.length >= 3)

    const models = await plugin.provider.models({ id: "amd-cloud", models: {} }, { auth: { type: "api", key: "rc-test" } })
    assert.ok(models["DeepSeek-V4-Flash"])
    assert.equal(models["Clef"], undefined)
  } finally {
    globalThis.fetch = origFetch
  }
})
