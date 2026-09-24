import { useEffect, useState } from 'react'
import type { ReadingStats } from '../api'
import { api } from '../api'

interface Props {
  onOpenBook: (bookId: number) => void
  onGoNotes: () => void
}

/** 时长说人话。统计里最小的有意义的量级是分钟，秒只在不到一分钟时出现。 */
function humanDuration(seconds: number): string {
  if (seconds <= 0) return '0'
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours < 24) return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`
  const days = Math.floor(hours / 24)
  const restH = hours % 24
  return restH ? `${days} 天 ${restH} 小时` : `${days} 天`
}

/** 柱状图里每根柱子垂直方向的留白：全 0 的日子画一条贴底细线，而不是没有柱。 */
function barHeight(seconds: number, max: number): string {
  if (max <= 0) return '0%'
  if (seconds <= 0) return '2px'
  return `${Math.max(4, Math.round((seconds / max) * 100))}%`
}

export default function StatsView({ onOpenBook, onGoNotes }: Props) {
  const [stats, setStats] = useState<ReadingStats | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    api
      .readingStats(14)
      .then((s) => {
        if (alive) setStats(s)
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      alive = false
    }
  }, [])

  if (error) {
    return (
      <div className="empty">
        <h2>统计读不出来</h2>
        <p>{error}</p>
      </div>
    )
  }
  if (!stats) return <div className="loading">正在汇总…</div>

  const maxDay = Math.max(...stats.daily.map((d) => d.seconds), 0)
  const nothingYet = stats.totalSeconds === 0 && stats.totalBooks === 0

  if (nothingYet) {
    return (
      <div className="empty">
        <h2>还没有可统计的东西</h2>
        <p>
          添加一个电子书目录，然后打开一本读一会儿。
          <br />
          统计只累计你<b>真正在翻页</b>的时间，挂着不动的那些不会算进去。
        </p>
      </div>
    )
  }

  return (
    <div className="stats">
      <div className="stat-cards">
        <div className="stat-card">
          <span className="stat-label">今天</span>
          <span className="stat-value">{humanDuration(stats.todaySeconds)}</span>
          {stats.streakDays > 1 && (
            <span className="stat-foot">连续 {stats.streakDays} 天</span>
          )}
        </div>
        <div className="stat-card">
          <span className="stat-label">近 7 天</span>
          <span className="stat-value">{humanDuration(stats.weekSeconds)}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">本月</span>
          <span className="stat-value">{humanDuration(stats.monthSeconds)}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">累计</span>
          <span className="stat-value">{humanDuration(stats.totalSeconds)}</span>
        </div>
      </div>

      <div className="group">
        <div className="group-head">最近 14 天</div>
        <div className="chart">
          {stats.daily.map((d, i) => (
            <div
              key={d.day}
              className="chart-col"
              // 每根柱子自己带 title：不引图表库，悬停看数值够用了
              title={`${d.day} · ${humanDuration(d.seconds)}`}
            >
              <div className="chart-track">
                <i style={{ height: barHeight(d.seconds, maxDay) }} data-zero={d.seconds <= 0} />
              </div>
              {/* 只给首、中、末标日期 —— 14 个日期全写出来会挤成一团 */}
              <span className="chart-tick">
                {i === 0 || i === stats.daily.length - 1 || i === Math.floor(stats.daily.length / 2)
                  ? d.day.slice(5)
                  : ''}
              </span>
            </div>
          ))}
        </div>
        <p className="stat-note">
          柱高按这 14 天里最长的一天归一。只计入有翻页或操作的时间，挂着不动不计。
        </p>
      </div>

      {stats.topBooks.length > 0 && (
        <div className="group">
          <div className="group-head">读得最久的书</div>
          <div className="stat-rows">
            {stats.topBooks.map((b) => (
              <button key={b.id} className="stat-row" onClick={() => onOpenBook(b.id)}>
                <span className="stat-row-title">{b.title}</span>
                <span className="stat-row-meta">
                  {b.percent >= 0.99
                    ? '已读完'
                    : b.percent > 0.005
                      ? `${Math.round(b.percent * 100)}%`
                      : '未开始'}
                </span>
                <span className="stat-row-value">{humanDuration(b.seconds)}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="group">
        <div className="group-head">书库</div>
        <div className="stat-grid">
          <div className="stat-cell">
            <b>{stats.totalBooks}</b>
            <span>本藏书</span>
          </div>
          <div className="stat-cell">
            <b>{stats.readingBooks}</b>
            <span>在读</span>
          </div>
          <div className="stat-cell">
            <b>{stats.finishedBooks}</b>
            <span>读完</span>
          </div>
          <button className="stat-cell stat-cell-btn" onClick={onGoNotes}>
            <b>{stats.annotationCount}</b>
            <span>高亮与笔记</span>
          </button>
          <div className="stat-cell">
            <b>{stats.indexedBooks}</b>
            <span>已建索引</span>
          </div>
          <div className="stat-cell">
            <b>{stats.indexedChars >= 10000 ? `${(stats.indexedChars / 10000).toFixed(1)} 万` : stats.indexedChars}</b>
            <span>索引字数</span>
          </div>
        </div>

        {stats.formats.length > 0 && (
          <div className="stat-formats">
            {stats.formats.map((f) => (
              <span key={f.format} className="stat-format">
                {f.format.toUpperCase()}
                <b>{f.count}</b>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
