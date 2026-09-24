import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
// 起别名：本文件里已经有一个 `save`（保存正在编辑的那条），
// 直接 import 会被后面的 const 声明遮蔽掉
import { save as saveDialog } from '@tauri-apps/plugin-dialog'
import type { Annotation } from '../api'
import { api, humanSize } from '../api'
import {
  extensionOf,
  groupByBook,
  renderAnnotations,
  suggestExportName,
} from '../exportAnnotations'
import type { ExportFormat } from '../exportAnnotations'
import { HIGHLIGHT_COLORS } from '../highlight'

type Filter = 'all' | 'highlight' | 'note'

/** 导出菜单的三个文件选项。文案里写清「拿去干什么」—— 
 *  「Markdown / CSV / 纯文本」这三个词本身不解释用途，光看名字选不出来 */
const EXPORT_OPTIONS: { format: ExportFormat; label: string; hint: string; filter: string }[] = [
  { format: 'markdown', label: 'Markdown', hint: '带书名与章节，适合归档', filter: 'Markdown' },
  { format: 'csv', label: '表格 CSV', hint: '一条一行，能直接用 Excel 打开', filter: 'CSV' },
  { format: 'text', label: '纯文本', hint: '只有原文和想法，方便粘贴', filter: '文本文件' },
]

/** 取路径最后一段。Windows 是反斜杠，不能只按 `/` 切 */
const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path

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
  const [menu, setMenu] = useState(false)
  const [exporting, setExporting] = useState(false)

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

  /** 当前筛选命中的条目。**导出用的就是这一份** —— 用户在界面上看到几条，
   *  导出就该是几条，不能偷偷导全量 */
  const filtered = useMemo(() => {
    const list = items ?? []
    if (filter === 'highlight') return list.filter((a) => a.color)
    if (filter === 'note') return list.filter((a) => a.note?.trim())
    return list
  }, [items, filter])

  const groups = useMemo(() => groupByBook(filtered), [filtered])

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

  const doExport = async (format: ExportFormat) => {
    setMenu(false)
    if (filtered.length === 0) {
      onNotify('当前筛选下没有可导出的内容')
      return
    }
    setExporting(true)
    try {
      const option = EXPORT_OPTIONS.find((o) => o.format === format)
      const path = await saveDialog({
        title: '导出批注',
        defaultPath: suggestExportName(format),
        filters: [{ name: option?.filter ?? '文件', extensions: [extensionOf(format)] }],
      })
      // 点了取消是正常操作，不是错误 —— 不该弹一句「已取消」去打扰人
      if (!path) return
      const bytes = await api.writeTextFile(path, renderAnnotations(filtered, format))
      onNotify(`已导出 ${filtered.length} 条 · ${humanSize(bytes)} · ${fileName(path)}`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setExporting(false)
    }
  }

  const doCopy = async () => {
    setMenu(false)
    if (filtered.length === 0) {
      onNotify('当前筛选下没有可导出的内容')
      return
    }
    try {
      await navigator.clipboard.writeText(renderAnnotations(filtered, 'markdown'))
      onNotify(`已复制 ${filtered.length} 条到剪贴板`)
    } catch {
      // WebView 里写剪贴板要同时满足「安全上下文」和「用户手势」，缺一个就抛。
      // 不猜是哪一个，直接给一条走得通的后路。
      onNotify('复制失败 —— 换成「导出文件」吧')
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
      <div className="anno-head">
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

        <div className="anno-export">
          <button
            className="tb-btn"
            data-on={menu}
            disabled={exporting}
            onClick={() => setMenu((v) => !v)}
          >
            导出
          </button>
          {menu && (
            <>
              {/* 透明遮罩：点页面任何地方都先收起菜单，比去监听 document 省事，
                  也顺带挡住了「菜单开着时误点下面某条笔记」 */}
              <div className="export-veil" onClick={() => setMenu(false)} />
              <div className="export-menu">
                <div className="export-head">
                  当前 {filtered.length} 条
                  {filter !== 'all' && '（已按筛选）'}
                </div>
                {EXPORT_OPTIONS.map((o) => (
                  <button
                    key={o.format}
                    className="export-item"
                    onClick={() => void doExport(o.format)}
                  >
                    <span className="export-label">{o.label}</span>
                    <span className="export-hint">{o.hint}</span>
                  </button>
                ))}
                <div className="export-sep" />
                <button className="export-item" onClick={() => void doCopy()}>
                  <span className="export-label">复制到剪贴板</span>
                  <span className="export-hint">Markdown 排版，直接粘贴</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {groups.map((group) => (
        <div className="group" key={group.bookId}>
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
