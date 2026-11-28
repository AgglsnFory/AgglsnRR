import type { Book } from '../api'
import type { Prefs } from '../prefs'
import type { BookFrame } from './bookFrame'

export interface TocItem {
  label: string
  locator: string
  level: number
  /**
   * 目录项的稳定键 —— 与 `ChapterRef.tocKey` 相等就表示「当前就在这一项」。
   *
   * 为什么不直接用 `locator` 比：foliate 那边同一个 xhtml 里的多个锚点、以及
   * 「册名」和「第一章」共用一个文件时，href 会重样；TXT 那边 locator 带着页号
   * （`{c:3,p:2}`），跟目录里 `{c:3,p:0}` 永远不相等。所以让引擎各自给自己一个
   * 与"当前进度"同源的键（foliate 用目录项的扁平 id、TXT 用章序号），比字符串最稳。
   */
  tocKey?: string
}

/**
 * 当前所在章节。顶栏那句位置提示与目录里的「你在这里」共用这一份。
 *
 * 由引擎上报（见 `ReaderProps.onProgress` 的第 4 个参数）——
 * 只有引擎知道自己在哪一节，界面这边拿到的是 locator，反查目录既慢又会错。
 */
export interface ChapterRef {
  /** 完整目录路径，各级用 ` · ` 连接：「剑来2：忽为远行客 · 第二章 先生」 */
  label: string
  /** 对应目录项的 `tocKey`；对不上（书里没有可用目录）时不传，目录就不高亮任何一项 */
  tocKey?: string
}

/**
 * 页脚要显示的页码。
 *
 * `pages` 是**这一屏上从左到右各页的页码**，长度就等于一屏几页：
 * 1 个 = 单页，2 个 = 双页对开。内核只回答「现在看得见的是哪几页」，
 * 至于这两个数字摆在纸上哪个位置，由界面按纸张几何算（见 `ReaderView` 的 `.page-nos`）——
 * 内核不该知道中缝多宽，界面也不该知道日漫是右→左排的。
 *
 * 因此日漫对开时这里给的仍是「屏幕上从左到右」的顺序（那个引擎自己翻过来），
 * 界面照位置贴就行。
 *
 * ⚠️ 可重排格式（EPUB / TXT）**没有固定页码** —— 同一本书在字号 14 和字号 18 下
 * 页数本来就不同。这两个引擎给的是「按当前排版折算的第几页」，
 * 跟 Apple Books 的口径一致：换字号、拉窗口、切到滚动模式之后它都会变。
 * 这是电子书的固有性质，不是 bug，所以页脚不会拿它当「书的属性」存起来。
 */
export interface PagePos {
  /** 这一屏上从左到右各页的页码（从 1 起） */
  pages: number[]
}

