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
