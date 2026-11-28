import { useCallback, useEffect, useRef, useState } from 'react'
import { Overlayer } from 'foliate-js/overlayer.js'
import { api, needsConvert } from '../api'
import { applyFoliateLayout } from './applyFoliateLayout'
import { repairEpubResources } from './epubRepair'
import { searchBookText } from './foliateSearch'
import { markHeadings } from './markHeadings'
import type {
  ChapterRef,
  PagePos,
  PaintItem,
  ReaderProps,
  SearchHit,
  SelectionAnchor,
  SpeechSource,
  TocItem,
} from './types'

/**
 * foliate 引擎的阅读器。不只是 EPUB —— foliate 自己就带 MOBI/KF8/FB2/CBZ 解析，
 * 而且它是**按文件内容嗅探**的（`isMOBI` / `isFB2` / `isZip`），不看扩展名。
 *
 * 所以这一层对所有 foliate 家族格式一视同仁：把字节流喂给 `view.open()` 即可。
 * 唯一要按格式区分的是那两个**给文件起名**的地方 —— foliate 拿它当内部标识，
 * 同时也是它报错信息里有意义的提示（别让一本 MOBI 报错时报出 .epub）。
 */

/** 有些容器给 foliate 一个贴近真实的 MIME 会更好认；其余交给内容嗅探。 */
const MIME: Record<string, string> = {
  epub: 'application/epub+zip',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/x-mobipocket-ebook',
  azw: 'application/x-mobipocket-ebook',
  prc: 'application/x-mobipocket-ebook',
  fb2: 'application/x-fictionbook+xml',
  cbz: 'application/vnd.comicbook+zip',
}

/**
 * 估算可重排书的页码。
 *
 * 这类书**没有页码** —— 同一本书在 14 号和 18 号字下页数本来就不同，所以这里给的是
 * 「当前这套排版下这一屏算第几页 / 一共多少屏」，跟 Apple Books 的口径一致。
 *
 * 只用三个数，全是 foliate 自己维护的：
 *   · `renderer.pages` / `renderer.page` —— 当前这一节分出来多少**幅**、现在在第几幅
 *     （`<foliate-paginator>` 暴露的 getter，paginator.js:805。注意不是它内部那个
 *     私有的 `class View`，那个拿不到）
 *   · `book.sections[i].size` —— 每节的字节数，跟 foliate 内部算章节进度用的是同一份
 * 于是「一屏多少字节」= 本节字节 / 本节幅数，再除全书字节就是总幅数。
 *
 * ⚠️ `page` / `pages` 的单位是**幅**（一个滚动步长 = 一屏），不是列 ——
 *    paginator 的 `#scrollToPage()` 按 `size × page` 定位，而 `size` 取的是
 *    `#container` 的宽度（整屏）。所以双页对开时一翻是 `page + 1` 而页码是 +2，
 *     换算必须 `screenNo × cols`，直接把手里的幅号当页号用会每翻一屏少算一页。
 *    （另一个佐证：`renderer.pages` 两头各多算一屏 —— paginator 把 element 宽度
 *     撑成 `内容宽 + size×2`，fraction 也写的是 `(page−1)/(pages−2)`。
 *     这里刻意**不**去减它：本文件本来就是估算，减 2 会让「每屏多少字节」这个
 *     比例跟着漂，而绝对准确度本来就做不到。见 BUG_LIST 的 V-23，真机对着翻一页看。）
 *
 * ⚠️ 节与节之间密度不会完全一样（插图多的一节屏数偏多），所以总数是**估算**。
 * 但它按字节比例把各节的屏数摊开，不会出现「读到 90% 页码才走一半」那种断裂。
 * ⚠️ 三个数里任何一个拿不到（滚动模式、还没排完版、`linear="no"` 的节）就返回
 * undefined —— 页脚会退回显示百分比，而不是显示一个编出来的页码。
 */
