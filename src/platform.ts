/**
 * 这台机器是哪个平台。
 *
 * ## 为什么前端要自己判断
 *
 * 因为这三件事的答案在三个平台上都不一样，而它们全都发生在渲染层或 JS 侧：
 * ① 窗口按钮归谁画（macOS 有系统红绿灯，Windows 是无边框自绘）；
 * ② 朗读走哪条通道（WebView2 没有语音服务，WKWebView 有）；
 * ③ 标题栏左侧要不要让出红绿灯的位置。
 *
 * ## 为什么不用 `@tauri-apps/plugin-os`
 *
 * 为三个布尔值引一个插件、多一份权限声明、多一个 Rust 依赖，不划算 ——
 * 答案本来就写在 WebView 的 UA 上：WebView2 说 `Windows`，
 * WKWebView 说 `Macintosh`，WebKitGTK 两个都不说（那就是 Linux）。
 *
 * 在浏览器里开 Vite 预览时它也会给出答案（大概率是 `windows`），这正是想要的：
 * 非 Tauri 环境不该走上 macOS 那条路。
 */

const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent

/** 注意顺序：iPad 的 UA 会伪装成 `Macintosh`，而它本来就该归到 `mac` 这边 */
export const OS: 'mac' | 'windows' | 'linux' = /macintosh|mac os x/i.test(ua)
  ? 'mac'
  : /windows/i.test(ua)
    ? 'windows'
    : 'linux'

/**
 * 最小化 / 最大化 / 关闭这三个按钮，归不归系统管。
 *
 * macOS 用的是 `titleBarStyle: Overlay`（见 `tauri.macos.conf.json`）：
 * 系统自己把红绿灯画在内容之上。这时候如果再把自绘的那三个按钮渲染出来，
 * 屏幕上会**同时出现两套关闭按钮** —— 而且自绘那套还得自己实现 macOS 的语义
 * （关闭窗口 ≠ 退出应用）。
 *
 * Windows / Linux 是 `decorations: false` 的无边框窗，那三个按钮**必须**自己画，
 * 不画就关不掉窗口。
 */
export const nativeWindowControls = OS === 'mac'
