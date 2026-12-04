import { createRoot } from 'react-dom/client'
import App from './App'
import ErrorBoundary from './components/ErrorBoundary'
import { PrefsProvider } from './prefs'
import { OS } from './platform'
// 这五份是从原来的单文件 styles.css 按原顺序切开的（V-47）。
// ⚠️ **import 顺序就是 CSS 的层叠顺序**，调换它们会改变同优先级规则的胜负 ——
// 要动顺序前先把五份拼回去与 git 里的历史版本比对一遍。
import './styles/base.css'
import './styles/chrome.css'
import './styles/reader.css'
import './styles/tools.css'
import './styles/notes.css'

/**
 * 把平台写到 `<html data-os>` 上，让 CSS 也能按平台分样式。
 *
 * 目前只有一处需要它：macOS 用 `titleBarStyle: Overlay`，系统把红绿灯浮在内容之上，
 * 标题栏得让出那段宽度（见 styles.css 里 `[data-os='mac']` 那两条）。
 * 这件事纯 CSS 判断不了平台，所以在渲染之前先标上去。
 */
document.documentElement.dataset.os = OS

const host = document.getElementById('root')
if (host) {
  createRoot(host).render(
    // 最外层的网：任何一处崩，都不该只剩一片空白给人看。
    // 放在 PrefsProvider 外面 —— 主题那一层自己崩了也要兜得住。
    <ErrorBoundary>
      <PrefsProvider>
        <App />
      </PrefsProvider>
    </ErrorBoundary>,
  )
}
