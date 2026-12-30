# 更新记录

## 0.6.0 — 2026-12-30

### 新增

- **Sub2API refresh_token 保存与自动续期**：为 sub2api / sub2api Pro 账号增加可选的 Refresh Token 登录项；填写后保存为 Magpie 的 OAuth 形状（`access` / `refresh` / `expires`，并镜像到 `metadata.token` / `metadata.refreshToken` / `metadata.expiresAt`）。旧账号和未填写 Refresh Token 的账号保持原有行为。
- **两种续期触发**：访问令牌临近过期时由 Magpie 宿主在查询前调用 `auth.refresh` 自动保活续期；余额查询 / 签到遇到令牌过期（401/403）时在本次调用内刷新访问令牌并重试一次。
- **轮换与并发**：刷新成功后写回新的 access token、refresh token 和过期时间；同一插件实例内合并并发刷新，宿主提供 `client.auth.lock` 时跨实例串行并复用已经轮换的新凭据，不会重复消耗一次性 refresh token。
- **失败处理**：refresh token 失效、被撤销或被重复使用时提示重新登录，并让 Magpie 将该账号标记为需要重新登录；网络错误、5xx、408、超时或 Cloudflare 网页挑战等临时失败保留凭据稍后重试，不让账号退出；已刷新但保存失败时保留内存中的新凭据，下次先重试保存。
- 测试数量从 90 增加到 **109**，全部通过。

### 验证

- 真实 Magpie **0.1.7899** + 本地 mock Sub2API 站点（隔离配置目录，不访问真实站点）：
  - 余额查询第一次收到 401 后，`/api/v1/auth/refresh` 只调用一次（携带旧 refresh token），随后用新 access token 重试 `/api/v1/auth/me` 成功；`plugin-auth.json` 中 OAuth 形状与 metadata 镜像均更新为轮换后的新凭据。
  - 预置 `expires` 在 5 分钟内时，Magpie 在执行余额查询前先完成刷新，再只用新 access token 请求 `/api/v1/auth/me`，没有用旧 access token 发请求。
  - 预置已被站点拒绝的 refresh token 时，只请求一次刷新、不重试原请求，提示「Refresh Token 已失效或已被撤销，请重新登录」，已保存的旧凭据不被改写，`magpie providers` 显示账号已退出登录。

## 0.5.0 — 2026-12-30

### 修复 / 改进

- **多账号模型带来源标识**：填了 `sk-` API Key 的账号列出的模型，展示名改为「模型 ID · 账号名」（例如 `gpt-4o · alice · api.example.com`），一眼看出模型来自哪个账号/站点。
- **同站点同模型不再互相覆盖**：模型 ID 增加账号专属命名空间（站点域名 + 账号身份短哈希，不含令牌或 API Key）；多个账号返回同名模型时分别列出，请求会发到对应账号，并把上游真实的裸模型名传给站点。
- **兼容旧的裸模型 ID**：无命名空间 ID 通过 Magpie 的 `former` 别名保留，升级前保存的模型仍可请求；模型选择器只展示带来源的新 ID。账号身份字段（用户 ID、用户名、备注、账号显示名等）变化后会生成新的命名空间。
- 测试数量从 89 增加到 **90**，全部通过。

### 验证

- 真实 Magpie **0.1.7899** + 本地 mock 站点（隔离配置目录，两个账号均有同名模型 `gpt-shared`）：`magpie provider api-checkin` 列出 4 个模型，两账号的 `gpt-shared` 展示名分别带 `alice` / `bob` 与各自命名空间；`magpie provider test` 请求第二个账号的模型时使用第二个账号的 API Key，上游收到的模型名是真实裸 ID `gpt-shared`；旧的无命名空间 ID（`gpt-shared`、`bob-only`、`alice-only`）仍分别路由到原账号/模型。

## 0.4.0 — 2026-11-24

### 修复 / 改进

- **新增账号默认走新站点**：登录第一步改为「添加新账号（默认）」/「重新登录已有账号」。新增时不显示已有站点；只有选择「重新登录已有账号」才会列出 `plugin-auth.json` 中保存的站点。
- **重新登录新增「逐项确认/修改全部（预填上次值）」**：URL、令牌、API Key、Header、Body、备注、用户 ID 等全部逐项显示；保存的值作为 placeholder 展示，留空或选「保持上次」即沿用。
- **令牌 + 用户 ID 校验**：内置或自动识别为 new-api/sub2api 时，会核对填写的用户 ID 与令牌实际用户；不一致时拒绝并提示「令牌属于 #x，你填写的是 #y」。
- **同一站点多个用户**：同一个站点地址可以分别用各自的令牌和用户 ID 添加多个账号；账号名按用户名/用户 ID/备注区分。
- 说明：Magpie 当前版本不会把「点击的是新增还是重新登录」传给插件，因此第一步必须先问一次；默认是新增账号。
- 测试数量从 85 增加到 **89**，全部通过。

### 验证

- 真实 Magpie **0.1.4685**（隔离配置目录 + 本地 mock 站点）：
  - 第一步显示「要新增账号，还是重新登录已有账号？」，默认项是「添加新账号」。
  - 选择新增后直接进入站点地址，不显示已有站点。
  - 选择「重新登录已有账号」→ 选账号 →「逐项确认/修改全部」：URL、站点类型「保持上次」、令牌（••••oken）、备注（tester）、用户 ID（7）、API Key（••••-old）逐项出现；全部留空后登录成功，请求使用旧令牌和旧 API Key。

