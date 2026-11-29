import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const config = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'))
const version = config.version
const args = process.argv.slice(2)
const manifestOnly = args.includes('--manifest-only')
const tagArg = args.indexOf('--tag')
const tag = tagArg >= 0 ? args[tagArg + 1] : `v${version}`
const releaseBase = `https://gitee.com/youngfuyi/agglsnread/releases/download/${encodeURIComponent(tag)}`
const manifestPath = join(root, 'src-tauri/target/release/latest.json')

if (!tag || tag.startsWith('--')) throw new Error('--tag 后面要填写 Release 标签，例如 v0.1.1')
if (tag.replace(/^v/i, '') !== version) {
  console.warn(`注意：Release 标签 ${tag} 与应用版本 ${version} 不一致。`)
}

if (!manifestOnly) {
  const env = { ...process.env }
  if (!env.TAURI_SIGNING_PRIVATE_KEY) {
    const keyPath = resolve(
      env.TAURI_SIGNING_PRIVATE_KEY_PATH || join(homedir(), '.tauri/agglsnread_updater.key'),
    )
    if (!existsSync(keyPath)) {
      throw new Error(
        `找不到更新签名私钥：${keyPath}\n` +
          '请先运行：npm run tauri -- signer generate -- -w ~/.tauri/agglsnread_updater.key',
      )
    }
    env.TAURI_SIGNING_PRIVATE_KEY = keyPath
  }

  console.log(`开始签名构建 ${version}…`)
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const updaterConfig = JSON.stringify({ bundle: { createUpdaterArtifacts: true } })
  const result = spawnSync(
    npm,
    ['run', 'tauri', 'build', '--', '--config', updaterConfig],
    {
      cwd: root,
      env,
      stdio: 'inherit',
    },
  )
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status || 1)
}

const bundle = join(root, 'src-tauri/target/release/bundle')
const candidates = []

collectMac(bundle)
collectWindows(bundle)
collectLinux(bundle)

if (candidates.length === 0) {
  throw new Error('没有找到带 .sig 的更新包。请确认构建时设置了 TAURI_SIGNING_PRIVATE_KEY。')
}

let previous = {}
if (existsSync(manifestPath)) {
  try {
    const old = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (old.version === version && old.platforms) previous = old.platforms
  } catch {
    // 旧清单损坏就重建，不让它阻断发布。
  }
}

const platforms = { ...previous }
const rebuilt = new Set()
for (const candidate of candidates.sort((a, b) => a.rank - b.rank)) {
  for (const arch of candidate.archs) {
    const key = `${candidate.os}-${arch}`
    // 当前机器刚构建的平台必须覆盖旧签名；其他平台的条目继续保留。
    if (!rebuilt.has(key)) {
      platforms[key] = {
        url: `${releaseBase}/${encodeURIComponent(candidate.file)}`,
        signature: readFileSync(`${candidate.path}.sig`, 'utf8').trim(),
      }
      rebuilt.add(key)
    }
  }
}

const manifest = {
  version,
  notes: changelogNotes(version),
  pub_date: new Date().toISOString(),
  platforms,
}

mkdirSync(dirname(manifestPath), { recursive: true })
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

console.log('\n更新清单已生成：')
console.log(`  ${manifestPath}`)
console.log('\n请把以下文件上传到同一个 Gitee Release：')
console.log(`  latest.json（标签 ${tag}）`)
for (const candidate of candidates) {
  console.log(`  ${candidate.path}`)
}
console.log('\n支持平台：')
for (const key of Object.keys(platforms).sort()) console.log(`  ${key}`)

function collectMac(bundleDir) {
  const dir = join(bundleDir, 'macos')
  for (const file of files(dir, (name) => name.endsWith('.app.tar.gz'))) {
    const path = join(dir, file)
    const appPath = path.slice(0, -'.tar.gz'.length)
    const binary = join(appPath, 'Contents/MacOS', config.mainBinaryName)
    let archs = []
    if (process.platform === 'darwin' && existsSync(binary)) {
      try {
        archs = execFileSync('lipo', ['-archs', binary], { encoding: 'utf8' })
          .trim()
          .split(/\s+/)
          .map(macArch)
          .filter(Boolean)
      } catch {
        archs = []
      }
    }
    if (archs.length === 0) archs = inferArchs(file)
    if (archs.length === 0) throw new Error(`无法识别 macOS 更新包架构：${file}`)
    candidates.push({ os: 'darwin', file, path, archs, rank: 0 })
  }
}

function collectWindows(bundleDir) {
  for (const [subdir, ext, rank] of [
    ['msi', '.msi', 0],
    ['nsis', '.exe', 1],
  ]) {
    const dir = join(bundleDir, subdir)
    for (const file of files(dir, (name) => name.toLowerCase().endsWith(ext))) {
      const path = join(dir, file)
      const archs = inferArchs(file)
      if (archs.length === 0) throw new Error(`无法识别 Windows 更新包架构：${file}`)
      candidates.push({ os: 'windows', file, path, archs, rank })
    }
  }
}

function collectLinux(bundleDir) {
  const dir = join(bundleDir, 'appimage')
  for (const file of files(dir, (name) => name.toLowerCase().endsWith('.appimage'))) {
    const path = join(dir, file)
    const archs = inferArchs(file)
    if (archs.length === 0) throw new Error(`无法识别 Linux 更新包架构：${file}`)
    candidates.push({ os: 'linux', file, path, archs, rank: 0 })
  }
}

function files(dir, predicate) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && predicate(entry.name))
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(dir, `${name}.sig`)))
    .sort()
}

function inferArchs(name) {
  const n = name.toLowerCase()
  if (/universal2|universal/.test(n)) return ['aarch64', 'x86_64']
  if (/aarch64|arm64/.test(n)) return ['aarch64']
  if (/x86_64|x64|amd64/.test(n)) return ['x86_64']
  if (/i386|i486|i586|i686|ia32|x86/.test(n)) return ['i686']
  if (/armv7|armhf|arm/.test(n)) return ['armv7']
  return []
}

function macArch(arch) {
  if (arch === 'arm64') return 'aarch64'
  if (arch === 'x86_64') return 'x86_64'
  return null
}

function changelogNotes(currentVersion) {
  const path = join(root, 'CHANGELOG.md')
  if (!existsSync(path)) return `AgglsnRR ${currentVersion}`
  const text = readFileSync(path, 'utf8')
  const escaped = currentVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const heading = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n`, 'm')
  const match = heading.exec(text)
  if (!match) return `AgglsnRR ${currentVersion}`
  const rest = text.slice(match.index + match[0].length)
  const next = /^## /m.exec(rest)
  const notes = (next ? rest.slice(0, next.index) : rest)
    .replace(/^\[[^\]]+\]:.*$/gm, '')
    .trim()
  return notes || `AgglsnRR ${currentVersion}`
}
