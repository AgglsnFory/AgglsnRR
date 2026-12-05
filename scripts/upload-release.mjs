/**
 * 把「一个目录里的双平台发行文件」上传到 Gitee Release（V-38 的流程化补丁）。
 *
 * 用法：
 *   npm run release:upload -- --dir /path/to/待上传Gitee          # 真正上传
 *   npm run release:upload -- --dir /path/to/待上传Gitee --dry-run # 只检查，不写线上
 *
 * 令牌（二选一，优先级从高到低）：
 *   1. 环境变量 GITEE_TOKEN
 *   2. ~/.gitee-token 文件（一行纯文本）
 * 令牌只用于 API 请求，脚本从不打印它，也不要提交进仓库。
 *
 * ⚠️ 上传前会做两道校验，专门防 0.1.2 那次的事故：
 *   - 用应用内置公钥验每个平台的签名与对应安装包匹配；
 *   - 检查签名 trusted comment 里的 version 与 latest.json 的 version 一致
 *     （旧版本签名最典型的症状就是这里写着上一个版本号）。
 * 任何一道不过就整批中止，不碰线上文件。
 */

import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OWNER = 'youngfuyi'
const REPO = 'agglsnread'
const API = `https://gitee.com/api/v5/repos/${OWNER}/${REPO}`
const DEFAULT_DIR = '/Volumes/MyFILES/WorkBuddyOthers/AgglsnRR/待上传Gitee'

const args = process.argv.slice(2)
const dirArg = args.indexOf('--dir')
const dir = dirArg >= 0 ? resolve(args[dirArg + 1]) : DEFAULT_DIR
const dryRun = args.includes('--dry-run')
if (dirArg >= 0 && (!args[dirArg + 1] || args[dirArg + 1].startsWith('--'))) {
  throw new Error('--dir 后面要跟目录路径')
}

const token = process.env.GITEE_TOKEN || readTokenFile()
if (!token && !dryRun) {
  throw new Error(
    '没有 Gitee 令牌。请设置环境变量 GITEE_TOKEN，或把令牌写进 ~/.gitee-token（单行，权限 600）。',
  )
}

function readTokenFile() {
  const path = join(homedir(), '.gitee-token')
  if (!existsSync(path)) return ''
  return readFileSync(path, 'utf8').trim()
}

// ---- 本地校验 ---------------------------------------------------------------

if (!existsSync(dir)) throw new Error(`目录不存在：${dir}`)
const allNames = readdirSync(dir, { withFileTypes: true })
  .filter((e) => e.isFile() && !e.name.startsWith('.') && !e.name.endsWith('.sig'))
  .map((e) => e.name)
  .sort()
if (!allNames.includes('latest.json')) throw new Error(`目录里缺少 latest.json：${dir}`)

const manifest = JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8'))
const version = manifest.version
if (!/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error(`latest.json 的 version 不合法：${version}`)
const tag = `v${version}`

const config = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'))
const pubkeyText = config.plugins?.updater?.pubkey
if (!pubkeyText) throw new Error('tauri.conf.json 里找不到 updater.pubkey')

/** Gitee Release 的附件名就是 URL 的最后一段 */
function baseOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '')
  } catch {
    return String(url).split('/').pop() || ''
  }
}

const referenced = new Set()
for (const [platform, entry] of Object.entries(manifest.platforms || {})) {
  const name = baseOf(entry.url)
  if (!name) throw new Error(`${platform} 的 url 没有文件名`)
  if (!allNames.includes(name)) throw new Error(`${platform} 需要 ${name}，但目录里没有`)
  referenced.add(name)
  verifySignature(name, entry.signature, version, platform)
}

// 目录里没被清单引用的文件：只允许是安装包（dmg / msi / exe），
// 且文件名要带本次版本号 —— 防止把上一版的安装包顺手传上去。
const extras = allNames.filter((n) => n !== 'latest.json' && !referenced.has(n))
for (const name of extras) {
  if (!/\.(dmg|msi|exe)$/i.test(name)) {
    throw new Error(`目录里有个不明文件：${name}（既不在清单里，也不是安装包）`)
  }
  if (!name.includes(version)) {
    throw new Error(`${name} 的文件名里没有 ${version}，可能是上一版的包`)
  }
}

const uploads = ['latest.json', ...referenced, ...extras]
console.log(`版本 ${version} · 标签 ${tag} · 待上传 ${uploads.length} 个文件：`)
for (const n of uploads) console.log(`  ${n}`)

if (dryRun) {
  console.log('\n--dry-run：到这里为止，没有碰线上。')
  process.exit(0)
}

// ---- Gitee API --------------------------------------------------------------

async function api(path, init = {}) {
  const url = `${API}${path}${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`
  const res = await fetch(url, { ...init, headers: { Accept: 'application/json', ...init.headers } })
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  if (!res.ok) {
    throw new Error(`${init.method || 'GET'} ${path} 失败（${res.status}）：${JSON.stringify(data).slice(0, 500)}`)
  }
  return data
}

async function findRelease() {
  const res = await fetch(
    `${API}/releases/tags/${encodeURIComponent(tag)}?access_token=${encodeURIComponent(token)}`,
    { headers: { Accept: 'application/json' } },
  )
  if (res.status === 404) return null
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  if (!res.ok) throw new Error(`查 Release 失败（${res.status}）：${JSON.stringify(data).slice(0, 500)}`)
  return data
}

let release = await findRelease()
if (!release) {
  release = await api('/releases', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      name: `AgglsnRR ${version}`,
      body: changelogNotes(version),
      prerelease: false,
      target_commitish: 'main',
    }),
  })
  console.log(`已创建 Release ${tag}`)
} else {
  console.log(`沿用已有 Release ${tag}（id=${release.id}）`)
}

