// Sub2API refresh_token support.
//
// Sub2API issues short-lived access tokens (JWTs) together with a rotating
// refresh token. POST /api/v1/auth/refresh returns a new pair; each refresh
// token can be spent only once (the old one is invalidated atomically). This
// file owns the wire call and the credential shape; index.mjs owns the
// Magpie auth hook, the renewal lock and persistence.

import { tokenExpiresAt } from "./auth.mjs"
import {
  finiteNumber,
  hostOf,
  messageOf,
  nonEmptyString,
  record,
  request,
} from "./http.mjs"

export const SUB2_REFRESH_PATH = "/api/v1/auth/refresh"

// Reasons (Sub2API's `reason` field, or a fork's equivalent) that mean the
// refresh token itself is dead and the user has to sign in again.
const PERMANENT_REASONS = new Set([
  "REFRESH_TOKEN_INVALID",
  "REFRESH_TOKEN_EXPIRED",
  "REFRESH_TOKEN_REUSED",
  "REFRESH_TOKEN_REVOKED",
  "REFRESH_TOKEN_NOT_FOUND",
  "TOKEN_REVOKED",
  "INVALID_REFRESH_TOKEN",
  "USER_NOT_ACTIVE",
  "USER_DISABLED",
  "ACCOUNT_DISABLED",
])

/** Whether a sign-in can be turned into a host-renewable OAuth account. */
export function isSub2RefreshPlatform(platform) {
  return platform === "sub2api" || platform === "sub2api-pro"
}

/** Whether an account handle carries what is needed to refresh it. */
export function canRefresh(account) {
  if (!account || !account.refreshToken || !account.baseUrl) return false
  if (isSub2RefreshPlatform(account.platform)) return true
  // Old or hand-edited records can still say auto / custom (detected as
  // Sub2API). Trying the Sub2API refresh route is harmless there.
  if (account.platform === "auto") return true
  if (account.platform === "custom" && isSub2RefreshPlatform(account.detectedPlatform)) return true
  return false
}

function refreshReason(body) {
  const r = record(body)
  const err = record(r?.error)
  const code = nonEmptyString(r?.code)
  const text =
    nonEmptyString(r?.reason) ||
    nonEmptyString(err?.reason) ||
    (code && !/^\d+$/.test(code) ? code : "") ||
    nonEmptyString(r?.error_code) ||
    nonEmptyString(r?.errorCode) ||
    ""
  return text.toUpperCase()
}

function refreshPayload(body) {
  const r = record(body)
  if (!r) return null
  const data = record(r.data) || record(r.result)
  if (data && (data.access_token || data.accessToken || data.refresh_token || data.refreshToken)) return data
  return r
}

/**
 * Spend a Sub2API refresh token once.
 *
 * Returns { ok: true, access, refresh, expires, expiresIn } or
 * { ok: false, permanent, status, reason, message }. `expires` is an epoch
 * in milliseconds (0 when the server and token don't say), and `refresh` is
 * the rotated token (falling back to the old one when a fork doesn't rotate).
 */
export async function sub2RefreshCredentials(account, options = {}) {
  const baseUrl = nonEmptyString(account?.baseUrl).replace(/\/+$/, "")
  const refreshToken =
    nonEmptyString(account?.refreshToken) || nonEmptyString(account?.refresh_token)
  if (!baseUrl) {
    return { ok: false, permanent: false, status: 0, reason: "", message: "账号缺少站点地址，无法刷新访问令牌" }
  }
  if (!refreshToken) {
    return { ok: false, permanent: false, status: 0, reason: "", message: "账号缺少 Refresh Token，无法刷新访问令牌" }
  }

  let res
  try {
    res = await request(`${baseUrl}${SUB2_REFRESH_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
      timeout: finiteNumber(options.timeout) || 15_000,
      fetchImpl: options.fetchImpl || account.fetchImpl,
    })
  } catch (error) {
    return {
      ok: false,
      permanent: false,
      status: 0,
      reason: "",
      message: String(error?.message || error),
    }
  }

  const body = record(res.json)
  const payload = refreshPayload(body)
  const access =
    nonEmptyString(payload?.access_token) ||
    nonEmptyString(payload?.accessToken) ||
    nonEmptyString(payload?.token)
  const reason = refreshReason(body)
  const why = messageOf(body) || (res.html ? "" : nonEmptyString(res.text).slice(0, 200))

  if (res.ok && access) {
    const rotated =
      nonEmptyString(payload?.refresh_token) ||
      nonEmptyString(payload?.refreshToken) ||
      refreshToken
    const expiresIn = finiteNumber(payload?.expires_in) ?? finiteNumber(payload?.expiresIn)
    const expires =
      expiresIn !== undefined && expiresIn > 0
        ? Date.now() + expiresIn * 1000
        : tokenExpiresAt(access)
    return { ok: true, access, refresh: rotated, expires: expires > 0 ? expires : 0, expiresIn }
  }

  const status = Number(res.status) || 0
  // Only a JSON answer can tell us the refresh token itself was refused. An
  // HTML 403 is usually a WAF/Cloudflare challenge and a bare 403 can be a
  // proxy policy: those must keep the credential and retry later.
  const json = Boolean(record(res.json))
  let permanent = json && !res.html && (status === 400 || status === 401 || status === 422)
  if (PERMANENT_REASONS.has(reason)) permanent = true
  // Server/network hiccups are temporary: keep the refresh token and retry
  // later rather than signing the user out.
  if (status === 408 || status === 429 || status >= 500) permanent = false
  if (!res.ok && status === 0) permanent = false
  if (res.html) permanent = false

  let message = why
  if (!message) {
    if (res.html) message = "站点返回了网页而不是 JSON（可能被 Cloudflare 拦截）"
    else message = status ? `HTTP ${status}` : "站点没有返回新的访问令牌"
  }
  if (res.ok && !access) {
    message = `刷新响应中没有 access_token：${message}`
    permanent = false
  }
  return { ok: false, permanent, status, reason, message: `刷新访问令牌失败（${hostOf(baseUrl)}）：${message}` }
}

/**
 * The auth record to persist after a successful refresh. Keeps the old
 * metadata, mirrors the new credential in its namespaced fields and removes
 * the stale API-shape `key` so Magpie stores an OAuth record.
 */
export function applyRefreshedAuth(baseAuth, refreshed) {
  const base = record(baseAuth) || {}
  const metadata = { ...(record(base.metadata) || {}) }
  metadata.token = refreshed.access
  metadata.refreshToken = refreshed.refresh
  metadata.expiresAt = refreshed.expires > 0 ? refreshed.expires : 0
  if ("refresh_token" in metadata) metadata.refresh_token = refreshed.refresh
  if ("access_token" in metadata) metadata.access_token = refreshed.access
  const updated = {
    ...base,
    type: "oauth",
    access: refreshed.access,
    refresh: refreshed.refresh,
    expires: refreshed.expires > 0 ? refreshed.expires : 0,
    metadata,
  }
  delete updated.key
  return updated
}

/** A user-facing failure message for a failed refresh attempt. */
export function refreshFailureMessage(account, result) {
  const host = hostOf(account?.baseUrl) || "站点"
  const detail = nonEmptyString(result?.message) || ""
  if (result?.permanent) {
    return `Refresh Token 已失效或已被撤销，请重新登录 ${host} 的 Sub2API 账号以保存新的凭据${detail ? `：${detail}` : ""}`
  }
  return detail || `刷新 ${host} 的访问令牌失败，稍后会重试`
}
