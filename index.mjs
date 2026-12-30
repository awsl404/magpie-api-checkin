// Magpie provider plugin: daily check-in (签到) for new-api / one-api and
// sub2api sites, or any custom URL + header + body endpoint, with each
// account's balance on the Usage page.
//
// The check-in itself is Magpie's: this plugin's auth.checkin hook is pressed
// by Magpie once per account per Beijing day (first look 2 minutes after
// start, then every 30 minutes, failures retried), from the Usage card's
// "Check in now", from Settings → Usage → Plugins, or from
// `magpie accounts checkin`. The Usage card shows balance, the last result and
// the Auto check-in switch.

import { createHash } from "node:crypto"

import {
  NO_TOKEN_KEY,
  PLATFORM_LABELS,
  accountOf,
  displayLabel,
  isValidPlatform,
  jwtUserId,
  jwtUsername,
  normalizeBaseUrl,
  tokenExpiresAt,
  usd,
} from "./lib/auth.mjs"
import { validateCustomConfig } from "./lib/config.mjs"
import { finiteNumber, nonEmptyString } from "./lib/http.mjs"
import { PlatformError, checkinOf, detectPlatform, listModelIds, profileOf } from "./lib/platforms.mjs"
import {
  applyRefreshedAuth,
  canRefresh,
  isSub2RefreshPlatform,
  refreshFailureMessage,
  sub2RefreshCredentials,
} from "./lib/refresh.mjs"
import {
  inputsFromSaved,
  maskToken,
  savedAccountHint,
  savedAccountTitle,
  savedApiCheckinAccounts,
} from "./lib/saved.mjs"
import { looseNumber } from "./lib/values.mjs"

const PROVIDER = "api-checkin"
const PROVIDER_NAME = "API 签到"
// A provider needs a base URL; the loader gives each account its own.
const PLACEHOLDER_API = "https://api-checkin.invalid/v1"
const CHAT_SDK = "@ai-sdk/openai-compatible"

// The custom-endpoint questions only appear when the user picked that
// platform. Magpie's prompt `when` is a plain equality check on an earlier
// answer (see the plugin docs' `when: { key, op, value }`).
const CUSTOM_WHEN = { key: "platform", op: "eq", value: "custom" }

function positiveDivisor(value) {
  const text = nonEmptyString(value)
  if (!text) return undefined
  const n = looseNumber(text)
  return n !== undefined && n > 0 ? undefined : "请填写大于 0 的数字，留空表示 1"
}

