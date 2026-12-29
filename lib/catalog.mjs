// Model catalog mapping for AMD Token Factory.
//
// Pricing unit verification:
// - AMD /v1/models returns `pricing.prompt` as per-token price in USD-like reference units
//   (e.g. "2.8e-7" for 0.28 pts / 1M tokens).
// - Official Token Factory model detail pages express the same number as pts per 1M tokens:
//   2.8e-7 * 1e6 = 0.28 pts / 1M tokens (DeepSeek-V4.1-Flash input), 0.035 pts / 1M for 0.035e-6.
// - Magpie's model `cost.input/output` expects price per 1M tokens. For Token Factory the
//   numbers coincide numerically with pts/1M because pts is scaled to 1 pt = 1 nominal USD/1M-token unit
//   (official detail pricing uses 0.28 pts/1M and catalog prompt=2.8e-7 -> *1e6 = 0.28).
// - `free` stays unset (false) on chat models because Magpie docs explicitly say only `free: true`
//   marks a model as quota-free, whereas Token Factory consumes daily pts allowance.

function num(v) {
  if (v === null || v === undefined || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export function perMillion(v) {
  const n = num(v)
  if (n == null) return null
  // Keep precision for small prices like 0.0007 (cache read).
  return Math.round(n * 1e12) / 1e6
}

function variantsFromParams(params) {
  if (!Array.isArray(params) || !params.includes("reasoning_effort")) return {}
  // Official docs: DeepSeek-V4-Flash accepts all levels incl. none; others vary.
  // Passing the common OpenCode levels is safe; gateway passes reasoning_effort through.
  return { none: {}, minimal: {}, low: {}, medium: {}, high: {}, xhigh: {}, max: {} }
}

export function entryToModel(entry, base) {
  const prov = Array.isArray(entry?.providers) && entry.providers[0] ? entry.providers[0] : {}
  const arch = entry?.architecture ?? {}
  const pricing = entry?.pricing ?? prov.pricing ?? null
  const inputs = Array.isArray(arch.input_modalities) ? arch.input_modalities : ["text"]
  const outputs = Array.isArray(entry?.output) && entry.output.length ? entry.output
    : Array.isArray(arch.output_modalities) && arch.output_modalities.length ? arch.output_modalities : ["text"]
  const params = Array.isArray(entry?.supported_parameters) ? entry.supported_parameters : []
  const isEmbedding = outputs.includes("embedding") || entry?.id === "Qwen3-Embedding-8B"
  const isDecision = outputs.includes("decision") || (!params.length && !isEmbedding)
  const contextLen = num(entry?.context_length) || base?.limit?.context || (isEmbedding ? 32768 : 131072)

  // Capabilities in OpenCode model shape.
  const capInput = { text: inputs.includes("text") }
  if (inputs.includes("image")) capInput.image = true

  const model = {
    ...(base ?? {}),
    id: entry.id,
    name: entry.name ?? entry.id,
    limit: {
      context: contextLen,
      ...(num(base?.limit?.input) ? { input: base.limit.input } : {}),
      output: base?.limit?.output ?? (isEmbedding ? 0 : 16384),
    },
    reasoning: Boolean(prov.reasoning ?? base?.reasoning ?? params.includes("reasoning_effort")),
    tool_call: Boolean(prov.tools ?? base?.tool_call ?? params.includes("tools")),
    temperature: params.includes("temperature"),
    capabilities: {
      temperature: params.includes("temperature"),
      reasoning: Boolean(prov.reasoning ?? params.includes("reasoning_effort")),
      attachment: Boolean(capInput.image),
      toolcall: Boolean(prov.tools ?? params.includes("tools")),
      input: capInput,
      output: isEmbedding ? { text: false, embedding: true } : { text: true },
    },
    variants: isEmbedding ? {} : variantsFromParams(params),
    modalities: {
      input: inputs.filter((m) => m === "text" || m === "image"),
      output: isEmbedding ? ["embedding"] : ["text"],
    },
  }

  if (pricing) {
    const cost = {}
    const inp = perMillion(pricing.prompt)
    const out = perMillion(pricing.completion)
    const cr = perMillion(pricing.input_cache_read)
    if (inp != null) cost.input = inp
    if (out != null) cost.output = out
    if (cr != null) cost.cache_read = cr
    if (Object.keys(cost).length) model.cost = cost
  }

  // Tags shown next to model load in Magpie's UI (<= 16 chars).
  const tags = []
  if (isEmbedding) tags.push("Embedding")
  else if (isDecision) tags.push("决策模型")
  else {
    if (contextLen >= 1_000_000) tags.push("1M上下文")
    else if (contextLen >= 262144) tags.push("256K上下文")
    if (capInput.image) tags.push("多模态")
  }
  if (tags.length) model.tag = tags.join(" ").slice(0, 16)

  // Status: decision-only internal models (Clef / d3 / d3-flash) are hidden from chat pickers
  // by default via status="deprecated" ONLY if includeDeciders is false — handled in caller.
  if (entry?.stability === "deprecated") model.status = "deprecated"

  return { model, isEmbedding, isDecision }
}

export function catalogToModels(payload, providerModels = {}, { includeDeciders = false } = {}) {
  const list = Array.isArray(payload?.data) ? payload.data : []
  if (!list.length) throw new Error("AMD 模型目录为空")

  const out = {}
  const embedIds = []
  for (const entry of list) {
    if (!entry?.id) continue
    const { model, isEmbedding, isDecision } = entryToModel(entry, providerModels[entry.id])
    if (isEmbedding) {
      embedIds.push(entry.id)
      // Expose embedding model too so it can be ticked under the provider's embedding models,
      // but mark it deprecated for chat? No: Magpie uses embedIds to pick embedding models from
      // the model list; keep it visible with tag "Embedding".
    } else if (isDecision && !includeDeciders) {
      // Skip internal System One routers (Clef, d3, d3-flash) from chat model list.
      continue
    }
    out[entry.id] = model
  }
  if (!Object.keys(out).length) throw new Error("AMD 目录中没有可用的聊天模型")
  return { models: out, embedIds }
}

// Live model load → magpie.load percentages (0..100). Official states:
// idle (<50), busy (50..90), full (>=90), unknown (null).
export function utilizationToLoads(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : null
  if (!rows) return null
  const out = {}
  for (const r of rows) {
    if (!r?.id) continue
    const u = num(r.utilization)
    out[r.id] = u != null ? Math.max(0, Math.min(10000, u)) : null
  }
  return Object.keys(out).length ? out : null
}

// Static fallback used ONLY before the first successful catalog fetch (e.g. offline boot).
export const FALLBACK_MODELS = {
  "DeepSeek-V4.1-Flash": {
    name: "DeepSeek-V4.1-Flash",
    limit: { context: 1048576, output: 16384 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: { none: {}, low: {}, medium: {}, high: {} },
    tag: "1M上下文 多模态",
    cost: { input: 0.28, output: 0.56, cache_read: 0.0056 },
  },
  "DeepSeek-V4-Flash": {
    name: "DeepSeek-V4-Flash",
    limit: { context: 1048576, output: 16384 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    variants: { none: {}, low: {}, medium: {}, high: {} },
    tag: "1M上下文",
    cost: { input: 0.14, output: 0.28, cache_read: 0.0028 },
  },
  "Qwen4-35B-A3B": {
    name: "Qwen4-35B-A3B",
    limit: { context: 1048576, output: 16384 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: { none: {}, low: {}, medium: {}, high: {} },
    tag: "1M上下文 多模态",
    cost: { input: 0.035, output: 0.07, cache_read: 0.0007 },
  },
  "Hy4.1-flash": {
    name: "Hy4.1-flash",
    limit: { context: 1048320, output: 16384 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: { none: {}, low: {}, medium: {}, high: {} },
    tag: "1M上下文 多模态",
    cost: { input: 0.07, output: 0.14, cache_read: 0.0014 },
  },
}
