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
  /** 输入框里正在打的字。**它就是个输入框** —— 改字不触发检索 */
  const [query, setQuery] = useState('')
  /** 已经**提交**出去、正在查（或查完）的那个词。只有按回车/点搜索才会变 */
  const [q, setQ] = useState('')
  /** 连按两次回车要能重查，但 `setQ` 传同一个值不触发 effect —— 用它捅一下 */
  const [seq, setSeq] = useState(0)
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [status, setStatus] = useState<IndexStatus | null>(null)
  const [busy, setBusy] = useState(true)
  const inputRef = useRef<HTMLInputElement>(null)
  /**
   * 输入法组合状态 —— 回车提交用。
   *
   * 光看 `e.nativeEvent.isComposing` 不够。Windows 上的 Chromium 有个已知毛病：
   * 某些输入法在「回车选词上屏」时 `compositionend` 会**抢在 keydown 之前**触发，
   * 于是那个 keydown 拿到的是 `isComposing === false`，看着就是个普通回车。
   * 而打拼音恰好是中文用户的主路径，一踩就是「刚敲完一个词的拼音就开查」。
   * 所以自己记一份组合状态，再加一小段时间窗兜底。
   */
  const composing = useRef(false)
  /** 最近一次组合结束的时刻（毫秒），配合下面那条 150ms 的窗口用 */
  const composeEndAt = useRef(0)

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
   * 检索。**只在提交后才跑** —— 按回车或点搜索按钮。
   *
   * 这里原来挂着「输入即搜 + 150ms 去抖」，注释写的理由是「给中文输入法留时间」。
   * 那个理由只对了一半：拼音过程中确实会连发 change，但真正的病灶是
   * **用户在打完之前根本不想要结果**。敲「中国」要白查两次 FTS（每次都得扫一遍索引），
   * 用户感觉到的就是打字卡，而真正需要的那一轮还得等他停手。
   *
   * `alive` 这一关跟以前不一样了：去掉 timer 之后，不再有「取消掉还没发出的请求」
   * 这回事，只能靠它挡住**已经发出、但已经过时**的那一轮结果回来覆盖新的。
   */
  useEffect(() => {
    const query = q.trim()
    if (!query) {
      setHits(null)
      setBusy(false)
      return
    }
    let alive = true
    setBusy(true)
    api
      .searchLibrary(query)
      .then((r) => {
        if (alive) setHits(r)
      })
      .catch((e) => {
        if (!alive) return
        setHits([])
        onNotify(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (alive) setBusy(false)
      })
    return () => {
      alive = false
    }
  }, [q, seq, onNotify])

  /**
   * 把输入框里的词提交出去。回车、点按钮都走这里。
   *
   * `seq` 必须跟着动：用户连按两次回车想重查，但 `setQ` 传同一个值不会引起
   * 重渲染，effect 也就不会重跑 —— 计数器就是用来捅这一下的。
   */
  const submit = useCallback(() => {
    const v = query.trim()
    if (!v) return
    setQ(v)
    setSeq((n) => n + 1)
  }, [query])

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
          placeholder="输入关键词，按回车搜索"
          value={query}
          onChange={(e) => {
            const v = e.target.value
            setQuery(v)
            // 删光 = 撤销这次检索，不用再按一次回车 ——
            //「把字删光」在任何搜索框里都是「我不要了」的意思
            if (!v.trim()) setQ('')
          }}
          onCompositionStart={() => {
            composing.current = true
          }}
          onCompositionEnd={() => {
            composing.current = false
            composeEndAt.current = Date.now()
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return
            // 回车才开查 —— 下面两道都是「选词上屏 ≠ 提交」的防护。
            // 中文输入法敲完拼音按回车是选词，不是搜索。不看这两道，
            // 刚打完一个词的拼音就会去扫一遍索引。
            if (e.nativeEvent.isComposing || composing.current) return
            if (Date.now() - composeEndAt.current < 150) return
            e.preventDefault()
            submit()
          }}
        />
        <button
          className="search-go"
          onClick={submit}
          disabled={!query.trim() || busy}
          title="开始搜索（回车）"
        >
          {busy ? '搜索中…' : '搜索'}
        </button>
        <span className="search-meta">
          {status === null
            ? '正在读取索引…'
            : hasIndex
              ? `已索引 ${indexed} / ${status.books} 本 · ${status.chars.toLocaleString()} 字`
              : '还没有索引'}
        </span>
      </div>

      {/* 改成提交制之后，什么都没输的时候整页是空的 —— 这里补一句它到底搜什么。
          「全文检索」和「按书名找书」是两件不同的事，不说清就会有人在这儿找书名。 */}
      {hasIndex && hits === null && (
        <p className="search-tip">
          输入关键词后按回车。这里搜的是<b>正文内容</b> —— 想按书名找书，回书库那页搜。
        </p>
      )}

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
