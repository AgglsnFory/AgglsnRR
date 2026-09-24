import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import type { Annotation } from '../api'
import { api } from '../api'
import { HIGHLIGHT_COLORS } from '../highlight'

type Filter = 'all' | 'highlight' | 'note'

interface Props {
  /** 点条目：打开那本书并跳到这条的位置 */
  onOpen: (bookId: number, locator: string) => void
  onNotify: (message: string) => void
  /** 数据变了 → 让上层刷新侧栏角标 */
  onChanged: () => void
}

/**
 * 跨书的高亮与笔记列表。
 *
 * **按书分组**，组内按时间倒序（后端已经排好，这里不再排一遍）——
 * 同一本书的笔记放在一起才看得出「我读到第几章时都在想什么」，
 * 打散成一条条按时间排列则只剩下一堆孤立的句子。
 *
 * 编辑用**就地展开**而不是弹层：这个页面是「回头整理」的场景，
 * 一屏能看到好几条，弹层会把上下文全挡掉。
 */
export default function AnnotationsView({ onOpen, onNotify, onChanged }: Props) {
  const [items, setItems] = useState<Annotation[] | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [editing, setEditing] = useState<{ id: number; text: string; color: string | null } | null>(
    null,
  )
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setItems(await api.listAnnotations())
  }, [])

  useEffect(() => {
    let alive = true
    api
      .listAnnotations()
      .then((list) => {
        if (alive) setItems(list)
      })
      .catch((e) => {
        if (alive) {
          setItems([])
          onNotify(e instanceof Error ? e.message : String(e))
        }
      })
    return () => {
      alive = false
    }
  }, [onNotify])

  const counts = useMemo(() => {
    const list = items ?? []
    return {
      all: list.length,
      highlight: list.filter((a) => a.color).length,
      note: list.filter((a) => a.note?.trim()).length,
    }
  }, [items])

  const groups = useMemo(() => {
    const list = items ?? []
    const filtered =
      filter === 'highlight'
        ? list.filter((a) => a.color)
        : filter === 'note'
          ? list.filter((a) => a.note?.trim())
          : list
    const map = new Map<number, { title: string; format: string; items: Annotation[] }>()
    for (const item of filtered) {
      let group = map.get(item.bookId)
      if (!group) {
        group = { title: item.bookTitle, format: item.bookFormat, items: [] }
        map.set(item.bookId, group)
      }
      group.items.push(item)
    }
    return [...map.values()]
  }, [items, filter])

  const remove = async (id: number) => {
    try {
      await api.deleteAnnotation(id)
      setEditing(null)
      await load()
      onChanged()
      onNotify('已删除')
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    }
  }

  const save = async () => {
    if (!editing) return
    const text = editing.text.trim()
    // 高亮和想法都空 = 这条记录没有存在理由。用户把两样都清掉的意思就是「不要了」
    if (!editing.color && !text) {
      await remove(editing.id)
      return
    }
    setBusy(true)
    try {
      await api.setAnnotationNote(editing.id, text || null)
      await api.setAnnotationColor(editing.id, editing.color)
      setEditing(null)
      await load()
      onChanged()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (items === null) return <div className="loading">正在读取…</div>

  if (items.length === 0) {
    return (
      <div className="empty">
        <h2>还没有高亮或笔记</h2>
        <p>
          打开一本书，选中一段文字，浮层上就能划高亮或写点什么。
          <br />
          它们会全部汇总到这里，点一条就能跳回书里的原处。
        </p>
      </div>
    )
  }

  const FILTERS: { key: Filter; label: string; n: number }[] = [
    { key: 'all', label: '全部', n: counts.all },
    { key: 'highlight', label: '高亮', n: counts.highlight },
    { key: 'note', label: '笔记', n: counts.note },
  ]

  return (
    <div className="annos">
      <div className="anno-filter">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            className="anno-chip"
            data-on={filter === f.key}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
            <span className="anno-n">{f.n}</span>
          </button>
        ))}
        {/* 「高亮 + 笔记」的那条在两边都会出现，所以两个数之和不等于总数。
            不解释一句的话，用户会以为是算错了。 */}
        <span className="anno-hint">
          一条记录可以既有高亮又有笔记，所以上面两个数之和可能大于总数
        </span>
      </div>

      {groups.map((group) => (
        <div className="group" key={group.items[0].bookId}>
          {/* 复用设置页那套 group-head，只是把内边距调小一点 —— 一行标题在
              列表页里占 14px 顶白太空，而这里一屏要放下好几组 */}
          <div className="group-head anno-group-title">
            <span className="anno-book">{group.title}</span>
            <span className="anno-book-meta">
              {group.format.toUpperCase()} · {group.items.length} 条
            </span>
          </div>
          {group.items.map((item) => {
            const open = editing?.id === item.id
            return (
              <div className="anno-row" key={item.id}>
                <button
                  className="anno-main"
                  onClick={() => (open ? undefined : onOpen(item.bookId, item.locator))}
                >
                  {item.excerpt && (
                    <span className="anno-excerpt">
                      {item.color && (
                        <i
                          className="anno-swatch"
                          style={{ '--hl': item.color } as CSSProperties}
                        />
                      )}
                      {item.excerpt}
                    </span>
                  )}
                  {!item.excerpt && <span className="anno-excerpt anno-bare">（随手记）</span>}
                  {item.note && <span className="anno-note">{item.note}</span>}
                  <span className="anno-meta">
                    {item.chapter ?? `${Math.round(item.percent * 100)}%`} ·{' '}
                    {new Date(item.createdAt).toLocaleDateString('zh-CN')}
                  </span>
                </button>

                <div className="anno-tools">
                  {open ? (
                    <>
                      <button className="tb-btn" onClick={() => void save()} disabled={busy}>
                        保存
                      </button>
                      <button className="tb-btn" onClick={() => setEditing(null)}>
                        取消
                      </button>
                      <button className="tb-btn tb-danger" onClick={() => void remove(item.id)}>
                        删除
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        className="tb-btn"
                        onClick={() =>
                          setEditing({ id: item.id, text: item.note ?? '', color: item.color })
                        }
                      >
                        编辑
                      </button>
                      <button className="tb-btn" onClick={() => onOpen(item.bookId, item.locator)}>
                        回到书上
                      </button>
                    </>
                  )}
                </div>

                {open && editing && (
                  <div className="anno-edit">
                    <textarea
                      className="note-input"
                      autoFocus
                      placeholder="这一段让你想到什么？"
                      value={editing.text}
                      onChange={(e) =>
                        setEditing((cur) => (cur ? { ...cur, text: e.target.value } : cur))
                      }
                    />
                    <div className="anno-edit-foot">
                      <span className="sel-label">高亮</span>
                      {HIGHLIGHT_COLORS.map((c) => (
                        <button
                          key={c.value}
                          className="hl-dot"
                          data-on={editing.color === c.value}
                          style={{ '--hl': c.value } as CSSProperties}
                          title={`${c.name}色高亮`}
                          aria-label={`${c.name}色高亮`}
                          onClick={() =>
                            setEditing((cur) =>
                              cur ? { ...cur, color: cur.color === c.value ? null : c.value } : cur,
                            )
                          }
                        />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}