// 同名附件必须先删后传，否则线上会同时留着旧清单 —— 0.1.2 那次就是这么糟的。
const existing = await api(`/releases/${release.id}/attach_files?per_page=100`)
for (const asset of existing || []) {
  if (!uploads.includes(asset.name)) continue
  await api(`/releases/${release.id}/attach_files/${asset.id}`, { method: 'DELETE' })
  console.log(`  删除旧附件：${asset.name}`)
}

for (const name of uploads) {
  const form = new FormData()
  const bytes = readFileSync(join(dir, name))
  form.append('access_token', token)
  form.append('file', new Blob([bytes]), name)
  const res = await fetch(`${API}/releases/${release.id}/attach_files`, {
    method: 'POST',
    body: form,
    headers: { Accept: 'application/json' },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`上传 ${name} 失败（${res.status}）：${text.slice(0, 500)}`)
  console.log(`  上传完成：${name}`)
}

// 最后拉一次线上清单核对，避免「传成功了但文件是旧的」
const confirmRes = await fetch(
  `https://gitee.com/${OWNER}/${REPO}/releases/download/${encodeURIComponent(tag)}/latest.json`,
)
if (!confirmRes.ok) throw new Error(`线上清单拉不下来（${confirmRes.status}），请到 Release 页检查`)
const online = await confirmRes.text()
if (online.trim() !== readFileSync(join(dir, 'latest.json'), 'utf8').trim()) {
  console.warn('⚠️ 线上 latest.json 与本地不完全一致（Gitee 可能重写了换行符），请到 Release 页核对。')
} else {
  console.log('线上 latest.json 与本地一致。')
}
console.log(`\n完成：${uploads.map((n) => n).join('、')}`)

// ---- 验签 -------------------------------------------------------------------

function verifySignature(fileName, signature, manifestVersion, platform) {
  const pub = decodeMinisignPublicKey(pubkeyText)
  const sig = decodeMinisignSignature(signature)
  if (!pub.keyId.equals(sig.keyId)) {
    throw new Error(`${platform} 的签名不是这把钥匙签的（key id 不匹配）`)
  }
  const data = readFileSync(join(dir, fileName))
  // Tauri 签出来的是 minisign 的 "ED" 算法：先用 Blake2b-512 预哈希，再 Ed25519 签。
  // 直接拿原文件验会失败 —— 这一条踩过一次，别删。
  const payload = sig.prehashed ? createHash('blake2b512').update(data).digest() : data
  if (!verify(null, payload, toSpki(pub.raw), sig.raw)) {
    throw new Error(`${platform} 的签名验不过：签名与 ${fileName} 不匹配`)
  }
  const comment = Object.fromEntries(
    sig.trusted
      .split('\t')
      .map((part) => part.split(':'))
      .filter((kv) => kv.length === 2)
      .map(([k, v]) => [k.trim(), v.trim()]),
  )
  if (comment.version !== manifestVersion) {
    throw new Error(
      `${platform} 的签名是 ${comment.version || '未知版本'} 的（清单是 ${manifestVersion}）—— 很可能抄了旧版清单，已中止`,
    )
  }
  if (comment.file && comment.file !== fileName) {
    throw new Error(`${platform} 的签名文件名为 ${comment.file}，与 ${fileName} 不一致`)
  }
}

function decodeMinisignPublicKey(text) {
  const rawText = Buffer.from(text.trim(), 'base64').toString('utf8')
  const line = rawText.split('\n').find((l) => l.startsWith('RW') || l.startsWith('Ed'))
  if (!line) throw new Error('内置公钥格式不对')
  const bin = Buffer.from(line.trim(), 'base64')
  if (bin.length !== 42) throw new Error(`内置公钥长度不对：${bin.length}`)
  return { keyId: bin.subarray(2, 10), raw: bin.subarray(10, 42) }
}

function decodeMinisignSignature(text) {
  const rawText = Buffer.from(text.trim(), 'base64').toString('utf8')
  const lines = rawText.split('\n').filter(Boolean)
  if (lines.length < 4) throw new Error('签名格式不对')
  const bin = Buffer.from(lines[1].trim(), 'base64')
  if (bin.length !== 74) throw new Error(`签名长度不对：${bin.length}`)
  // trusted comment 形如：trusted comment: timestamp:… \t file:… \t version:…
  const trusted = lines[2].replace(/^trusted comment:\s*/, '')
  // "ED"(0x4544) = Blake2b 预哈希，"Ed"(0x4564) = 原文件
  const prehashed = bin[0] === 0x45 && bin[1] === 0x44
  return { keyId: bin.subarray(2, 10), raw: bin.subarray(10, 74), trusted, prehashed }
}

/** Ed25519 裸公钥 → SPKI DER，Node 的 createPublicKey 要这个格式 */
function toSpki(raw32) {
  return createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw32]),
    format: 'der',
    type: 'spki',
  })
}

function changelogNotes(currentVersion) {
  const path = join(root, 'CHANGELOG.md')
  if (!existsSync(path)) return `AgglsnRR ${currentVersion}`
  const text = readFileSync(path, 'utf8')
  const escaped = currentVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n`, 'm').exec(text)
  if (!match) return `AgglsnRR ${currentVersion}`
  const rest = text.slice(match.index + match[0].length)
  const next = /^## /m.exec(rest)
  return (next ? rest.slice(0, next.index) : rest).replace(/^\[[^\]]+\]:.*$/gm, '').trim()
}
