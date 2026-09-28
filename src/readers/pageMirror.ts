/**
 * 翻页动画里那张纸上要**有字**，就得先把「当前这一幅」复印下来。
 *
 * 为什么必须提前复印：动画在 t=0 就真正翻页（新的一幅紧贴在下面），
 * 所以纸下面那一刻已经是新内容了 —— 纸上要留的旧内容只能提前留一份。
 * 复印的是**整幅**（host 多宽、可见范围就多宽），双页时那两页一起被抄下来。
 *
 * 为什么不能直接截图：正文在 foliate 的 iframe 里，跨 document 拿不到像素。
 * 但它是同源的（blob:/srcdoc），所以可以把源文档的样式与 body 子节点**原样搬进另一个 iframe**。
 * 用「另一个 iframe」而不是拷进本文档的 shadow DOM：只有另一个 document 才有天然的
 * 样式隔离 —— 继承属性（字号/字距/颜色）、宿主选择器、主题变量全都进不来，
 * 否则复印件会被阅读器的主题搅成另一套排版。
 *
 * 为什么不重算排版：foliate 把分栏参数全部写成 `<html>`/`<body>` 上的**行内 `!important`**
 * （paginator.js:287-330 —— column-width / column-gap / column-fill / height / padding），
 * 所以只要把这两条行内样式搬过来、再把宽度钉回整条分栏的宽度，列宽与断行就自动一致。
 * 位置也不用算：直接抄源 iframe 的 `getBoundingClientRect()` —— 它已经含了
 * foliate 的横向滚动（foliate 的分栏就是 `#container.scrollLeft`），
 * 而 `getBoundingClientRect` 不会被滚动祖先裁掉，正好是要的那个值。
 *
 * ⚠️ 复印件**自己只有一页纸那么大**（iframe 的宽高 = host 的盒子），整条分栏靠
 * `<html>` 上的 translate 挪进来。别改回"把整条分栏的 iframe 摆进去、靠祖先裁"：
 * 那种做法在 `.flip` 变成合成层那一帧裁切会晚一帧，漏出纸右边紧邻的那一列
 * （= 下一幅的左页），正是主人报的"点击的侧边闪出半列字"。详见 sync()。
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

export class PageMirror {
  private el: HTMLIFrameElement | null = null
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
   */
  sync(host: HTMLElement | null, source: HTMLIFrameElement | null): void {
    if (!host || !source) return

    // 注意：iframe 一旦被搬动（换父级），它的 document 会被销毁重建，
    // 所以「父级不是这个 host」时也不搬家，直接换一个新的重印。
    const el = this.el
    if (!el || !el.isConnected || el.parentElement !== host || !el.contentDocument) {
      this.el = this.mount(host)
      this.from = null
    }
    const mirror = this.el
    if (!mirror) return

    const srcDoc = source.contentDocument
    if (!srcDoc) return

    // 先把这三个数量出来。它们与布局无关，量完就能定下来。
    const box = host.getBoundingClientRect()
    const r = source.getBoundingClientRect()
    // 分栏被滚走了多少（负）—— 复印件照这个量把整条分栏挪进纸里
    const x = fix(r.left - box.left)
    const y = fix(r.top - box.top)
    const stripW = source.clientWidth

    if (this.from !== srcDoc || this.stripW !== stripW) {
      this.copy(srcDoc, mirror)
      this.stripW = stripW
      this.from = srcDoc
    }

    /* ★ 复印件**只有一页纸那么大**。
       早先是把整条分栏（几千 px 宽）的 iframe 摆在纸里、靠祖先 `.flip` 的
       `overflow: hidden` 裁掉。问题是那一刻 `.flip` 刚要变成合成层
       （`will-change`），裁切会晚一帧生效 —— 漏出来的正是纸右边**紧邻的那一列**，
       也就是下一幅的左页，看着就是"点击的侧边闪出半列字"。

       改成 iframe 自己就是一页纸那么大：内容由 iframe **自带的**替换元素裁切兜住，
       它属于元素自己的绘制范围，不依赖任何祖先层的裁切时机 —— 结构上就漏不出来了。
       整条分栏靠 html 上的 translate 挪进来（见下），列宽则由钉住的宽度保住。 */
    mirror.style.width = `${fix(box.width)}px`
    mirror.style.height = `${fix(box.height)}px`
    mirror.style.left = '0px'
    mirror.style.top = '0px'

    // 每页都要重设：这就是"分栏滚到哪儿"，翻一页换一个值。
    // ⚠️ 这个量**落在纸里面**（是 `translate`，不是 iframe 的 `left`）——
    // 复印件自己只有一页纸那么大，整条分栏全靠它挪进来。
    mirror.contentDocument?.documentElement.style.setProperty(
      'transform', `translate(${x}px, ${y}px)`)
  }

  private mount(host: HTMLElement): HTMLIFrameElement {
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
