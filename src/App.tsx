import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import type { Book } from './api'
import { api, isReadable } from './api'
import BookGrid from './components/BookGrid'
import SettingsPanel from './components/SettingsPanel'
import Sidebar from './components/Sidebar'
import type { Tab } from './components/Sidebar'
import TitleBar from './components/TitleBar'
import { readerColorVars } from './palette'
import { readerColors, usePrefs, useResolvedTheme } from './prefs'
import ReaderView from './views/ReaderView'
import SearchView from './views/SearchView'

/** 自定义配色要覆盖的那几个变量（取值无关，只为拿到键名）。
 * 必须把 accent 也传进去，否则 `--reader-accent` 不在清理名单里，
 * 从自定义切回内置主题时会残留上一个纸色的强调色。 */
const READER_VAR_KEYS = Object.keys(readerColorVars('#ffffff', '#000000', '#000000'))

export default function App() {
  const { prefs } = usePrefs()
  const theme = useResolvedTheme(prefs.theme, prefs.paperColor)

  const [books, setBooks] = useState<Book[]>([])
  const [dirs, setDirs] = useState<string[]>([])
  const [tab, setTab] = useState<Tab>('library')
  const [reading, setReading] = useState<Book | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [bootError, setBootError] = useState<string | null>(null)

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

  const refresh = useCallback(async () => {
    const [list, scanDirs] = await Promise.all([api.listBooks(), api.listScanDirs()])
    setBooks(list)
    setDirs(scanDirs)
  }, [])

  useEffect(() => {
    refresh().catch((e) => setBootError(e instanceof Error ? e.message : String(e)))
  }, [refresh])

  const addDir = async () => {
    const picked = await open({ directory: true, multiple: false, title: '选择电子书文件夹' })
    if (typeof picked !== 'string') return
    setBusy('正在扫描…')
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

  const rescan = async () => {
    setBusy('正在扫描…')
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

  const openBook = async (book: Book) => {
    if (!isReadable(book.format)) {
      notify(`${book.format.toUpperCase()} 还没接入阅读引擎，暂时打不开`)
      return
    }
    try {
      setReading(await api.openBook(book.id))
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e))
    }
  }

  const visible = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const base =
      tab === 'recent'
        ? books
            .filter((b) => b.lastOpenedAt)
            .sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0))
        : books
    if (!keyword) return base
    return base.filter(
      (b) =>
        b.title.toLowerCase().includes(keyword) ||
        (b.author ?? '').toLowerCase().includes(keyword),
    )
  }, [books, tab, query])

  // 阅读态：窗口只由阅读器自己接管，标题栏由 ReaderView 提供
  if (reading) {
    return (
      <div className="shell">
        <ReaderView
          book={reading}
          onClose={() => {
            setReading(null)
            void refresh()
          }}
          onNotify={notify}
        />
        {toast && <div className="toast">{toast}</div>}
      </div>
    )
  }

  return (
    <div className="shell">
      <TitleBar
        surface="chrome"
        center={
          tab === 'settings'
            ? '设置'
            : tab === 'search'
              ? '全文搜索'
              : tab === 'recent'
                ? '最近在读'
                : '书库'
        }
        left={
          <>
            <span className="rail-mark" aria-hidden />
            <span className="brand-name">书架</span>
          </>
        }
      />

      <div className="app">
        <Sidebar
          tab={tab}
          onTab={setTab}
          libraryCount={books.length}
          recentCount={books.filter((b) => b.lastOpenedAt).length}
          pendingCount={books.filter((b) => !isReadable(b.format)).length}
          busy={busy}
          onAddDir={addDir}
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
          ) : (
            <>
              <div className="topbar">
                <span className="count">
                  {tab === 'recent' ? `${visible.length} 本在读` : `共 ${visible.length} 本`}
                </span>
                <input
                  className="search"
                  placeholder="搜书名或作者"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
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
                      App 只扫描建索引，不会改动你的文件。
                    </p>
                    <button className="btn btn-primary" onClick={addDir} disabled={!!busy}>
                      {busy ?? '添加目录'}
                    </button>
                  </div>
                ) : visible.length === 0 ? (
                  <div className="empty">
                    <h2>{tab === 'recent' ? '还没有在读的书' : '没有匹配的书'}</h2>
                    <p>
                      {tab === 'recent' ? '打开任意一本，它就会出现在这里。' : '换个关键词试试。'}
                    </p>
                  </div>
                ) : (
                  <BookGrid books={visible} onOpen={openBook} onRemove={removeBook} />
                )}
              </div>
            </>
          )}
        </main>
      </div>

      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
