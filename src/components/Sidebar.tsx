import type { FC } from 'react'

export type Tab = 'library' | 'recent' | 'search' | 'notes' | 'stats' | 'settings'

/**
 * 「添加」那两个动作各自的上屏文案。App 与 Sidebar **共用同一份常量**。
 *
 * 为什么用字符串而不是两个布尔量：这两个值同时就是**按钮上的字** ——
 * 「哪个按钮正在忙」只能由文字本身回答，拆成两个布尔量反而要多维护一张
 * 「谁跟谁配对」的表。改文案也只需要改这一处。
 *
 * ⚠️ 再加添加类动作时，记得在下面也配上，否则那个按钮只会变灰、
 * 不显示「正在……」，用户会以为点了没反应。
 */
export const BUSY_SCAN = '正在扫描…'
export const BUSY_ADD_FILES = '正在添加图书…'

interface Props {
  tab: Tab
  onTab: (tab: Tab) => void
  libraryCount: number
  recentCount: number
  pendingCount: number
  /** 高亮 + 笔记的条数（角标）。0 时不显示 */
  noteCount: number
  busy: string | null
  /** 选一个文件夹，把里面的书都扫进来 */
  onAddDir: () => void
  /** 只加选中的那几本书，不扫描它们所在的目录 */
  onAddFiles: () => void
}

/** 这个动作在忙时按钮上显示进行中的文案，闲时显示它自己的名字 */
const labelOf = (busy: string | null, mine: string, idle: string) => (busy === mine ? mine : idle)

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
  onAddFiles,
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
        {/* 「添加图书」在前：「加一本」是比「加一整个目录」更常发生的动作 */}
        <button className="nav-item nav-action" onClick={onAddFiles} disabled={!!busy}>
          <span className="nav-glyph">{busy === BUSY_ADD_FILES ? '' : '＋'}</span>
          <span className="nav-label">{labelOf(busy, BUSY_ADD_FILES, '添加图书')}</span>
        </button>
        <button className="nav-item nav-action" onClick={onAddDir} disabled={!!busy}>
          <span className="nav-glyph">{busy === BUSY_SCAN ? '' : '＋'}</span>
          <span className="nav-label">{labelOf(busy, BUSY_SCAN, '添加目录')}</span>
        </button>
        <div className="rail-dir">引用式书库 · 不改动原文件</div>
      </div>
    </aside>
  )
}
