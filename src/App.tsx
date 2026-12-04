import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import type { Book, Tag } from './api'
import { INDEXED_EXTENSIONS, api, isReadable } from './api'
import BookGrid from './components/BookGrid'
import SettingsPanel from './components/SettingsPanel'
import Sidebar, { AddButtons, BUSY_ADD_FILES, BUSY_SCAN } from './components/Sidebar'
import type { Tab } from './components/Sidebar'
import TagBar from './components/TagBar'
import TagPicker from './components/TagPicker'
import TitleBar from './components/TitleBar'
import { readerColorVars } from './palette'
import { readerColors, usePrefs, useResolvedTheme } from './prefs'
import { LIBRARY_SORTS, compareBooks } from './librarySort'
import type { LibrarySort } from './librarySort'
import AnnotationsView from './views/AnnotationsView'
import ReaderView from './views/ReaderView'
import SearchView from './views/SearchView'
import StatsView from './views/StatsView'

/** 自定义配色要覆盖的那几个变量（取值无关，只为拿到键名）。
 * 必须把 accent 也传进去，否则 `--reader-accent` 不在清理名单里，
 * 从自定义切回内置主题时会残留上一个纸色的强调色。 */
const READER_VAR_KEYS = Object.keys(readerColorVars('#ffffff', '#000000', '#000000'))

/**
 * 顶栏中间那行字。**全部留空**（2026-10-14 主人定的）。
 *
 * 理由：进到某一页之后，左侧侧栏那一项已经是**高亮**状态 —— 当前在哪一页
 * 侧栏已经写着，再用顶栏重复一遍是同一句话说两遍。而顶栏是常驻的，空着更安静。
 *
 * ⚠️ 所以这张表现在全空，是**有意留着的占位**：将来加新页签时，
 * 这里的值该填什么，得先问主人一句「这一页顶栏要不要写字」——
 * 别看到别的页签有值就顺手填上。
 *
 * `TitleBar` 的 `center` 本来就是可选的（`center?: string`），空着整块不渲染。
 * 所以给空串比「不传 center」更明确：这是**决定**，不是漏了。
 */
const TAB_TITLE: Record<Tab, string> = {
  library: '',
  recent: '',
  search: '',
  notes: '',
  stats: '',
  settings: '',
}

