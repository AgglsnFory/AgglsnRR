import { useCallback, useEffect, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { api } from '../api'
import type { UpdateInfo } from '../api'

/**
 * 侧栏最底部那个菜单按钮。点开弹出一张菜单，放常用入口：
 * 设置 / 检查更新 / 打开数据目录 / 意见反馈 / 关于 / 退出。
 *
 * 为什么做成菜单而不是多列几个图标：侧栏是「去哪一页」的导航，而这些
 * 是「对程序本身做点什么」——性质不同，不该跟书库/笔记挤成一列。
 *
 * 菜单用 fixed 定位、由按钮 rect 算出落点（往右上弹），配一张全屏遮罩：
 * 点任何空白处都关掉菜单，不必猜用户点的是背景还是滚动条。这个做法与
 * 书卡右键菜单（.ctx-veil / .ctx-menu）一致。
 */

const VERSION = '0.1.0'
const REPO = 'https://gitee.com/youngfuyi/agglsnread'
const ISSUES = `${REPO}/issues`
const MAIL = 'mailto:agglsn@163.com?subject=AgglsnRR%20%E5%8F%8D%E9%A6%88'

interface Props {
  onTab: (tab: 'settings') => void
  onNotify: (message: string) => void
}

type UpdateState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'latest' }
  | { status: 'found'; info: UpdateInfo }
  | { status: 'error'; message: string }

const IconMenu = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth={1.35}>
    <circle cx="8" cy="3.3" r="1.15" />
    <circle cx="8" cy="8" r="1.15" />
    <circle cx="8" cy="12.7" r="1.15" />
  </svg>
)

export default function AppMenu({ onTab, onNotify }: Props) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ left: 0, bottom: 0 })
  const [dialog, setDialog] = useState<'none' | 'update' | 'about'>('none')
  const [update, setUpdate] = useState<UpdateState>({ status: 'idle' })
  const btnRef = useRef<HTMLButtonElement | null>(null)

  // 菜单开合时算落点。侧栏在左下，菜单往左下按钮的右上方弹。
  const toggle = useCallback(() => {
    if (!open && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect()
      setPos({ left: r.right + 8, bottom: window.innerHeight - r.bottom + 4 })
    }
    setOpen((v) => !v)
  }, [open])

  const close = useCallback(() => setOpen(false), [])

  // Esc 关菜单 / 关弹窗
  useEffect(() => {
    if (!open && dialog === 'none') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (dialog !== 'none') setDialog('none')
      else setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, dialog])

  const act = (fn: () => void) => () => {
    close()
    fn()
  }

  // 检查更新：先弹「检查中」，再异步查；失败时弹窗里给「打开 releases 页」的降级出路。
  const checkForUpdate = act(async () => {
    setDialog('update')
    setUpdate({ status: 'checking' })
    try {
      const info = await api.checkUpdate()
      setUpdate(info ? { status: 'found', info } : { status: 'latest' })
    } catch (e) {
      setUpdate({ status: 'error', message: e instanceof Error ? e.message : String(e) })
    }
  })

  const openDataDir = act(async () => {
    try {
      const dir = await api.appDataDir()
      await api.revealPath(dir)
    } catch (e) {
      onNotify(`打不开数据目录：${e instanceof Error ? e.message : String(e)}`)
    }
  })

  const quit = act(() => {
    // 关当前窗口。多实例下每个窗口各自关，不影响别的窗口 —— 正是「退出这一份」的语义。
    void getCurrentWindow().close().catch(() => {
      onNotify('关闭失败，请用标题栏的 × 关闭')
    })
  })

  return (
    <>
      <div className="rail-footer">
        <button ref={btnRef} className="nav-item" data-active={open} onClick={toggle} title="更多">
          <span className="nav-glyph"><IconMenu /></span>
          <span className="nav-label">菜单</span>
        </button>
      </div>

      {open && (
        <>
          <div className="ctx-veil" onClick={close} />
          <div className="ctx-menu app-menu" style={{ left: pos.left, bottom: pos.bottom }} role="menu">
            <button role="menuitem" onClick={act(() => onTab('settings'))}>设置…</button>
            <button role="menuitem" onClick={checkForUpdate}>检查更新…</button>
            <button role="menuitem" onClick={openDataDir}>打开数据目录</button>
            <div className="menu-sep" />
            <button role="menuitem" onClick={act(() => void api.openExternal(ISSUES))}>
              意见反馈（Gitee Issues）
            </button>
            <button role="menuitem" onClick={act(() => void api.openExternal(MAIL))}>
              意见反馈（邮件）
            </button>
            <div className="menu-sep" />
            <button role="menuitem" onClick={act(() => setDialog('about'))}>关于 AgglsnRR</button>
            <button role="menuitem" className="ctx-danger" onClick={quit}>退出</button>
          </div>
        </>
      )}

      {dialog === 'about' && (
        <div className="dlg-veil" onClick={() => setDialog('none')}>
          <div className="dlg" onClick={(e) => e.stopPropagation()}>
            <div className="dlg-title">关于 AgglsnRR</div>
            <div className="about-body">
              <div className="about-brand">AgglsnRR</div>
              <div className="about-row"><span>版本</span><span>{VERSION}</span></div>
              <div className="about-row"><span>许可证</span><span>Mulan PSL v2</span></div>
              <button className="dlg-link" onClick={() => void api.openExternal(REPO)}>
                项目主页 · Gitee
              </button>
            </div>
            <div className="dlg-foot">
              <button onClick={() => setDialog('none')}>关闭</button>
            </div>
          </div>
        </div>
      )}

      {dialog === 'update' && (
        <div className="dlg-veil" onClick={() => setDialog('none')}>
          <div className="dlg" onClick={(e) => e.stopPropagation()}>
            <div className="dlg-title">检查更新</div>
            <div className="update-body">
              {update.status === 'checking' && <div className="update-hint">正在检查更新…</div>}
              {update.status === 'latest' && (
                <div className="update-hint">当前已是最新版本（{VERSION}）。</div>
              )}
              {update.status === 'error' && (
                <>
                  <div className="update-hint update-error">{update.message}</div>
                  <div className="update-hint">
                    可以打开 releases 页自己看看有没有新版。
                  </div>
                </>
              )}
              {update.status === 'found' && (
                <>
                  <div className="update-new">
                    发现新版本 <b>{update.info.version}</b>（当前 {VERSION}）
                  </div>
                  {update.info.name && <div className="update-name">{update.info.name}</div>}
                  {update.info.body && (
                    <pre className="update-notes">{update.info.body.slice(0, 2000)}</pre>
                  )}
                </>
              )}
            </div>
            <div className="dlg-foot">
              <button onClick={() => {
                const url = update.status === 'found' ? update.info.pageUrl : `${REPO}/releases`
                void api.openExternal(url)
              }}>
                打开 Releases 页
              </button>
              {update.status === 'found' && update.info.assetUrl && (
                <button
                  className="dlg-primary"
                  onClick={() => {
                    if (update.status === 'found' && update.info.assetUrl) {
                      void api.openExternal(update.info.assetUrl)
                    }
                  }}
                >
                  下载安装包
                </button>
              )}
              <button onClick={() => setDialog('none')}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