function pagePos(
  view: any,
  detail: any,
  fallbackCols: number,
  secPages?: Map<number, number>,
): PagePos | undefined {
  const { renderer, book } = view ?? {}
  if (!book?.sections?.length) return undefined

  // ⚠️ foliate 的两个刻度都是「单 section 内部」语义，不是全书：
  //   renderer.page  —— 当前章内屏号，**0 起**，但前置 padding 屏为 0、正文从 1 开始；
  //                      有效正文屏范围是 1..pages-2（pages-2 是末正文屏，pages-1 是后置 padding）。
  //   renderer.pages —— 分页模式下 = 内容屏数 **+2**（expand() 前后各留一屏 padding）；
  //                      滚动模式下不含 +2（expand() 不额外留 padding）。
  // 每翻到一章 page 重新从 0 计。要拼出「全书绝对页码」必须按 detail.index 把前面各章累加。
  const screens = renderer?.pages
  const screen = renderer?.page
  if (!Number.isFinite(screens) || screens < 1) return undefined
  if (!Number.isFinite(screen) || screen < 0) return undefined

  // 不分页的节（linear==='no'）不参与折算，与 foliate 的 SectionProgress 口径一致
  const sizes = book.sections.map((s: any) => (s?.linear !== 'no' && s?.size > 0 ? s.size : 0))
  // ⚠️ foliate 的 view 在 #onRelocate 里把 progress（含 section:{current,total}）摊进 relocate 的
  //    detail，而 `index` 只是 #onRelocate 的**内部参数、没有摊进 detail** → `detail.index` 永远是
  //    undefined。真实章节索引是 `detail.section.current`（来自 progress 的 section 子对象）。
  //    2026-09-30 踩过坑：误写成 detail.index，导致 here 恒为 0、跨章从不累加、每章从头编页码。
  const here = detail?.section?.current ?? 0
  if (here < 0 || here >= sizes.length) return undefined

  // 当前章有效屏数：分页模式减掉前后两屏 padding（最可靠的一手数据）；滚动模式不含 padding，直接用。
  const hereEff = renderer?.scrolled ? screens : screens - 2
  if (hereEff < 1) return undefined

  /**
   * 一屏几列，优先用 foliate 自己算出来的那个数。
   *
   * `max-column-count` 只是我们的**意图**：窗口不够宽时 foliate 会把对开自己降级成
   * 单页（paginator.js 里 `divisor = min(maxColumnCount, ceil(size / maxInlineSize))`，
   * 结果写在 `renderer.columnCount` 上）。两边不一致时以实际渲染为准。
   *
   * ⚠️ 滚动模式下一律按一列算：那个分支不走重排，`columnCount` 会**留着上一次分页时
   * 的值**（对开看完切到滚动 → 页脚会冒出两个数字）。
   */
  const unit = renderer?.scrolled ? 1 : Number(renderer?.columnCount) || fallbackCols

  // 全局基准密度 = 已渲染章节「真实有效屏数 / 真实字节」的平均值。
  // 用它估算「还没翻到过的章节」的幅数，而**不是**拿当前这一章的密度去外推前后每一章。
  // 全局密度只随「读过的章节变多」微调，跟你此刻停在第几章无关 —— 顺序翻页章界完全连续，跳读才轻微不连续。
  let knownPages = 0
  let knownSize = 0
  for (let k = 0; k < sizes.length; k++) {
    const pk = secPages?.get(k)
    if (pk && pk > 0 && sizes[k] > 0) {
      knownPages += pk
      knownSize += sizes[k]
    }
  }
  const density = knownSize > 0 ? knownPages / knownSize : hereEff / (sizes[here] || 1)

  // 节前累加：前面各章有效屏数（真实缓存优先，否则密度估算）。
  let before = 0
  for (let k = 0; k < here; k++) {
    const pk = secPages?.get(k)
    before += pk && pk > 0 ? pk : density * sizes[k]
  }
  // 当前绝对屏号（0 起）= 节前幅数 + 当前章内屏号（screen 是 foliate page：1 起正文屏，故 -1 转 0 起）。
  const absScreen0 = before + (screen - 1)

  // 全书总有效屏数：各章真实或估算累加。读到哪算到哪（跟 Apple Books 一致）；
  // 「当前页号」因是真实累加而永不跳，total 只影响右上角「共 N 页」的显示精度。
  let total = 0
  for (let k = 0; k < sizes.length; k++) {
    const pk = secPages?.get(k)
    total += pk && pk > 0 ? pk : density * sizes[k]
  }
  total = Math.max(1, Math.round(total))

  const cur0 = Math.max(0, Math.floor(absScreen0))
  // 对开每屏铺两页，全书总页码 = 总屏数 ×2；单页每屏一页，总页码 = 总屏数。
  // ⚠️ 截断用的上限必须跟 unit 对齐，否则对开末段会被错截到「总屏数」、右页塌成偶数。
  const totalPages = unit === 2 ? total * 2 : total
  let pages: number[]
  if (unit === 2) {
    // 印刷书铁律：右页（屏幕右侧 = 第二列）为奇（单）数页，左页（第一列）为偶（双）数页。
    // foliate 对开每翻一屏 page+1 但铺两列 → 绝对页号 ×2：左 = 2·cur0、右 = 2·cur0+1。
    // 首屏 cur0=0 时左页 = 0（封面 / 扉页占着左侧、非正文），只标右页 1 —— 与「第一页永远单页在右」一致。
    const left = 2 * cur0
    const right = 2 * cur0 + 1
    pages = [Math.min(totalPages, left), Math.min(totalPages, right)]
  } else {
    // 单页模式没有左右之分，绝对屏号 +1 即为页码（1、2、3…）。
    pages = Array.from({ length: unit }, (_, i) => Math.min(totalPages, cur0 * unit + i + 1))
  }
  return { pages }
}