export interface ReaderApi {
  next: () => void
  prev: () => void
  goTo: (locator: string) => void
  /**
   * 分页模式下「当前这一幅」的宿主元素 —— 翻页动画照着它复印一份，贴到那张滑走的纸上。
   *
   * 为什么必须由引擎自己给：只有它知道当前这一幅渲染在哪个节点上，而且这个节点
   * **每次翻页都会整个换掉** —— foliate 是一棵书页 iframe、PDF 是 canvas、
   * 漫画是 img、TXT 是一条带 `translateX` 的多列 DOM。界面这边一概不知道。
   *
   * ⚠️ 返回的是**哪一种元素**决定走哪条复印件路线，一家引擎只会给其中一种：
   *
   *   `HTMLIFrameElement`（foliate）     正文在书页 iframe 里 → 把源文档的样式与节点
   *                                      **搬进另一个 iframe**。只有另一个 document 才有
   *                                      天然的样式隔离（继承属性、宿主选择器、主题变量
   *                                      全都进不来），否则复印件会被阅读器的主题搅成
   *                                      另一套排版（见 pageMirror.ts）
   *   其它 `HTMLElement`（TXT/PDF/漫画） 正文就在**本文档**里 → 直接 `cloneNode` 一份，
   *                                      连样式都不用抄：它们本来就吃同一份 styles.css
   *                                      与同一套主题变量，克隆出来落在纸里照样是对齐的
   *
   * ⚠️ 必须是**宿主文档里的元素**。`view.renderer.document` 那种内层 document 不是
   * 元素，别拿它当返回值 —— foliate 走的是
   * `getContents()[0].doc.defaultView.frameElement`。
   *
   * ⚠️ 拿不到就返回 null（还没渲染好、或这个模式下本来就没有「当前一幅」）：
   * 纸上是空的，翻页动画照播 —— 新的一页会从纸让开的空间里露出来，只是纸上没有字。
   * 这**不算**「引擎给不出的能力」要禁用入口的那种情况（划线 / 搜索 / 朗读）：
   * 一张空白纸滑过去仍然是正确的观感，不是"点了没反应"。
   */
  pageSource?: () => HTMLElement | null
  /**
   * 当前选区能不能变成一个可存的定位。
   *
   * 只有 foliate 引擎给得出：它的 CFI 是「第几段第几个字」，换字号、改窗口宽度
   * 之后仍然落回同一句话。PDF 是画布光栅化（没有文字层，压根选不中），
   * TXT 用的是「章节 + 像素」定位，两者都还没有自己的锚点方案 —— 返回 undefined，
   * 界面据此把高亮入口收起来，而不是给一个按下去没反应的按钮。
   */
  selectionAnchor?: () => SelectionAnchor | null
  /**
   * 把批注画到书上。**幂等**，可以整批反复调用：
   * overlayer 只存在于当前渲染的那一页，所以每换一章都要重放一次。
   * 传空数组＝全清。
   */
  paintAnnotations?: (items: PaintItem[]) => void
  /**
   * 清掉正文里的选区。
   * 划词加完高亮之后要用：选区在书页 iframe 里，宿主清不掉它，
   * 留着一片蓝底会盖住刚画上的高亮。
   */
  clearSelection?: () => void
  /**
   * 搜这本书的正文，**边搜边吐**。
   *
   * 为什么用回调而不是「返回一个大数组」：一本 EPUB 要逐节解压、建文档、跑匹配，
   * 全搜完可能要好几秒。等全部搜完才显示第一批结果，用户会以为程序卡死了。
   * 返回的 Promise 结束 = 搜完了，值是找到的条数（到上限就提前结束）。
   *
   * `onHits` **一次给一节的全部命中，不是逐条**：逐条回调会让 React 每命中一次
   * 就重渲染一遍整个阅读页，搜一个常用字就是上千次 —— 那正是要避开的卡。
   *
   * 只有 foliate 引擎有：PDF 是画布光栅化、TXT 没有结构，两者都给不出结果 ——
   * 返回 undefined，界面据此把入口标成「这个格式不支持」，而不是给一个点了没反应的图标。
   */
  searchBook?: (
    query: string,
    onHits: (hits: SearchHit[]) => void,
    /** 每搜完一节报一次：已搜完节数 / 总节数。没有它，搜大书时界面看着像死了 */
    onProgress?: (done: number, total: number) => void,
  ) => Promise<number>
  /**
   * 作废正在跑的那一轮搜索（换关键词、关面板、离开阅读页都该调）。
   *
   * 我们自己的搜索实现**没有往书里加任何高亮层**，所以这里不需要「擦掉画的东西」，
   * 只是让还在跑的循环下一节就停手 —— foliate 那个 `search()` 没有取消的口子，
   * 正是它把「退出阅读页后仍在后台解压全书」变成崩溃的原因。
   */
  clearSearch?: () => void
  /**
   * 朗读这幅正文的入口。
   *
   * 返回 undefined = 这个引擎给不出可念的文本：PDF 是画布光栅化（压根没有文字层），
   * TXT 用的是「章节 + 像素」定位。界面据此把朗读入口收起来，
   * 而不是给一个按下去没反应的按钮 —— 跟划线、搜索的处理一致。
   */
  speechSource?: () => SpeechSource | null
}

/**
 * 朗读用的一节正文。
 *
 * 为什么把「翻章」和「画跟读高亮」交回给引擎，而不是在朗读模块里直接干：
 * 这两件事都要碰 foliate 的内部状态（当前渲染的是哪一节、overlayer 实例在哪儿、
 * 翻页怎么触发）。而「把文档切成段 + 调度播放」是纯逻辑、不认 foliate ——
 * 后者在 `speech.ts` 里，前者留在这个接口后面。
 */
