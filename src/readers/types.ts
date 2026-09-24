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
}
