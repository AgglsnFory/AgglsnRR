import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { nativeWindowControls } from '../platform'

type Win = ReturnType<typeof getCurrentWindow>

/**
 * ⚠️ 必须在**用到时**才取窗口，不能写在模块顶层。
 *
 * `getCurrentWindow()` 读的是 `window.__TAURI_INTERNALS__.metadata`，在非 Tauri 环境
 * （浏览器里开 Vite 预览、将来的 Web 构建）里会**同步 throw**。
 * 写在模块顶层等于在「模块求值」阶段就抛 —— 整个模块图加载失败、`#root` 一片空白，
 * 而且下面的 `fire()` 兜不住：它只能接住 promise 的 reject，接不住 import 期的同步抛错。
 * 所以这里缓存 + 吞错，取不到就返回 null，让外壳退化成「没有窗口按钮」而不是白屏。
 */
let cached: Win | null | undefined
function appWindow(): Win | null {
  if (cached === undefined) {
    try {
      cached = getCurrentWindow()
    } catch {
      cached = null
    }
  }
  return cached
}

interface Props {
  /** 左侧：书库态放品牌，阅读态放返回按钮 */
  left?: ReactNode
  /** 中间：当前上下文标题，绝对居中 */
  center?: string
  /** 右侧动作区（窗口按钮之外） */
  right?: ReactNode
  /** chrome = 书库态（与侧栏同色，常驻）；desk = 阅读态（浮在阅读面上，可整条收起） */
  surface?: 'chrome' | 'desk'
  /** 沉浸态：整条滑出画面。由父级在鼠标静止后置为 true */
  hidden?: boolean
}

/** 窗口操作在非 Tauri 环境（例如浏览器里开 Vite）会抛错，一律吞掉，别让外壳崩掉。 */
const fire = (action: () => Promise<unknown>) => {
  void action().catch(() => {})
}

/** 拿到窗口才执行；拿不到（非 Tauri 环境）就当这次点击没发生。 */
const withWin = (fn: (w: Win) => Promise<unknown>) => {
  const w = appWindow()
  if (w) fire(() => fn(w))
}

export default function TitleBar({
  left,
  center,
  right,
  surface = 'chrome',
  hidden = false,
}: Props) {
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    const w = appWindow()
    if (!w) return
    let unlisten: (() => void) | undefined
    const sync = () => {
      void w
        .isMaximized()
        .then((m) => {
          setMaximized(m)
          // 最大化时窗口四角要切回直角（见 styles.css 的「Windows 的窗口圆角」）。
          // 顺手挂在这儿，是因为这个监听本来就有 —— 而标题栏**任何界面下都在**
          // （书库态 surface="chrome"、阅读态 "desk"），不用再起一个。
          document.documentElement.dataset.maximized = String(m)
        })
        .catch(() => {})
    }
    sync()
    void w
      .onResized(sync)
      .then((fn) => {
        unlisten = fn
      })
      .catch(() => {})
    return () => unlisten?.()
  }, [])

  return (
    <header
      className="titlebar"
      data-surface={surface}
      data-hidden={hidden}
      data-tauri-drag-region
      onDoubleClick={() => withWin((w) => w.toggleMaximize())}
    >
      <div className="titlebar-left" data-tauri-drag-region>
        {left}
      </div>

      {/* center 空着就整块不渲染 —— 阅读态的书名已经改走 `left`（跟在左侧按钮后面），
          留一个空的绝对定位块在那儿只是白占一份 DOM */}
      {center && (
        <div className="titlebar-title" data-tauri-drag-region title={center}>
          {center}
        </div>
      )}

      <div className="titlebar-right">
        <div className="titlebar-actions">{right}</div>

        {/* macOS 这边整块不渲染：它用 `titleBarStyle: Overlay`，系统自带红绿灯，
            再画一套就成了**两套关闭按钮**。见 `platform.ts` 的 nativeWindowControls */}
        {!nativeWindowControls && <WinControls maximized={maximized} />}
      </div>
    </header>
  )
}

/**
 * 最小化 / 最大化 / 关闭。
 *
 * Windows / Linux 的窗口是 `decorations: false` 的无边框窗，没有这三个键就**关不掉**。
 * 抽成组件只为一件事：让上面那处「macOS 不渲染」是一个干净的开关，
 * 而不是一个裹着三大块 SVG 的条件表达式。
 */
function WinControls({ maximized }: { maximized: boolean }) {
  return (
    <div className="win-controls">
      <button
        className="win-btn"
        aria-label="最小化"
        title="最小化"
        onClick={() => withWin((w) => w.minimize())}
      >
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden>
          <path d="M1.5 6h9" stroke="currentColor" strokeWidth="1.1" />
        </svg>
      </button>
      <button
        className="win-btn"
        aria-label={maximized ? '还原' : '最大化'}
        title={maximized ? '还原' : '最大化'}
        onClick={() => withWin((w) => w.toggleMaximize())}
      >
        {maximized ? (
          <svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden>
            <rect x="1.2" y="3.2" width="7.2" height="7.2" rx="1.4" stroke="currentColor" strokeWidth="1.1" />
            <path d="M4 3.2V2.4A1.2 1.2 0 0 1 5.2 1.2h4.4a1.2 1.2 0 0 1 1.2 1.2v4.4A1.2 1.2 0 0 1 9.6 8h-.8" stroke="currentColor" strokeWidth="1.1" />
          </svg>
        ) : (
          <svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden>
            <rect x="1.6" y="1.6" width="8.8" height="8.8" rx="1.6" stroke="currentColor" strokeWidth="1.1" />
          </svg>
        )}
      </button>
      <button
        className="win-btn"
        data-role="close"
        aria-label="关闭"
        title="关闭"
        onClick={() => withWin((w) => w.close())}
      >
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden>
          <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  )
}
