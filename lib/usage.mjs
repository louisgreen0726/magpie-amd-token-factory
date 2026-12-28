// Maps AMD Token Factory GET /v1/usage into Magpie's auth.usage return shape.
//
// Field/unit rules (verified against live /v1/usage and official docs on 2026-12-29):
// - daily_cost_*_usd values are Token Factory pts, NOT money and NOT Radeon Cloud credits.
// - Daily allowance resets at 00:00 Asia/Shanghai (daily_reset_at is an absolute UTC timestamp
//   for that midnight, e.g. 2026-12-29T16:00:00Z). It is NOT a "rolling 24h from first call" window.
// - Non-quota usage info (tokens, requests, 30-day totals, per-model breakdown) is attached as
//   windows with `aside: true` and no used/limit so Magpie displays them as info rows without
//   ever treating them as spendable quota in routing.

import { beijingTime, fmtPts, fmtTokens, num } from "./api.mjs"

function pct(used, limit) {
  if (!(limit > 0)) return undefined
  return Math.round((used / limit) * 1e6) / 1e4 // precise to 0.0001%
}

export function usageToMagpie(u, { headerQuota = null, now = Date.now(), cardActions = false } = {}) {
  if (!u || typeof u !== "object") {
    return { plan: "Token Factory · 免费", error: "AMD Token Factory 用量响应为空（网络或服务异常，并非用量为 0）", windows: [] }
  }
  if (typeof u.status === "string" && u.status !== "ok") {
    const msg = {
      not_configured: "尚未签发 API 密钥，请到 Token Factory 控制台复制 Key",
      not_available: "官方用量服务暂不可用（不是用量为 0）",
    }[u.status] ?? `用量服务状态异常：${u.status}`
    return { plan: "Token Factory · 免费", error: msg, windows: [] }
  }

  const limit = num(u.daily_cost_limit_usd) ?? headerQuota?.limit ?? 0
  let used = num(u.daily_cost_used_usd)
  if (used == null) used = headerQuota?.used ?? (headerQuota?.remaining != null && limit > 0 ? Math.max(0, limit - headerQuota.remaining) : 0)
  const remaining = num(u.daily_cost_remaining_usd) ?? Math.max(0, limit - used)
  const resetsAt = u.daily_reset_at || (u.daily_reset_epoch ? Number(u.daily_reset_epoch) * 1000 : undefined)
  const periodStart = u.period_started_at ? Date.parse(u.period_started_at) : (typeof resetsAt === "number" ? resetsAt - 86400_000 : Date.parse(resetsAt) - 86400_000)
  const periodMs = 24 * 3600 * 1000
  const span = periodMs / 1000

  // Marker: how much of the 24h window has elapsed (0–100).
  let elapsedMarker
  if (Number.isFinite(periodStart) && periodStart < now) {
    elapsedMarker = Math.min(100, Math.max(0, Math.round(((now - periodStart) / periodMs) * 1000) / 10))
  }

  // Tier label from /v1/usage live fields.
  const tierRaw = typeof u.tf_credits_tier === "string" ? u.tf_credits_tier : "base"
  const campaignUntilMs = u.new_user_campaign_until ? Date.parse(u.new_user_campaign_until) : NaN
  const inCampaign = Number.isFinite(campaignUntilMs) && now < campaignUntilMs
  let tierLabel = "基础档（免费）"
  if (tierRaw === "pro" || u.tf_credits_plan_pro) tierLabel = u.tf_credits_paid_today ? "兑换档（今日已扣 1 积分）" : "兑换档（今日首次调用扣 1 积分）"
  else if (tierRaw && tierRaw !== "base") tierLabel = `档位 ${tierRaw}`

  const planParts = ["Token Factory 免费"]
  if (tierRaw === "pro" || u.tf_credits_plan_pro) planParts.push(tierLabel)

  const windows = []

  // 1. Primary daily pts allowance (drives routing when exhausted).
  if (limit > 0) {
    windows.push({
      name: "今日额度（北京时间 0 点重置）",
      used: pct(used, limit),
      amount: used,
      limit,
      unit: "pts",
      resetsAt,
      span,
      ...(Number.isFinite(periodStart) ? { startsAt: new Date(periodStart).toISOString() } : {}),
      ...(elapsedMarker != null ? { marker: elapsedMarker } : {}),
      display: `已用 ${fmtPts(used, 5)} / ${fmtPts(limit, 4)} pts · 剩 ${fmtPts(remaining, 4)} pts`,
    })
  }

  // 2. Read-only info windows (aside: true so routing ignores them).
  const rpm = num(u.rpm_limit) ?? headerQuota?.rpm
  if (rpm != null) {
    windows.push({
      name: "每分钟速率上限",
      display: `${fmtPts(rpm, 0)} RPM（次/分钟）· 单 Key 并发上限 8`,
      aside: true,
    })
  }

  const today = u.today || {}
  if (today && (today.requests != null || today.total_tokens != null)) {
    const req = num(today.requests) ?? 0
    const err = num(today.errors) ?? 0
    const totalTok = num(today.total_tokens) ?? 0
    const promptTok = num(today.prompt_tokens) ?? 0
    const compTok = num(today.completion_tokens) ?? 0
    const reasonTok = num(today.reasoning_tokens) ?? 0
    const cacheHit = num(today.kv_cache_hit_rate)
    const cachePart = cacheHit != null ? ` · 缓存命中 ${(cacheHit * 100).toFixed(1)}%` : ""
    windows.push({
      name: "今日调用",
      display: `${req} 次请求（失败 ${err}）· ${fmtTokens(totalTok)} tokens（输入 ${fmtTokens(promptTok)} / 输出 ${fmtTokens(compTok)}${reasonTok ? `，含推理 ${fmtTokens(reasonTok)}` : ""}${cachePart}）`,
      aside: true,
    })
  }

  const d30 = u.last_30_days
  if (d30 && num(d30.requests) != null) {
    windows.push({
      name: "近 30 天累计",
      display: `${fmtPts(num(d30.requests) ?? 0, 0)} 次请求 · ${fmtTokens(num(d30.total_tokens))} tokens · ${fmtPts(num(d30.cost) ?? 0, 4)} pts`,
      aside: true,
    })
  }



  const out = {
    plan: planParts.join(" · "),
    user: u.organization_id ? `组织 ${String(u.organization_id).replace(/^oneclick-/, "")}` : undefined,
    windows,
    signIn: "kept",
  }

  const actions = [{ id: "open-console", label: "打开 Token Factory", labels: { zh: "打开控制台" } }]
  // If credits redemption mode is enabled in account, expose a toggle only when explicitly clicked.
  // Never expose auto-charging toggles without confirmation text.
  if (u.tf_credits_plan_pro) {
    actions.push({
      id: "credits-info",
      label: "积分兑换状态",
      labels: { zh: "积分兑换状态" },
    })
  }
  if (cardActions) out.actions = actions

  return out
}
