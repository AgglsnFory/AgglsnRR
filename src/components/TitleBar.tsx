import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'

const appWindow = getCurrentWindow()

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

export default function TitleBar({
  left,
  center,
  right,
  surface = 'chrome',
  hidden = false,
}: Props) {
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    let unlisten: (() => void) | undefined
    const sync = () => {
      void appWindow
        .isMaximized()
        .then(setMaximized)
        .catch(() => {})
    }
    sync()
    void appWindow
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
      onDoubleClick={() => fire(() => appWindow.toggleMaximize())}
    >
      <div className="titlebar-left" data-tauri-drag-region>
        {left}
      </div>

      <div className="titlebar-title" data-tauri-drag-region title={center}>
        {center}
      </div>

      <div className="titlebar-right">
        <div className="titlebar-actions">{right}</div>

        <div className="win-controls">
          <button
            className="win-btn"
            aria-label="最小化"
            title="最小化"
            onClick={() => fire(() => appWindow.minimize())}
          >
            <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden>
              <path d="M1.5 6h9" stroke="currentColor" strokeWidth="1.1" />
            </svg>
          </button>
          <button
            className="win-btn"
            aria-label={maximized ? '还原' : '最大化'}
            title={maximized ? '还原' : '最大化'}
            onClick={() => fire(() => appWindow.toggleMaximize())}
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
            onClick={() => fire(() => appWindow.close())}
          >
            <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden>
              <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </div>
    </header>
  )
}
