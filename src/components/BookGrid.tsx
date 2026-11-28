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
  const created = useRef(new Map<number, string>())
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
          created.current.set(book.id, url)
          setUrls((prev) => ({ ...prev, [book.id]: url }))
        } catch {
          /* 单本封面失败不影响书架 —— 它会退回生成的封面 */
          failed.current.add(book.id)
        } finally {
          inFlight.current.delete(book.id)
        }
      })()
    }

    // ⚠️ 回收**这一轮已经不在书架上**的封面。
    // 原来只在组件卸载时统一 revoke，而 `books` 一变（重新扫描、移除一本、
    // 切标签页）旧 URL 就再也不管了 —— 每换一次筛选就泄漏一批位图，
    // 几百本（漫画首图往往不小）压着不放。
    const live = new Set(books.map((b) => b.id))
    for (const [id, url] of created.current) {
      if (!live.has(id)) {
        URL.revokeObjectURL(url)
        created.current.delete(id)
      }
    }
    setUrls((prev) => {
      // 顺带把 state 里那些已撤销的条目也摘掉，避免 map 无限增长
      const next: Record<number, string> = {}
      let changed = false
      for (const [k, v] of Object.entries(prev)) {
        if (live.has(Number(k))) {
          next[Number(k)] = v
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [books])

  useEffect(
    () => () => {
      alive.current = false
      created.current.forEach((u) => URL.revokeObjectURL(u))
      created.current.clear()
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
  /** 再开一个窗口，并直接打开这本书 */
  onOpenNewWindow: (book: Book) => void
  /**
   * 设置里「允许多开」关掉时为 false：入口**置灰**而不是隐藏。
   *
   * 隐藏会让人以为「这个功能没了」，置灰 + 一句「设置里已关闭多开」才说得清
   * 是哪儿不对；灰掉的按钮还留在原位，位置感也不会每次随设置跳动。
   */
  multiInstance: boolean
}

/** 书卡右下角那个标签图标 */
const IconTag = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={1.4}>
    <path d="M2.9 7.4V3.4h4l6 6-3.5 3.5z" />
    <circle cx="5.3" cy="5.3" r="0.9" fill="currentColor" stroke="none" />
  </svg>
)

/** 书卡右下角那个「新窗口」图标：两个错开的方框 */
const IconWindow = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={1.4}>
    <rect x="2.2" y="3" width="8.2" height="8.2" rx="1.3" />
    <path d="M5.9 6.4h7.9v7.9H5.9z" />
  </svg>
)

export default function BookGrid({
  books,
  onOpen,
  onRemove,
  onEditTags,
  onOpenNewWindow,
  multiInstance,
}: Props) {
  const covers = useCoverUrls(books)
  // 正在等第二次确认的书 id。点第一下「×」只把它点亮，再点一下才真删。
  const [confirmRemove, setConfirmRemove] = useState<number | null>(null)
  // 确认态的定时器：过了这个时间自动退回常态，避免「点了一下之后卡在半亮状态」
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  /**
   * 右键菜单。`null` = 没开。
   *
   * 记录鼠标坐标而不是「相对第几张卡片」：菜单是 fixed 的，跟着视口走，
   * 书架滚动时它不该跟着卡片跑 —— 那会变成一个飘在半空的框。
   */
  const [menu, setMenu] = useState<{ book: Book; x: number; y: number } | null>(null)

  useEffect(() => {
    if (!menu) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null)
    }
    // 只认 Esc。点别处关闭交给那层透明遮罩 —— 用 document 监听的话，
    // 右键另一张卡片时会先关掉旧菜单、再被新菜单覆盖，顺序上很容易出错。
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [menu])

  const armRemove = (book: Book) => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current)
    setConfirmRemove(book.id)
    confirmTimer.current = setTimeout(() => {
      setConfirmRemove((cur) => (cur === book.id ? null : cur))
    }, 4000)
  }

  const cancelRemove = () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current)
    setConfirmRemove(null)
  }

  // 卸载时清掉定时器，别让它去 setState 一个已卸载的组件
  useEffect(() => () => { if (confirmTimer.current) clearTimeout(confirmTimer.current) }, [])

  const handleRemoveClick = (book: Book) => {
    if (confirmRemove === book.id) {
      cancelRemove()
      onRemove(book)
    } else {
      armRemove(book)
    }
  }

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
            /* 键盘可达：原来只有 onClick，div 不可聚焦、也没有 role ——
               键盘用户**打不开任何一本书**。Enter 与 Space 都触发打开。 */
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onOpen(book)
              }
            }}
            title={`${book.path}\n${humanSize(book.size)}`}
            onContextMenu={(e) => {
              e.preventDefault()
              // 菜单大致 180 宽、170 高，贴到右下角时往回收一点，别跑出窗外
              setMenu({
                book,
                x: Math.min(e.clientX, window.innerWidth - 192),
                y: Math.min(e.clientY, window.innerHeight - 176),
              })
            }}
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
                  title={multiInstance ? '在新窗口打开' : '设置里已关闭「允许多开」'}
                  disabled={!multiInstance}
                  onClick={(e) => {
                    e.stopPropagation()
                    onOpenNewWindow(book)
                  }}
                >
                  <IconWindow />
                </button>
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
                  className="card-tool card-tool-del"
                  /* 如实说明后果：原文件不动，但**这本上的笔记、高亮、书签、
                     阅读进度会一起没了**（库里是 ON DELETE CASCADE）。
                     以前这里写的是「不动原文件」，读起来像是无损失，
                     而这个 × 只有 10px 大、还紧挨着「标签」按钮。 */
                  title={
                    confirmRemove === book.id
                      ? '再点一次就真的移除（笔记与进度会一起删除）'
                      : '从书库移除（原文件不动，但这本书的笔记与进度会一起删除）'
                  }
                  data-armed={confirmRemove === book.id}
                  onClick={(e) => {
                    e.stopPropagation()
                    handleRemoveClick(book)
                  }}
                >
                  {confirmRemove === book.id ? '确定?' : '×'}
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
      {/* 右键菜单。遮罩层负责「点别处关掉」—— 它压在菜单下面、其它一切上面，
          点它就等于点空白；不用 document 监听是为了躲开右键的顺序坑。 */}
      {menu && (
        <>
          <div
            className="ctx-veil"
            onMouseDown={() => setMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu(null)
            }}
          />
          <div className="ctx-menu" style={{ left: menu.x, top: menu.y }} role="menu">
            <button
              role="menuitem"
              onClick={() => {
                setMenu(null)
                onOpen(menu.book)
              }}
            >
              打开
            </button>
            <button
              role="menuitem"
              disabled={!multiInstance}
              title={multiInstance ? undefined : '设置里已关闭「允许多开」'}
              onClick={() => {
                setMenu(null)
                onOpenNewWindow(menu.book)
              }}
            >
              在新窗口打开
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setMenu(null)
                onEditTags(menu.book)
              }}
            >
              编辑标签
            </button>
            <button
              role="menuitem"
              className="ctx-danger"
              /* 右键菜单里点「移除」直接生效 —— 卡片上那个 × 的两段式确认是给
                 误触准备的，而这里要经过「右键 → 瞄准菜单项」两次定位，不算误触。
                 后果照样写在文案里，不让人以为是「关掉窗口」。 */
              onClick={() => {
                setMenu(null)
                onRemove(menu.book)
              }}
            >
              从书库移除（笔记与进度一并删除）
            </button>
          </div>
        </>
      )}
    </div>
  )
}
