import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { Book } from '../api'
import { api, humanSize, isReadable } from '../api'
import { tagHue } from './TagBar'

/**
 * 逐本各取各的封面，互不牵连。
 *
 * ⚠️ 这里原来是一个「一个 for 循环 + 一个 cancelled 标志」的写法，有个真 bug：
 * `pending.forEach(b => requested.add(b.id))` 在**循环开始前**就把所有 id 记成了
 * 「已请求」，而循环是 `await` 着一本本取的。此时只要 `books` 换了身份（重新扫描、
 * 移除一本书、书库重载都会换），effect 的清理函数就把 `cancelled` 置真 → 循环在
 * 下一次迭代直接 `return` → **剩下那些 id 已在 requested 里、却从没取过** →
 * 它们的封面永远停在灰底占位，非重启应用不能恢复。
 *
 * 所以现在：每本一个独立的请求，没有共享的取消标志，`books` 怎么变都不影响
 * 已经飞出去的那些；失败记进 failed 免得每次都重试同一本。
 */
function useCoverUrls(books: Book[]): Record<number, string> {
  const [urls, setUrls] = useState<Record<number, string>>({})
  const inFlight = useRef(new Set<number>())
  const failed = useRef(new Set<number>())
  const created = useRef<string[]>([])
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    for (const book of books) {
      if (!book.hasCover) continue
      if (inFlight.current.has(book.id) || failed.current.has(book.id)) continue
      inFlight.current.add(book.id)
      void (async () => {
        try {
          const bytes = await api.getCover(book.id)
          if (!bytes || bytes.byteLength === 0) {
            failed.current.add(book.id)
            return
          }
          if (!alive.current) return
          const url = URL.createObjectURL(new Blob([bytes]))
          created.current.push(url)
          setUrls((prev) => ({ ...prev, [book.id]: url }))
        } catch {
          /* 单本封面失败不影响书架 —— 它会退回生成的封面 */
          failed.current.add(book.id)
        } finally {
          inFlight.current.delete(book.id)
        }
      })()
    }
  }, [books])

  useEffect(
    () => () => {
      alive.current = false
      created.current.forEach((u) => URL.revokeObjectURL(u))
      created.current = []
    },
    [],
  )

  return urls
}

/**
 * 由书名算一个稳定的色相：同一本书每次都是同一个颜色，不会刷一次变一个。
 * 只用来给「生成封面」上色，所以不追求区分度，只要求稳定。
 */
function hueOf(book: Book): number {
  const seed = book.title || String(book.id)
  let h = 7
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 360
  return h
}

interface Props {
  books: Book[]
  onOpen: (book: Book) => void
  onRemove: (book: Book) => void
  onEditTags: (book: Book) => void
}

/** 书卡右下角那个标签图标 */
const IconTag = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={1.4}>
    <path d="M2.9 7.4V3.4h4l6 6-3.5 3.5z" />
    <circle cx="5.3" cy="5.3" r="0.9" fill="currentColor" stroke="none" />
  </svg>
)

export default function BookGrid({ books, onOpen, onRemove, onEditTags }: Props) {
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
                /* 没有封面就现生成一张：书名 + 作者 + 由书名定色的书脊。
                   txt / mp3 天生没有封面，图少的 EPUB 里也常常一张图都没有 ——
                   这些书原来是一块灰底，摆在书架上看着像「读不出来」，
                   而不是「这本书本来就没封面」。 */
                <div className="card-ph" style={{ '--ph-h': hueOf(book) } as CSSProperties}>
                  <span className="card-ph-title">{book.title}</span>
                  <span className="card-ph-author">
                    {book.author || book.format.toUpperCase()}
                  </span>
                </div>
              )}
              <span className="card-badge" data-pending={!readable}>
                {readable ? book.format : '待支持'}
              </span>
              <div className="card-tools">
                <button
                  className="card-tool"
                  title="标签"
                  onClick={(e) => {
                    e.stopPropagation()
                    onEditTags(book)
                  }}
                >
                  <IconTag />
                </button>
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
            {/* 书卡上只给前两个 + 一个「+N」。标签是分类线索，不是清单 ——
                一排刷屏的标签会让书架看着像文件夹，要点开面板才看全 */}
            {book.tags.length > 0 && (
              <div className="card-tags">
                {book.tags.slice(0, 2).map((name) => (
                  <span
                    key={name}
                    className="card-tag"
                    style={{ '--tag-h': tagHue(name) } as CSSProperties}
                  >
                    {name}
                  </span>
                ))}
                {book.tags.length > 2 && <span className="card-tag card-tag-more">+{book.tags.length - 2}</span>}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
