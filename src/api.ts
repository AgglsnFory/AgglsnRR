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
  /** 标签名，按名字排序。筛选与书卡显示都用它 */
  tags: string[]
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
// 五类格式走五条路，路由点是 engineOf() / needsConvert()：
//   foliate   zip / PalmDB 容器。foliate 自带 EPUB、MOBI/KF8、FB2 解析，
//             而且按**内容**嗅探而不是按扩展名，所以这一组可以直接喂字节流。
//   comic     漫画包（CBZ / CBR）。CBZ 是 zip、CBR 是 rar，foliate 只吃前者，
//             而且它给不了「右→左翻页」「长条漫」这些漫画才需要的东西，
//             所以单独走一条路（见 readers/ComicReader.tsx 与后端 comic.rs）。
//   pdf       pdf.js 逐页光栅化。
//   文本      txt / md / html。后两个的标记由后端先剥掉（见 markup.rs），
//             前端拿到的已经是纯文本。
//   转换      foliate 读不了的，先用 Calibre 的 ebook-convert 转成 EPUB 再读。
export const FOLIATE_FORMATS = ['epub', 'mobi', 'azw3', 'azw', 'prc', 'fb2']
export const COMIC_FORMATS = ['cbz', 'cbr']
export const PDF_FORMATS = ['pdf']
export const TEXT_FORMATS = ['txt', 'md', 'markdown', 'html', 'htm']
export const CONVERT_FORMATS = ['doc', 'docx', 'rtf', 'odt', 'chm', 'lit']

/**
 * 「添加图书」的文件对话框要列出的扩展名。
 *
 * 与后端 `scanner.rs` 的 `INDEXED` **一一对应**，两边都得改。
 * 不一致的症状很隐蔽：文件明明选得到，加进来之后却标着「待支持格式」。
 */
export const INDEXED_EXTENSIONS = [
  ...FOLIATE_FORMATS,
  'txt',
  'md',
  'markdown',
  'html',
  'htm',
  'pdf',
  ...COMIC_FORMATS,
  ...CONVERT_FORMATS,
  'mp3',
  'm4b',
]

export type Engine = 'foliate' | 'comic' | 'pdf' | 'text'

