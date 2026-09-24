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

/**
 * 一条全文检索结果 —— **按书聚合**，每本只给一段最佳片段。
 *
 * `fragment` 里用 `\u0001` / `\u0002` 夹住命中的词（见后端 db::search_books）。
 * 刻意不用 `<mark>`：片段取自书里的正文，里面完全可能有 `<` 之类的字符，
 * 走 innerHTML 渲染就等于把书的内容当 HTML 执行。前端按标记切段、
 * 用 React 节点画 <mark>，就绕开了这件事。
 */
export interface SearchHit {
  bookId: number
  title: string
  author: string | null
  format: string
  chars: number
  fragment: string
}

export interface IndexStatus {
  books: number
  indexed: number
  chars: number
}

export interface IndexReport {
  indexed: number
  skipped: number
  failed: number
  problems: { title: string; reason: string }[]
}

// ---- 离线词典 ----

export interface DictBook {
  name: string
  entries: number
}

export interface DictStatus {
  books: DictBook[]
  entries: number
}

export interface DictReport {
  book: string
  entries: number
  /** 同名词典再次导入时被替换掉的旧条目数 */
  replaced: number
}

/** 放在 `data/dict` 下、可以直接点一下导入的词典源文件 */
export interface DictFile {
  name: string
  path: string
  bytes: number
}

/** 源文件已经不在的书（书库清理用） */
export interface MissingBook {
  id: number
  title: string
  /** 原来的绝对路径 —— 给用户判断「是不是移动硬盘没插」 */
  path: string
}

export interface CleanupReport {
  removed: number
  titles: string[]
}

/** 一部词典对一个词的解释。装了多部词典就会有多条。 */
export interface LookupEntry {
  /** 这部词典自己的名字（卡片上按词典分块） */
  book: string
  /** 词典里真正命中的词条。查 running 命中 run 时这里是 run */
  entry: string
  /** 音标 / 拼音。朗道写作 /ˈʃædəʊ/ 那种音标，现代汉语词典是 xuéxí */
  phonetic: string | null
  body: string
  /** true = 命中的是「原词的变体或前缀」，界面要如实说明 */
  approximated: boolean
}

export interface Lookup {
  /** 用户划出来的原词 */
  word: string
  /**
   * 每部词典各一条，**全部返回**。
   * 顺序由后端定：有中文释义的排前面（划中文词时拼音与注释才在最上面）。
   */
  entries: LookupEntry[]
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
  /** 源文件已经不在的书。只查不改 —— 界面拿它做确认清单 */
  missingBooks: () => invoke<MissingBook[]>('missing_books'),
  /** 真正清掉上面那批。返回清了几本、都是哪些 */
  cleanMissingBooks: () => invoke<CleanupReport>('clean_missing_books'),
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

  // ---- 全文检索 ----
  /** 建索引（增量）。`force` 忽略已有索引全部重抽。 */
  buildIndex: (force = false) => invoke<IndexReport>('build_index', { force }),
  indexStatus: () => invoke<IndexStatus>('index_status'),
  /** 清空索引。纯产物，书和进度都不动。 */
  clearIndex: () => invoke<number>('clear_index'),
  searchLibrary: (query: string, limit = 80) =>
    invoke<SearchHit[]>('search_library', { query, limit }),

  // ---- 离线词典 ----
  dictStatus: () => invoke<DictStatus>('dict_status'),
  /** 导入一部 TSV 词典（tools/stardict2tsv.py 的产物）。同名词典整部替换。 */
  importDict: (path: string) => invoke<DictReport>('import_dict', { path }),
  removeDict: (book: string) => invoke<number>('remove_dict', { book }),
  /** 查不到返回 null —— 「词典里没这个词」是正常结果，不是错误 */
  lookupWord: (word: string) => invoke<Lookup | null>('lookup_word', { word }),
  /** 扫 data/dict 下现成的 TSV，设置页列出来一键导入 */
  listDictFiles: () => invoke<DictFile[]>('list_dict_files'),
}

export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
