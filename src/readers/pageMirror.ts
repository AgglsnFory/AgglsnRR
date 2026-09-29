/**
 * 翻页动画里那张纸上要**有字**，就得先把「当前这一幅」复印下来。
 *
 * 为什么必须提前复印：动画在 t=0 就真正翻页（新的一幅紧贴在下面），
 * 所以纸下面那一刻已经是新内容了 —— 纸上要留的旧内容只能提前留一份。
 * 复印的是**整幅**（host 多宽、可见范围就多宽），双页时那两页一起被抄下来。
 *
 * ---- 两条路线，看引擎把正文放在哪儿（见 types.ts 的 pageSource）----
 *
 * **iframe 路线**（foliate）：正文在书页 iframe 里，跨 document 拿不到像素。
 * 但它是同源的（blob:/srcdoc），所以可以把源文档的样式与 body 子节点**原样搬进另一个 iframe**。
 * 用「另一个 iframe」而不是拷进本文档的 shadow DOM：只有另一个 document 才有天然的
 * 样式隔离 —— 继承属性（字号/字距/颜色）、宿主选择器、主题变量全都进不来，
 * 否则复印件会被阅读器的主题搅成另一套排版。
 *
 * **节点路线**（TXT / PDF / 漫画）：正文就在**本文档**里，所以直接 `cloneNode` 一份。
 * 这条路**样式一个字都不用抄** —— 它们本来吃的就是同一份 styles.css、同一套主题变量，
 * 克隆出来落在纸里天然是对齐的（查过：这几个引擎的容器链上没有任何一层设过可继承样式，
 * 唯一一条 `white-space: pre-wrap` 还长在被克隆的子树里面，会跟着一起过来）。
 * 代价是 canvas：`cloneNode` 搬不动位图，得自己重画一遍（见 blitCanvases）。
 *
 * 为什么不重算排版：两条路都不重排。iframe 那条把 foliate 写在 `<html>`/`<body>` 上的
 * **行内 `!important`**（paginator.js:287-330 —— column-width / column-gap / column-fill /
 * height / padding）整条搬过来、再把宽度钉回源 html 实际在用的宽度，列宽与断行就自动一致。
 * 节点那条连搬都不用搬 —— 节点自带全部布局。
 *
 * 位置都是量出来的，不另算一套：抄源元素的 `getBoundingClientRect()`，减去
 * **可视窗口**的矩形。那个值已经含了 foliate 的横向滚动（foliate 的分栏就是
 * `#container.scrollLeft`）、居中的偏移、版心外白边，而 `getBoundingClientRect`
 * 不会被滚动祖先裁掉 —— 正好是要的那个「源相对窗口」的偏移。
 *
 * ⚠️ iframe 路线的复印件**只有「可视窗口」那么大**（宽高 = 夹住源 iframe 的那层
 * `overflow: hidden` 的盒子，foliate 那边 ≈1099×689），整条分栏靠
 * `<html>` 上的 translate 挪进来。别改回"把整条分栏的 iframe 摆进去、靠祖先裁"：
 * 那种做法在 `.flip` 变成合成层那一帧裁切会晚一帧，漏出纸右边紧邻的那一列
 * （= 下一幅的左页），正是主人报的"点击的侧边闪出半列字"。详见 syncFrame()。
 * ⚠️ 同理也**别改回"窗口 = 纸（host）"**：纸比阅读窗口宽（见 visibleRectOf 的注释），
 * 拿纸当窗口，复印件两头就会各多出一条邻页的边。
 *
 * ⚠️ 唯一一件**不能只靠抄样式解决**的事：内核模式。
 * iframe 自己那份 `about:blank` 是 **BackCompat（怪异模式）**，而书页是
 * CSS1Compat（标准模式）—— 一个 doctype 之差，行盒与分栏断点就会变。
 * 实测同一份 400 段正文：标准模式首列塞 13 段，怪异模式塞 14 段，于是
 * 复印件**整条分栏与真页错开一段**，滑走时页缘冒出来的就是"不该有的那一行"
 * （主人 2026-09-28 报的"点击的侧边闪一下一点字"）。
 * 模式是**解析时**定的，改不了现成文档 → 照源的 compatMode 重开一次（见 copy）。
 */
