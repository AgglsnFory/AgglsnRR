import type { FC } from 'react'

export type Tab = 'library' | 'recent' | 'search' | 'notes' | 'stats' | 'settings'

interface Props {
  tab: Tab
  onTab: (tab: Tab) => void
  libraryCount: number
  recentCount: number
  pendingCount: number
  /** 高亮 + 笔记的条数（角标）。0 时不显示 */
  noteCount: number
  busy: string | null
  onAddDir: () => void
}

const GLYPH = {
  strokeWidth: 1.35,
} as const

const IconShelf = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" {...GLYPH}>
    <rect x="2.6" y="2.9" width="10.8" height="10.2" rx="1.7" />
    <path d="M6.1 2.9v10.2" />
  </svg>
)

const IconReading = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" {...GLYPH}>
    <path d="M8 4.5v8.2" />
    <path d="M2.5 3.6h2.9A2.6 2.6 0 0 1 8 5.2a2.6 2.6 0 0 1 2.6-1.6h2.9v7.9h-2.9A2.6 2.6 0 0 0 8 13.1a2.6 2.6 0 0 0-2.6-1.6H2.5z" />
  </svg>
)

const IconSliders = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" {...GLYPH}>
    <path d="M2.4 5.2h11.2M2.4 10.8h11.2" />
    <circle cx="6" cy="5.2" r="1.7" />
    <circle cx="10" cy="10.8" r="1.7" />
  </svg>
)

const IconSearch = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" {...GLYPH}>
    <circle cx="7.1" cy="7.1" r="4.3" />
    <path d="M10.4 10.4l3.1 3.1" />
  </svg>
)

/** 一支笔压着一道横线 —— 「写下来的东西」 */
const IconNote = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" {...GLYPH}>
    <path d="M2.6 10.9l7.3-7.3a1.6 1.6 0 0 1 2.3 2.3l-7.3 7.3-2.9.6z" />
    <path d="M9.6 3.9l2.5 2.5" />
    <path d="M2.6 14.1h10.8" />
  </svg>
)

/** 三根柱子 —— 统计 */
const IconChart = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" {...GLYPH}>
    <path d="M2.6 13.4h10.8" />
    <path d="M4.4 13.4V8.6M8 13.4V3.4M11.6 13.4v-3" />
  </svg>
)

const READ_ITEMS: { key: Tab; label: string; icon: FC }[] = [
  { key: 'library', label: '书库', icon: IconShelf },
  { key: 'recent', label: '最近在读', icon: IconReading },
  { key: 'search', label: '全文搜索', icon: IconSearch },
  { key: 'notes', label: '笔记与高亮', icon: IconNote },
  { key: 'stats', label: '阅读统计', icon: IconChart },
]

export default function Sidebar({
  tab,
  onTab,
  libraryCount,
  recentCount,
  pendingCount,
  noteCount,
  busy,
  onAddDir,
}: Props) {
  const countOf = (key: Tab) =>
    key === 'library'
      ? libraryCount
      : key === 'recent'
        ? recentCount
        : key === 'notes'
          ? noteCount
          : 0

  const renderItem = ({ key, label, icon: Icon }: (typeof READ_ITEMS)[number]) => (
    <button
      key={key}
      className="nav-item"
      data-active={tab === key}
      onClick={() => onTab(key)}
    >
      <span className="nav-glyph">
        <Icon />
      </span>
      <span className="nav-label">{label}</span>
      <span className="nav-count">{countOf(key) || ''}</span>
    </button>
  )

  return (
    <aside className="rail">
      <div className="rail-section">书库</div>
      {READ_ITEMS.map(renderItem)}
      {pendingCount > 0 && (
        <div className="nav-note" title="这些格式还没接入阅读引擎">
          {`${pendingCount} 本为待支持格式`}
        </div>
      )}

      <div className="rail-section">其他</div>
      <button
        className="nav-item"
        data-active={tab === 'settings'}
        onClick={() => onTab('settings')}
      >
        <span className="nav-glyph">
          <IconSliders />
        </span>
        <span className="nav-label">设置</span>
      </button>

      <div className="rail-spacer" />

      <div className="rail-footer">
        <button className="nav-item nav-action" onClick={onAddDir} disabled={!!busy}>
          <span className="nav-glyph">{busy ? '' : '＋'}</span>
          <span className="nav-label">{busy ?? '添加目录'}</span>
        </button>
        <div className="rail-dir">引用式书库 · 不改动原文件</div>
      </div>
    </aside>
  )
}
