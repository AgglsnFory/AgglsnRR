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

/** 已接入阅读引擎的格式。其余格式会被收进书库但标记为「待支持」。 */
export const READABLE_FORMATS = ['epub', 'txt', 'pdf']

export function isReadable(format: string): boolean {
  return READABLE_FORMATS.includes(format)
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