## 0.3.0 — 2026-11-24

### 新增

- **重新登录自动沿用上次配置**：账号失效后重新登录时，插件会读取 Magpie 的 `plugin-auth.json` 中本插件（`api-checkin` / `api-checkin#...`）已有账号，先问要沿用哪个账号，再问沿用方式。
  - **只更新访问令牌（推荐）**：URL、站点类型、Header、Body、备注、用户 ID、API Key 全部保留，只重新输入令牌；令牌留空则继续使用上次的令牌。
  - **沿用上次令牌，重新填写请求配置**：URL、站点类型、Header、Body 等可以改，令牌保留；留空的项继续使用上次的值。
  - **完全沿用上次配置（包括令牌）**：不再询问其他问题，直接用上次的配置重新登录。
  - **重新填写全部**：回到原来的逐项提问流程，用于新增账号或彻底改配置。
- 沿用后仍使用原账号名（备注/用户名 · 域名），因此会**覆盖原账号**，不会新增重复账号。
- 重新登录成功时同时更新 `key` 与 `metadata.token`，两处令牌保持一致。
- 新增 `lib/saved.mjs`：只读取本插件自己的账号条目，不复制令牌到新文件，不向任何第三方发送。
- 新增 `test/reuse.test.mjs`：覆盖账号读取、选择流程、只更新令牌、只改请求但保留令牌、完全沿用、无令牌自定义账号、账号消失等场景。
- 请求模式（保留令牌，修改 URL/平台/Header/Body）逐项留空即沿用上次值；平台和请求方法提供「保持上次」按钮。

### 修复

- URL / 自定义接口地址的输入校验允许留空，这样重新登录时留空会沿用上次值；必填校验改到合并旧配置后的 `authorize` 阶段执行。

### 文档

- README 新增「账号失效 / 重新登录」章节。
- 新增本 `CHANGELOG.md`，记录各版本更新列表。
- 测试数量从 75 增加到 **85**，全部通过。

### 验证

- 真实 Magpie **0.1.4685**（隔离配置目录 + 本地 mock 站点）：
  - `magpie plugin login api-checkin` 首先显示「检测到之前登录过的 API 签到账号，要沿用上次配置吗？」
  - 选择「只更新访问令牌」并输入新令牌 → 登录成功，请求使用 `Bearer new-token`，`key` 与 `metadata.token` 都是新令牌，仍然只有一个账号。
  - 选择「完全沿用上次配置（包括令牌）」→ 不再询问令牌，直接使用旧令牌登录成功。
  - 选择「沿用上次令牌，重新填写请求配置」，URL 留空、平台选「保持上次」、其余留空 → 登录成功，请求仍使用旧令牌。

## 0.2.0 — 2026-10-26

### 新增

- **自定义接口签到**：站点类型新增「自定义接口」，可配置请求方法、URL、Header、Body、成功/已签到关键词、奖励字段/除数、连续天数字段、余额地址/字段/除数。
- URL、Header 值、Body 支持占位符：`{token}`、`{bearer}`、`{cookie}`、`{userId}`、`{username}`、`{apiKey}`、`{baseUrl}`、`{host}`、`{label}`、`{date}`、`{month}`、`{timestamp}`、`{iso}`。
- 自定义响应判断：已签到标记、验证码、签到关闭、权限、令牌失效、限流、404/405、5xx、Cloudflare HTML、常见 JSON `success`/`ok`/`code`/`ret`/`status`/`error` 信封。
- 自定义余额读取；也可在自定义签到之外沿用自动识别出的 new-api/sub2api 余额。
- 无令牌自定义账号支持：令牌留空，把认证写进自定义 Header。
- 内置 new-api/sub2api 签到结果增加连续天数（`streak`）。

### 改进

- 抽出 `lib/messages.mjs`、`lib/results.mjs`、`lib/values.mjs`、`lib/config.mjs`、`lib/custom.mjs`。
- new-api 的「今日已签到」判断优先于 `success: true`，避免魔改站点误报为本次领取。
- 文档补充自动签到开关、结果展示、自定义接口示例和故障排查。
- 测试数量从 41 增加到 75。

### 验证

- 真实 Magpie **0.1.1560** + 本地 mock 自定义站点：
  - `magpie accounts checkin` → `checked in today +0.2 · a 4-day streak`
  - 同日再次执行 → `already`，不再发请求
  - `magpie quota` → 自定义余额按字段/除数显示
  - 打开插件自动签到后，网关约 105 秒自动签到成功

## 0.1.0 — 2026-10-25

### 新增

- new-api / one-api / sub2api / sub2api Pro 的每日签到适配。
- 余额读取：new-api 按 `quota_per_unit` 换算美元，sub2api 直接 USD。
- 通过 Magpie 的 `auth.checkin` 钩子自动签到，结果在用量页和 `magpie accounts checkin` 中显示。
- 可选 `sk-` API Key：把站点当作普通模型供应商使用。
- 41 个单元测试和本地 HTTP mock 测试。
