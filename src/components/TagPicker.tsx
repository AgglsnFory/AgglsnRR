import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { Book, Tag } from '../api'
import { api } from '../api'
import { tagHue } from './TagBar'

interface Props {
  book: Book
  /** 书库里已有的全部标签（用来列出可勾选项） */
  tags: Tag[]
  onClose: () => void
  /** 后端返回最新的标签表（含计数），调用方拿去替换状态 */
  onSaved: (tags: Tag[]) => void
  onNotify: (message: string) => void
}

/**
 * 给一本书打标签。
 *
 * **改动即保存**，没有「确定/取消」：勾一个标签是轻操作，为它多设一道确认
 * 只是多一次点击；而误勾的补救也只要再点一下。失败则回滚到点击前的状态，
 * 并把原因说出来 —— 悄悄不生效比报错更让人困惑。
 *
 * 改名 / 删除标签**不在这里**：那是低频且会波及所有书的操作，
 * 放在设置页的「标签管理」里，离这只手远一点。
 */
export default function TagPicker({ book, tags, onClose, onSaved, onNotify }: Props) {
  const [picked, setPicked] = useState<string[]>(book.tags)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const commit = async (next: string[]) => {
    const before = picked
    setPicked(next)
    setBusy(true)
    try {
      onSaved(await api.setBookTags(book.id, next))
    } catch (e) {
      setPicked(before)
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const toggle = (name: string) =>
    void commit(picked.includes(name) ? picked.filter((n) => n !== name) : [...picked, name])

  const create = () => {
    const name = draft.trim()
    if (!name || picked.includes(name)) {
      setDraft('')
      return
    }
    setDraft('')
    void commit([...picked, name])
  }

  // 已经打在这本书上的标签可能不在 `tags` 里（列表还没刷新完），
  // 拼进去一并列出 —— 否则面板一打开就看不见自己刚打的标签
  const known = new Set(tags.map((t) => t.name))
  const extra = picked.filter((n) => !known.has(n))
  const rows = [...tags.map((t) => ({ name: t.name, count: t.count })), ...extra.map((n) => ({ name: n, count: 0 }))]

  return (
    <div className="tag-modal" onClick={onClose}>
      <div className="tag-panel" onClick={(e) => e.stopPropagation()}>
        <div className="tag-panel-head">
          <span className="tag-panel-title">标签</span>
          <span className="tag-panel-book" title={book.path}>
            {book.title}
          </span>
        </div>

        <div className="tag-list">
          {rows.length === 0 && <p className="tag-empty">还没有任何标签。在下面打一个名字就有了。</p>}
          {rows.map(({ name, count }) => (
            <button
              key={name}
              className="tag-row"
              data-on={picked.includes(name)}
              onClick={() => toggle(name)}
            >
              <span className="tag-check" aria-hidden>
                {picked.includes(name) ? '✓' : ''}
              </span>
              <span className="tag-dot" style={{ '--tag-h': tagHue(name) } as CSSProperties} />
              <span className="tag-name">{name}</span>
              {/* 计数只在勾选别的书时才有参考价值；这里显示它顺带告诉用户
                  「这个标签已经用在哪些书上」，避免建出一堆同义标签 */}
              {count > 0 && <span className="tag-count">{count}</span>}
            </button>
          ))}
        </div>

        <div className="tag-new">
          <input
            ref={inputRef}
            className="tag-input"
            placeholder="新标签，回车添加"
            value={draft}
            maxLength={24}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                create()
              }
            }}
          />
          <button className="btn" onClick={create} disabled={busy || !draft.trim()}>
            添加
          </button>
        </div>
      </div>
    </div>
  )
}
