import { useCallback, useEffect, useMemo, useState } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import type { Book } from './api'
import { api, isReadable } from './api'
import BookGrid from './components/BookGrid'
import SettingsPanel from './components/SettingsPanel'
import Sidebar from './components/Sidebar'
import type { Tab } from './components/Sidebar'
import TitleBar from './components/TitleBar'
import { usePrefs, useResolvedTheme } from './prefs'
import ReaderView from './views/ReaderView'

export default function App() {
  const { prefs } = usePrefs()
  const theme = useResolvedTheme(prefs.theme)

  const [books, setBooks] = useState<Book[]>([])
  const [dirs, setDirs] = useState<string[]>([])
  const [tab, setTab] = useState<Tab>('library')
  const [reading, setReading] = useState<Book | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [bootError, setBootError] = useState<string | null>(null)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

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
      notify(`${book.format.toUpperCase()} 将在 Phase 2 接入，暂时打不开`)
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
        center={tab === 'settings' ? '设置' : tab === 'recent' ? '最近在读' : '书库'}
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
              />
            </div>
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
