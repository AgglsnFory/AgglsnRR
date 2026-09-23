import { invoke } from '@tauri-apps/api/core'

export interface Book {
  id: number
  path: string
  format: string
  title: string
  author: string | null
  size: number
  hasCover: boolean
  percent: number
  locator: string | null
  addedAt: number
  lastOpenedAt: number | null
}

export interface Bookmark {
  id: number
  bookId: number
  locator: string
  label: string | null
  percent: number
  createdAt: number
}

export interface ScanSummary {
  added: number
  updated: number
  indexed: number
  failed: number
}

// ---- 阅读引擎分组 ----
// 四类格式走四条路，路由点是 engineOf() / needsConvert()：
//   foliate   zip / PalmDB 容器。foliate 自带 EPUB、MOBI/KF8、FB2、CBZ 解析，
//             而且按**内容**嗅探而不是按扩展名，所以这一组可以直接喂字节流。
//   pdf       pdf.js 逐页光栅化。
//   文本      txt / md / html。后两个的标记由后端先剥掉（见 markup.rs），
//             前端拿到的已经是纯文本。
//   转换      foliate 读不了的，先用 Calibre 的 ebook-convert 转成 EPUB 再读。
export const FOLIATE_FORMATS = ['epub', 'mobi', 'azw3', 'azw', 'prc', 'fb2', 'cbz']
export const PDF_FORMATS = ['pdf']
export const TEXT_FORMATS = ['txt', 'md', 'markdown', 'html', 'htm']
export const CONVERT_FORMATS = ['doc', 'docx', 'rtf', 'odt', 'chm', 'lit']

export type Engine = 'foliate' | 'pdf' | 'text'

/** 已接入阅读引擎的格式。其余格式会被收进书库但标记为「待支持」。 */
export const READABLE_FORMATS = [
  ...FOLIATE_FORMATS,
  ...PDF_FORMATS,
  ...TEXT_FORMATS,
  ...CONVERT_FORMATS,
]

export function isReadable(format: string): boolean {
  return READABLE_FORMATS.includes(format.toLowerCase())
}

/** 这个格式该交给哪个引擎。未知格式回落到 foliate —— 它会自己嗅探内容。 */
export function engineOf(format: string): Engine {
  const f = format.toLowerCase()
  if (PDF_FORMATS.includes(f)) return 'pdf'
  if (TEXT_FORMATS.includes(f)) return 'text'
  return 'foliate'
}

/** 是否必须先过一遍 Calibre。 */
export function needsConvert(format: string): boolean {
  return CONVERT_FORMATS.includes(format.toLowerCase())
}

/** `prepare_book` 的结果。`state` 取值见后端 PrepareResult。 */
export interface PrepareResult {
  state: 'native' | 'cached' | 'converted'
  converter: string | null
}

/** Calibre 探测结果，设置页用它说明「转换引擎到底有没有装好」。 */
export interface ConverterStatus {
  available: boolean
  path: string | null
  formats: string[]
  download: string
}

export const api = {
  listBooks: () => invoke<Book[]>('list_books'),
  openBook: (id: number) => invoke<Book>('open_book', { id }),
  listScanDirs: () => invoke<string[]>('list_scan_dirs'),
  addScanDir: (path: string) => invoke<ScanSummary>('add_scan_dir', { path }),
  removeScanDir: (path: string) => invoke<Book[]>('remove_scan_dir', { path }),
  rescanAll: () => invoke<ScanSummary>('rescan_all'),
  removeBook: (id: number) => invoke<Book[]>('remove_book', { id }),
  readBytes: (id: number) => invoke<ArrayBuffer>('read_book_bytes', { id }),
  readText: (id: number) => invoke<string>('read_book_text', { id }),
  /**
   * 打开前的准备。原生格式是空操作；需要 Calibre 的格式在这里同步转完。
   * 必须在 readBytes 之前调用，否则拿不到转换产物。
   */
  prepareBook: (id: number) => invoke<PrepareResult>('prepare_book', { id }),
  converterStatus: () => invoke<ConverterStatus>('converter_status'),
  clearConverterCache: () => invoke<number>('clear_converter_cache'),
  /** 没有封面时后端返回零长度字节流。 */
  getCover: (id: number) => invoke<ArrayBuffer>('get_cover', { id }),
  saveProgress: (id: number, locator: string | null, percent: number) =>
    invoke<void>('save_progress', { id, locator, percent }),
  listBookmarks: (id: number) => invoke<Bookmark[]>('list_bookmarks', { id }),
  addBookmark: (id: number, locator: string, label: string | null, percent: number) =>
    invoke<number>('add_bookmark', { id, locator, label, percent }),
  deleteBookmark: (bookmarkId: number) => invoke<void>('delete_bookmark', { bookmarkId }),
  getSettings: () => invoke<Record<string, string>>('get_settings'),
  setSetting: (key: string, value: string) => invoke<void>('set_setting', { key, value }),
}

export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
