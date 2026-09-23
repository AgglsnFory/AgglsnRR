// 与 src/main.tsx **同构** —— 挂的是真 App、真 PrefsProvider、真样式。
// 唯一的外部依赖（Tauri 命令）由 app.html 里的 shim 垫掉。
import { createRoot } from 'react-dom/client'
import App from '../../src/App'
import { PrefsProvider } from '../../src/prefs'
import '../../src/styles.css'

const host = document.getElementById('root')
if (host) {
  createRoot(host).render(
    <PrefsProvider>
      <App />
    </PrefsProvider>,
  )
}