function flattenToc(items: any[], level = 0, out: TocItem[] = []): TocItem[] {
  for (const item of items ?? []) {
    const label = String(item?.label ?? '').trim()
    if (item?.href) {
      // tocKey 与 ChapterRef 那侧用同一套算法（见 tocKeyOf），目录才认得"当前这一章"
      out.push({
        label: label || '(无标题)',
        locator: String(item.href),
        level,
        tocKey: tocKeyOf(item),
      })
    }
    if (item?.subitems?.length) flattenToc(item.subitems, level + 1, out)
  }
  return out
}

/**
 * 跟读高亮的颜色。
 *
 * 从主题令牌读**具体值**，而不是把 `var(--speech-mark)` 交给 overlayer ——
 * 它把这个颜色写成 SVG 的 `fill` 属性（presentation attribute），那条路对
 * CSS 变量的支持在各家实现里不一致，而读出来的是个确定的颜色字符串，到哪儿都认。
 * 每念一段才读一次，这点开销无所谓。
 */
function speechMarkColor(): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--speech-mark').trim()
  // 令牌丢了也别画出一个透明的高亮（那看起来像功能坏了）
  return v || 'rgba(120, 130, 255, 0.38)'
}

/** foliate 的 relocate 会给出 CFI 字符串；存它、回跳也用它（goTo 认 CFI 字符串）。 */
function cfiOf(detail: any): string {
  return typeof detail?.cfi === 'string' ? detail.cfi : ''
}

/**
 * 目录树 → 「每一项到它自己的标签路径」。
 *
 * 为什么要这张表：foliate 的 `relocate` 只给命中的**那一条** tocItem，而出版书的
 * 目录是嵌套的 —— 这本《剑来》合集的顶层是各册名（「剑来2：忽为远行客」），
 * 册名底下才是「第二章 先生」。只用 tocItem.label，顶栏就只能显示「第二章 先生」，
 * 看不出自己在第几册、哪一卷。
 *
 * 键用**对象引用**：tocItem 就是从这棵树上取下来的同一个对象，比按 label/href
 * 比字符串可靠得多。表按 `book.toc` 数组缓存（WeakMap）—— 目录只在开书时解析一次，
 * 翻页不会每次都重走整棵树。
 */
const trailCache = new WeakMap<object, Map<any, string[]>>()

function trailsOf(toc: any[]): Map<any, string[]> {
  const key = toc as unknown as object
  const cached = trailCache.get(key)
  if (cached) return cached
  const map = new Map<any, string[]>()
  const walk = (list: any, prefix: string[]) => {
    for (const item of list ?? []) {
      if (!item) continue
      const label = typeof item.label === 'string' ? item.label.trim() : ''
      const trail = label ? [...prefix, label] : prefix
      if (trail.length) map.set(item, trail)
      if (item.subitems?.length) walk(item.subitems, trail)
    }
  }
  walk(toc, [])
  trailCache.set(key, map)
  return map
}

/**
 * 目录项的稳定键 —— 与 `TocItem.tocKey` 同源，两边字符串相等就是同一项。
 *
 * 优先用 foliate `TOCProgress` 给每个目录项打的扁平序号（progress.js 的 `assignIDs`，
 * 顺序与我们 flattenToc 一致）：它是唯一不会重样的。没有序号时退回 href ——
 * 同一个 xhtml 里父子两项共用文件，href 会撞，所以它只是兜底。
 */
function tocKeyOf(item: any): string | undefined {
  if (typeof item?.id === 'number') return `i${item.id}`
  if (typeof item?.href === 'string') return `h${item.href}`
  return undefined
}

/**
 * 当前目录项 → 顶栏/目录要的那份「你在哪儿」：完整路径 + 对应目录项的键。
 *
 * 完整路径是「剑来2：忽为远行客 · 第二章 先生」这样从册/卷一级级下来 —— foliate
 * 的 `relocate` 只给命中的**那一条** tocItem，父级得自己回目录树里找。
 *
 * 返回 null = 这本书没有可用目录（版权页、扫描转出来的 epub 很常见），
 * 那时顶栏整句都不显示、目录也不高亮任何一项 —— 编一个假位置比不显示更糟。
 */
function chapterRefOf(view: any, item: any): ChapterRef | null {
  if (!item) return null
  const label = typeof item.label === 'string' ? item.label.trim() : ''
  const tocKey = tocKeyOf(item)
  const toc = view?.book?.toc
  if (!Array.isArray(toc)) return label ? { label, tocKey } : null
  const map = trailsOf(toc)
  const exact = map.get(item)
  if (exact?.length) return { label: exact.join(' · '), tocKey }
  // 引用没命中（foliate 某些版本会把 tocItem 重新包一层）→ 退回按 href + label 找。
  // 实在找不到才用自己那一条：宁可少显示几层祖先，也别显示成空。
  if (typeof item.href === 'string') {
    for (const [node, trail] of map) {
      if (node?.href === item.href && node?.label === item.label)
        return { label: trail.join(' · '), tocKey }
    }
  }
  return label ? { label, tocKey } : null
}