const PROMPTS = [
  {
    type: "text",
    key: "url",
    message: "站点地址",
    placeholder: "https://api.example.com",
    validate: (value) => {
      const text = nonEmptyString(value)
      // Empty keeps the saved URL in a re-login; authorize requires it on a
      // fresh sign-in after a saved value would have been merged.
      if (!text) return undefined
      try {
        normalizeBaseUrl(text)
        return undefined
      } catch (error) {
        return error.message
      }
    },
  },
  {
    type: "select",
    key: "platform",
    message: "站点类型",
    options: [
      { label: "自动检测", value: "auto", hint: "先探测 sub2api，再探测 new-api" },
      { label: "new-api / one-api", value: "new-api", hint: "/api/user/checkin" },
      { label: "sub2api", value: "sub2api", hint: "/api/v1/user/checkin" },
      { label: "sub2api Pro", value: "sub2api-pro", hint: "/api/v1/redeem/checkin" },
      { label: "自定义接口", value: "custom", hint: "自己填 URL / Header / Body" },
    ],
  },
  {
    type: "password",
    key: "token",
    message: "用户访问令牌 / JWT / Cookie（自定义接口可留空）",
    placeholder: "粘贴访问令牌；也可以粘贴 session=… 的 Cookie；自定义接口可留空",
  },
  {
    type: "text",
    key: "label",
    message: "账号备注（可选）",
    placeholder: "例如 主站-Alice；留空用用户名",
  },
  {
    type: "text",
    key: "userId",
    message: "用户 ID（可选，部分 one-api 分支需要）",
    placeholder: "站点控制台个人信息里的数字 ID",
  },
  {
    type: "password",
    key: "apiKey",
    message: "站点 API Key（可选）",
    placeholder: "sk-…；填写后可在 magpie 中直接使用该站模型",
  },
  {
    type: "password",
    key: "refreshToken",
    message: "Refresh Token（可选，仅 Sub2API 使用）",
    placeholder: "Sub2API 的 refresh_token；填写后访问令牌过期时可自动刷新，留空保持旧方式",
    when: { key: "platform", op: "ne", value: "custom" },
  },
  {
    type: "select",
    key: "customMethod",
    message: "自定义签到：请求方法",
    when: CUSTOM_WHEN,
    options: [
      { label: "POST", value: "POST", hint: "最常用" },
      { label: "GET", value: "GET", hint: "状态查询 / 无请求体" },
      { label: "PUT", value: "PUT" },
      { label: "PATCH", value: "PATCH" },
      { label: "DELETE", value: "DELETE" },
    ],
  },
  {
    type: "text",
    key: "customUrl",
    message: "自定义签到：接口地址",
    placeholder: "/api/user/checkin；也可填完整 URL；支持 {baseUrl} {token} 等占位符",
    when: CUSTOM_WHEN,
    validate: (value) => {
      const text = nonEmptyString(value)
      // Empty keeps the saved custom URL in a re-login; validateCustomConfig
      // requires one after the saved value has been merged.
      if (!text) return undefined
      if (/\s/.test(text)) return "签到接口地址不能包含空格"
      return undefined
    },
  },
  {
    type: "text",
    key: "customHeaders",
    message: "自定义签到：请求头（可选）",
    placeholder: '{"Authorization":"Bearer {token}","New-API-User":"{userId}"}；也可写 Key: Value; Key2: Value2',
    when: CUSTOM_WHEN,
  },
  {
    type: "text",
    key: "customBody",
    message: "自定义签到：请求体（可选）",
    placeholder: '{"foo":"bar"} 或 a=1&b=2；支持 {token} {userId} 等占位符',
    when: CUSTOM_WHEN,
  },
  {
    type: "text",
    key: "customSuccess",
    message: "自定义签到：成功关键词（可选，多个用 | 分隔）",
    placeholder: "例如 签到成功|success；留空则按 HTTP 状态和 JSON 的 success/code 判断",
    when: CUSTOM_WHEN,
  },
  {
    type: "text",
    key: "customAlready",
    message: "自定义签到：已签到关键词（可选，多个用 | 分隔）",
    placeholder: "例如 今日已签到|already checked",
    when: CUSTOM_WHEN,
  },
  {
    type: "text",
    key: "customCreditField",
    message: "自定义签到：奖励字段（可选，JSON 路径）",
    placeholder: "例如 data.reward 或 data.quota_awarded",
    when: CUSTOM_WHEN,
  },
  {
    type: "text",
    key: "customCreditDivisor",
    message: "自定义签到：奖励换算除数（可选，默认 1）",
    placeholder: "例如 new-api 的 quota 填 500000",
    when: CUSTOM_WHEN,
    validate: (value) => positiveDivisor(value),
  },
  {
    type: "text",
    key: "customStreakField",
    message: "自定义签到：连续天数字段（可选，JSON 路径）",
    placeholder: "例如 data.streak；留空会尝试 streak / continuous_days 等常见字段",
    when: CUSTOM_WHEN,
  },
  {
    type: "text",
    key: "customBalanceUrl",
    message: "自定义接口：余额地址（可选）",
    placeholder: "例如 /api/user/self；留空则不显示余额",
    when: CUSTOM_WHEN,
  },
  {
    type: "text",
    key: "customBalanceField",
    message: "自定义接口：余额字段（可选，JSON 路径）",
    placeholder: "例如 data.quota；留空会尝试 balance / quota 等常见字段",
    when: CUSTOM_WHEN,
  },
  {
    type: "text",
    key: "customBalanceDivisor",
    message: "自定义接口：余额换算除数（可选，默认 1）",
    placeholder: "例如 new-api 的 quota 填 500000",
    when: CUSTOM_WHEN,
    validate: (value) => positiveDivisor(value),
  },
]

// Re-login reuse: Magpie starts a sign-in with empty inputs, so these
// questions come first and let an expired account keep its URL, platform,
// headers and body. The token is the only thing an expired account is
// usually missing.
const REUSE_ACTION = "_reuse_action"
const REUSE_ACCOUNT = "_reuse_account"
const REUSE_MODE = "_reuse_mode"

function promptApplies(prompt, inputs) {
  if (prompt.when) {
    const value = inputs[prompt.when.key]
    if (value === undefined) return false
    const equal = value === prompt.when.value
    if (prompt.when.op === "eq" ? !equal : equal) return false
  }
  if (typeof prompt.condition === "function" && !prompt.condition(inputs)) return false
  return true
}

