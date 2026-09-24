/**
 * 全书正文搜索 —— 用 foliate 的公开模块自己串一遍，**不走它自带的 `view.search()`**。
 *
 * 那条路（node_modules/foliate-js/view.js:529）有三个坑，主人已经踩到前两个：
 *
 * 1. **它每找到一批就往书里挂高亮批注**（view.js:547 `this.addAnnotation(item)`）。
 *    搜一个常用字能命中上千条 → 上千次 overlayer 重绘、上千个悬着的 async 任务
 *    → 界面直接卡死。这就是「卡死」的来源，跟渲染无关。
 *
 * 2. **它读目录进度的两处漏了可选链**（view.js:549；同一个文件里另外五处都写了
 *    `?.`）。`#tocProgress` 只在 `open()` 里赋值、在 `close()` 里被置成 `null`，
 *    所以只要搜索跑到了 view 被关掉之后，那一行就是
 *    「Cannot read properties of null (reading 'getProgress')」抛出去。异常从
 *    async generator 里冒出来没有接收者 → React 把整棵树卸掉 → **白屏**。
 *
 * 3. **它没有取消的口子**。用户换关键词、关面板、退出阅读页，上一轮仍在后台
 *    一节一节解压整本书。
 *
 * 我们要的四样东西它手里都有 —— `searchMatcher`、`textWalker`、
 * `section.createDocument()`、`view.getCFI()` —— 那就自己串一遍：
 * 一个批注都不加、每节之间可停、单节出错只废这一节。
 */

/** 一条命中 */
export interface TextSearchHit {
  /** 命中处的 CFI，点这条结果时用它跳过去 */
  cfi: string
  /** 命中处那一小段原文（前文 + 命中 + 后文拼好的纯文本） */
  excerpt: string
  /** 所在章节标题。目录取不到就是空串 */
  chapter: string
}

export interface TextSearchOptions {
  /** foliate 的 view 实例 */
  view: any
  query: string
  /**
   * 一次一节地回调。**刻意不做成逐条回调** —— 逐条会让 React 每命中一次就重渲染
   * 一遍整个阅读页，那正是我们要避开的那个卡。
   */
  onHits: (hits: TextSearchHit[]) => void
  /** 还该不该继续。换关键词、关面板、组件卸载，都该返回 false */
  alive: () => boolean
  /** 命中上限。搜「的」能出上千条，全塞进 DOM 会把面板拖死 */
  limit?: number
  /** 每搜完一节报一次（做进度用）。一本书几十节，没有这个用户会以为卡住了 */
  onProgress?: (done: number, total: number) => void
}

/**
 * 逐节点展平目录，父项在前。
 * 与 foliate 的 `TOCProgress` 同一个顺序（progress.js 的 `flatten`）。
 */
function flattenToc(items: any): any[] {
  const out: any[] = []
  const walk = (list: any) => {
    for (const item of list ?? []) {
      if (!item) continue
      out.push(item)
      if (item.subitems) walk(item.subitems)
    }
  }
  walk(items)
  return out
}

/**
 * 造一张「第几节属于哪一章」的表，返回一个按下标取章节名的数组。
 *
 * 这件事 foliate 由 `TOCProgress` 干（progress.js）。它的办法是：把目录项的 href
 * 用 `book.splitTOCHref()` 拆成 section id → 同一个 id 的目录项归成一组 →
 * 没有目录项的那种节（版权页、空白页）沿用前一节的章节名。
 *
 * 我们省掉了它「按 fragment 精确定位」的那半步：只要回答「这句在第几章」，
 * 而一个 xhtml 文件里横跨两个章节标题的情况很少；真碰上了也只是章节名偏一档，
 * 比拿不到强。
 *
 * `book.toc` 为空（不少转换出来的书没有可用目录）时整表都是空串 —— 界面上
 * 那一行不显示就是了，不该因此让搜索停摆。
 */
