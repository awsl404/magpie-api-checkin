// 编辑一个已保存的 api-checkin 账号：查看当前值、逐项修改、确认后写回。
//
// 用法（在插件目录下）：
//   node tools/edit-account.mjs                        列出所有 api-checkin 账号
//   node tools/edit-account.mjs "user@example.com"     编辑匹配的账号（交互）
//   node tools/edit-account.mjs "..."                只按名字改备注与凭据
//   node tools/edit-account.mjs --dir <配置目录> ...   指定 magpie 配置目录
//
// 密码和令牌只显示「已设置 / 未设置」，永远不打印内容或长度。

import { homedir } from "node:os"
import path from "node:path"
import process from "node:process"

import {
  accountAfter,
  accountKeys,
  applyEdit,
  commitEdit,
  formatSummary,
  readStore,
  summaryOf,
} from "../lib/edit-account.mjs"
// (no token import: a login-style account is keyed by its login name)

function argValue(argv, flag) {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] ? argv[i + 1].trim() : ""
}

/**
 * Which directory Magpie keeps plugin-auth.json in.
 *
 * %USERPROFILE% is what Magpie itself uses on Windows, and it stays right even
 * when HOME was pointed somewhere else for this shell; homedir() is the fallback
 * for every other platform. --dir overrides both.
 */
async function configDir(argv) {
  const forced = argValue(argv, "--dir")
  if (forced) return forced
  const candidates = [process.env.USERPROFILE, homedir()]
    .filter(Boolean)
    .map((home) => path.join(home, ".config", "magpie"))
  for (const dir of [...new Set(candidates)]) {
    try {
      await readStore(path.join(dir, "plugin-auth.json"))
      return dir
    } catch {
      // Try the next one; the last candidate is reported if none works.
    }
  }
  return candidates[candidates.length - 1]
}

let ttyPartial = ""
const ttyLines = []
let ttyNotify = null
let ttyStarted = false
let ttyMask = true

function ttyStart() {
  const { stdin } = process
  stdin.setRawMode(true)
  stdin.setEncoding("utf8")
  stdin.resume()
  stdin.on("data", (chunk) => {
    for (const char of chunk) {
      if (char === "\u0003") {
        process.stdout.write("\n")
        process.exit(130)
      }
      if (char === "\r" || char === "\n") {
        ttyLines.push(ttyPartial)
        ttyPartial = ""
        process.stdout.write("\n")
        const notify = ttyNotify
        ttyNotify = null
        if (notify) notify()
        continue
      }
      if (char === "\u007f" || char === "\b") {
        if (ttyPartial) {
          ttyPartial = ttyPartial.slice(0, -1)
          process.stdout.write("\b \b")
        }
        continue
      }
      ttyPartial += char
      process.stdout.write(ttyMask ? "*" : char)
    }
  })
}

function ttyLine(prompt, mask) {
  ttyMask = mask
  process.stdout.write(prompt)
  return new Promise((resolve) => {
    if (ttyLines.length) {
      resolve(ttyLines.shift())
      return
    }
    ttyNotify = () => resolve(ttyLines.shift())
  })
}

let piped = ""

/** 读一行：终端里按 secret 决定回显，管道里按行读（剩下的行留给下一项）。 */
async function askLine(prompt, { secret = false } = {}) {
  const { stdin } = process
  if (!stdin.isTTY) {
    if (!piped) {
      const chunks = []
      for await (const chunk of stdin) chunks.push(chunk)
      piped = Buffer.concat(chunks).toString("utf8")
    }
    process.stdout.write(prompt)
    const [line, ...rest] = piped.split(/\r?\n/)
    piped = rest.join("\n")
    return line.trim()
  }
  if (!ttyStarted) {
    ttyStart()
    ttyStarted = true
  }
  return ttyLine(prompt, secret)
}

function shown(value) {
  return value === undefined || value === null || value === "" ? "未设置" : String(value)
}