function plainPrompt(prompt, placeholders = {}) {
  const suggested = placeholders[prompt.key]
  const out = {
    type: prompt.type,
    key: prompt.key,
    message: prompt.message,
    placeholder: nonEmptyString(suggested) || prompt.placeholder || "",
  }
  if (prompt.type === "select") {
    out.options = prompt.options.map((option) => ({
      label: option.label,
      value: option.value,
      hint: option.hint ?? "",
    }))
  }
  return out
}

/** The next of the normal sign-in questions for the answers so far. */
function nextPlainPrompt(inputs, options = {}) {
  const skip = options.skip || new Set()
  const placeholders = options.placeholders || {}
  for (const prompt of PROMPTS) {
    if (prompt.key in inputs) continue
    if (skip.has(prompt.key)) continue
    if (!promptApplies(prompt, inputs)) continue
    return plainPrompt(prompt, placeholders)
  }
  return null
}

/** A select's "keep the saved value" button, first so it is the default. */
function withKeepOption(prompt, saved) {
  if (!prompt) return null
  if (prompt.key === "platform" && saved.platform) {
    prompt.options = [
      {
        label: `保持上次（${PLATFORM_LABELS[saved.platform] || saved.platform}）`,
        value: saved.platform,
        hint: "沿用上次的站点类型",
      },
      ...prompt.options.filter((option) => option.value !== saved.platform),
    ]
  }
  if (prompt.key === "customMethod" && saved.customMethod) {
    prompt.options = [
      {
        label: `保持上次（${saved.customMethod}）`,
        value: saved.customMethod,
        hint: "沿用上次的请求方法",
      },
      ...prompt.options.filter((option) => option.value !== saved.customMethod),
    ]
  }
  return prompt
}

// The placeholders show what is saved; an empty answer keeps it. Headers and
// bodies say so instead of printing a value that may hold a secret.
function savedPlaceholders(saved, withToken = false) {
  const placeholders = {
    url: saved.url,
    label: saved.label,
    userId: saved.userId,
    apiKey: saved.apiKey ? maskToken(saved.apiKey) : "",
    refreshToken: saved.refreshToken ? maskToken(saved.refreshToken) : "",
    customUrl: saved.customUrl,
    customHeaders: saved.customHeaders
      ? "留空沿用上次的请求头；要修改请粘贴完整的新值"
      : "",
    customBody: saved.customBody ? "留空沿用上次的请求体；要修改请粘贴完整的新值" : "",
    customSuccess: saved.customSuccess,
    customAlready: saved.customAlready,
    customCreditField: saved.customCreditField,
    customCreditDivisor: saved.customCreditDivisor,
    customStreakField: saved.customStreakField,
    customBalanceUrl: saved.customBalanceUrl,
    customBalanceField: saved.customBalanceField,
    customBalanceDivisor: saved.customBalanceDivisor,
  }
  if (withToken) {
    placeholders.token = saved.token
      ? `上次的令牌 ${maskToken(saved.token)}；留空沿用，要换就粘贴新令牌`
      : ""
  }
  return placeholders
}

