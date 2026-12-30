import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import fs from "node:fs/promises"

import plugin from "../index.mjs"
import { accountOf, tokenExpiresAt } from "../lib/auth.mjs"
import {
  applyRefreshedAuth,
  canRefresh,
  sub2RefreshCredentials,
} from "../lib/refresh.mjs"
import { inputsFromSaved, savedApiCheckinAccounts } from "../lib/saved.mjs"

const { server: createPlugin } = plugin

function jwt(expOffsetSeconds = 3600, extra = {}) {
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({
    id: 5,
    name: "dev",
    exp: Math.floor(Date.now() / 1000) + expOffsetSeconds,
    ...extra,
  })}.sig`
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function bearer(req) {
  return String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")
}

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
  } catch {
    return {}
  }
}

/**
 * A Sub2API-shaped mock with rotating refresh tokens:
 *  - only `validAccess` is accepted by /auth/me and the check-in endpoints
 *  - POST /api/v1/auth/refresh spends `refresh` once and rotates it
 *  - mode: ok | invalid | transient | html | no-access | rejected-after-refresh
 */
async function withSub2Mock(options, run) {
  const state = {
    mode: options.mode || "ok",
    validAccess: options.validAccess || "new-access",
    refresh: options.refresh || "r0",
    nextAccess: options.nextAccess || "new-access",
    nextRefresh: options.nextRefresh || "r1",
    expiresIn: options.expiresIn ?? 3600,
    rotate: options.rotate !== false,
    refreshDelay: options.refreshDelay || 0,
    balance: options.balance ?? 12.5,
    refreshCalls: 0,
    refreshBody: null,
    meCalls: 0,
    statusCalls: 0,
    checkinCalls: 0,
    meAuths: [],
    statusAuths: [],
    checkinAuths: [],
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    const send = (status, body, type = "application/json") => {
      res.writeHead(status, { "content-type": type })
      res.end(type === "application/json" ? JSON.stringify(body) : body)
    }

    if (req.method === "POST" && url.pathname === "/api/v1/auth/refresh") {
      state.refreshCalls += 1
      state.refreshBody = await readJson(req)
      if (state.refreshDelay) await sleep(state.refreshDelay)
      if (state.mode === "transient") {
        return send(503, { code: 503, message: "temporarily unavailable" })
      }
      if (state.mode === "html") {
        return send(200, "<html><body>Just a moment...</body></html>", "text/html")
      }
      if (state.mode === "challenge") {
        return send(403, "<html><body>Attention Required! Cloudflare</body></html>", "text/html")
      }
      if (state.mode === "forbidden") {
        return send(403, { code: 403, message: "request blocked by proxy policy" })
      }
      if (state.mode === "invalid" || state.refreshBody.refresh_token !== state.refresh) {
        return send(401, { code: 401, message: "invalid refresh token", reason: "REFRESH_TOKEN_INVALID" })
      }
      if (state.mode === "no-access") {
        return send(200, { code: 0, data: { refresh_token: "r1", expires_in: 3600 } })
      }
      if (state.mode === "ok" && state.rotate) state.refresh = state.nextRefresh
      return send(200, {
        code: 0,
        message: "success",
        data: {
          access_token: state.nextAccess,
          ...(state.rotate ? { refresh_token: state.nextRefresh } : {}),
          expires_in: state.expiresIn,
          token_type: "Bearer",
        },
      })
    }

    if (req.method === "GET" && url.pathname === "/api/v1/auth/me") {
      state.meCalls += 1
      state.meAuths.push(bearer(req))
      if (bearer(req) !== state.validAccess) {
        return send(401, { code: 401, message: "token expired" })
      }
      return send(200, {
        code: 0,
        data: { id: 5, name: "dev", email: "dev@example.com", balance: state.balance },
      })
    }

    if (req.method === "GET" && url.pathname === "/api/v1/user/checkin/status") {
      state.statusCalls += 1
      state.statusAuths.push(bearer(req))
      if (bearer(req) !== state.validAccess) {
        return send(401, { code: 401, message: "token expired" })
      }
      return send(200, { code: 0, data: { enabled: true, checked_in_today: false } })
    }

    if (req.method === "POST" && url.pathname === "/api/v1/user/checkin") {
      state.checkinCalls += 1
      state.checkinAuths.push(bearer(req))
      if (bearer(req) !== state.validAccess) {
        return send(401, { code: 401, message: "token expired" })
      }
      return send(200, {
        code: 0,
        message: "ok",
        data: { new_reward: true, reward_amount: 0.2 },
      })
    }

    send(404, { code: 404, message: "not found" })
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await run({ base, state })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function oauthAuth(baseUrl, { access = "old-access", refresh = "r0" } = {}) {
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + 3600_000,
    metadata: {
      baseUrl,
      url: baseUrl,
      platform: "sub2api",
      userId: 5,
      name: "dev",
      email: "dev · mock",
      apiKey: "",
      token: access,
      refreshToken: refresh,
    },
  }
}

function legacyAuth(baseUrl, { access = "old-access", refresh = "r0" } = {}) {
  return {
    type: "api",
    key: access,
    metadata: {
      baseUrl,
      url: baseUrl,
      platform: "sub2api",
      userId: 5,
      name: "dev",
      email: "dev · mock",
      apiKey: "",
      token: access,
      refreshToken: refresh,
    },
  }
}

function makeClient() {
  const store = { auth: null }
  const calls = { set: [] }
  return {
    store,
    calls,
    client: {
      auth: {
        async set(opts) {
          calls.set.push(opts)
          store.auth = opts.body
          return { data: true }
        },
      },
    },
  }
}

/* ------------------------------------------------------------ unit: credentials */

test("accountOf reads OAuth-shaped credentials, refresh token and expiry", () => {
  const access = jwt(600)
  const fresh = {
    type: "oauth",
    access,
    refresh: "r-new",
    expires: 1_900_000_000_000,
    metadata: {
      baseUrl: "http://127.0.0.1:9",
      platform: "sub2api",
      token: "stale-token",
      refreshToken: "stale-refresh",
      expiresAt: 1000,
    },
  }
  const oauth = accountOf(fresh)
  assert.equal(oauth.token, access)
  assert.equal(oauth.refreshToken, "r-new")
  assert.equal(oauth.expiresAt, 1_900_000_000_000)
  assert.equal(tokenExpiresAt(access) > Date.now(), true)
  assert.equal(tokenExpiresAt("opaque"), 0)

  const legacy = accountOf({
    type: "api",
    key: "legacy-access",
    metadata: {
      baseUrl: "http://127.0.0.1:9",
      platform: "sub2api",
      refreshToken: "r-legacy",
      expiresAt: 5_000,
    },
  })
  assert.equal(legacy.token, "legacy-access")
  assert.equal(legacy.refreshToken, "r-legacy")
  assert.equal(legacy.expiresAt, 5_000_000)
  assert.equal(canRefresh(legacy), true)
  assert.equal(canRefresh(accountOf({ type: "api", key: "k", metadata: { baseUrl: "http://x", platform: "new-api", refreshToken: "r" } })), false)
})

test("applyRefreshedAuth keeps metadata and mirrors the rotated credentials", () => {
  const base = oauthAuth("http://127.0.0.1:9")
  const updated = applyRefreshedAuth(base, {
    access: "new-access",
    refresh: "r1",
    expires: 1_800_000_000_000,
  })
  assert.equal(updated.type, "oauth")
  assert.equal(updated.key, undefined)
  assert.equal(updated.access, "new-access")
  assert.equal(updated.refresh, "r1")
  assert.equal(updated.expires, 1_800_000_000_000)
  assert.equal(updated.metadata.token, "new-access")
  assert.equal(updated.metadata.refreshToken, "r1")
  assert.equal(updated.metadata.expiresAt, 1_800_000_000_000)
  assert.equal(updated.metadata.platform, "sub2api")
  assert.equal(updated.metadata.email, "dev · mock")
})

test("sub2RefreshCredentials POSTs refresh_token and uses the rotated pair and expires_in", async () => {
  await withSub2Mock({}, async ({ base, state }) => {
    const first = await sub2RefreshCredentials({ baseUrl: base, refreshToken: "r0" })
    assert.equal(first.ok, true)
    assert.equal(first.access, "new-access")
    assert.equal(first.refresh, "r1")
    assert.equal(first.expiresIn, 3600)
    assert.ok(first.expires > Date.now() + 3500_000 && first.expires <= Date.now() + 3600_000)
    assert.deepEqual(state.refreshBody, { refresh_token: "r0" })
    assert.equal(state.refreshCalls, 1)
  })

  // A fork that does not rotate: keep the old refresh token.
  await withSub2Mock({ rotate: false, nextRefresh: "ignored" }, async ({ base }) => {
    const result = await sub2RefreshCredentials({ baseUrl: base, refreshToken: "r0" })
    assert.equal(result.ok, true)
    assert.equal(result.refresh, "r0")
  })

  // Opaque access token and no expires_in: fall back to the JWT hint (0 here).
  await withSub2Mock({ expiresIn: 0, nextAccess: "opaque-access" }, async ({ base }) => {
    const result = await sub2RefreshCredentials({ baseUrl: base, refreshToken: "r0" })
    assert.equal(result.ok, true)
    assert.equal(result.expires, 0)
  })
})

test("sub2RefreshCredentials classifies invalid, temporary and malformed responses", async () => {
  await withSub2Mock({ mode: "invalid" }, async ({ base }) => {
    const result = await sub2RefreshCredentials({ baseUrl: base, refreshToken: "r0" })
    assert.equal(result.ok, false)
    assert.equal(result.permanent, true)
    assert.equal(result.reason, "REFRESH_TOKEN_INVALID")
    assert.equal(result.status, 401)
  })
  await withSub2Mock({ mode: "transient" }, async ({ base }) => {
    const result = await sub2RefreshCredentials({ baseUrl: base, refreshToken: "r0" })
    assert.equal(result.ok, false)
    assert.equal(result.permanent, false)
    assert.equal(result.status, 503)
  })
  await withSub2Mock({ mode: "html" }, async ({ base }) => {
    const result = await sub2RefreshCredentials({ baseUrl: base, refreshToken: "r0" })
    assert.equal(result.ok, false)
    assert.equal(result.permanent, false)
    assert.match(result.message, /Cloudflare/)
  })
  for (const mode of ["challenge", "forbidden"]) {
    await withSub2Mock({ mode }, async ({ base }) => {
      const result = await sub2RefreshCredentials({ baseUrl: base, refreshToken: "r0" })
      assert.equal(result.ok, false)
      assert.equal(result.permanent, false, `${mode} must keep the credential`)
      assert.equal(result.status, 403)
    })
  }
  await withSub2Mock({ mode: "no-access" }, async ({ base }) => {
    const result = await sub2RefreshCredentials({ baseUrl: base, refreshToken: "r0" })
    assert.equal(result.ok, false)
    assert.equal(result.permanent, false)
    assert.match(result.message, /access_token/)
  })
  const missing = await sub2RefreshCredentials({ baseUrl: "http://127.0.0.1:9", refreshToken: "" })
  assert.equal(missing.ok, false)
  assert.equal(missing.permanent, false)
})

/* ---------------------------------------------------------- sign-in + reuse shape */

test("authorize stores an OAuth-shaped sub2api account when refreshToken is provided", async () => {
  const access = jwt(900)
  await withSub2Mock({ validAccess: access }, async ({ base, state }) => {
    const hooks = await createPlugin({ client: {} }, {})
    const method = hooks.auth.methods[0]
    const result = await method.authorize({
      url: base,
      platform: "auto",
      token: access,
      refreshToken: "r-signin",
      label: "主账号",
    })
    assert.equal(result.type, "success")
    assert.equal(result.access, access)
    assert.equal(result.refresh, "r-signin")
    assert.equal(result.expires, tokenExpiresAt(access))
    assert.equal(result.key, undefined)
    assert.equal(result.metadata.platform, "sub2api")
    assert.equal(result.metadata.token, access)
    assert.equal(result.metadata.refreshToken, "r-signin")
    assert.equal(result.metadata.expiresAt, result.expires)
    assert.equal(state.meCalls, 1)

    // Without a refresh token the record stays in the old API shape.
    const plain = await method.authorize({
      url: base,
      platform: "sub2api",
      token: access,
    })
    assert.equal(plain.type, "success")
    assert.equal(plain.key, access)
    assert.equal(plain.refresh, undefined)
    assert.equal(plain.metadata.refreshToken, undefined)
  })
})

test("saved accounts read OAuth-shaped credentials and offer refreshToken for reuse", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-refresh-"))
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = dir
  try {
    await fs.mkdir(path.join(dir, "magpie"), { recursive: true })
    await fs.writeFile(
      path.join(dir, "magpie", "plugin-auth.json"),
      JSON.stringify({
        "api-checkin": {
          type: "oauth",
          access: jwt(600),
          refresh: "r-saved",
          expires: Date.now() + 600_000,
          metadata: {
            baseUrl: "http://127.0.0.1:9",
            platform: "sub2api",
            email: "dev · mock",
            token: "stale",
            refreshToken: "stale-refresh",
          },
        },
      }),
    )
    const [saved] = await savedApiCheckinAccounts()
    assert.equal(saved.token.slice(0, 2), "ey")
    assert.equal(saved.refreshToken, "r-saved")
    assert.equal(saved.platform, "sub2api")
    const flat = inputsFromSaved(saved)
    assert.equal(flat.token, saved.token)
    assert.equal(flat.refreshToken, "r-saved")

    const hooks = await createPlugin({ client: {} }, {})
    const method = hooks.auth.methods[0]
    let prompt = await method.ask({})
    assert.equal(prompt.key, "_reuse_action")
    prompt = await method.ask({ _reuse_action: "reuse" })
    assert.equal(prompt.key, "_reuse_account")
    prompt = await method.ask({ _reuse_action: "reuse", _reuse_account: "api-checkin" })
    assert.equal(prompt.key, "_reuse_mode")
    // Request mode walks the remaining questions without asking for saved secrets.
    const answers = {
      _reuse_action: "reuse",
      _reuse_account: "api-checkin",
      _reuse_mode: "request",
      url: saved.url || saved.baseUrl,
      platform: "sub2api",
      label: "",
      userId: "",
      apiKey: "",
    }
    // All required answers are present; request mode does not ask for either secret.
    assert.equal(await method.ask(answers), null)
    // Asking without the saved secrets prompts only for the normal fields, never token/refreshToken.
    const missingUrl = { ...answers }
    delete missingUrl.url
    const firstMissing = await method.ask(missingUrl)
    assert.equal(firstMissing.key, "url")
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    await fs.rm(dir, { recursive: true, force: true })
  }
})

/* ---------------------------------------------------------------- usage renewal */

test("usage refreshes on an auth failure, persists the rotated pair and retries once", async () => {
  await withSub2Mock({}, async ({ base, state }) => {
    const host = makeClient()
    const hooks = await createPlugin({ client: host.client }, {})
    const old = legacyAuth(base)
    const result = await hooks.auth.usage(async () => old)
    assert.equal(result.error, "")
    assert.equal(result.balance, "$12.50")
    assert.equal(result.signIn, undefined)
    assert.equal(state.meCalls, 2)
    assert.equal(state.meAuths[0], "old-access")
    assert.equal(state.meAuths[1], "new-access")
    assert.equal(state.refreshCalls, 1)
    assert.deepEqual(state.refreshBody, { refresh_token: "r0" })

    assert.equal(host.calls.set.length, 1)
    const saved = host.store.auth
    assert.equal(saved.type, "oauth")
    assert.equal(saved.key, undefined)
    assert.equal(saved.access, "new-access")
    assert.equal(saved.refresh, "r1")
    assert.equal(saved.expires, saved.metadata.expiresAt)
    assert.ok(saved.expires > Date.now() + 3500_000)
    assert.equal(saved.metadata.token, "new-access")
    assert.equal(saved.metadata.refreshToken, "r1")

    // The next usage reads the new access token and does not refresh again.
    const again = await hooks.auth.usage(async () => host.store.auth)
    assert.equal(again.balance, "$12.50")
    assert.equal(state.refreshCalls, 1)
  })
})

test("usage signs in again when the refresh token is invalid, but keeps it on transient failure", async () => {
  await withSub2Mock({ mode: "invalid" }, async ({ base, state }) => {
    const host = makeClient()
    const hooks = await createPlugin({ client: host.client }, {})
    const result = await hooks.auth.usage(async () => oauthAuth(base))
    assert.equal(result.signIn, "expired")
    assert.match(result.error, /Refresh Token/)
    assert.match(result.error, /重新登录/)
    assert.equal(state.meCalls, 1)
    assert.equal(state.refreshCalls, 1)
    assert.equal(host.calls.set.length, 0)
  })

  await withSub2Mock({ mode: "transient" }, async ({ base, state }) => {
    const host = makeClient()
    const hooks = await createPlugin({ client: host.client }, {})
    const result = await hooks.auth.usage(async () => oauthAuth(base))
    assert.equal(result.signIn, undefined)
    assert.match(result.error, /刷新访问令牌失败/)
    assert.equal(state.meCalls, 1)
    assert.equal(state.refreshCalls, 1)
    assert.equal(host.calls.set.length, 0)
  })
})

test("usage retries the original read only once when the renewed access token is also refused", async () => {
  await withSub2Mock({ mode: "rejected-after-refresh" }, async ({ base, state }) => {
    // The refresh endpoint accepts r0 but returns a token the site rejects.
    state.validAccess = "never-accepted"
    const host = makeClient()
    const hooks = await createPlugin({ client: host.client }, {})
    const result = await hooks.auth.usage(async () => legacyAuth(base))
    assert.equal(result.signIn, "expired")
    assert.equal(state.meCalls, 2)
    assert.equal(state.refreshCalls, 1)
  })
})

/* ------------------------------------------------------------- check-in renewal */

test("checkin refreshes on an auth failure, retries once and reports the reward", async () => {
  await withSub2Mock({}, async ({ base, state }) => {
    const host = makeClient()
    const hooks = await createPlugin({ client: host.client }, {})
    const result = await hooks.auth.checkin(async () => oauthAuth(base))
    assert.equal(result.outcome, "claimed")
    assert.equal(result.credit, 0.2)
    assert.equal(result.message, "ok")
    assert.equal(result.signIn, undefined)
    assert.equal(state.statusCalls, 2)
    assert.deepEqual(state.statusAuths, ["old-access", "new-access"])
    assert.equal(state.checkinCalls, 1)
    assert.equal(state.checkinAuths[0], "new-access")
    assert.equal(state.refreshCalls, 1)
    assert.equal(host.calls.set.length, 1)
    assert.equal(host.store.auth.refresh, "r1")
  })
})

test("checkin reports a failed outcome on invalid or temporary refresh failure", async () => {
  for (const mode of ["invalid", "transient"]) {
    await withSub2Mock({ mode }, async ({ base, state }) => {
      const host = makeClient()
      const hooks = await createPlugin({ client: host.client }, {})
      const result = await hooks.auth.checkin(async () => oauthAuth(base))
      assert.equal(result.outcome, "failed")
      assert.equal(result.credit, 0)
      if (mode === "invalid") {
        assert.equal(result.signIn, "expired")
        assert.match(result.message, /重新登录/)
      } else {
        assert.equal(result.signIn, undefined)
        assert.match(result.message, /刷新访问令牌失败/)
      }
      assert.equal(state.statusCalls, 1)
      assert.equal(state.checkinCalls, 0)
      assert.equal(state.refreshCalls, 1)
      assert.equal(host.calls.set.length, 0)
    })
  }
})

/* ---------------------------------------------------------- host renewal hook */

test("auth.refresh returns the merged OAuth fields and metadata for the host to save", async () => {
  await withSub2Mock({}, async ({ base, state }) => {
    const host = makeClient()
    const hooks = await createPlugin({ client: host.client }, {})
    const old = oauthAuth(base)
    const fields = await hooks.auth.refresh(old)
    assert.equal(fields.access, "new-access")
    assert.equal(fields.refresh, "r1")
    assert.ok(fields.expires > Date.now() + 3500_000)
    assert.equal(fields.metadata.token, "new-access")
    assert.equal(fields.metadata.refreshToken, "r1")
    assert.equal(fields.metadata.expiresAt, fields.expires)
    assert.equal(fields.metadata.platform, "sub2api")
    assert.equal(state.refreshCalls, 1)
    // The host saves the hook result itself ({...was, ...fields, type:"oauth"})
    // and emits the renewed event; the plugin must not save first.
    assert.equal(host.calls.set.length, 0)
    const hostSaved = { ...old, ...fields, type: "oauth" }
    assert.equal(hostSaved.access, "new-access")
    assert.equal(hostSaved.refresh, "r1")
    assert.equal(hostSaved.metadata.token, "new-access")
    assert.equal(hostSaved.metadata.refreshToken, "r1")
    assert.equal(hostSaved.metadata.expiresAt, fields.expires)
  })
})

test("auth.refresh marks only a refused refresh token as expired", async () => {
  await withSub2Mock({ mode: "invalid" }, async ({ base }) => {
    const host = makeClient()
    const hooks = await createPlugin({ client: host.client }, {})
    await assert.rejects(
      () => hooks.auth.refresh(oauthAuth(base)),
      (error) => error.signIn === "expired" && /重新登录/.test(error.message),
    )
    assert.equal(host.calls.set.length, 0)
  })
  await withSub2Mock({ mode: "transient" }, async ({ base }) => {
    const host = makeClient()
    const hooks = await createPlugin({ client: host.client }, {})
    await assert.rejects(
      () => hooks.auth.refresh(oauthAuth(base)),
      (error) => error.signIn === undefined && /刷新访问令牌失败/.test(error.message),
    )
  })
})

/* ------------------------------------------------------- concurrency + host lock */

test("concurrent usage and checkin in one plugin spend a rotating refresh token once", async () => {
  await withSub2Mock({ refreshDelay: 60 }, async ({ base, state }) => {
    const host = makeClient()
    const hooks = await createPlugin({ client: host.client }, {})
    host.store.auth = oauthAuth(base)
    const [usage, checkin] = await Promise.all([
      hooks.auth.usage(async () => host.store.auth),
      hooks.auth.checkin(async () => host.store.auth),
    ])
    assert.equal(usage.error, "")
    assert.equal(usage.balance, "$12.50")
    assert.equal(checkin.outcome, "claimed")
    assert.equal(state.refreshCalls, 1)
    assert.equal(host.calls.set.length, 1)
    assert.equal(state.meCalls, 2)
    assert.deepEqual(state.statusAuths, ["old-access", "new-access"])
  })
})

test("a host auth.lock makes a second plugin instance adopt the token rotated by the first", async () => {
  await withSub2Mock({ refreshDelay: 60 }, async ({ base, state }) => {
    const store = { auth: oauthAuth(base) }
    let chain = Promise.resolve()
    const calls = { set: 0, lock: 0 }
    const makeHostClient = () => ({
      auth: {
        async set(opts) {
          calls.set += 1
          store.auth = opts.body
          return { data: true }
        },
        lock(_opts, fn) {
          const run = chain.then(async () => {
            calls.lock += 1
            return fn(structuredClone(store.auth))
          })
          chain = run.catch(() => {})
          return run
        },
      },
    })
    const first = await createPlugin({ client: makeHostClient() }, {})
    const second = await createPlugin({ client: makeHostClient() }, {})
    const [usage, checkin] = await Promise.all([
      first.auth.usage(async () => store.auth),
      second.auth.checkin(async () => structuredClone(store.auth)),
    ])
    assert.equal(usage.error, "")
    assert.equal(usage.balance, "$12.50")
    assert.equal(checkin.outcome, "claimed")
    assert.equal(state.refreshCalls, 1)
    assert.equal(calls.set, 1)
    assert.equal(calls.lock, 2)
    assert.equal(store.auth.refresh, "r1")
  })
})

test("an old host stub lock that never calls back falls back to a direct refresh", async () => {
  await withSub2Mock({}, async ({ base, state }) => {
    const host = makeClient()
    host.client.auth.lock = async () => undefined // old stub: no callback
    const hooks = await createPlugin({ client: host.client }, {})
    const result = await hooks.auth.usage(async () => oauthAuth(base))
    assert.equal(result.balance, "$12.50")
    assert.equal(state.refreshCalls, 1)
    assert.equal(host.calls.set.length, 1)
  })
})

test("a failed in-band save keeps the new pair and retries saving without spending the old refresh token", async () => {
  await withSub2Mock({}, async ({ base, state }) => {
    const host = makeClient()
    let failSave = true
    const realSet = host.client.auth.set
    host.client.auth.set = async (opts) => {
      if (failSave) throw new Error("plugin-auth.json is busy")
      return realSet(opts)
    }
    const hooks = await createPlugin({ client: host.client }, {})
    const old = oauthAuth(base)
    const first = await hooks.auth.usage(async () => old)
    assert.equal(first.signIn, undefined)
    assert.match(first.error, /保存到 Magpie 失败/)
    assert.equal(state.refreshCalls, 1)
    assert.equal(host.store.auth, null)

    failSave = false
    const second = await hooks.auth.usage(async () => old)
    assert.equal(second.error, "")
    assert.equal(second.balance, "$12.50")
    // No second POST to /auth/refresh: the rotated pair from the first call was kept in memory.
    assert.equal(state.refreshCalls, 1)
    assert.equal(host.store.auth.refresh, "r1")
    assert.equal(host.store.auth.metadata.refreshToken, "r1")
    assert.equal(state.meAuths.at(-1), "new-access")
  })
})

test("an in-band renewal is not reported as successful when the host cannot save credentials", async () => {
  await withSub2Mock({}, async ({ base, state }) => {
    const hooks = await createPlugin({ client: {} }, {})
    const result = await hooks.auth.usage(async () => oauthAuth(base))
    assert.equal(result.signIn, undefined)
    assert.match(result.error, /不支持写入登录凭据/)
    assert.equal(state.refreshCalls, 1)
  })
})

test("a busy or failing host lock does not refresh outside the lock", async () => {
  await withSub2Mock({}, async ({ base, state }) => {
    const host = makeClient()
    host.client.auth.lock = async () => {
      throw new Error("renewal already in progress")
    }
    const hooks = await createPlugin({ client: host.client }, {})
    const result = await hooks.auth.usage(async () => oauthAuth(base))
    assert.equal(result.signIn, undefined)
    assert.match(result.error, /同步锁/)
    assert.equal(state.refreshCalls, 0)
    assert.equal(host.calls.set.length, 0)
  })
})