export interface SpeechSource {
  /** 书的语言（BCP47，如 `'zh'`）。挑语音用 —— 拿英文语音念中文出来是一串拼音 */
  lang: string | null
  /** 这一节的正文文档 */
  doc: Document
  /**
   * 现在读到哪儿（foliate 的 relocate 给的 Range，指到当前页开头）。
   * 用来决定**从第几段开始念**。null = 取不到，那就从头念。
   */
  at: Range | null
  /** 翻到下一节并返回它。已经是最后一节就返回 null —— 调用方据此停手 */
  next: () => Promise<SpeechSource | null>
  /** 画出「正在念的这一段」。传 null 清掉 */
  highlight: (range: Range | null) => void
}

/** 一条正文搜索结果 */
export interface SearchHit {
  /** 命中处的 CFI，点这条结果时用它跳过去 */
  cfi: string
  /**
   * 命中处那一小段原文（前文 + 命中 + 后文**拼好的纯文本**）。
   * foliate 给的是 `{ pre, match, post }` 三段，我们在 foliateSearch 里就拼平了 ——
   * 不拼的话界面拿到的是个对象，标关键词那一步会直接崩。
   */
  excerpt: string
  /** 所在章节标题。取不到就是空串（不是所有书都有可用的目录） */
  chapter: string
}

/** 选区换算出来的定位 */
export interface SelectionAnchor {
  /** foliate 的 range CFI */
  locator: string
  /** 所在章节的标题，取不到就是 null */
  chapter: string | null
  /** 在全书中的位置 0~1 */
  percent: number
}

/** 一条要画到书上的批注。字段刻意少 —— 绘制只需要这几样 */
export interface PaintItem {
  /** 库里那条记录的主键，点击高亮时靠它把气泡和记录对上 */
  id: number
  locator: string
  color: string
}

/** 用户在正文里选中的一段文字 */
export interface SelectionPayload {
  /** 去掉首尾空白后的选中文本；空串 = 选区已取消 */
  text: string
  /**
   * 选区在**宿主坐标系**里的矩形，用来把释义卡摆在选区旁边。
   * 取不到（选区在屏幕外、或浏览器没给 rect）时为 null，此时卡片走兜底位置。
   */
  rect: { left: number; top: number; width: number; height: number } | null
}

export interface ReaderProps {
  book: Book
  prefs: Prefs
  /** 由 bookFrame 算出的书页几何，三个引擎共用同一份 */
  frame: BookFrame
  initialLocator: string | null
  /**
   * 报到哪儿了。
   *
   * `pos` 是**页脚要显示的页码**，可给可不给：滚动模式下「翻到第几页」本来
   * 就不成立、固定版式的书在排版完成前也算不出来 —— 那时不传，页脚退回百分比。
   * 进度本身（locator + percent）与它无关，照常上报。
   *
   * `chapter` 是**当前章节**（完整目录路径 + 对应目录项键），给顶栏那句位置提示
   * 和目录面板里的「你在这里」用。不要只传最内层那一级的标签 —— 出版书的目录
   * 是嵌套的，只给「第二章 先生」看不出在第几册、哪一卷。
   * 只有真知道章节的引擎才传（foliate 查目录树、TXT 看自己切出来的章头）；
   * PDF / 漫画根本没有章节的概念，不传 —— 顶栏不显示这一句，目录也不高亮。
   */
  onProgress: (
    locator: string,
    percent: number,
    pos?: PagePos,
    chapter?: ChapterRef | null,
  ) => void
  onReady: (api: ReaderApi) => void
  onToc: (toc: TocItem[]) => void
  /**
   * 划词回调。只有 foliate 引擎给得出来（正文在 iframe 里，要跨 document 取选区）；
   * 其余引擎不传，划词功能对它们就是关闭的。
   */
  onSelect?: (payload: SelectionPayload) => void
  /**
   * 点击了书里已有的某条高亮。foliate 在 overlayer 上做了 hitTest，
   * 命中就带着那条批注的 CFI 抛出来（view.js:395）。
   * 宿主据此弹出「改想法 / 换色 / 删除」的气泡。
   */
  onAnnotationClick?: (locator: string) => void
}