/** 已接入阅读引擎的格式。其余格式会被收进书库但标记为「待支持」。 */
export const READABLE_FORMATS = [
  ...FOLIATE_FORMATS,
  ...COMIC_FORMATS,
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
  if (COMIC_FORMATS.includes(f)) return 'comic'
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

/** 一次「检查更新」的结果（后端 update.rs 的 UpdateInfo）。 */
export interface UpdateInfo {
  /** 最新版本号（去掉 v 前缀），如 "0.2.0" */
  version: string
  /** release 标题 */
  name: string
  /** release 正文（Markdown） */
  body: string
  /** release 网页地址，永远有 —— 降级时给用户手动打开 */
  pageUrl: string
  /** 安装包直链（.msi/.exe/.dmg/…），没有资产时为 null */
  assetUrl: string | null
  /** 安装包文件名 */
  assetName: string | null
  /** 安装包字节数 */
  assetSize: number | null
  /** true = 可在应用内一键更新；false = 只能下载安装包手动更新 */
  autoUpdate: boolean
}

/** 一键更新进度事件（后端 update.rs 的 UpdateProgress）。 */
export type UpdateProgress =
  | { event: 'started' }
  | { event: 'progress'; downloaded: number; contentLength: number | null }
  | { event: 'downloadFinished' }
  | { event: 'installing' }
  | { event: 'installed' }

/** Calibre 探测结果，设置页用它说明「转换引擎到底有没有装好」。 */
export interface ConverterStatus {
  available: boolean
  path: string | null
  formats: string[]
  download: string
}

// ---- 标签 ----

export interface Tag {
  id: number
  name: string
  /** 挂在这个标签下的书数 */
  count: number
}

// ---- 阅读统计 ----

export interface DayStat {
  /** 本地日期，`YYYY-MM-DD` */
  day: string
  seconds: number
}

export interface BookStat {
  id: number
  title: string
  format: string
  seconds: number
  percent: number
}

export interface FormatStat {
  format: string
  count: number
}

export interface ReadingStats {
  totalSeconds: number
  todaySeconds: number
  /** 近 7 天（含今天） */
  weekSeconds: number
  /** 本自然月 */
  monthSeconds: number
  streakDays: number
  /** 近 N 天逐日时长，**已补零**且以今天结尾 */
  daily: DayStat[]
  topBooks: BookStat[]
  totalBooks: number
  readingBooks: number
  finishedBooks: number
  indexedBooks: number
  indexedChars: number
  formats: FormatStat[]
  annotationCount: number
}

// ---- 批注（高亮 + 笔记）----

/**
 * 一条批注 = 一次标注。有没有高亮看 `color`，有没有想法看 `note`，
 * 两列都可以空。所以「只高亮」「只记一笔」「高亮 + 想法」是同一个类型。
 *
 * 一条「高亮 + 想法」的记录在「高亮」和「笔记」两个筛选里**都会出现** ——
 * 这是刻意的：`counts.highlights + counts.notes` 不等于 `counts.total`。
 */
export interface Annotation {
  id: number
  bookId: number
  bookTitle: string
  bookFormat: string
  /**
   * foliate 的 range CFI，指向「第几段第几个字」而不是页码 ——
   * 换字号、改窗口宽度后仍然落回同一句话。
   */
  locator: string
  /** 划中的原文。不带原文的独立笔记是空串 */
  excerpt: string
  note: string | null
  color: string | null
  chapter: string | null
  percent: number
  createdAt: number
  updatedAt: number
}

export interface NewAnnotation {
  bookId: number
  locator: string
  excerpt: string
  note?: string | null
  color?: string | null
  chapter?: string | null
  percent: number
}

export interface AnnotationCounts {
  total: number
  highlights: number
  notes: number
  books: number
}

export const api = {
  listBooks: () => invoke<Book[]>('list_books'),
  openBook: (id: number) => invoke<Book>('open_book', { id }),
  listScanDirs: () => invoke<string[]>('list_scan_dirs'),
  addScanDir: (path: string) => invoke<ScanSummary>('add_scan_dir', { path }),
  /**
   * 单独添加几本书：只认这几个文件，**不扫描它们所在的目录**。
   *
   * 与 `addScanDir` 的分工见后端 `add_book_files` 的注释。
   * 返回里的 `failed` 包含「选进来的文件不支持 / 读不到」的那几个 ——
   * 会显示给用户，别把它当成"出错"整批放弃。
   */
  addBookFiles: (paths: string[]) => invoke<ScanSummary>('add_book_files', { paths }),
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
  /** SQLite 在线备份（含 WAL），不是裸拷贝文件。返回实际写出的文件路径。 */
  backupLibrary: (path: string) => invoke<string>('backup_library', { path }),
  /** 冷启动由「文件关联 / 拖入」攒下的路径，只在挂载时取一次。 */
  drainOpenFiles: () => invoke<string[]>('drain_open_files'),
  /** 设置页「恢复默认窗口大小」：删掉记忆并当场把窗口摆回 1280×840。 */
  resetWindowBounds: () => invoke<string>('reset_window_bounds'),

  // ---- 窗口与实例 ----
  /**
   * 本次启动要直接打开哪本书。
   *
   * 只有「在新窗口打开」拉起的那份进程才带 `--book <id>`；双击图标正常启动
   * 返回 null，前端照常停在书库。
   */
  startupBook: () => invoke<number | null>('startup_book'),
  /** 再启动一份本程序的进程，并让它直接打开这本书。`null` = 只开一个空窗口 */
  openInNewWindow: (bookId: number | null) => invoke<void>('open_in_new_window', { bookId }),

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

  // ---- 标签 ----
  listTags: () => invoke<Tag[]>('list_tags'),
  /** 同名标签会被复用（后端幂等），不报错 */
  createTag: (name: string) => invoke<Tag>('create_tag', { name }),
  renameTag: (id: number, name: string) => invoke<Tag[]>('rename_tag', { id, name }),
  deleteTag: (id: number) => invoke<Tag[]>('delete_tag', { id }),
  /** `tags` 就是这本书最终的标签集合（整体替换，不是增量） */
  setBookTags: (bookId: number, tags: string[]) =>
    invoke<Tag[]>('set_book_tags', { bookId, tags }),

  // ---- 阅读统计 ----
  /**
   * 上报一次阅读。`seconds` 是**有效**时长（前端只累加用户真在动的时间），
   * 后端不裁空闲 —— 它看不到用户有没有在动。少于 5 秒会被后端丢掉。
   */
  addReadingSession: (session: {
    bookId: number
    startedAt: number
    seconds: number
    fromPercent: number
    toPercent: number
  }) => invoke<void>('add_reading_session', session),
  readingStats: (days = 14) => invoke<ReadingStats>('reading_stats', { days }),

  // ---- 批注（高亮 + 笔记）----
  /** 不传 `bookId` 就是全库的 —— 主页那个列表页要的正是全库。 */
  listAnnotations: (bookId?: number) =>
    invoke<Annotation[]>('list_annotations', { bookId: bookId ?? null }),
  annotationCounts: () => invoke<AnnotationCounts>('annotation_counts'),
  addAnnotation: (item: NewAnnotation) => invoke<Annotation>('add_annotation', { item }),
  setAnnotationNote: (id: number, note: string | null) =>
    invoke<void>('set_annotation_note', { id, note }),
  setAnnotationColor: (id: number, color: string | null) =>
    invoke<void>('set_annotation_color', { id, color }),
  deleteAnnotation: (id: number) => invoke<void>('delete_annotation', { id }),

  // ---- 导出 ----
  /**
   * 把文本写到用户选定的路径。路径来自系统的「另存为」对话框，
   * 后端不自己拼目录 —— 导出到哪儿是用户的权利。返回写进去的字节数。
   */
  writeTextFile: (path: string, contents: string) =>
    invoke<number>('write_text_file', { path, contents }),

  // ---- 交给系统 ----
  /**
   * 用系统默认浏览器打开一个外链（划词浮层上的「网上探索」）。
   *
   * ⚠️ 不能在前面直接写 `window.open`：WebView2 里的新窗口归壳管，
   * 默认既不开系统浏览器、也不开新窗口，只会**什么都没发生**。
   * 后端也只放行 http / https —— 见 `open_external` 的注释。
   */
  openExternal: (url: string) => invoke<void>('open_external', { url }),

  // ---- 检查更新 / 系统 ----
  /**
   * 问 Gitee releases 有没有比当前版本更新的包。
   * 网络失败或仓库私有时 reject —— 前端据此降级成「打开 releases 页」。
   */
  checkUpdate: () => invoke<UpdateInfo | null>('check_update'),
  /** 下载、校验并安装更新，完成后重启应用 */
  installAutoUpdate: () => invoke<void>('install_auto_update'),
  /** 书库数据目录绝对路径（菜单「打开数据目录」用） */
  appDataDir: () => invoke<string>('app_data_dir'),
  /** 用系统文件管理器打开一个目录/文件 */
  revealPath: (path: string) => invoke<void>('reveal_path', { path }),

  // ---- 朗读的声音 ----
  /**
   * 系统语音库。**空数组和报错是两件事**，界面得分开说：
   * 空数组 = 这台机器真的没装语音；报错 = 连系统语音库都问不到。
   *
   * 注意这不是浏览器的 `speechSynthesis.getVoices()` —— 那个在 WebView2 里
   * 永远是空的（微软把语音服务裁了，见 BUG_LIST 的 BUG-4），这里是直接问 Windows。
   */
  ttsVoices: () => invoke<SystemVoice[]>('tts_voices'),
  /**
   * 把一段正文合成成 WAV 字节。
   *
   * 拿到的是 **`ArrayBuffer` 而不是 JSON** —— 后端那条命令返回的是裸二进制。
   * 一段音频几百 KB 到几 MB，走 JSON 会变成一串数字，光序列化就够卡一下。
   */
  ttsSpeak: (text: string, voiceId: string | null, rate: number) =>
    invoke<ArrayBuffer>('tts_speak', { text, voiceId, rate }),

  // ---- 漫画（CBZ / CBR）----
  /**
   * 打开一个漫画包：必要时后端先解压到缓存目录，再回一份排好序的页列表。
   *
   * **这一下可能要好几秒**（整包都要解开），调用方得给出「正在准备」的提示，
   * 不能看着像卡死。命中缓存时是瞬间的。
   */
  comicOpen: (path: string) => invoke<ComicInfo>('comic_open', { path }),
  /**
   * 取一页的图片字节。跟朗读一样是**裸二进制** —— 一页几百 KB 到几 MB，
   * 走 JSON 会变成一串数字的数组。
   */
  comicPage: (dir: string, name: string) => invoke<ArrayBuffer>('comic_page', { dir, name }),
  /** 关书时清掉这本书的解压缓存。删的只是产物，下次打开多等几秒就是了 */
  comicClose: (dir: string) => invoke<void>('comic_close', { dir }),

  // ---- 多设备同步 ----
  /**
   * 给还没算指纹的书算内容指纹。
   *
   * 单独一步、而且可能要跑一阵：它要**读全文**（跨设备认书只能靠内容，
   * 路径和大小都靠不住）。按几百本算就是几十秒到几分钟，所以
   * 调用方必须给出「正在算」的提示，不能看着像卡死。
   */
  syncFingerprint: () => invoke<FingerprintReport>('sync_fingerprint'),
  /** 只看不写地读一遍同步目录。设置页打开时调它 */
  syncStatus: (dir: string) => invoke<SyncReport>('sync_status', { dir }),
  /** 走一遍同步（读所有设备 → 合并 → 回写本机 → 写回自己那份） */
  syncRun: (dir: string) => invoke<SyncReport>('sync_run', { dir }),

  // ---- 划词问 AI ----
  /**
   * 问一句。地址 / Key / 模型由调用方从设置里读出来传进来 —— 后端不存任何凭据，
   * 所以也没有「凭据放在后端哪儿」这回事。
   *
   * **为什么不在这里直接 `fetch`**：WebView2 里页面的来源是
   * `http://tauri.localhost`，对模型服务来说属于跨域，而多数服务不给 CORS 头
   * —— 前端发必然被浏览器挡下，且错误只有一个含糊的 "Failed to fetch"，
   * 用户分不清是网络断了、Key 错了还是模型名写错了。从 Rust 发没有跨域这回事，
   * 服务端返回的原文（「invalid api key」「model not found」）能一路带到界面上。
   */
  aiChat: (args: { base: string; key: string; model: string; messages: ChatMessage[] }) =>
    invoke<string>('ai_chat', { args }),
}

/** 一轮对话。与 OpenAI 的 message 形状一致，后端原样发给服务 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/**
 * 漫画包里的一页。
 *
 * `bytes` 是解压后的大小。现在只用来在调试时一眼看出有没有解出空文件 ——
 * 界面上的占位高度走的是固定比例（见 ComicReader 的 PLACEHOLDER_RATIO）。
 */
export interface ComicPage {
  /** 相对解压目录的路径，带 `/` 分隔。取页时原样回传给后端 */
  name: string
  bytes: number
}

/** `comic_open` 的结果 */
export interface ComicInfo {
  /** 解压落点。取页和关书都要把它传回去 */
  dir: string
  /** **已经排好序**的页。排序在后端做（自然序：`10` 排在 `9` 后面） */
  pages: ComicPage[]
}

/**
 * 参与同步的一台设备。
 *
 * 每台设备在同步目录里占一个 `device-*.json`，各写各的、互不覆盖 ——
 * 所以「有几台设备」是打开目录数文件得出的，不需要任何账号或注册。
 */
export interface SyncDevice {
  id: string
  /** 机器名，给人看的 */
  name: string
  /** 这台设备最后一次写自己那份文件的时间 */
  updatedAt: number
  /** 这台设备上有多少本书参与同步 */
  books: number
  isSelf: boolean
}

/**
 * 「别人有、你这里没有」的一本书。
 *
 * 列出来是为了能照着去把文件拷过来。刻意**不**替用户建一条空记录 ——
 * 书架上多出一本点开就报错的书，比「这本暂时没同步上」难受得多。
 */
export interface SyncMissingBook {
  hash: string
  title: string
  author: string | null
  format: string
  size: number
  /** 哪几台设备上有它 */
  devices: string[]
}

export interface SyncReport {
  /** 本机参与同步的书 */
  books: number
  /** 还没算指纹、这次被跳过的书 */
  pending: number
  /** 这次真正从别人那里取回来的改动条数 */
  pulled: number
  /** 本机记着的记录总数（进度之外的条数，用来看规模） */
  pushed: number
  devices: SyncDevice[]
  missing: SyncMissingBook[]
  /** 同步目录里认不出来的文件。**不是静默跳过**：一个读不进来的文件
   *  会让人以为「都同步好了」，其实那边的东西一件都没过来 */
  problems: string[]
  at: number
}

/** `sync_fingerprint` 的结果 */
export interface FingerprintReport {
  /** 这一趟算好了几本 */
  done: number
  /** 还剩几本没指纹 */
  left: number
  /** 没能算的书与原因（文件没了、读不动…） */
  problems: { title: string; reason: string }[]
}

/**
 * 朗读用的一条声音。
 *
 * **两条通道都产出这个结构**：Windows 那条来自 Rust 那边的系统语音库
 * （`Windows.Media.SpeechSynthesis`），macOS / Linux 那条来自浏览器的
 * `SpeechSynthesisVoice`（字段对不上，在 `speech.ts` 里转一次）。
 * 界面因此不必知道声音是从哪来的。
 *
 * 存进偏好设置的是 `id`；换台机器找不到那一条就退回「自动挑」。
 */
export interface SystemVoice {
  id: string
  name: string
  /** BCP47，如 `zh-CN`。挑语音靠它，不靠名字 */
  lang: string
  /** `男声` / `女声`；系统没给就是空串 */
  gender: string
  /** 是不是系统默认的那一条 */
  default: boolean
}

export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
