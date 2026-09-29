# 在 macOS 上构建

## 先说死一句：必须有一台 Mac

Tauri **不能**从 Windows 交叉编译出 macOS 产物。`.app` 要用 Xcode 的链接器、
dmg 要用 `hdiutil`、发布要过 `codesign` —— 这三样只有 macOS 上有。
所以在 Windows 这边能做的全部是「**让代码在 macOS 上能编译、能跑**」，
最后那一下执行必须落在 Mac 上。

三条路，挑一条：

| 做法 | 怎么做 |
|---|---|
| 就在这台 Mac 上 | `bash scripts/build-mac.sh` |
| 不想装环境 | 推到 GitHub，在 Actions 页面点一下「macOS 打包」（见 `.github/workflows/macos.yml`） |
| 自己来 | `npm ci && npm run tauri build` |

## 改了什么

七处。前六处都是「不改就跑不起来 / 关不掉」那个级别的，不是打磨。

| 位置 | 原来 | macOS 上的后果 | 现在 |
|---|---|---|---|
| `src-tauri/src/lib.rs`<br>`data_dir` | 数据目录取 exe 同级的 `data/` | 那是 `AgglsnRead.app/Contents/MacOS/data/` —— **包内部只读**，签名之后必然写失败；退一步说，就算写进去了，应用一更新整个 `.app` 被替换，**书架和进度一起没** | macOS 分支改用 `~/Library/Application Support/com.agglsn.bookshelf`。<br>Windows / Linux **不动**（绿色版靠 exe 同级那条） |
| `tauri.conf.json`<br>+ `tauri.macos.conf.json` | `decorations: false`（无边框，窗口键自绘） | **连红绿灯都没了** —— 窗口关不掉、最小化不了 | 平台配置改成 `decorations: true` + `titleBarStyle: Overlay` + `hiddenTitle: true` + `trafficLightPosition` |
| `src/components/TitleBar.tsx` | 自绘 最小化 / 最大化 / 关闭 | 和系统红绿灯**同时出现**，屏幕上两套关闭按钮 | macOS 上整块不渲染（`platform.ts` 的 `nativeWindowControls`） |
| `src/styles.css` | 标题栏左内边距 14px | 左侧第一个按钮压在关闭键底下 | `[data-os='mac']` 时左内边距 **86px**，给红绿灯让位 |
| `vite.config.ts` | `build.target: 'chrome110'` | WKWebView 是 Safari 内核，认不了这么新的语法 → **白屏，而且不报任何错** | 按 `TAURI_ENV_PLATFORM` 分流：Windows 用 `chrome110`，其余用 `safari13` |
| `src/readers/speech.ts` | 朗读只走 Rust 侧（Windows 系统语音） | 报「这个平台还没接」—— 可 WKWebView **自带**语音（跟 WebView2 正好相反），白瞎 | 加第二条通道：非 Windows 用浏览器自己的 `speechSynthesis` |
| `src-tauri/src/convert.rs` | 已经是全平台 | — | Calibre 的 macOS 路径（`/Applications/calibre.app/...`）本来就写了，没动 |

## 为什么用 `tauri.macos.conf.json`，而不是在主配置里按平台判断

Tauri 的平台配置合并走 JSON Merge Patch（RFC 7396）：**对象逐键合并，
数组整体替换**。`app.windows` 是数组，所以平台配置里那个 window 对象会
**整条替掉**主配置里那一条 —— 省略的字段退回**默认值**，而不是继承主配置的值。
（官方文档原话：*Repeat everything you want to keep.*）

所以那份文件里把 `windows[0]` 的每个字段都写全了。少写一个 `width`，
Mac 上窗口就会用 Tauri 的默认宽度 —— 不报错，只是不对。

另外 `bundle.macOS.minimumSystemVersion` 设成了 `10.15`，跟 `vite.config.ts` 里
`safari13` 那个语法底线对齐（Safari 13 正是 macOS 10.15 自带的版本）。
定得更低没有意义：那种机器上的 WKWebView 跑不了这份前端产物，装上也只会白屏。

## 怎么验

在 Mac 上照着走一遍，六步：

1. 打开 → 窗口正常、**左上角有红绿灯**、点关闭键能关掉。
2. 换一本书 → 关掉应用 → 重开，**上次读到哪还在**（这证明数据落对了地方）。
3. 去看一眼 `~/Library/Application Support/com.agglsn.bookshelf/`，
   里面应该有 `bookshelf.db`、`covers/`、`converted/`、`comic/`。
4. 打开一本书 → 点朗读 → **有声音**（走的是浏览器语音，不是 Rust）。
5. 打开一本 CBR 漫画 —— 这条跟平台无关，但在 Mac 上是第一次跑（对应 V-20）。
6. 拖窗口边缘缩放 → 顶栏按钮不重叠、**书名不把按钮挤出去**。

## 验证进度

- **已验（2026-09-28，Mac Mini）**：`npm ci` + `build-mac.sh` 跑通，
  **应用能启动、窗口能打开**、**书库没被红绿灯压住**、**点关闭键窗口能关掉**。
  以下是还没验的。
- **红绿灯横向留白已验通过。** `86px` 是**算**出来的（红绿灯占 `16 + 12×3 + 8×2 = 68`，
  再加 18px 间隙），真机上左侧内容没被压住。偏紧或偏松就改 `styles.css` 里
  `[data-os='mac'] .titlebar` 那一条。
- **红绿灯纵向位置被 `y` 的语义坑过一次**（2026-09-28 真机反馈「太靠上边缘」）：
  `trafficLightPosition.y` **不是**「按钮距顶多少 pt」—— tao 的 `inset_traffic_lights()`
  只拿它算标题栏容器的高度（`按钮高 + y`），按钮实际距顶 ≈ `y - 8`。
  原先填 14 → 距顶 6px，看着就是贴着上边。**已改成 20**（落在 40px 顶栏的中线上），
  竖向**待真机复验**；再偏就按「`y` 每 +1，按钮下移 1pt」线性调。
  ⚠️ 这是构建期配置（编进二进制），改完必须在 Mac 上重新编译，改 `.app` 里的文件没用。
- **沉浸态下红绿灯会留在原处。** 顶栏滑出画面时，原生红绿灯不受 CSS 影响，
  会浮在书页上方。这是 Overlay 模式的固有行为，可以接受；真要连它一起藏，
  得调 `setWindowButtonVisibility`（Tauri 有没有暴露这个 API，还没查）。
- **朗读的 Web Speech 那条通道没出过声。** 清单加载、语速、暂停这些逻辑都
  照规范写的，但没在真机上听过。注意它有个已知的取舍：Web Speech 的
  `pause()` 在长句上会静默失败，所以那条路上的「暂停」是
  「取消 + 继续时从这一段开头重念」—— 半句话会被念两遍。