async function nextReusePrompt(inputs) {
  let accounts
  try {
    accounts = await savedApiCheckinAccounts()
  } catch {
    accounts = []
  }
  if (!accounts.length) return nextPlainPrompt(inputs)

  // Magpie does not tell a plugin whether the user pressed "add" or
  // "re-login", so new accounts come first and no saved site is shown
  // until the user explicitly asks to re-login one.
  if (!(REUSE_ACTION in inputs)) {
    return {
      type: "select",
      key: REUSE_ACTION,
      message: "要新增账号，还是重新登录已有账号？",
      placeholder: "",
      options: [
        {
          label: "添加新账号（默认）",
          value: "new",
          hint: "从站点地址开始填写；不显示已有站点",
        },
        {
          label: "重新登录已有账号",
          value: "reuse",
          hint: "选择已有账号，沿用它上次的 URL、Header、Body 等配置",
        },
      ],
    }
  }
  if (inputs[REUSE_ACTION] !== "reuse") return nextPlainPrompt(inputs)

  if (!(REUSE_ACCOUNT in inputs)) {
    return {
      type: "select",
      key: REUSE_ACCOUNT,
      message: "要沿用哪个账号的配置？",
      placeholder: "",
      options: [
        ...accounts.slice(0, 10).map((account) => ({
          label: savedAccountTitle(account),
          value: account.sourceKey,
          hint: savedAccountHint(account),
        })),
        { label: "重新填写全部", value: "new", hint: "不沿用，逐项重新填写" },
      ],
    }
  }

  if (inputs[REUSE_ACCOUNT] === "new") return nextPlainPrompt(inputs)
  const account = accounts.find((item) => item.sourceKey === inputs[REUSE_ACCOUNT])
  if (!account) return nextPlainPrompt(inputs)

  if (!(REUSE_MODE in inputs)) {
    return {
      type: "select",
      key: REUSE_MODE,
      message: `要怎样沿用 ${savedAccountTitle(account)} 的配置？`,
      placeholder: "",
      options: [
        {
          label: "逐项确认/修改全部（预填上次值）",
          value: "edit",
          hint: "URL、令牌、API Key、Header、Body 等全部显示；留空沿用",
        },
        {
          label: "只更新访问令牌",
          value: "token",
          hint: "只问新令牌，其余全部保留",
        },
        {
          label: "沿用上次令牌，只改请求配置",
          value: "request",
          hint: "URL、平台、Header、Body 等可以改；令牌保留",
        },
        {
          label: "完全沿用（包括令牌）",
          value: "all",
          hint: "不再提问，直接用上次配置登录",
        },
        { label: "重新填写全部", value: "new", hint: "不沿用，逐项重新填写" },
      ],
    }
  }

  const saved = inputsFromSaved(account)
  if (inputs[REUSE_MODE] === "edit") {
    return withKeepOption(
      nextPlainPrompt(inputs, { placeholders: savedPlaceholders(saved, true) }),
      saved,
    )
  }
  if (inputs[REUSE_MODE] === "request") {
    return withKeepOption(
      nextPlainPrompt(inputs, {
        skip: new Set(["token", "refreshToken"]),
        placeholders: savedPlaceholders(saved),
      }),
      saved,
    )
  }
  if (inputs[REUSE_MODE] === "token") {
    if ("token" in inputs) return null
    return {
      type: "password",
      key: "token",
      message: "新的访问令牌 / JWT / Cookie",
      placeholder: account.token
        ? `粘贴新的令牌；留空则继续使用上次的 ${maskToken(account.token)}`
        : "粘贴访问令牌；这个账号上次没有令牌",
    }
  }
  if (inputs[REUSE_MODE] === "all") return null
  return nextPlainPrompt(inputs)
}

/**
 * The answers a re-login stands for. Only a reuse chosen at the first
 * question is resolved; adding a new account never touches saved entries.
 */
async function resolveReuseInputs(inputs) {
  if (inputs[REUSE_ACTION] !== "reuse") return { inputs }
  const mode = inputs[REUSE_MODE]
  if (mode !== "all" && mode !== "token" && mode !== "request" && mode !== "edit") {
    return { inputs }
  }
  let accounts
  try {
    accounts = await savedApiCheckinAccounts()
  } catch {
    accounts = []
  }
  const account = accounts.find((item) => item.sourceKey === inputs[REUSE_ACCOUNT])
  if (!account) {
    return { error: "无法读取上次的账号配置：请重新登录并选择「重新填写全部」" }
  }
  const saved = inputsFromSaved(account)
  if (mode === "edit" || mode === "request") {
    // Blank answers keep the saved value; typed answers replace it.
    const provided = {}
    for (const [key, value] of Object.entries(inputs)) {
      if (key.startsWith("_")) continue
      if (typeof value !== "string" || value.trim() === "") continue
      provided[key] = value
    }
    const token =
      mode === "edit" ? nonEmptyString(inputs.token) || saved.token : saved.token
    return { inputs: { ...saved, ...provided, token }, reused: true, mode }
  }
  const token = mode === "token" ? nonEmptyString(inputs.token) || saved.token : saved.token
  return { inputs: { ...saved, token }, reused: true, mode }
}

function userIdOf(input, fallback) {
  const text = nonEmptyString(input)
  if (!text) return fallback
  const n = finiteNumber(text)
  if (n === undefined || n <= 0 || !Number.isInteger(n)) {
    throw new Error("用户 ID 必须是正整数")
  }
  return n
}

/** A stated user id that the token's own profile contradicts. */
function userIdMismatch(stated, actual) {
  const tokenUserId = finiteNumber(actual)
  if (stated === undefined || tokenUserId === undefined || tokenUserId <= 0) return ""
  if (Math.trunc(tokenUserId) === stated) return ""
  return `用户 ID 与令牌不匹配：令牌属于 #${Math.trunc(tokenUserId)}，你填写的是 #${stated}。一个站点多个用户时，请为每个账号使用各自的令牌和用户 ID。`
}