async function buildChapterLabels(book: any): Promise<string[]> {
  const ids: any[] = (book?.sections ?? []).map((s: any) => s?.id)
  const labels: string[] = new Array(ids.length).fill('')
  const splitHref = book?.splitTOCHref
  if (typeof splitHref !== 'function') return labels

  const byId = new Map<string, string>()
  for (const item of flattenToc(book?.toc ?? [])) {
    const label = typeof item?.label === 'string' ? item.label.trim() : ''
    if (!label) continue
    let id: any
    try {
      // foliate 的 README 说这个方法可以是 async 的，统一 await 一下
      const parts = await splitHref.call(book, item?.href)
      id = Array.isArray(parts) ? parts[0] : parts
    } catch {
      continue
    }
    // 同一个文件的多个锚点会撞到同一个 id，取第一个（父级）就够了
    if (typeof id === 'string' && id && !byId.has(id)) byId.set(id, label)
  }

  let last = ''
  for (let i = 0; i < ids.length; i++) {
    const hit = byId.get(ids[i])
    if (hit) last = hit
    labels[i] = last
  }
  return labels
}

/**
 * 搜这本书的正文。返回找到的条数（到上限就提前收工）。
 *
 * 过程里只有一种等待：`await section.createDocument()` —— 每节解压 + 解析一次。
 * 所以「能不能中途放弃」是**按节**判断的，一节之内不分心（一节通常几十 KB，
 * 匹配是同步的，打断它反而要额外绕）。
 */
export async function searchBookText(opts: TextSearchOptions): Promise<number> {
  const { view, query, onHits, alive, limit = 300, onProgress } = opts
  const book = view?.book
  const sections: any[] = book?.sections ?? []
  const q = query.trim()
  if (!q || !sections.length) return 0

  const [{ searchMatcher }, { textWalker }] = await Promise.all([
    import('foliate-js/search.js'),
    import('foliate-js/text-walker.js'),
  ])
  if (!alive()) return 0

  // foliate 把 view.language（一个 {canonical, locale, isCJK, direction} 对象）
  // 直接当 locale 传给 Intl.Segmenter。我们给它的 canonical 字符串 —— 中文书
  // 才拿得到该有的 locale。
  //
  // matchDiacritics / matchCase 这两个开关**不是为了匹配行为，是为了挑实现**。
  // search.js:113 用它们算出 sensitivity，再据此二选一：
  //   matchDiacritics && matchCase  -> 'variant' -> indexOf 那条，但大小写敏感
  //   matchDiacritics && !matchCase -> 'accent'  -> indexOf 那条，大小写不敏感  ← 要这个
  //   其余                          -> 'base'    -> Intl.Segmenter 那条
  //
  // 实测（2026-09-24，同一段 5 万字中文）：
  //   indexOf 那条 0ms      —— 结果与下面那条逐条一致
  //   Segmenter 那条 56ms   —— 每条结果都要过一次 Intl.Collator
  // 一本中文书几十节、几十万字，这个差距就是「进度走得动」和「界面像死了」的区别。
  // 而这两个开关的另一半作用（音标、大小写）我们都不要额外效果：
  // 大小写仍然不敏感（搜 china 能找到 China，已实测），唯一损失是不再折叠音标
  // —— 搜 cafe 找不到 café。中文书里遇不上。
  const matcher = searchMatcher(textWalker, {
    defaultLocale: typeof view.language?.canonical === 'string' ? view.language.canonical : undefined,
    matchDiacritics: true,
    matchCase: false,
  })
  const chapters = await buildChapterLabels(book)
  if (!alive()) return 0

  let found = 0
  for (let index = 0; index < sections.length; index++) {
    if (!alive() || found >= limit) break
    const createDocument = sections[index]?.createDocument
    if (typeof createDocument !== 'function') continue

    let doc: Document
    try {
      doc = await createDocument()
    } catch {
      // 单节解压失败（包坏了、资源缺了）不该让整本书搜不动
      continue
    }
    if (!alive()) break

    const batch: TextSearchHit[] = []
    try {
      for (const hit of matcher(doc, q)) {
        if (found + batch.length >= limit) break
        let cfi: string
        try {
          cfi = view.getCFI(index, hit.range)
        } catch {
          // 跨节点边界的命中拼不出 CFI，跳过它，而不是拖垮这一节
          continue
        }
        const { pre = '', match = '', post = '' } = hit.excerpt ?? {}
        batch.push({
          cfi,
          excerpt: `${pre}${match}${post}`,
          chapter: chapters[index] ?? '',
        })
      }
    } catch {
      // 一节里抛了（畸形 HTML、编码问题）就放弃这一节
    }

    if (batch.length) {
      found += batch.length
      onHits(batch)
    }
    onProgress?.(index + 1, sections.length)
  }
  return found
}
