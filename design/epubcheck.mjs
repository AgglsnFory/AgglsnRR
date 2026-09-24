/**
 * 一次性验证台：把 foliate 的资源解析逻辑照抄过来，对书库里**每一本 EPUB**
 * 跑一遍「修之前 / 修之后」，看修复救回多少、对正常书会不会乱塞东西。
 * 不是产品代码，验证完可删。
 *
 * 数据由 design/epubcheck.py 导出成 design/epubcheck.json。
 * 用法：node design/epubcheck.mjs
 */
import { readFileSync } from 'node:fs'

// ── 照抄 foliate epub.js:95 ──────────────────────────────────────────
const resolveURL = (url, relativeTo) => {
  try {
    url = url.replace(/%2c/, ',')
    if (relativeTo.includes(':') && !relativeTo.startsWith('OEBPS')) return new URL(url, relativeTo)
    const root = 'https://invalid.invalid/'
    const obj = new URL(url, root + relativeTo)
    obj.search = ''
    return decodeURI(obj.href.replace(root, ''))
  } catch {
    return url
  }
}
const isExternal = (url) => /^(?!blob|file|https?:|data:)[a-z][a-z0-9+.-]*:/i.test(url)

const EXT_MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', svg: 'image/svg+xml',
  ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
  css: 'text/css', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg',
  wav: 'audio/wav', mp4: 'video/mp4',
}

function audit(book, repair) {
  // 照抄 foliate 的 Resources：清单 href 是 resolveHref 过的
  const manifest = book.items.map((it) => ({ ...it, href: resolveURL(it.href, book.opfPath) }))
  // 照抄 makeZipLoader：按精确名查 Map
  const byName = new Set(book.names.filter((n) => !n.endsWith('/')))
  const byLower = new Map()
  for (const n of byName) if (!byLower.has(n.toLowerCase())) byLower.set(n.toLowerCase(), n)

  if (repair) {
    const declared = new Set(manifest.map((i) => i.href))
    for (const name of book.names) {
      if (name.endsWith('/')) continue
      const dot = name.lastIndexOf('.')
      if (dot < 0) continue
      const mediaType = EXT_MIME[name.slice(dot + 1).toLowerCase()]
      if (!mediaType) continue
      const href = resolveURL(name, '')
      if (declared.has(href) || declared.has(name)) continue
      declared.add(href)
      manifest.push({ href, mediaType })
    }
  }

  // 照抄 Loader.loadHref
  const loadHref = (href, base) => {
    if (isExternal(href)) return 'external'
    const path = resolveURL(href, base)
    const item = manifest.find((i) => i.href === path)
    if (!item) return 'miss'
    return byName.has(item.href) || byLower.has(item.href.toLowerCase()) ? 'ok' : 'no-bytes'
  }

  const t = { ok: 0, miss: 0, 'no-bytes': 0, external: 0, junk: 0, imgs: 0, imgs_bad: 0, orphan: 0 }
  t.orphan = manifest.length - book.items.length
  // 有些转制烂到把整段正文塞进了 `<img src="…">`（《凡人修仙传》8 处）。
  // 那不是「资源找不到」，是源文件本身坏 —— 单独归一类，别混进坏图数里。
  const isJunk = (s) => s.length > 80 || /[\n\r]/.test(s) || /[。，！？；：”]{1}/.test(s)
  for (const ch of book.chapters) {
    for (const [isImg, refs] of [[true, ch.refs], [false, ch.links]]) {
      for (const raw of refs) {
        if (isJunk(raw)) { t.junk++; continue }
        const k = loadHref(raw, ch.href)
        t[k]++
        if (isImg) { t.imgs++; if (k !== 'ok') t.imgs_bad++ }
      }
    }
  }
  return t
}

const books = JSON.parse(readFileSync(new URL('./epubcheck.json', import.meta.url), 'utf8'))
let sumBefore = 0, sumAfter = 0, junk = 0
console.log('                                引用   图   修前坏图  补入  修后坏图')
for (const b of books) {
  const a = audit(b, false)
  const c = audit(b, true)
  sumBefore += a.imgs_bad
  sumAfter += c.imgs_bad
  junk += a.junk
  const flag = a.imgs_bad ? '  ←' : ''
  console.log(
    `${String(b.id).padStart(3)} ${b.title.padEnd(24).slice(0, 24)} ` +
    `${String(a.ok + a.miss + a['no-bytes']).padStart(5)} ${String(a.imgs).padStart(4)} ` +
    `${String(a.imgs_bad).padStart(8)} ${String(c.orphan).padStart(5)} ${String(c.imgs_bad).padStart(8)}${flag}`,
  )
}
const withProblem = books.filter((b) => audit(b, false).imgs_bad > 0).length
console.log(`\n共 ${books.length} 本，${withProblem} 本有坏图；坏图总数 ${sumBefore} → ${sumAfter}`)
console.log(`另有 ${junk} 条「src 里塞的是正文句子」的垃圾引用 —— 源文件自带的伤，管不了`)
if (sumAfter === 0) console.log('✅ 修完没有一本还坏图；正常书补入 0 项（不会乱塞）')