// Magpie keys a provider's models by id and keeps the first account's entry
// when two accounts list the same name. Give every account's models their own
// id, made from a short digest of the account's naming fields (never its
// token or API key), so two accounts serving `gpt-4o` stay two models.
function modelNamespace(account) {
  let host = ""
  try {
    host = new URL(account.baseUrl).host.toLowerCase()
  } catch {
    // accountOf only returns a normalized base URL; stay safe on a plain object
  }
  const alias = host.replace(/^www\./, "").replace(/[^a-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "") || "account"
  const naming = [account.baseUrl, account.userId ?? "", account.username, account.email, account.label].join("\n")
  const digest = createHash("sha256").update(naming).digest("hex").slice(0, 8)
  return `${alias}-${digest}`
}

function modelEntry(id, baseUrl, { namespace = "", label = "" } = {}) {
  const key = namespace ? `${namespace}::${id}` : id
  return {
    id: key,
    providerID: PROVIDER,
    name: label ? `${id} · ${label}` : id,
    api: { id, url: `${baseUrl}/v1`, npm: CHAT_SDK },
    // A chat or route saved before ids were namespaced still names this
    // model (Magpie's Model.Former); new picks only offer `id`.
    ...(key !== id ? { former: [id] } : {}),
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 131_072, output: 8_192 },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: { text: true },
      output: { text: true },
    },
    release_date: "",
    variants: {},
  }
}

