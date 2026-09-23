import { createRoot } from 'react-dom/client'
import App from './App'
import { PrefsProvider } from './prefs'
import './styles.css'

const host = document.getElementById('root')
if (host) {
  createRoot(host).render(
    <PrefsProvider>
      <App />
    </PrefsProvider>,
  )
}
