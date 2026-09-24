/**
 * EPUB 资源清单修复 —— 「插图一张都显示不出来」的解药。
 *
 * ## 症状
 * 《盗墓笔记（精美插图）》那本，zip 里躺着 108 张图，但 OPF 的 `<manifest>`
 * **只声明了 1 张**（封面）。结果正文里 `<img src="images/155327479831.jpg">`
 * 全变成破图，文字却照常 —— 因为文字不需要外部资源。
 *
 * ## 机理
 * foliate 取资源只认清单（epub.js:785 `Loader.loadHref`）：
 *
 *     const path = resolveURL(href, base)
 *     const item = this.manifest.find(item => item.href === path)
 *     if (!item) return href          // ← 清单里没有，原样的相对路径还回去
 *
 * 而正文文档本身是从 `blob:` 加载的，相对路径会被解析到
 * `blob:http://…/images/155327479831.jpg` —— 一张都出不来。
 * 「图在包里、清单里没声明」是国内不少转制 EPUB 的通病（Calibre 清过 manifest、
 * 或批量打包时漏写），不是这一本的毛病。
 *
 * ## 修法
 * 把包里存在、清单里没声明的资源补进 `book.resources.manifest`。
 * `Loader` 的构造里写的是 `this.manifest = resources.manifest`（epub.js:717），
 * **是同一个数组对象**，所以 push 进去它立刻看得见 —— 不用 fork foliate、
 * 不用改它一个字节。这是本文件敢这么写的全部依据。
 *
 * 实测过的两条（免得后人重复踩）：
 *   · foliate 的 `resolveURL()` 结尾是 `decodeURI()`，而 `decodeURI('%20')` 就是
 *     一个空格 —— **文件名里的空格没问题**，不用为它打补丁。
 *   · 但 URL 归一**不改大小写**，而 `loadBlob()` 在 zip 的 Map 里是精确名查找。
 *     清单写 `images/foo.jpg`、包里却是 `images/foo.JPG` 的书，照样是破图，
 *     所以下面还包了一层 `loadBlob` 做大小写兜底。
 */

/**
 * 与 foliate epub.js:95 `resolveURL()` 的归一那一段同形（去掉 base 拼接）。
 * 补进去的 href 必须和「正文引用被 resolveURL 算完」长一样，那句 `===` 才认。
 */
function normalize(name: string): string {
  try {
    // 这行 %2c 是 foliate 为 Calibre 留的怪招，跟着抄，别自作聪明删掉
    const url = name.replace(/%2c/, ',')
    const root = 'https://invalid.invalid/'
    const obj = new URL(url, root)
    obj.search = ''
    return decodeURI(obj.href.replace(root, ''))
  } catch {
    return name
  }
}

/** 只补「会被正文引用、且补了真能取到字节」的类型。刻意不收 .js ——
 *  没理由为了一本坏书顺手把脚本加载打开。 */
const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  css: 'text/css',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
}

/**
 * 返回补进清单的资源条数（0 = 这本没问题，或修不了）。
 *
 * 必须**在 `view.open()` 之后、`view.init()` 之前**调用：`resources` 是 open
 * 阶段建的，而资源是 init 之后渲染时才去查的。
 */
export async function repairEpubResources(book: unknown, file: File): Promise<number> {
  const resources = (book as { resources?: { manifest?: unknown } } | null)?.resources
  const manifest = resources?.manifest
  // 不是 EPUB（MOBI/FB2/CBZ 走别的 loader，没有 manifest 这个概念）就什么都不做
  if (!Array.isArray(manifest) || !file?.size) return 0

  const { configure, ZipReader, BlobReader } = await import('foliate-js/vendor/zip.js')
  // 与 foliate 的 makeZipLoader 同一套配置：主线程解压，免得 worker 之间互抢
  configure({ useWebWorkers: false })
  const reader = new ZipReader(new BlobReader(file))
  try {
    const entries: { filename: string; directory?: boolean }[] = await reader.getEntries()

    const byName = new Set<string>()
    const byLower = new Map<string, string>()
    for (const e of entries) {
      if (e.directory) continue
      byName.add(e.filename)
      const lower = e.filename.toLowerCase()
      // 只留第一个：大小写不同的重名文件让先出现的赢，行为稳定
      if (!byLower.has(lower)) byLower.set(lower, e.filename)
    }
    if (!byName.size) return 0

    const declared = new Set<string>(
      manifest.map((i) => (i as { href?: string })?.href).filter(Boolean) as string[],
    )

    let added = 0
    for (const e of entries) {
      if (e.directory) continue
      const dot = e.filename.lastIndexOf('.')
      if (dot < 0) continue
      const mediaType = MIME_BY_EXT[e.filename.slice(dot + 1).toLowerCase()]
      if (!mediaType) continue
      const href = normalize(e.filename)
      // 两种形态都算「已声明」：清单里也可能写的是归一前的原样
      if (declared.has(href) || declared.has(e.filename)) continue
      declared.add(href)
      added++
      manifest.push({ href, id: `__orphan_${added}`, mediaType, properties: [] })
    }

    // 大小写兜底。`this.loadBlob(uri)` 是**调用时**动态取的（epub.js:969），
    // 所以此刻替换实例属性，先前建好的 loader 闭包会用上新的这个。
    const original = (book as { loadBlob?: (name: string) => unknown }).loadBlob
    if (typeof original === 'function') {
      const target = book as { loadBlob: (name: string) => unknown }
      target.loadBlob = (name: string) => {
        if (byName.has(name)) return original.call(book, name)
        const real = byLower.get(name.toLowerCase())
        // 认不出来就返回 null —— foliate 原本也是这个行为，
        // 它会退化成一张破图，而不是把整章加载打断
        return real ? original.call(book, real) : null
      }
    }

    return added
  } finally {
    // 关的是我们这一个独立 reader；foliate 自己那个不受影响，
    // 它要用的 central directory 也早读完了
    await reader.close().catch(() => {})
  }
}