const server = async ({ client } = {}, _options = {}) => {
  const toast = async (message, variant = "info") => {
    try {
      await client?.tui?.showToast?.({ body: { title: PROVIDER_NAME, message, variant } })
    } catch {
      // a toast the window can't show is no reason to fail the work
    }
  }

  async function readAuth(getAuth) {
    try {
      const value = typeof getAuth === "function" ? await getAuth() : getAuth
      return value && typeof value === "object" ? value : {}
    } catch {
      return {}
    }
  }

  // Sub2API refresh tokens rotate and can be spent only once. Coalesce
  // concurrent hook calls in this process by refresh token; Magpie's
  // client.auth.lock (when present) extends that across processes.
  const refreshing = new Map()
  // A refresh the vendor already spent whose save to Magpie failed. Keep the
  // new pair here so the next attempt saves it instead of sending the spent
  // refresh token again (which a rotating vendor answers by revoking).
  const unsavedRefreshes = new Map()

  function refreshOnce(key, task) {
    const running = refreshing.get(key)
    if (running) return running
    const promise = task().finally(() => {
      if (refreshing.get(key) === promise) refreshing.delete(key)
    })
    refreshing.set(key, promise)
    return promise
  }

  function unsavedKey(account) {
    return `${nonEmptyString(account?.baseUrl).replace(/\/+$/, "")}\n${account?.refreshToken || ""}`
  }

  function saveFailure(error) {
    return `已刷新访问令牌，但保存到 Magpie 失败：${String(error?.message || error).slice(0, 200)}`
  }

  async function saveRefreshedAuth(updated) {
    if (typeof client?.auth?.set !== "function") {
      throw new Error("当前 Magpie 主机不支持写入登录凭据，请升级 Magpie")
    }
    const answer = await client.auth.set({ path: { id: PROVIDER }, body: updated })
    if (answer === false) throw new Error("Magpie 没有保存新的凭据")
    return updated
  }

  // The host's own renewal (the auth.refresh hook) saves what the hook
  // returns itself, so only in-band renewals (usage / check-in) save here.
  async function retryUnsaved(account) {
    const key = unsavedKey(account)
    const pending = unsavedRefreshes.get(key)
    if (!pending) return null
    try {
      await saveRefreshedAuth(pending)
      if (unsavedRefreshes.get(key) === pending) unsavedRefreshes.delete(key)
      return { ok: true, auth: pending }
    } catch (error) {
      return { ok: false, permanent: false, error: saveFailure(error) }
    }
  }

  async function performRefresh(getAuth, account, baseAuth, { persist = true } = {}) {
    return refreshOnce(unsavedKey(account), async () => {
      const result = await sub2RefreshCredentials(account)
      if (!result.ok) {
        return {
          ok: false,
          permanent: result.permanent === true,
          error: refreshFailureMessage(account, result),
        }
      }
      const base =
        baseAuth && typeof baseAuth === "object" ? baseAuth : await readAuth(getAuth)
      const updated = applyRefreshedAuth(base, result)
      if (!persist) return { ok: true, auth: updated }
      try {
        await saveRefreshedAuth(updated)
      } catch (error) {
        unsavedRefreshes.set(unsavedKey(account), updated)
        return { ok: false, permanent: false, error: saveFailure(error) }
      }
      unsavedRefreshes.delete(unsavedKey(account))
      return { ok: true, auth: updated }
    })
  }

  /**
   * Renew an account once and persist the result. Uses the host's renewal
   * lock when available, then re-reads the stored record inside the lock so a
   * token rotated by another window is adopted instead of spent twice.
   */
  async function refreshAccount(getAuth, account, { persist = true } = {}) {
    if (!canRefresh(account)) {
      return { ok: false, permanent: false, error: "账号缺少可用的 Refresh Token，无法刷新访问令牌" }
    }
    const before = await readAuth(getAuth)
    const current = accountOf(before)
    if (current.refreshToken && current.refreshToken !== account.refreshToken) {
      return { ok: true, auth: before, adopted: true }
    }

    const lock = client?.auth?.lock
    if (typeof lock === "function") {
      let ran = false
      let outcome
      try {
        outcome = await lock({ path: { id: PROVIDER } }, async (stored) => {
          ran = true
          const latest =
            stored && typeof stored === "object" ? stored : await readAuth(getAuth)
          const latestAccount = accountOf(latest)
          if (latestAccount.refreshToken && latestAccount.refreshToken !== account.refreshToken) {
            return { ok: true, auth: latest, adopted: true }
          }
          if (latestAccount.baseUrl && latestAccount.baseUrl !== account.baseUrl) {
            return { ok: false, permanent: false, error: "账号配置已变更，请重试" }
          }
          if (!latestAccount.refreshToken || !canRefresh(latestAccount)) {
            return {
              ok: false,
              permanent: true,
              error: "账号缺少可用的 Refresh Token，请重新登录以保存新的凭据",
            }
          }
          if (persist) {
            const pending = await retryUnsaved(latestAccount)
            if (pending) return pending
          }
          return performRefresh(getAuth, latestAccount, latest, { persist })
        })
      } catch (error) {
        // The lock was busy or save failed; don't refresh outside it.
        return {
          ok: false,
          permanent: false,
          error: `刷新访问令牌未能取得同步锁：${String(error?.message || error).slice(0, 200)}`,
        }
      }
      if (ran) {
        return outcome && typeof outcome === "object"
          ? outcome
          : { ok: false, permanent: false, error: "刷新访问令牌失败" }
      }
      // Very old Magpie: client.auth.lock existed only as a stub that never
      // calls the callback. Continue without cross-process serialization.
    }
    if (persist) {
      const pending = await retryUnsaved(account)
      if (pending) return pending
    }
    return performRefresh(getAuth, account, before, { persist })
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: CHAT_SDK,
        api: PLACEHOLDER_API,
        models: {},
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          keyless: true,
          label: "添加站点账号",
          prompts: PROMPTS,

          // Magpie starts every sign-in with empty inputs. These questions
          // offer the accounts it already has, so re-logging in an expired
          // account can keep its URL, headers and body and change only what
          // is stale.
          async ask(inputs = {}) {
            return nextReusePrompt(inputs)
          },

          // Runs after the questions above; the key it returns is kept as the
          // account's credential by Magpie (the access token), and metadata is
          // everything else the hooks need. Magpie only skips its own key
          // field for a keyless method that has this function.
          async authorize(rawInputs = {}) {
            const resolved = await resolveReuseInputs(rawInputs)
            if (resolved.error) return { type: "failed", error: resolved.error }
            const inputs = resolved.inputs
            const reused = resolved.reused === true
            const reuseMode = resolved.mode || ""

            let baseUrl
            try {
              baseUrl = normalizeBaseUrl(inputs.url)
            } catch (error) {
              return { type: "failed", error: error.message }
            }
            const token = nonEmptyString(inputs.token)
            const platform = nonEmptyString(inputs.platform) || "auto"
            const refreshToken = nonEmptyString(inputs.refreshToken)
            if (!isValidPlatform(platform)) {
              return { type: "failed", error: `未知的站点类型：${platform}` }
            }
            let statedUserId
            try {
              statedUserId = userIdOf(inputs.userId, undefined)
            } catch (error) {
              return { type: "failed", error: error.message }
            }

            // A custom endpoint is one user-configured request, so its URL,
            // method, headers and body are validated here rather than by a
            // platform probe. Detection is best-effort: when the site also
            // answers new-api/sub2api, its name and balance come from there.
            if (platform === "custom") {
              let custom
              try {
                custom = validateCustomConfig(inputs, { token })
              } catch (error) {
                const hint =
                  reuseMode === "request"
                    ? "（请检查新的自定义请求配置；留空的项会沿用上次值）"
                    : reused
                      ? "（上次的自定义配置不完整，请选择「重新填写全部」）"
                      : ""
                return { type: "failed", error: `${error.message}${hint}` }
              }

              let detected = null
              if (token && !custom.balanceUrl) {
                try {
                  detected = await detectPlatform({
                    baseUrl,
                    token,
                    userId: statedUserId ?? jwtUserId(token),
                    platform: "auto",
                  })
                } catch {
                  // A site with a custom check-in need not look like either
                  // built-in family; the custom press still works.
                }
              }
              const profile = detected?.profile
              const mismatch = userIdMismatch(statedUserId, profile?.userId)
              if (mismatch) return { type: "failed", error: mismatch }
              const userId = statedUserId ?? profile?.userId ?? jwtUserId(token)
              const username = profile?.username || jwtUsername(token)
              const label = displayLabel({
                label: inputs.label,
                baseUrl,
                username,
                userId,
                token,
              })
              const metadata = {
                baseUrl,
                platform: "custom",
                detectedPlatform: detected?.platform || "",
                userId,
                username,
                // Magpie names an account by accountId, then metadata.email.
                email: label,
                label: nonEmptyString(inputs.label),
                siteName: profile?.siteName || "",
                quotaPerUnit: profile?.quotaPerUnit || 500_000,
                apiKey: nonEmptyString(inputs.apiKey),
                custom,
                token,
                detectedAt: new Date().toISOString(),
              }
              await toast(
                `${label} 已添加（自定义签到 ${custom.method} ${custom.url}）${reused ? " · 沿用上次配置" : ""}`,
                "info",
              )
              return { type: "success", key: token || NO_TOKEN_KEY, metadata }
            }

            if (!token) {
              return {
                type: "failed",
                error: reused
                  ? "上次配置里没有可用的访问令牌：请重新登录并选择「只更新访问令牌」"
                  : "请粘贴站点访问令牌",
              }
            }
            let userId
            try {
              userId = userIdOf(inputs.userId, jwtUserId(token))
            } catch (error) {
              return { type: "failed", error: error.message }
            }

            const account = {
              baseUrl,
              token,
              userId,
              platform,
              apiKey: nonEmptyString(inputs.apiKey),
            }
            let found
            try {
              found = await detectPlatform(account)
            } catch (error) {
              const hint =
                reuseMode === "request"
                  ? "（请检查新的站点地址/平台；令牌沿用上次的）"
                  : reused
                    ? "（沿用上次配置失败；如果账号的令牌已失效，请重新登录并选择「只更新访问令牌」）"
                    : ""
              return { type: "failed", error: `${String(error.message || error).slice(0, 500)}${hint}` }
            }
            const profile = found.profile
            const mismatch = userIdMismatch(statedUserId, profile.userId)
            if (mismatch) return { type: "failed", error: mismatch }
            const label = displayLabel({
              label: inputs.label,
              baseUrl,
              username: profile.username,
              userId: profile.userId ?? userId,
              token,
            })
            // Sub2API can keep a rotating refresh token. Hand it to Magpie in
            // its OAuth shape ({refresh, access, expires}) so the host's own
            // keep-alive renewal calls our auth.refresh hook; other platforms
            // (and answers without a refresh token) keep the API-auth shape.
            const refreshable = Boolean(refreshToken) && isSub2RefreshPlatform(found.platform)
            const expires = refreshable ? tokenExpiresAt(token) : 0
            const metadata = {
              baseUrl,
              platform: found.platform,
              userId: profile.userId ?? userId,
              username: profile.username || "",
              // Magpie names an account by accountId, then metadata.email.
              email: label,
              label: nonEmptyString(inputs.label),
              siteName: profile.siteName || "",
              quotaPerUnit: profile.quotaPerUnit || 500_000,
              apiKey: nonEmptyString(inputs.apiKey),
              token,
              ...(refreshable ? { refreshToken, expiresAt: expires } : {}),
              detectedAt: new Date().toISOString(),
            }
            await toast(
              `${label} 已添加（${PLATFORM_LABELS[found.platform]}）${reused ? " · 沿用上次配置" : ""}`,
              "info",
            )
            if (refreshable) {
              return { type: "success", refresh: refreshToken, access: token, expires, metadata }
            }
            return { type: "success", key: token, metadata }
          },
        },
      ],

      async loader(getAuth) {
        const account = accountOf(await getAuth())
        if (!account.baseUrl) return {}
        return {
          baseURL: `${account.baseUrl}/v1`,
          // Never let the account's access token stand in for an API key:
          // the sites' /v1 uses sk- keys, a different credential.
          apiKey: account.apiKey || "no-api-key-set",
        }
      },

      // Balance and the site's name for the Usage card. Magpie marks the
      // account as needing a new sign-in when a read says signIn: "expired".
      async usage(getAuth) {
        let account = accountOf(await getAuth())
        const plan = PLATFORM_LABELS[account.platform] || ""
        if (!account.baseUrl) {
          return { plan, error: "账号缺少站点地址，请重新登录", windows: [] }
        }
        if (account.platform !== "custom" && !account.token) {
          return { plan, error: "账号缺少访问令牌，请重新登录", windows: [] }
        }
        const attempt = async (who) => {
          try {
            return { profile: await profileOf(who) }
          } catch (error) {
            if (error instanceof PlatformError && error.kind === "auth" && canRefresh(who)) {
              return { authExpired: true }
            }
            throw error
          }
        }
        try {
          let outcome = await attempt(account)
          if (outcome.authExpired) {
            const refreshed = await refreshAccount(getAuth, account)
            if (!refreshed.ok) {
              if (refreshed.permanent) {
                return { plan, signIn: "expired", error: refreshed.error, windows: [] }
              }
              return { plan, error: refreshed.error, windows: [] }
            }
            account = accountOf(refreshed.auth)
            // Retry the original query once with the renewed access token;
            // never refresh again in this call.
            outcome = await attempt(account)
            if (outcome.authExpired) {
              return { plan, signIn: "expired", error: "访问令牌已失效，请重新登录", windows: [] }
            }
          }
          const profile = outcome.profile
          return {
            plan: (profile.siteName || plan || PROVIDER_NAME).slice(0, 60),
            balance: usd(profile.balance),
            error: "",
            windows: [],
          }
        } catch (error) {
          if (error instanceof PlatformError && error.kind === "auth") {
            return { plan, signIn: "expired", error: "访问令牌已失效，请重新登录", windows: [] }
          }
          return { plan, error: String(error.message || error).slice(0, 300), windows: [] }
        }
      },

      // Magpie presses this once per account per day while Auto check-in is
      // on. Only the fields below are read: outcome, credit, streak, message.
      async checkin(getAuth) {
        let account = accountOf(await getAuth())
        const result = await checkinOf(account)
        if (!result?.authExpired || !canRefresh(account)) return result
        const refreshed = await refreshAccount(getAuth, account)
        if (!refreshed.ok) {
          return {
            ...result,
            outcome: "failed",
            message: refreshed.error,
            ...(refreshed.permanent ? { signIn: "expired" } : {}),
          }
        }
        account = accountOf(refreshed.auth)
        // One retry only: a second auth refusal is reported, not refreshed.
        return checkinOf(account)
      },

      // Called by Magpie's own renewal (keep-alive or before a request) while
      // the host holds the account's renewal lock. Return the fields Magpie
      // merges over the stored OAuth record — including the mirrored
      // metadata — and let the host do the save, so it also gets its
      // "renewed" event and keeps the result if the save has to be retried.
      async refresh(auth) {
        const account = accountOf(auth)
        if (!canRefresh(account)) {
          const error = new Error("账号缺少可用的 Refresh Token，无法自动刷新")
          error.signIn = "expired"
          throw error
        }
        const outcome = await refreshAccount(async () => auth, account, { persist: false })
        if (!outcome.ok) {
          const error = new Error(outcome.error || "刷新访问令牌失败")
          if (outcome.permanent) error.signIn = "expired"
          throw error
        }
        const next = accountOf(outcome.auth)
        const normalized = applyRefreshedAuth(outcome.auth || auth, {
          access: next.token,
          refresh: next.refreshToken,
          expires: next.expiresAt,
        })
        return {
          access: normalized.access,
          refresh: normalized.refresh,
          expires: normalized.expires,
          metadata: normalized.metadata,
        }
      },
    },

    // Only accounts that also brought an sk- API key serve models; the rest
    // are check-in and balance accounts. A site's list can be long, so it is
    // capped and a failed read keeps the list Magpie already had.
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (!auth) return provider.models
        const account = accountOf(auth)
        if (!account.baseUrl || !account.apiKey) return provider.models
        try {
          const ids = await listModelIds(account)
          if (!ids?.length) return provider.models
          const namespace = modelNamespace(account)
          const label = nonEmptyString(account.email) || displayLabel(account)
          const out = {}
          for (const id of ids.slice(0, 500)) {
            const entry = modelEntry(id, account.baseUrl, { namespace, label })
            out[entry.id] = entry
          }
          return out
        } catch {
          return provider.models
        }
      },
    },
  }
}

export default { id: PROVIDER, server }