/**
 * 亚像素的位置要原样保留，但别把 -1972.8125000000002px 这种小数尾巴写进样式表。
 *
 * ⚠️ 这里**只能**修小数尾巴，不能用 `Math.round` 取整。
 * 源的那个偏移本来就是分数（纸张居中之后 left、以及分栏的滚动量都不是整数），
 * 取整等于让复印件与真页之间凭空多出最多 0.5px 的相对位移。平时看不出来，
 * 但在页缘上这一点点正好决定「相邻那列会不会漏进来一条」。
 */
const fix = (v: number): number => Math.round(v * 1000) / 1000

/**
 * 源的「可视窗口」：源矩形与**所有**裁切祖先矩形的交集。
 *
 * ⚠️ **不能「找到第一层裁切祖先就停」**（上一版就是这么写的，真机实锤翻车）：
 * foliate 的分栏内容里也藏着 overflow ≠ visible 的包装层，而它**在滚动内容里面**、
 * 跟着分栏一起被滚走 —— 2026-09-29 真机诊断：`副本@(-17558,81) 34046×689`，
 * 复印件被摆到离纸 17558px 的屏幕外、宽 34046（槽只有 1278），就是因为它把那个
 * 会移动的包装层当成了窗口。而真正裁内容的那层（`#container` 的裁切盒）反而
 * 没被用上。
 *
 * 改成**逐层求交集**，这在定义上就是对的：一个元素的可见区域 = 它自己的矩形
 * ∩ 每一层裁切祖先的矩形。滚动内容里那层包装层就算被算进来也无害 —— 它
 * 几何上包着整个 iframe，交集不会被它缩小；真正裁内容的那层一定会参与。
 * 全部算完后**再与纸（host）求一次交集**兜底：万一哪个引擎根本没裁
 * （交集 = 整条分栏），至少复印件不会比纸还大。
 */
function visibleRectOf(el: HTMLElement, limit: DOMRect): DOMRect {
  let vis = el.getBoundingClientRect()
  let cur = el.parentElement
  while (cur && vis.width > 0 && vis.height > 0) {
    const s = getComputedStyle(cur)
    if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
      const r = cur.getBoundingClientRect()
      const left = Math.max(vis.left, r.left)
      const top = Math.max(vis.top, r.top)
      const right = Math.min(vis.right, r.right)
      const bottom = Math.min(vis.bottom, r.bottom)
      vis = new DOMRect(left, top, right - left, bottom - top)
    }
    cur = cur.parentElement
  }
  const left = Math.max(vis.left, limit.left)
  const top = Math.max(vis.top, limit.top)
  const right = Math.min(vis.right, limit.right)
  const bottom = Math.min(vis.bottom, limit.bottom)
  return new DOMRect(left, top, right - left, bottom - top)
}

/**
 * 把 canvas 的**位图**搬过去。
 *
 * `cloneNode` 只复制属性，**不复制位图** —— 克隆出来的 canvas 是一张空白
 * （PDF 于是整页变白）。所以成对走一遍源与副本的 canvas，把画面重画一次。
 * 两份子树是同一棵克隆出来的，`querySelectorAll` 的顺序必然一一对应。
 *
 * ⚠️ 只在克隆体**插进 DOM 之前**调：插进去之后再画，中间会闪一帧空画布。
 *
 * ⚠️ 被跨域图污染过的 canvas，`drawImage` 会直接抛。这里的 canvas 是 pdf.js
 * 自己画的（位图来自 PDF 字节），正常不会污染；真抛了也只该缺这一块图，
 * 不能把整次翻页带崩，所以逐块兜住。
 */
