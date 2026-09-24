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

export interface ReaderProps {
  book: Book
  prefs: Prefs
  /** 由 bookFrame 算出的书页几何，三个引擎共用同一份 */
  frame: BookFrame
  initialLocator: string | null
  onProgress: (locator: string, percent: number) => void
  onReady: (api: ReaderApi) => void
  onToc: (toc: TocItem[]) => void
}