export default function App() {
  const { prefs, update } = usePrefs()
  const theme = useResolvedTheme(prefs.theme, prefs.paperColor)

  const [books, setBooks] = useState<Book[]>([])
  const [dirs, setDirs] = useState<string[]>([])
  const [tags, setTags] = useState<Tag[]>([])
  /** 高亮 + 笔记的**记录**条数（侧栏角标）。一条「高亮 + 想法」只算一条 */
  const [noteCount, setNoteCount] = useState(0)
  const [tab, setTab] = useState<Tab>('library')
  const [reading, setReading] = useState<Book | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [bootError, setBootError] = useState<string | null>(null)
  /** 书库按标签筛。null = 不筛 */
  const [tagFilter, setTagFilter] = useState<string | null>(null)
  /** 正在改标签的那本书。null = 面板关着 */
  const [editingTags, setEditingTags] = useState<Book | null>(null)

  /**
   * 自定义配色：阅读区那几个变量以内联 CSS 变量写在 <html> 上。
   *
   * 「自定义」故意**不**做成第六个 [data-theme] 块 —— 整套应用配色有几十个令牌
   * （侧栏、设置面板、边框、强调色…），再抄一份必然跟其它主题漂移。
   * 它只按纸色明暗借 light / dark 当底座，再用内联变量盖住阅读区那四个
   * —— 内联优先级高于选择器，正好压住底座，不用打补丁。
   *
   * 用 layout effect（而非 useEffect）是为了在**绘制前**落定：
   * 否则拖动取色器时纸张会闪一帧上一次的颜色。
   *
   * 注意书页内部（foliate 的 iframe）不靠这里生效 —— 它由 readerColors() 直接
   * 从 prefs 推导，因为子组件的 effect 比这里早跑，读 DOM 会读到上一轮的值。
   */
  const readerVars = useMemo(() => {
    if (prefs.theme !== 'custom') return null
    const { paper, ink, accent } = readerColors(prefs)
    return readerColorVars(paper, ink, accent)
  }, [prefs])

  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme
    for (const key of READER_VAR_KEYS) root.style.removeProperty(key)
    if (readerVars) {
      for (const [key, value] of Object.entries(readerVars)) root.style.setProperty(key, value)
    }
  }, [theme, readerVars])

  const notify = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), 2800)
  }, [])

  /**
   * 一次把书库、扫描目录、标签表、批注计数都拿回来。
   *
   * 合在一起是因为它们**总是一起变**：读完一本书回来，进度变了、批注数变了、
   * 标签计数也可能变了。分四次各刷各的，就会出现「侧栏角标是新的、书架还是旧的」
   * 这种半新半旧的中间态。
   */
  const refresh = useCallback(async () => {
    const [list, scanDirs, tagList, counts] = await Promise.all([
      api.listBooks(),
      api.listScanDirs(),
      api.listTags(),
      api.annotationCounts(),
    ])
    setBooks(list)
    setDirs(scanDirs)
    setTags(tagList)
    setNoteCount(counts.total)
  }, [])

  /**
   * 拖进窗口 / 系统里双击 .epub 打开的文件，统一走这一条路入库。
   *
   * 后端已经把三条入口（拖拽、命令行参数、macOS 的 RunEvent::Opened）
   * 汇成一个 `open-files` 事件 + 一份冷启动待处理队列，这里只管消费。
   * 入库沿用 `addBookFiles`（与「添加图书」按钮同一套去重和元数据规则），
   * 所以同一个文件拖两次不会变成两本。
   */
  const addOpenedPaths = useCallback(
    async (paths: string[]) => {
      if (!paths.length) return
      const files = paths.filter((p) => {
        const lower = p.toLowerCase()
        return INDEXED_EXTENSIONS.some((ext) => lower.endsWith(`.${ext}`))
      })
      if (!files.length) {
        notify(paths.length === 1 ? '这个文件格式暂不支持' : '这些文件格式暂不支持')
        return
      }
      try {
        const summary = await api.addBookFiles(files)
        await refresh()
        const extra = summary.failed ? `，另有 ${summary.failed} 个没能加进来` : ''
        notify(`已加入 ${summary.added} 本${extra}`)
      } catch (e) {
        notify(e instanceof Error ? e.message : String(e))
      }
    },
    [notify, refresh],
  )

  useEffect(() => {
    let alive = true
    let unlisten: (() => void) | undefined

    // 冷启动：文件关联把应用拉起来时 React 还没挂载，事件已经发完了。
    // 后端把那一刻的路径攒在 PendingOpenFiles 里，这里来取。
    void api
      .drainOpenFiles()
      .then((paths) => (alive ? addOpenedPaths(paths) : undefined))
      .catch(() => {})

    // 热运行：再拖一个进来、或应用已经开着时从访达双击
    void listen<string[]>('open-files', ({ payload }) => {
      void addOpenedPaths(payload)
    }).then((fn) => {
      if (alive) unlisten = fn
      else fn()
    })

    return () => {
      alive = false
      unlisten?.()
    }
  }, [addOpenedPaths])

  useEffect(() => {
    refresh().catch((e) => setBootError(e instanceof Error ? e.message : String(e)))
  }, [refresh])

  /**
   * 自动同步：开应用时拉一次，关上一本书之后再拉一次。
   *
   * 没有这一步，「多设备同步」就是个半成品 —— 设置页里那个按钮，
   * 谁也不会在读书前后专门去点一下。进度同步的价值恰恰在于**不用想它**。
   *
   * 静默失败：网盘目录还没挂上、另一台没开机、目录暂时被占用，都是常事，
   * 不该每次开应用都弹一条错把人吓一下。真出问题的原话留在设置页的
   * 同步区块里**就地显示**（那里有全文，比一条 toast 有用）。
   */
  const autoSync = useCallback(async () => {
    if (!prefs.syncDir) return
    try {
      await api.syncRun(prefs.syncDir)
    } catch {
      /* 见上 */
    }
  }, [prefs.syncDir])

  useEffect(() => {
    if (!prefs.syncDir) return
    // 先同步再刷新：同步可能把别的设备读到的进度取回来，
    // 书架上那些进度条得跟着变 —— 反过来的话，看的是同步前的旧数
    void (async () => {
      await autoSync()
      await refresh().catch(() => {})
    })()
  }, [autoSync, refresh])

  const addDir = async () => {
    const picked = await open({ directory: true, multiple: false, title: '选择电子书文件夹' })
    if (typeof picked !== 'string') return
    setBusy(BUSY_SCAN)
    try {
      const summary = await api.addScanDir(picked)
      await refresh()
      notify(`新增 ${summary.added} 本，更新 ${summary.updated} 本`)
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  /**
   * 单独加书：**只加选中的那几个文件**，不碰它们所在的目录。
   *
   * 与「添加目录」是两条路，选这个不是为了少点几下，而是为了不给书库留下
   * 不必要的绑定 —— 加一本放在「下载」里的书，不该把整个下载文件夹
   * 索引进来、也不该在以后每次重扫时都跟着算一遍。
   *
   * 这里允许**多选**：选一本就是"单独添加一本"，顺手多选几本也不该被拦。
   * 返回里的 `failed` 是「选进来但不支持 / 读不到」的那几个，如实报出来 ——
   * 选了 5 个只进来 3 个，用户得知道另外 2 个是怎么回事。
   */
  const addFiles = async () => {
    const picked = await open({
      multiple: true,
      title: '选择要添加的图书',
      // 与后端 scanner.rs 的 INDEXED 同一份名单（见 api.ts::INDEXED_EXTENSIONS）
      filters: [{ name: '电子书', extensions: INDEXED_EXTENSIONS }],
    })
    if (!picked) return
    const paths = Array.isArray(picked) ? picked : [picked]
    if (paths.length === 0) return
    setBusy(BUSY_ADD_FILES)
    try {
      const summary = await api.addBookFiles(paths)
      await refresh()
      notify(
        summary.failed > 0
          ? `新增 ${summary.added} 本，更新 ${summary.updated} 本；另有 ${summary.failed} 个没能加进来`
          : `新增 ${summary.added} 本，更新 ${summary.updated} 本`,
      )
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const rescan = async () => {
    setBusy(BUSY_SCAN)
    try {
      const summary = await api.rescanAll()
      await refresh()
      notify(`扫描完成：共 ${summary.indexed} 个文件`)
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const removeDir = async (path: string) => {
    setBooks(await api.removeScanDir(path))
    setDirs(await api.listScanDirs())
    notify('目录已移除（书还在硬盘上）')
  }

  const removeBook = async (book: Book) => {
    setBooks(await api.removeBook(book.id))
    notify('已从书库移除，原文件未动')
  }

  /**
   * 打开一本书。
   *
   * `locator` 是**从笔记列表跳回来**用的：覆盖掉书自己记住的进度位置。
   * 只覆盖内存里这一份 `book`，不动库里的进度 —— 跳过去看一眼就关掉的话，
   * 「继续阅读」不该被这次查看带偏。
   *
   * ⚠️ 但阅读器内部的进度保存仍会照常写入（它是按「你翻到哪儿」记的，
   * 而不是按「你怎么进来的」）。点一条笔记跳过去、又往后读了，位置自然该往后走。
   */
  const openBook = async (book: Book, locator?: string) => {
    if (!isReadable(book.format)) {
      notify(`${book.format.toUpperCase()} 还没接入阅读引擎，暂时打不开`)
      return
    }
    try {
      const opened = await api.openBook(book.id)
      setReading(locator ? { ...opened, locator } : opened)
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e))
    }
  }

  /**
   * 笔记列表 / 统计页只给 id，这里换回 Book。
   * 换不回来通常意味着那本书已经从书库移除（批注跟着 CASCADE 没了），
   * 而列表还留着上一次的快照 —— 说一声比默默什么都不发生好。
   */
  const openById = (bookId: number, locator?: string) => {
    const book = books.find((b) => b.id === bookId)
    if (!book) {
      notify('这本书已经不在书库里了')
      return
    }
    void openBook(book, locator)
  }

  /**
   * 「在新窗口打开」：再启动一份本程序，让它直接翻到这本书。
   *
   * 新窗口是**另一个进程**，不是同一个进程里的第二个 WebviewWindow ——
   * 理由见后端 `open_in_new_window` 的注释：两个窗口同时写同一个 SQLite 时，
   * 单窗口状态机没有答案，分成两个进程反而各走各的老路，不会互相踩。
   */
  const openInNewWindow = async (book: Book) => {
    if (!prefs.multiInstance) {
      notify('设置里关掉了「允许多开」，打开之后才能开新窗口')
      return
    }
    if (!isReadable(book.format)) {
      notify(`${book.format.toUpperCase()} 还没接入阅读引擎，新窗口里也打不开`)
      return
    }
    try {
      await api.openInNewWindow(book.id)
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e))
    }
  }

  /**
   * 本进程是被「在新窗口打开」拉起来的吗？是就直接翻到那本书。
   *
   * `done` 用 ref 而不是 state：书库每次刷新（读完一本书回来、同步完）都会
   * 换一次 `books` 的身份，用 state 记的话第二轮又会把人拽回阅读页。
   */
  const bootedToBook = useRef(false)
  useEffect(() => {
    if (bootedToBook.current || books.length === 0) return
    bootedToBook.current = true
    void (async () => {
      const id = await api.startupBook().catch(() => null)
      if (id == null) return
      const book = books.find((b) => b.id === id)
      if (!book) {
        notify('那个窗口要打开的书已经不在书库里了')
        return
      }
      if (!isReadable(book.format)) {
        notify(`${book.format.toUpperCase()} 还没接入阅读引擎，暂时打不开`)
        return
      }
      try {
        setReading(await api.openBook(book.id))
      } catch (e) {
        notify(e instanceof Error ? e.message : String(e))
      }
    })()
    // openBook / notify 每次渲染都是新的身份，进来的这一趟只跑一次，
    // 把它们列进依赖只会让 effect 反复触发 —— 真正的门闩是上面那个 ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [books])

  const visible = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    // 标签筛选**只在「书库」页生效**：它只在那一页有入口，
    // 若在别的页签还偷偷筛着，「最近在读」就会莫名少几本而用户找不到原因。
    const tagged =
      tagFilter && tab === 'library' ? books.filter((b) => b.tags.includes(tagFilter)) : books
    const base =
      tab === 'recent'
        ? tagged
            .filter((b) => b.lastOpenedAt)
            .sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0))
        : // 先复制再排：tagged 很可能就是 books 本身（没开标签筛选时），
          // 原地 sort 会改到 state 那个数组，React 不会知道，下次 refresh 才「忽然」变回来
          [...tagged].sort((a, b) => compareBooks(a, b, prefs.librarySort))
    if (!keyword) return base
    return base.filter(
      (b) =>
        b.title.toLowerCase().includes(keyword) ||
        (b.author ?? '').toLowerCase().includes(keyword),
    )
  }, [books, tab, query, tagFilter, prefs.librarySort])

  // 阅读态：窗口只由阅读器自己接管，标题栏由 ReaderView 提供
  if (reading) {
    return (
      <div className="shell">
        <ReaderView
          book={reading}
          onClose={() => {
            setReading(null)
            // 读的时候可能加了高亮 / 笔记，也可能攒了阅读时长 ——
            // 回来顺手把角标同步一下，免得刚写的笔记在侧栏上还看不见
            void refresh()
            // 刚读完的这一本，进度与批注都该推给对方了。
            // 放在 refresh 之后跑：同步会动进度，跑完还得再刷一次书架
            void autoSync().then(() => refresh().catch(() => {}))
          }}
          onNotify={notify}
        />
        {toast && <div className="toast">{toast}</div>}
      </div>
    )
  }

  return (
    <div className="shell">
      <TitleBar surface="chrome" center={TAB_TITLE[tab]} />

      <div className="app">
        <Sidebar
          tab={tab}
          onTab={setTab}
          libraryCount={books.length}
          recentCount={books.filter((b) => b.lastOpenedAt).length}
          noteCount={noteCount}
          onNotify={notify}
        />

        <main className="main">
          {tab === 'settings' ? (
            <div className="scroll">
              <SettingsPanel
                dirs={dirs}
                busy={busy}
                onAddDir={addDir}
                onRemoveDir={removeDir}
                onRescan={rescan}
                onBooksChanged={() => void refresh()}
                onNotify={notify}
              />
            </div>
          ) : tab === 'search' ? (
            <SearchView
              books={books}
              onOpen={openBook}
              onNotify={notify}
              onGoSettings={() => setTab('settings')}
            />
          ) : tab === 'notes' ? (
            <div className="scroll">
              <AnnotationsView
                onOpen={openById}
                onNotify={notify}
                onChanged={() => void refresh()}
              />
            </div>
          ) : tab === 'stats' ? (
            <div className="scroll">
              <StatsView onOpenBook={openById} onGoNotes={() => setTab('notes')} />
            </div>
          ) : (
            <>
              <div className="topbar">
                <span className="count">
                  {tab === 'recent' ? `${visible.length} 本在读` : `共 ${visible.length} 本`}
                </span>
                {/* 排序放在「添加」按钮**左侧**：那两个按钮与搜索框之间是靠
                    负 margin 收窄成 6px 的（见 styles.css 的 .topbar-add），
                    插在它们和搜索框中间会把这对关系拆开。
                    只在书库页给：「最近在读」的语义本身就是按打开时间倒序，
                    在那儿再放个排序下拉，等于允许用户把这一页的定义改掉 */}
                {tab === 'library' && (
                  <select
                    className="sort"
                    value={prefs.librarySort}
                    aria-label="排序方式"
                    title="书库排序方式"
                    onChange={(e) => update({ librarySort: e.target.value as LibrarySort })}
                  >
                    {LIBRARY_SORTS.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                )}
                {/* 两个「添加」按钮搬到这里（搜索框左边）了—— 从侧栏底部移过来，
                    见 Sidebar.tsx 里 AddButtons 的注释。书库页才给：
                    在别的页签上加书，那动作离当前语境太远。 */}
                {tab === 'library' && (
                  <AddButtons busy={busy} onAddDir={addDir} onAddFiles={addFiles} />
                )}
                <input
                  className="search"
                  placeholder="搜书名或作者"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>

              {/* 标签栏只挂在书库页。一条标签都没有时 TagBar 自己会 return null，
                  所以这里不用再加一层判断 */}
              {tab === 'library' && (
                <TagBar tags={tags} active={tagFilter} onPick={setTagFilter} />
              )}

              <div className="scroll">
                {bootError ? (
                  <div className="empty">
                    <h2>书库打不开</h2>
                    <p>{bootError}</p>
                  </div>
                ) : books.length === 0 ? (
                  <div className="empty">
                    <h2>书架还是空的</h2>
                    <p>
                      点左下角「添加目录」，选一个放电子书的文件夹。
                      <br />
                      也可以点「添加图书」，只加你选中的那几本，不扫描它所在的目录。
                      <br />
                      App 只扫描建索引，不会改动你的文件。
                    </p>
                    <button className="btn btn-primary" onClick={addDir} disabled={!!busy}>
                      {busy === BUSY_SCAN ? busy : '添加目录'}
                    </button>
                    <button className="btn" onClick={addFiles} disabled={!!busy}>
                      {busy === BUSY_ADD_FILES ? busy : '添加图书'}
                    </button>
                  </div>
                ) : visible.length === 0 ? (
                  <div className="empty">
                    <h2>
                      {tagFilter
                        ? `「${tagFilter}」下还没有书`
                        : tab === 'recent'
                          ? '还没有在读的书'
                          : '没有匹配的书'}
                    </h2>
                    <p>
                      {tagFilter ? (
                        <>
                          点书卡右下角的标签按钮，把书归到这个标签下。
                          <br />
                          也可以直接切回「全部」。
                        </>
                      ) : tab === 'recent' ? (
                        '打开任意一本，它就会出现在这里。'
                      ) : (
                        '换个关键词试试。'
                      )}
                    </p>
                    {tagFilter && (
                      <button className="btn" onClick={() => setTagFilter(null)}>
                        显示全部
                      </button>
                    )}
                  </div>
                ) : (
                  <BookGrid
                    books={visible}
                    onOpen={openBook}
                    onRemove={removeBook}
                    onEditTags={setEditingTags}
                    onOpenNewWindow={openInNewWindow}
                    multiInstance={prefs.multiInstance}
                  />
                )}
              </div>
            </>
          )}
        </main>
      </div>

      {/* 打标签的面板。改动即保存，关掉面板就是确认 —— 所以没有确定按钮 */}
      {editingTags && (
        <TagPicker
          book={editingTags}
          tags={tags}
          onClose={() => setEditingTags(null)}
          onSaved={(next) => {
            setTags(next)
            // 标签表变了，但**书卡上的标签**与「按标签筛」用的是 books 里的 tags，
            // 所以还得再拉一次书库，否则面板里勾了、卡片上却看不见
            void refresh()
          }}
          onNotify={notify}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