function blitCanvases(from: ParentNode, to: ParentNode): void {
  const src = from.querySelectorAll<HTMLCanvasElement>('canvas')
  const dst = to.querySelectorAll<HTMLCanvasElement>('canvas')
  const n = Math.min(src.length, dst.length)
  for (let i = 0; i < n; i += 1) {
    const a = src[i]
    const b = dst[i]
    if (!a.width || !a.height) continue
    try {
      b.width = a.width
      b.height = a.height
      b.getContext('2d')?.drawImage(a, 0, 0)
    } catch {
      /* 单块画不上就空着，总比整页翻不动强 */
    }
  }
}

export class PageMirror {
  /** iframe 路线的那份复印件（foliate 用） */
  private frame: HTMLIFrameElement | null = null
  /** 节点路线的那份复印件（TXT / PDF / 漫画用） */
  private node: HTMLElement | null = null
  /** 复印时源文档的身份：换章会换 document，靠它判断要不要重印 */
  private from: Document | null = null
  /** 复印时源正文的宽度：改排版（字号/栏数/窗口）会让它变，也得重印 */
  private stripW = 0

  /**
   * 每次翻页前调一次：让复印件落在 host 里，并与正文严丝合缝。
   *
   * 必须在 **go() 之前、纸还没滑之前**调 —— 那时书页停在「要翻走的那一页」。
   * host 与纸同框（CSS 里 `.flip-page` 是 `inset:0`），所以拿 host 自己的矩形当基准就够；
   * 此刻纸还在原点（transform 为 translateX(0)），量到的是它的真实盒子。
   *
   * `source` 给什么就走哪条路（见文件头）：iframe → 抄文档，普通元素 → 克隆节点。
   */
  sync(host: HTMLElement | null, source: HTMLElement | null): void {
    if (!host) return

    /* 两条路线只能用一条，所以换路线时要把另一条那份**真的撤掉**。
       留着的话两张复印件同时贴在纸上，下一帧就看见残留（换书、切模式都会撞上）。
       同一个引擎的返回类型不会来回变，这里放心地一刀切。 */
    if (source instanceof HTMLIFrameElement) {
      this.drop(this.node)
      this.node = null
      this.syncFrame(host, source)
      return
    }
    if (source) {
      this.drop(this.frame)
      this.frame = null
      this.syncNode(host, source)
      return
    }
    /* 引擎给不出内容（还没渲染好、或这个模式下本来就没有「当前一幅」）：
       纸上是空的。⚠️ 这里**不能**直接 return 了事 —— 那会把上一页的复印件
       留在纸上，翻页时滑走的是一张过期的字，比空白更糟。 */
    this.drop(this.frame)
    this.drop(this.node)
    this.frame = null
    this.node = null
  }

  private drop(el: HTMLElement | null): void {
    el?.remove()
  }

