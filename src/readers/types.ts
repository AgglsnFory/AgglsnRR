import type { Book } from '../api'
import type { Prefs } from '../prefs'
import type { BookFrame } from './bookFrame'

export interface TocItem {
  label: string
  locator: string
  level: number
}

export interface ReaderApi {
  next: () => void
  prev: () => void
  goTo: (locator: string) => void
  /**
   * 正文所在的 iframe，供翻页动画「复印」当前这一页用。
   * 只有 foliate 引擎有（它把正文放在 iframe 里）；PDF / 纯文本引擎没有，
   * 拿不到就退回原来那张没有内容的纸。
   */
  pageFrame?: () => HTMLIFrameElement | null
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
  onProgress: (locator: string, percent: number) => void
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