export default function FoliateReader({
  book,
  prefs,
  frame,
  initialLocator,
  onProgress,
  onReady,
  onToc,
  onSelect,
  onAnnotationClick,
}: ReaderProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<any>(null)
  const initial = useRef(initialLocator)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)

  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
  const frameRef = useRef(frame)
  frameRef.current = frame
  const cbRef = useRef({ onProgress, onReady, onToc, onSelect, onAnnotationClick })
  cbRef.current = { onProgress, onReady, onToc, onSelect, onAnnotationClick }

  /** 已经挂过转发器的书页 document（每翻一章就换一份，靠 load 事件续挂） */
  const hookedDocs = useRef(new WeakSet<Document>())
  /** 已经挂过划词监听的书页 document */
  const hookedSel = useRef(new WeakSet<Document>())
  /**
   * 全书目录项的文字，给「章标题兜底」按文字定位标题元素用（见 markHeadings）。
   * 每本书 open 后填一次；书页是逐章 load 的，那时才拿这些文字去章里找。
   */
  const headingLabels = useRef<string[]>([])
  /** 已经打过标题标记的书页 document，避免重复 load 时反复遍历 */
  const markedDocs = useRef(new WeakSet<Document>())
  /** 每章渲染出来后真实的有效屏数（renderer.pages - 2），按 foliate 的 `detail.index` 索引。
      翻页时按章真实累加，跨章页码才连续 —— 否则用「当前章密度外推前面每一章」
      会在章界跳变。见 `pagePos`。 */
  const secPages = useRef<Map<number, number>>(new Map())
  // 换书时清空累加缓存（同一组件实例复用、只换了 book prop 的情况）
  useEffect(() => {
    secPages.current.clear()
  }, [book?.id])

  /** 当前要画在书上的批注。换章之后要重放，所以得留着 */
  const paintItems = useRef<PaintItem[]>([])
  /**
   * 当前这一页的绘制层。foliate 每次换章都通过 `create-overlay` 事件把它交出来
   * （`detail.overlayer`），存下来 —— 朗读的跟读高亮直接往它上面画。
   *
   * 为什么不走 `addAnnotation`：那条路每加一条都要 resolveNavigation、再走一轮
   * 整套重放，而朗读是**每念一段就换一次高亮**，一本长书几百段就是几百次重绘。
   * 更要命的是删除那条路（`deleteAnnotation`）踩在 view.js:383 那个漏了可选链的
   * 分支上 —— 正是「搜一次就白屏」的同源毛病。overlayer 自己的 `add` / `remove`
   * 是纯 DOM 操作，没有这些弯。
   */
  const overlayer = useRef<{
    add: (key: string, range: Range, draw: any, options?: any) => void
    remove: (key: string) => void
  } | null>(null)
  /** 最近一次 relocate 给出的章节名与全书位置 —— 划词存批注时要用 */
  const where = useRef<{ chapter: string | null; percent: number }>({ chapter: null, percent: 0 })
  /**
   * 搜索的轮次号。每发起一次搜索就自增，循环里比对 —— 不等的人自己退场。
   *
   * 没有这个的话，用户在搜索途中改关键词或关掉面板，**上一次那个还没跑完的
   * generator 会继续往下搜并继续吐结果**，把新一轮的结果搅乱。
   * foliate 的 search 没有 abort 的口子，只能在消费端放弃。
   */
  const findToken = useRef(0)

  /**
   * 把批注重画一遍。
   *
   * ⚠️ **必须挂在 `create-overlay` 事件上，不能挂 `load`。**
   * overlayer 的生命周期比它看起来绕（paginator.js:1010-1030）：
   *   ① `await view.load(...)` 完成时才 dispatch `create-overlayer`；
   *   ② view.js 的处理器里创建 overlayer，并**在 attach 之前**就 emit 了
   *      `create-overlay`；
   *   ③ 之后才 `attach` → 新 view 挂上 overlayer → 再 `this.#view = view`。
   * `getContents()` 读的是 `#view`（paginator.js:1126），所以在 ① 和 ② 的同步
   * 阶段它看到的还是**旧 view** —— 那时调 addAnnotation 什么也画不上。
   *
   * 这套之所以仍然能工作，是因为 `addAnnotation` 是 async 且第一句就
   * `await resolveNavigation(...)`：即使传进去的是普通值，`await` 也会把后续
   * 甩进微任务，而微任务要等当前同步块（含 ③）跑完才执行 —— 于是它去找 overlayer
   * 的时候，新 view 刚好已经挂好了。**这是个很脆的巧合**，所以这里贴事件贴得很死：
   * `load` 太早（连 overlayer 都还没建），再往后又没有别的事件了。
   */
  const repaint = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    for (const item of paintItems.current) {
      // 逐条 catch：一条坏 CFI（书换过版本、CFI 是老格式）不该让整批都画不出来
      void Promise.resolve()
        .then(() => view.addAnnotation({ value: item.locator, color: item.color, id: item.id }))
        .catch(() => {})
    }
  }, [])

  const paintAnnotations = useCallback(
    (items: PaintItem[]) => {
      paintItems.current = items
      repaint()
    },
    [repaint],
  )

  /**
   * 朗读用的一节正文。
   *
   * 「从正在看的地方念起」靠 `view.lastLocation.range`。但**必须确认这个 range
   * 属于当前这一份文档**：跳转之后 relocate 是异步到的，那一刻 lastLocation 里
   * 还是上一章的 range —— 拿它去切新文档会切出空的，跨文档比对还会直接抛。
   * 对不上就从这一节的第一段念起，这比「念不出来」好得多。
   */
  const speechSource = useCallback((): SpeechSource | null => {
    const make = (view: any): SpeechSource | null => {
      const contents = view?.renderer?.getContents?.() ?? []
      const cur = contents[0]
      const doc = cur?.doc as Document | undefined
      if (!doc) return null

      const raw = view.lastLocation?.range as Range | undefined
      const at = raw && raw.startContainer.ownerDocument === doc ? raw : null
      const index = cur.index as number
      const total = view.book?.sections?.length ?? 0

      return {
        lang: view.language?.canonical ?? null,
        doc,
        at,
        highlight: (range) => {
          const ov = overlayer.current
          if (!ov) return
          /*
           * ⚠️ 这一整块**必须包住**。
           *
           * `Overlayer.add` 内部会走 `#splitRangeByParagraph`，那里用**宿主
           * document** 建 Range、再 `selectNodeContents` 书页里的 `<p>`
           * （overlayer.js:33-37）—— 而书页在 **iframe** 里（paginator.js:203），
           * 跨文档调 `selectNodeContents` 会抛 `WrongDocumentError`。
           *
           * 段落级的 range 大多命中 `paragraphs.length === 0` 那条短路躲过去了，
           * 但正好落在 `<div>` 上、而 div 里还有 `<p>` 的块会走到那条路。
           * 抛出来没人接 —— 它是从 `Speech` 的 `onend` 回调里冒出来的，
           * 会当场把朗读打断。高亮画不上只是少个视觉提示，不该带走朗读。
           */
          try {
            ov.remove('speech')
            if (range) {
              ov.add('speech', range, Overlayer.highlight, { color: speechMarkColor(), padding: 2 })
            }
          } catch {
            /* 这一段画不上就算了 */
          }
        },
        next: async () => {
          const v = viewRef.current
          // 已经在最后一节 → 返回 null，让调用方收工。
          // 继续往下翻会翻到「书末」那种空页，然后一直念空气
          if (!v || index + 1 >= total) return null
          await v.goTo(index + 1)
          return make(v)
        },
      }
    }
    return make(viewRef.current)
  }, [])

  /**
   * 当前选区能不能变成一个可存的定位。
   *
   * 宿主文档的 `getSelection()` 永远是空的（选区在 iframe 里），所以必须问
   * foliate 要它的 contents。`c.index` 是 spine 序号，`getCFI(index, range)`
   * 拼出 range 级 CFI —— 这两样只有 foliate 给得出来，PDF / TXT 引擎没有。
   */
  const selectionAnchor = useCallback((): SelectionAnchor | null => {
    const view = viewRef.current
    if (!view) return null
    for (const content of view.renderer?.getContents?.() ?? []) {
      const doc = content.doc as Document | undefined
      const sel = doc?.getSelection?.()
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) continue
      try {
        return {
          locator: view.getCFI(content.index, sel.getRangeAt(0)),
          chapter: where.current.chapter,
          percent: where.current.percent,
        }
      } catch {
        // CFI 拼不出来（选区跨了不该跨的边界）就当没有 —— 高亮入口会收起
        return null
      }
    }
    return null
  }, [])

  /**
   * 搜这本书的正文，**边搜边吐**。
   *
   * 用回调而不是「返回一个大数组」：一本 EPUB 要逐节解压、建文档、跑匹配，
   * 全部搜完可能要好几秒。等它搜完才显示第一批结果，用户会以为卡死了。
   *
   * 实现在 `./foliateSearch` —— 自己串 foliate 的公开模块，**不用它自带的
   * `view.search()`**。那个方法有两个坑（2026-09-24 实测白屏 + 卡死）：每命中一批
   * 就往书里挂一条高亮批注（搜常用字上千次重绘），以及读目录进度时漏了可选链、
   * view 一关就抛异常且没人接。详细账记在 foliateSearch.ts 头部。
   *
   * `alive` 这一关同时管三件事：换了关键词、面板关了、**以及 view 已经不是当前这个**
   * （切书、退出阅读页）—— 最后一种正是「搜索继续跑在已关闭的 view 上」的根因。
   */
  const searchBook = useCallback(
    async (
      query: string,
      onHits: (hits: SearchHit[]) => void,
      onProgress?: (done: number, total: number) => void,
    ) => {
      const view = viewRef.current
      if (!view || !query.trim()) return 0
      const token = ++findToken.current
      return searchBookText({
        view,
        query,
        onHits,
        onProgress,
        alive: () => findToken.current === token && viewRef.current === view,
      })
    },
    [],
  )

  /**
   * 把书页 iframe 里的按键转回宿主。
   *
   * 书页在 iframe 里，**键事件不会冒泡到宿主 window** —— ReaderView 那个唯一的
   * keydown 监听器收不到它，于是「刚打开书，方向盘/空格不能翻页；先用鼠标点一下
   * 左右边缘就可以」：边缘热区是宿主的元素，点它才把焦点带回宿主文档。
   *
   * 挂载点用 foliate 自己的 `load` 事件（每章一份新 document），再补一次
   * getContents() 兜住「监听器装上之前首页已经加载完」那把空档。
   * 只在翻页模式转发：滚动模式里书页自己就能滚，转发会变成双倍滚动。
   */
  const hookKeys = useCallback((doc: Document | null | undefined) => {
    if (!doc || hookedDocs.current.has(doc)) return
    hookedDocs.current.add(doc)
    doc.addEventListener('keydown', (e) => {
      if (prefsRef.current.readerMode !== 'paginated') return
      // 原样重发到宿主窗口：宿主只有一个监听器，焦点在哪一边都能管
      window.dispatchEvent(new KeyboardEvent('keydown', { key: e.key }))
    })
  }, [])

  /**
   * 给这一章打「标题」标记。foliate 每翻一章就换一份 document，
   * 靠 load 事件续打；WeakSet 去重，同一章反复 load 不会反复遍历。
   */
  const hookHeadings = useCallback((doc: Document | null | undefined) => {
    if (!doc || markedDocs.current.has(doc)) return
    markedDocs.current.add(doc)
    if (headingLabels.current.length) markHeadings(doc, headingLabels.current)
  }, [])

  /** 把主题与排版参数注进书页。foliate 唯一的口子是 renderer.setStyles()。 */
  const applyTypography = useCallback(() => {
    applyFoliateLayout(viewRef.current?.renderer, prefsRef.current, frameRef.current)
  }, [])

  /**
   * 把书页里的**划词**转回宿主。
   *
   * 与按键转发同一个成因：选区在 iframe 里，宿主拿不到。这里读出来的是
   * 文本 + 选区矩形，矩形要**换算到宿主坐标**（iframe 自身的 rect + 选区在
   * iframe 视口里的偏移），因为释义卡是宿主的元素，用的是宿主的坐标系。
   *
   * mouseup 之后要等一下再读：WebKit/Chromium 在 mouseup 的同一帧里选区还会
   * 再收一次（把结尾的空白剔掉），立刻读会多出一个空格。
   */
  const hookSelection = useCallback((doc: Document | null | undefined) => {
    if (!doc || hookedSel.current.has(doc)) return
    hookedSel.current.add(doc)

    const report = () => {
      const cb = cbRef.current.onSelect
      if (!cb) return
      const sel = doc.getSelection()
      const text = sel?.toString().trim() ?? ''
      if (!text || !sel || sel.rangeCount === 0) {
        cb({ text: '', rect: null })
        return
      }
      const rangeRect = sel.getRangeAt(0).getBoundingClientRect()
      const frameEl = doc.defaultView?.frameElement as HTMLElement | null
      const hostRect = frameEl?.getBoundingClientRect()
      cb({
        text,
        rect: hostRect
          ? {
              left: hostRect.left + rangeRect.left,
              top: hostRect.top + rangeRect.top,
              width: rangeRect.width,
              height: rangeRect.height,
            }
          : null,
      })
    }

    doc.addEventListener('mouseup', () => window.setTimeout(report, 20))
    // 用键盘选词（Shift + 方向键）也要能查
    doc.addEventListener('keyup', (e) => {
      if (e.shiftKey) report()
    })
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let cancelled = false
    let view: any = null

    void (async () => {
      try {
        const bytes = await api.readBytes(book.id)
        // 需要 Calibre 转换的格式，后端在 readBytes 里递上来的已经是转换产物，
        // 名字要按 EPUB 起；foliate 原生支持的格式则保留真实扩展名。
        const ext = needsConvert(book.format) ? 'epub' : book.format
        const file = new File([bytes], `${book.title}.${ext}`, {
          type: MIME[ext] ?? 'application/octet-stream',
        })
        const foliate: any = await import('foliate-js/view.js')
        if (cancelled) return

        view = new foliate.View()
        view.style.display = 'block'
        view.style.width = '100%'
        view.style.height = '100%'
        host.appendChild(view)
        viewRef.current = view

        view.addEventListener('relocate', (e: any) => {
          const detail = e.detail ?? {}
          // 章节名与位置留给划词用：存批注时要记「这句话在哪一章、全书第几成」，
          // 而那一刻只有选区、没有 relocate 事件，所以顺手缓存下来。
          // 章名存**完整目录路径**（册/卷 › 章），批注列表与 AI 引文都用得上。
          const here = chapterRefOf(view, detail.tocItem)
          where.current = {
            chapter: here?.label ?? null,
            percent: Number(detail.fraction) || 0,
          }
          // 记下这一章渲染出来的真实有效屏数 —— pagePos 据此把各章真实累加，跨章页码才连续。
          // ⚠️ 真实章节索引是 `detail.section.current`（progress 的子对象），`detail.index` 是
          //    #onRelocate 的内部参数、**没有摊进 detail**，用它一律 undefined → 缓存写不进去。
          // renderer.pages 在分页模式比有效屏数多 2（前后各一屏 padding）、滚动模式不多，要区分。
          const sec = detail.section?.current
          const pg = view.renderer?.pages
          const scrolled = view.renderer?.scrolled
          const eff = Number.isFinite(pg) ? (scrolled ? pg : pg - 2) : 0
          if (typeof sec === 'number' && sec >= 0 && eff > 0) {
            secPages.current.set(sec, eff)
          }
          // 章节名顺手传给顶栏（"剑来2：忽为远行客 · 第二章 先生"）与目录高亮。
          // 有些书的 toc 只覆盖部分节 / 干脆没有 toc，那时是 null —— 两处都不显示，
          // 不编一个假章名出来。
          cbRef.current.onProgress(
            cfiOf(detail),
            Number(detail.fraction) || 0,
            pagePos(view, detail, frameRef.current.cols, secPages.current),
            here,
          )
        })

        // 高亮怎么画由我们定 —— foliate 只提供一个 draw(func) 的口子，
        // 它自己不认识「高亮」是什么。颜色随 annotation 一路带到这里。
        view.addEventListener('draw-annotation', (e: any) => {
          const { draw, annotation } = e.detail ?? {}
          if (!annotation?.color) return
          draw(Overlayer.highlight, { color: annotation.color, padding: 2 })
        })

        // 换了一章 = 换了一张全新的 overlayer，之前画的东西跟着旧页一起没了。
        // 必须在这里重放（为什么不能用 load，见上面 repaint 那段）。
        //
        // 顺手把 overlayer 存下来给朗读用。**同步存是安全的**：这里的 overlayer
        // 虽然还没 attach 到 paginator 上，但它自己的 svg 已经建好了，
        // `add()` 往那个 svg 里塞元素 —— attach 只是把整个 svg 挂进 shadow root。
        // （`addAnnotation` 那条路反而不能这么用，它绕了一圈去看 `#view`。）
        // ⚠️ `e.detail.overlayer` **恒为 undefined** —— 上游只带 `index`
        //（view.js：`this.#emit('create-overlay', { index })`），overlayer 是
        // `#createOverlayer()` 的返回值，由 renderer 的 `create-overlayer`
        // 事件在**这之后**才 attach 上去的。所以老写法
        // `overlayer.current = e.detail?.overlayer ?? null` 只会把常量 null
        // 存进去 → `speechSource().highlight()` 第一句 `if (!ov) return`
        // 每次提前返回 → **朗读有声音、段落会走，但书页上一个高亮都不出现**。
        //
        // 改成从 renderer 拿已 attach 的那份。attach 发生在 emit 之后，
        // 所以要推迟一个微任务再取（同步取到的还是 undefined）。
        view.addEventListener('create-overlay', () => {
          void Promise.resolve().then(() => {
            const attached = view.renderer?.getContents?.()[0]?.overlayer ?? null
            overlayer.current = attached
            repaint()
          })
        })

        // 点在已有高亮上：foliate 做了 hitTest，把命中的 value（就是我们存的 CFI）
        // 抛回来，宿主据此弹出「改想法 / 换色 / 删除」的气泡。
        view.addEventListener('show-annotation', (e: any) => {
          const value = e.detail?.value
          if (typeof value === 'string' && value) cbRef.current.onAnnotationClick?.(value)
        })

        await view.open(file)
        if (cancelled) return

        // 「图在包里、清单里没有」的书要先把清单补齐，否则插图一张都出不来。
        // 必须卡在 open 与 init 之间：resources 是 open 建的，资源是 init 之后才查的。
        // 修不了（非 EPUB、zip 坏了）就按原样读 —— 这是加分项，不该拦住看书。
        try {
          const added = await repairEpubResources(view.book, file)
          if (added) console.info(`补齐清单里缺失的资源 ${added} 项`)
        } catch (e) {
          console.warn('资源清单修复跳过', e)
        }
        if (cancelled) return

        // ⚠️ view.init() 的参数**必须**是对象。
        // foliate 的签名是 `async init({ lastLocation, showTextStart })`，
        // 没有 `= {}` 默认值 —— 传 undefined 会直接抛
        // 「Cannot destructure property 'lastLocation' of 'undefined'」，
        // 表现成「打开 EPUB 失败、白屏」。没有历史进度就传空对象。
        await view.init(initial.current ? { lastLocation: initial.current } : {})
        if (cancelled) return

        // 目录文字先存好：每章 load 时拿它去章里定位标题元素。
        // 展平时用每项目身的 label（最内层文字）—— 正文里标题的 textContent
        // 就是这个，册名/卷名那种父级另算一条，各自都能命中各自的标题。
        headingLabels.current = flattenToc(view.book?.toc).map((t) => t.label)

        // 键盘转发 + 划词监听 + 标题标记：先补挂当前这一页，再跟着后续每次章节加载续挂
        view.renderer?.addEventListener('load', (e: any) => {
          hookKeys(e.detail?.doc)
          hookSelection(e.detail?.doc)
          hookHeadings(e.detail?.doc)
        })
        for (const c of view.renderer?.getContents?.() ?? []) {
          hookKeys(c.doc)
          hookSelection(c.doc)
          hookHeadings(c.doc)
        }

        applyTypography()
        cbRef.current.onToc(flattenToc(view.book?.toc))
        cbRef.current.onReady({
          next: () => void view.next(),
          prev: () => void view.prev(),
          goTo: (locator: string) => void view.goTo(locator),
          // 正文 iframe：翻页时要把「当前这一页」复印到那张纸上。
          // 别家引擎给的是本文档里的节点（克隆即可），唯独 foliate 的正文在
          // iframe 里 —— 那种要换个 document 才抄得动样式，见 pageMirror.ts。
          //
          // ⚠️ 不要用 `view.renderer.document` —— 那个 `document` 属于 paginator 内部的
          // `class View`（paginator.js:200），renderer 本身是 `<foliate-paginator>`（:416），
          // **没有这个属性**。表达式恒为 undefined → pageSource() 恒为 null →
          // PageMirror.sync() 复印件一次都没成功过，纸上永远是空白。
          // foliate 真正对外暴露正文文档的是 getContents()，与上面 hookKeys 同一来源。
          pageSource: () => {
            const doc = view?.renderer?.getContents?.()?.[0]?.doc as Document | undefined
            return (doc?.defaultView?.frameElement ?? null) as HTMLIFrameElement | null
          },
          selectionAnchor,
          paintAnnotations,
          // 选区在书页 iframe 里，宿主文档的 getSelection() 清不掉它
          clearSelection: () => {
            for (const content of view?.renderer?.getContents?.() ?? []) {
              ;(content.doc as Document | undefined)?.getSelection?.()?.removeAllRanges()
            }
          },
          searchBook,
          // 只作废还没跑完的那一轮搜索 —— 我们自己实现的搜索没有往书里加任何高亮层，
          // 所以没有要擦的东西。
          //
          // ⚠️ **不要改回 `view.clearSearch()`**：它内部对每一条搜索结果调
          // `deleteAnnotation` → `addAnnotation`，而那条路上读目录进度同样漏了
          // 可选链（view.js:383）。view 一旦关掉就是和 `search()` 一模一样的崩溃。
          clearSearch: () => {
            findToken.current++
          },
          speechSource,
        })
        setReady(true)
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    })()

    return () => {
      cancelled = true
      // 正在跑的那一轮搜索必须先作废：否则它会继续逐节往下搜，而 view 紧接着就要
      // 被 close() 掉 —— 「搜到一半切书 / 退出阅读页 → 白屏」就是这么来的。
      findToken.current++
      try {
        view?.close()
      } catch {
        /* 尚未初始化 */
      }
      host.innerHTML = ''
      viewRef.current = null
    }
  }, [
    book.id,
    book.title,
    applyTypography,
    hookKeys,
    hookSelection,
    repaint,
    selectionAnchor,
    paintAnnotations,
    searchBook,
    speechSource,
  ])

  useEffect(() => {
    if (ready) applyTypography()
  }, [prefs, frame, ready, applyTypography])

  if (error) return <div className="loading">打开失败：{error}</div>

  /**
   * 宿主宽度**不一定等于纸宽**。
   *
   * 中缝大到 foliate 的五列网格塞不下时（真实下限是 `中缝 ≤ 外白边`，推导见
   * bookFrame.ts 的 build()），宿主必须比纸宽 `2·(中缝 − 外白边)` 才能让外白边
   * 定住。多出来的那两条长在纸外面，被 `.book-frame` / `.reader-host` 的
   * `overflow: hidden` 裁掉 —— 看不见，但「调中缝不动额外留白」靠的就是它。
   *
   * 平时（中缝 ≤ 外白边，也是默认值所在的那一段）hostW === frameW，
   * 这里与旧渲染**逐像素相同**，不存在回归。
   */
  const hostW = frame.hostW
  return (
    <div className="reader-fill">
      {!ready && <div className="loading">正在排版…</div>}
      <div
        ref={hostRef}
        className="reader-fill"
        style={{
          position: 'absolute',
          top: 0,
          height: '100%',
          left: (frame.frameW - hostW) / 2,
          width: hostW,
        }}
      />
    </div>
  )
}
