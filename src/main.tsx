import { createRoot } from 'react-dom/client'
import App from './App'
import ErrorBoundary from './components/ErrorBoundary'
import { PrefsProvider } from './prefs'
import './styles.css'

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