  /**
   * iframe 路线（foliate）：把源文档整个抄进另一个 iframe，整条分栏靠 `translate` 挪进来。
   */
  private syncFrame(host: HTMLElement, source: HTMLIFrameElement): void {
    // 注意：iframe 一旦被搬动（换父级），它的 document 会被销毁重建，
    // 所以「父级不是这个 host」时也不搬家，直接换一个新的重印。
    const el = this.frame
    if (!el || !el.isConnected || el.parentElement !== host || !el.contentDocument) {
      this.frame = this.mountFrame(host)
      this.from = null
    }
    const mirror = this.frame
    if (!mirror) return

    const srcDoc = source.contentDocument
    if (!srcDoc) return

    // 先把这几个数量出来。它们与布局无关，量完就能定下来。
    const box = host.getBoundingClientRect()
    const r = source.getBoundingClientRect()
    /* 复印的窗口 = 源真正能看见的那一块（所有裁切祖先的交集 ∩ 纸），
       不是整张纸、更不是分栏里某层会跟着滚的包装盒（见 visibleRectOf 的注释）。 */
    const winRect = visibleRectOf(source, box)
    // 分栏被滚走了多少（负）—— 复印件照这个量把整条分栏挪进窗口里
    const x = fix(r.left - winRect.left)
    const y = fix(r.top - winRect.top)
    const stripW = source.clientWidth

    if (this.from !== srcDoc || this.stripW !== stripW) {
      this.copy(srcDoc, mirror)
      this.stripW = stripW
      this.from = srcDoc
    }

    /* ★ 复印件**只有「可视窗口」那么大**（不是整张纸 —— 纸比窗口宽，
       见 visibleRectOf 的注释；也不是整条分栏 —— 那是更早的版本）。
       早先是把整条分栏（几千 px 宽）的 iframe 摆在纸里、靠祖先 `.flip` 的
       `overflow: hidden` 裁掉。问题是那一刻 `.flip` 刚要变成合成层
       （`will-change`），裁切会晚一帧生效 —— 漏出来的正是纸右边**紧邻的那一列**，
       也就是下一幅的左页，看着就是"点击的侧边闪出半列字"。

       改成 iframe 自己就是窗口那么大：内容由 iframe **自带的**替换元素裁切兜住，
       它属于元素自己的绘制范围，不依赖任何祖先层的裁切时机 —— 结构上就漏不出来了。
       整条分栏靠 html 上的 translate 挪进来（见下），列宽则由钉住的宽度保住。 */
    mirror.style.width = `${fix(winRect.width)}px`
    mirror.style.height = `${fix(winRect.height)}px`
    mirror.style.left = `${fix(winRect.left - box.left)}px`
    mirror.style.top = `${fix(winRect.top - box.top)}px`

    // 每页都要重设：这就是"分栏滚到哪儿"，翻一页换一个值。
    // ⚠️ 这个量**落在窗口里面**（是 `translate`，不是 iframe 的 `left`）——
    // 复印件自己只有窗口那么大，整条分栏全靠它挪进来。
    mirror.contentDocument?.documentElement.style.setProperty(
      'transform', `translate(${x}px, ${y}px)`)
  }

  /**
   * 节点路线（TXT / PDF / 漫画）：把「当前这一幅」在本文档里克隆一份，摆到同一个位置。
   *
   * 比 iframe 那条省事的地方：**样式一个字都不用抄**。它们本来吃的就是同一份
   * styles.css 与同一套主题变量，克隆出来天然对齐 —— 连"把宽度钉回源值"这种补丁
   * 都不需要，因为节点自带完整的行内布局（TXT 是 `width` + `column-width`，
   * PDF / 漫画是 canvas / img 的自有尺寸）。
   *
   * 所以这里只剩两件事：把副本摆到源节点的**同一个位置**，以及把 canvas 的位图搬过去。
   *
   * ⚠️ **每次调用都重新克隆**，不像 iframe 那条有缓存。iframe 那边能缓存是因为
   * 「换一章」比「翻一页」粗 —— 同一章里翻页只动滚动量。这条路线里"当前这一幅"
   * 的 DOM 本身就是逐页重建的，没有可复用的部分。
   */
  private syncNode(host: HTMLElement, source: HTMLElement): void {
    const box = host.getBoundingClientRect()
    const r = source.getBoundingClientRect()

    const clone = source.cloneNode(true) as HTMLElement
    clone.classList.add('page-mirror')
    clone.setAttribute('aria-hidden', 'true')
    /* ⚠️ 与原节点一样用分数：`r` 本来就是分数（纸张居中、版心外白边都不是整数），
       取整会让复印件与真页差最多半像素 —— 平时看不出来，在页缘上正好决定
       「相邻那一列露不露头」。 */
    clone.style.left = `${fix(r.left - box.left)}px`
    clone.style.top = `${fix(r.top - box.top)}px`
    clone.style.width = `${fix(r.width)}px`
    clone.style.height = `${fix(r.height)}px`

    // ⚠️ 位图要在**插进 DOM 之前**搬完，否则中间会闪一帧空白画布
    blitCanvases(source, clone)

    this.drop(this.node)
    host.append(clone)
    this.node = clone
  }

