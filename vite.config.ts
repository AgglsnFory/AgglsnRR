import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: {
    // 两个平台的引擎差着一整代：Windows 是 WebView2（Chromium），
    // macOS 是 WKWebView（Safari）。写死 `chrome110` 在 Windows 上没问题，
    // 但同样的产物搬到 Mac 上，只要碰到一处 Safari 还没实现的语法就是**白屏**——
    // 而且不报错，界面上什么都看不到。
    // `TAURI_ENV_PLATFORM` 是 Tauri 构建时注入的（值为 windows / darwin / linux），
    // 所以这件事跟着构建目标走，不靠人记得改。
    target: process.env.TAURI_ENV_PLATFORM === 'windows' ? 'chrome110' : 'safari13',
    sourcemap: false,
  },
  optimizeDeps: { exclude: ['foliate-js'] },
})
