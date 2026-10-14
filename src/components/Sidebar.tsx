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
  // 「设置」原来单独挂在「其他」分组下面。分组标题删掉之后，它就是这列的最后一项
  { key: 'settings', label: '设置', icon: IconSliders },
]

export default function Sidebar({
  tab,
  onTab,
  libraryCount,
  recentCount,
  pendingCount,
  noteCount,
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
      {/* 「书库」与「其他」两个分组**合并**、标题一并删掉（2026-10-14 主人定的）：
          现在「其他」下面只剩「设置」一项，一个单项撑一个分组标题纯属多余，
          而两个标题把5 个入口切成两段，看着像两类不同的东西。
          删掉之后一列到底：书库 → 全文搜索 → 笔记与高亮 → 阅读统计 → 设置。 */}
      {READ_ITEMS.map(renderItem)}
      {pendingCount > 0 && (
        <div className="nav-note" title="这些格式还没接入阅读引擎">
          {`${pendingCount} 本为待支持格式`}
        </div>
      )}
    </aside>
  )
}

/**
 * 「添加图书」「添加目录」两个按钮。**原来在侧栏底部**，现在搬到**顶栏搜索框左边**
 * （2026-10-14 主人定的）。
 *
 * 为什么搬：它们是「往书库里加东西」的入口，而书库页面上方就是搜索框 ——
 * 「往库里加一本」与「在库里找一本」摆在同一条线上才说得通。
 * 侧栏是「去哪一页」的导航，加东西混在里面是另一类事。
 *
 * 顺带删掉了原来底下那句「引用式书库 · 不改动原文件」—— 它讲的是**性质**
 * （不改原文件），而这句话在设置页的书库目录区已经写着，重复一遍只是噪声。
 */
export function AddButtons({
  busy,
  onAddDir,
  onAddFiles,
}: {
  busy: string | null
  onAddDir: () => void
  onAddFiles: () => void
}) {
  return (
    <>
      {/* 「添加图书」在前：「加一本」比「加一整个目录」更常发生 */}
      <button className="topbar-add" onClick={onAddFiles} disabled={!!busy}>
        {busy === BUSY_ADD_FILES ? BUSY_ADD_FILES : '添加图书'}
      </button>
      <button className="topbar-add" onClick={onAddDir} disabled={!!busy}>
        {busy === BUSY_SCAN ? BUSY_SCAN : '添加目录'}
      </button>
    </>
  )
}