/** 直接回车返回 null，表示这一项保持不变。 */
async function askText(label, current, { secret = false } = {}) {
  const hint = secret ? (current ? "••••••••（已设置）" : "未设置") : shown(current)
  const answer = await askLine(`  ${label} [${hint}]（回车保持原值）：`, { secret })
  return answer === "" ? null : answer
}

async function askUserId(current) {
  const answer = await askText("用户 ID", current)
  if (answer === null) return null
  const n = Number(answer)
  if (!Number.isFinite(n) || n <= 0) {
    console.log("  用户 ID 需要正整数，保持原值。")
    return null
  }
  return Math.trunc(n)
}

async function main() {
  const argv = process.argv.slice(2)
  const dir = await configDir(argv)
  const file = path.join(dir, "plugin-auth.json")

  let store
  try {
    store = await readStore(file)
  } catch (error) {
    console.error(`读不到 ${file}：${error.message}`)
    process.exit(1)
  }

  const keys = accountKeys(store)
  if (!keys.length) {
    console.error(`${file} 里没有 api-checkin 的账号。`)
    process.exit(1)
  }

  const positional = argv.filter((a) => !a.startsWith("--") && a !== dir)
  if (!positional.length) {
    console.log(`配置文件：${file}\n`)
    for (const key of keys) console.log(formatSummary(summaryOf(key, store[key])))
    console.log('\n用法：node tools/edit-account.mjs "<账号标识 / 标签 / 用户名 / 邮箱>"')
    return
  }

  const wanted = positional.join(" ").toLowerCase()
  const targets = keys.filter((key) => {
    const md = store[key].metadata || {}
    return [key, md.label, md.username, md.email, md.loginUsername]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(wanted))
  })
  if (!targets.length) {
    console.error(`没有匹配「${positional.join(" ")}」的账号。先不带参数跑一次看列表。`)
    process.exit(1)
  }

  for (const key of targets) {
    const entry = store[key]
    const md = entry.metadata || {}

    console.log(`\n=== ${key}  (${md.label || md.username || ""}) ===`)
    console.log(`  站点：${md.baseUrl || "未设置"}`)
    console.log(`  站点类型：${md.platform || "auto"}`)
    console.log(`  登录式签到：${md.checkinMode === "login" ? "是" : "否"}`)
    console.log("  直接回车 = 保持原值。")

    const changes = {}
    const label = await askText("账号标识", md.label)
    if (label !== null) changes.label = label
    const userId = await askUserId(md.userId)
    if (userId !== null) changes.userId = userId
    const apiKey = await askText("API Key", md.apiKey, { secret: true })
    if (apiKey !== null) changes.apiKey = apiKey
    const loginUsername = await askText("登录名", md.loginUsername)
    if (loginUsername !== null) changes.loginUsername = loginUsername
    const loginPassword = await askText("登录密码", md.loginPassword, { secret: true })
    if (loginPassword !== null) changes.loginPassword = loginPassword

    if (!Object.keys(changes).length) {
      console.log("  没有输入任何改动。")
      continue
    }

    const result = applyEdit(store, key, changes, new Date().toISOString())
    if (!result.ok) {
      console.log(`  不能保存：${result.errors.join("；")}`)
      continue
    }

    console.log(`  已修改：${result.changed.length} 项（${result.changed.join("、")}）`)
    const answer = await askLine("  是否保存？[y/N]：")
    if (!/^y(es)?$/i.test(answer)) {
      console.log("  已取消，未写入任何内容。")
      continue
    }

    const committed = await commitEdit({ file, store: result.store, confirmed: true })
    store = committed.store
    const account = accountAfter(store, key)
    console.log(`  已保存：${key}`)
    console.log(`  密码：${account.loginCheckin?.password ? "已设置" : "未设置"}（登录后用它取余额）`)
  }

  console.log("\n如果 Magpie 正开着，重启一次让它重新读取账号配置。")
}

main()
  .then(() => {
    if (ttyStarted) {
      process.stdin.setRawMode(false)
      process.stdin.pause()
    }
    process.exit(0)
  })
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })




