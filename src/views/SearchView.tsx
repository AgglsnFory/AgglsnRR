import { useCallback, useEffect, useRef, useState } from 'react'
import type { Book, IndexStatus, SearchHit } from '../api'
import { api } from '../api'

interface Props {
  books: Book[]
  onOpen: (book: Book) => void
  onNotify: (message: string) => void
  /** 切到设置页 —— 索引没建时给一条「去哪儿建」的出路 */
  onGoSettings: () => void
}

/** 片段里的高亮标记，必须与后端 db::search_books 的 char(1)/char(2) 一致 */
const HL = /[\u0001\u0002]/

/**
 * 把 `\u0001…\u0002` 夹住的片段渲染成 <mark>。
 *
 * 用 split 之后按「奇偶交替」判定：split 会把分隔符丢掉，于是
 * 偶数下标是普通文字、奇数下标是被夹住的内容。
 */
function Fragment({ text }: { text: string }) {
  const parts = text.split(HL)
  return (
    <>
      {parts.map((part, i) =>
        // 下标奇偶即「在不在标记里」，key 用下标是安全的（片段整体重渲染）
        i % 2 ? <mark key={i}>{part}</mark> : <span key={i}>{part}</span>,
      )}
    </>
  )
}

export default function SearchView({ books, onOpen, onNotify, onGoSettings }: Props) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [status, setStatus] = useState<IndexStatus | null>(null)
  const [busy, setBusy] = useState(true)
  const inputRef = useRef<HTMLInputElement>(null)

  const refreshStatus = useCallback(() => {
    api
      .indexStatus()
      .then(setStatus)
      .catch(() => {})
  }, [])

  useEffect(() => {
    refreshStatus()
    inputRef.current?.focus()
  }, [refreshStatus])

  /**
   * 输入即搜。150ms 的去抖是给中文输入法留的：拼音打字过程中会连发多次
   * change，每次真去查一遍 FTS 是白烧 IO。
   */
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setHits(null)
      setBusy(false)
      return
    }
    setBusy(true)
    const timer = window.setTimeout(() => {
      api
        .searchLibrary(q)
        .then(setHits)
        .catch((e) => {
          setHits([])
          onNotify(e instanceof Error ? e.message : String(e))
        })
        .finally(() => setBusy(false))
    }, 150)
    return () => window.clearTimeout(timer)
  }, [query, onNotify])

  const byId = useCallback(
    (id: number) => books.find((b) => b.id === id),
    [books],
  )

  const indexed = status?.indexed ?? 0
  const hasIndex = indexed > 0

  const build = async () => {
    setBusy(true)
    try {
      const report = await api.buildIndex()
      refreshStatus()
      // 失败的逐条报出来 —— 只说「失败 3 本」等于没说
      const detail = report.problems.length
        ? `；${report.problems.map((p) => `${p.title}（${p.reason}）`).join('、')}`
        : ''
      onNotify(`索引完成：新增 ${report.indexed} 本，跳过 ${report.skipped} 本${detail}`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="search-view">
      <div className="search-bar">
        <input
          ref={inputRef}
          className="search"
          placeholder="搜书里的内容（也支持搜书名）"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="search-meta">
          {status === null
            ? '正在读取索引…'
            : hasIndex
              ? `已索引 ${indexed} / ${status.books} 本 · ${status.chars.toLocaleString()} 字`
              : '还没有索引'}
        </span>
      </div>

      {!hasIndex && status !== null && (
        <div className="empty">
          <h2>先建立全文索引</h2>
          <p>
            索引是<b>只读</b>地抽一遍每本书的正文，存成一份可搜索的副本。
            <br />
            它不改动、不搬动你的原文件，随时可以清掉。
          </p>
          <div className="search-actions">
            <button className="btn btn-primary" onClick={build} disabled={busy}>
              {busy ? '正在建立索引…' : `建立索引（${status.books} 本）`}
            </button>
            <button className="btn" onClick={onGoSettings}>
              去设置
            </button>
          </div>
        </div>
      )}

      {hasIndex && hits !== null && hits.length === 0 && !busy && (
        <div className="empty">
          <h2>没有匹配</h2>
          <p>换个词试试。两字词、词内片段都能搜到。</p>
        </div>
      )}

      {hits !== null && hits.length > 0 && (
        <div className="hit-list">
          {hits.map((hit) => {
            const book = byId(hit.bookId)
            return (
              <button
                key={hit.bookId}
                className="hit"
                onClick={() => book && onOpen(book)}
                disabled={!book}
                title={book ? `打开《${book.title}》` : '这本书已不在书库里'}
              >
                <div className="hit-head">
                  <span className="hit-title">{hit.title}</span>
                  {hit.author && <span className="hit-author">{hit.author}</span>}
                  <span className="hit-tag">{hit.format.toUpperCase()}</span>
                  <span className="hit-tag">{hit.chars.toLocaleString()} 字</span>
                </div>
                <p className="hit-frag">
                  <Fragment text={hit.fragment} />
                </p>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