  private mountFrame(host: HTMLElement): HTMLIFrameElement {
    const el = document.createElement('iframe')
    el.className = 'page-mirror'
    // 只给同源，不给脚本：复印件是给人看的，书里的 <script> 一律不执行
    el.setAttribute('sandbox', 'allow-same-origin')
    el.setAttribute('scrolling', 'no')
    // 别进焦点链 —— 焦点一进 iframe，宿主的键盘翻页就收不到键了（同 2026-09-24 修的那个 bug）
    el.setAttribute('tabindex', '-1')
    el.setAttribute('aria-hidden', 'true')
    host.append(el)
    return el
  }

  private copy(srcDoc: Document, mirror: HTMLIFrameElement): void {
    let doc = mirror.contentDocument
    if (!doc) return

    /* ---- 先把内核模式对齐 ----
       iframe 自己那份 `about:blank` 落在 **BackCompat（怪异模式）**，书页通常是
       CSS1Compat（标准模式）。模式不是装饰：它决定行盒与**分栏断点**。
       实测同一份 400 段正文、同一套分栏参数，标准模式首列 13 段、怪异模式 14 段，
       往后整条分栏就错开一段 —— 复印件与真页对不上，滑走时页缘冒出的正是
       "不该有的那一行"。抄样式抄不出这个，模式是**解析时**定的，只能重开一次文档。
       ⚠️ 顺带确认过：sandbox 里**没给脚本权限**（书里的 <script> 依然一句都不执行），
       而 document.open/write 仍然放行 —— 它要的不是脚本权限，是"能改这个文档"。 */
    if (doc.compatMode !== srcDoc.compatMode) {
      doc.open()
      doc.write(srcDoc.compatMode === 'CSS1Compat'
        ? '<!doctype html><html><head></head><body></body></html>'
        : '<html><head></head><body></body></html>')
      doc.close()
      // 重开之后文档对象一般还是同一个，但不赌这个 —— 拿不到就退回手上这份
      doc = mirror.contentDocument ?? doc
    }

    doc.head.innerHTML = ''
    doc.body.innerHTML = ''
    doc.documentElement.style.cssText = ''
    doc.body.style.cssText = ''

    // 相对地址（@font-face、图片）必须按源文档的 base 解析：
    // 字体一 fallback，断行就全变了，复印件会跟真页对不上。
    const base = doc.createElement('base')
    base.href = srcDoc.baseURI
    doc.head.append(base)
    for (const node of srcDoc.head.querySelectorAll('style, link[rel~="stylesheet"]')) {
      doc.head.append(node.cloneNode(true))
    }

    // 这两条行内样式里就是分栏参数本身，缺一不可
    doc.documentElement.style.cssText = srcDoc.documentElement.style.cssText
    doc.body.style.cssText = srcDoc.body.style.cssText

    /* ★ 宽度**钉成源 html 实际在用的宽度**。
       列宽的算法是「可用宽度 / 列数」（`column-width` 只是下限），所以分栏是按
       **容器宽度**排的。foliate 的 `columnize()` 只往 html 上写 column-* 与 height，
       **不写 width**（paginator.js:302-330）—— 那个宽度是 `auto` 解出来的 = iframe 的宽度。
       而复印件那个 iframe 现在只有一页宽，所以必须把源的这个宽度补回去，
       否则分栏会当场重折一次，复印件的字就跟真页对不上（实测能错开 900+px）。

       ⚠️ 取的是**源 html 的计算宽度**，不是 `source.clientWidth`。
       两者在真机上通常相等（auto → iframe 宽度），但一旦源文档自己写了宽度
       （样张、或某些书的 CSS 里就有），跟着源走才对 —— 照抄"iframe 宽度"
       会把源自己的宽度压掉，反而把对的排版改错。 */
    const usedW = srcDoc.defaultView?.getComputedStyle(srcDoc.documentElement).width
    if (usedW && usedW !== 'auto') {
      doc.documentElement.style.setProperty('width', usedW, 'important')
    }
    // 整条分栏会被 translate 挪进来，超出 html 盒子的部分不要出滚动条
    doc.documentElement.style.setProperty('overflow', 'hidden', 'important')

    for (const node of Array.from(srcDoc.body.childNodes)) {
      doc.body.append(node.cloneNode(true))
    }
  }
}
