/**
 * 给书页里的「章标题」打标记，让排版样式能兜底它的字号与粗细。
 *
 * ## 为什么要按目录文字找，而不是按标签/class
 *
 * 不同 EPUB 的标题写法毫无统一标准，实测两本：
 *   · 《剑来》  → `<h2 class="calibre5">第二章 先生</h2>`    1.667em + bold，本来就正常
 *   · 《庆余年》→ `<p class="calibre_"><span class="calibre2"><span class="bold">第一章 故事会</span></span></p>`
 *                 1.125em，只比正文大 12.5%，看着跟正文一样大
 *
 * `h1~h6` 只能覆盖第一种；`calibre5` / `calibre2` / `bold` 都是转换工具生成的
 * class，换一本书就换一套，绑死在这种名字上等于没做。
 *
 * 唯一跨书稳定的锚点是**目录项的文字**：EPUB 的目录项 label 就是标题的原文
 * （「第一章 故事会」），正文里那个标题元素的 textContent 必然等于它。
 * 拿目录文字去书页里找完全相等的最小元素，两本都能命中，且不依赖任何 class。
 *
 * ## 为什么打 class 而不是直接写 inline style
 *
 * 「原文格式」要能整套撤销我们的干预。class 常驻 DOM，但控制它的 CSS 只在
 * 「我的格式」下注入（见 applyFoliateLayout 的 typography）——切格式时一撤 CSS
 * 就干净还原，不必回头改 DOM。
 */

/** 标题元素上的标记。样式在 applyFoliateLayout 里。 */
export const HEADING_CLASS = 'reader-heading'
/** 原标题偏小、需要兜底放大时才加。用 rem 精确对准正文，不受嵌套 em 累积影响。 */
export const HEADING_BOOST_CLASS = 'reader-heading-boost'
/**
 * 承载标题的**块级元素**（p / h1~h6 / div …）上的标记。
 *
 * 首行缩进、对齐、段间距都是块级属性，打在内层 span 上不生效 —— 庆余年的标题
 * 是 `<p><span><span>标题</span></span></p>`，缩进 2em 实际落在那个 p 上。
 * 所以另给这个块级容器打标，让 CSS 去取消缩进、靠左、标题下方留白。
 */
export const HEADING_BLOCK_CLASS = 'reader-heading-block'

/** 归一：去掉所有空白（含全角空格），避免目录与正文的空格不一致导致匹配失败。 */
const norm = (s: string) => s.replace(/\s+/g, '')

/**
 * 目录文字 ↔ 正文标题的匹配。精确相等优先，对不上时放宽一档。
 *
 * 目录的 label 与正文标题常常差几个字（目录「第一章 故事会」，正文
 * 「第一章 故事会（上）」；或目录带卷名前缀，正文只写章名）。只做全等会
 * 一个都命中不了，标题就跟正文一样大 —— 0.1.2 报的就是这个。
 * 放宽时限制长度差 ≤ 8 个字、元素本身不超过 80 字，免得把整段正文当标题。
 */
/** 「第×章 …」这类章标题的通用形状。目录对不上时靠它兜底。 */
const CHAPTER_LIKE = /^第[〇零一二三四五六七八九十百千两0-9]+[章节回部篇卷集][^\s，。；：、！？]{0,24}$/

export function matchesHeadingText(text: string, wanted: Set<string>): boolean {
  if (!text || text.length > 80) return false
  if (wanted.has(text)) return true
  // 章号形状的文本一律认：庆余年这种书的目录只列了 51 条，
  // 正文里「第六十六章 初见言冰云」根本不在目录里，只靠目录永远认不出来。
  if (CHAPTER_LIKE.test(text)) return true
  return [...wanted].some((label) => {
    if (Math.abs(text.length - label.length) > 8) return false
    return (
      text.startsWith(label) ||
      text.endsWith(label) ||
      label.startsWith(text) ||
      label.includes(text)
    )
  })
}

/**
 * 在当前章的文档里给标题打标记。
 *
 * @param doc     foliate 一个 content 的 document（一章一个）
 * @param labels  全书目录项的 label（取最内层文字即可，完整的册/卷路径要对正文
 *                 匹配得上得拆开，调用方传扁平后的所有层级文字）
 */
export function markHeadings(doc: Document, labels: string[]): void {
  const body = doc.body
  if (!body) return

  const wanted = new Set(labels.map(norm).filter(Boolean))
  if (!wanted.size) return

  // 目录页本身会列出所有章名（庆余年卷目录里一堆「第一章 故事会」链接），
  // 那些是 <a> 里的文字，不是标题 —— 排除掉，否则翻到目录页会把条目全放大。
  // ⚠️ 必须排除 <head>：它的 textContent 就是书名，而书名恰好也是目录的第一项，
  // 以前会把 <head> 当成「标题」打标；这会儿若它成了唯一命中项，真正的章标题
  // 反而因为走了「一条都没命中才用 h1~h3」的分支而被漏掉。
  const all = Array.from(body.querySelectorAll('*')).filter(
    (el) => !el.closest('a, head, title, style, script'),
  )
  let matched = all.filter((el) => matchesHeadingText(norm(el.textContent ?? ''), wanted))

  // 目录完全对不上（或这本书压根没目录）时，至少认真正的 h1~h3。
  // 它们本来就该是标题，不能因为转换工具把 label 改了就一并退化成正文。
  if (!matched.length) {
    matched = all.filter((el) => /^H[123]$/.test(el.tagName))
  }

  // 只保留「最小」元素：后代里没有其它命中项的。这样庆余年会落到最内层的
  // span.bold，而不是把它外层的 span.calibre2 / p 一起算进来（避免 em 叠加放大）。
  const minimal = matched.filter((el) => !matched.some((other) => other !== el && el.contains(other)))
  if (!minimal.length) return

  const win = doc.defaultView
  let bodyPx = 0
  if (win) bodyPx = parseFloat(win.getComputedStyle(body).fontSize) || 0

  for (const el of minimal) {
    el.classList.add(HEADING_CLASS)
    // 原标题已经够大（如剑来 1.667em）就只保证加粗、不动字号；
    // 小于正文 1.35 倍（如庆余年 1.125em）才兜底放大。
    if (win && bodyPx > 0) {
      const ownPx = parseFloat(win.getComputedStyle(el).fontSize) || bodyPx
      if (ownPx < bodyPx * 1.35) el.classList.add(HEADING_BOOST_CLASS)
    }

    // 首行缩进 / 对齐 / 段间距是块级属性，必须打在承载标题的块级元素上。
    // closest 从自己往上找：剑来标题本身就是 h2 → 返回自己；庆余年标题是
    // span.bold → 找到外层 p.calibre_。找不到就跳过（极端内联结构，不硬造）。
    const block = el.closest('p, h1, h2, h3, h4, h5, h6, div, blockquote, li, td, th')
    block?.classList.add(HEADING_BLOCK_CLASS)
  }
}
