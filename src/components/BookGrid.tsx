import { useEffect, useRef, useState } from 'react'
import type { Book } from '../api'
import { api, humanSize, isReadable } from '../api'

function useCoverUrls(books: Book[]): Record<number, string> {
  const [urls, setUrls] = useState<Record<number, string>>({})
  const requested = useRef(new Set<number>())
  const created = useRef<string[]>([])

  useEffect(() => {
    const pending = books.filter((b) => b.hasCover && !requested.current.has(b.id))
    if (!pending.length) return
    let cancelled = false
    pending.forEach((b) => requested.current.add(b.id))
    void (async () => {
      for (const book of pending) {
        if (cancelled) return
        try {
          const bytes = await api.getCover(book.id)
          if (!bytes || bytes.byteLength === 0 || cancelled) continue
          const url = URL.createObjectURL(new Blob([bytes]))
          created.current.push(url)
          setUrls((prev) => ({ ...prev, [book.id]: url }))
        } catch {
          /* 单本封面失败不影响书架 */
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [books])

  useEffect(
    () => () => {
      created.current.forEach((u) => URL.revokeObjectURL(u))
      created.current = []
    },
    [],
  )

  return urls
}

interface Props {
  books: Book[]
  onOpen: (book: Book) => void
  onRemove: (book: Book) => void
}

export default function BookGrid({ books, onOpen, onRemove }: Props) {
  const covers = useCoverUrls(books)

  return (
    <div className="grid">
      {books.map((book) => {
        const readable = isReadable(book.format)
        return (
          <div
            key={book.id}
            className="card"
            data-dim={!readable}
            onClick={() => onOpen(book)}
            title={`${book.path}\n${humanSize(book.size)}`}
          >
            <div className="card-cover">
              {covers[book.id] ? (
                <img src={covers[book.id]} alt="" />
              ) : (
                <div className="card-ph">
                  <div style={{ fontSize: 20, opacity: 0.45 }}>▤</div>
                  {book.title.slice(0, 24)}
                </div>
              )}
              <span className="card-badge" data-pending={!readable}>
                {readable ? book.format : '待支持'}
              </span>
              <div className="card-tools">
                <button
                  className="card-tool"
                  title="从书库移除（不动原文件）"
                  onClick={(e) => {
                    e.stopPropagation()
                    onRemove(book)
                  }}
                >
                  ×
                </button>
              </div>
              {book.percent > 0 && (
                <div className="card-progress">
                  <i style={{ width: `${Math.round(book.percent * 100)}%` }} />
                </div>
              )}
            </div>
            <div className="card-title">{book.title}</div>
            <div className="card-sub">{book.author ?? '未知作者'}</div>
          </div>
        )
      })}
    </div>
  )
}
