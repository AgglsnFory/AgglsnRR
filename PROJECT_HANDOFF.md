# AgglsnRead · 项目重启交接索引

> **用途**：对话太长时，关掉长对话、开个新会话，第一句让 AI 读这份文件 +
> `ebook-reader/BUG_LIST.md` + `.workbuddy/memory/MEMORY.md` 即可无缝接手。
> 本文件只放「蒸馏后的要点」，完整缺陷清单在 `BUG_LIST.md`（按 V 编号），雷区索引在 `MEMORY.md`。

---

## 1. 它是什么
- 桌面电子书阅读器 **AgglsnRead**（前身 Bookshelf）。
- 栈：**Tauri 2 + React 19 + TS + Vite 6 + Rust**；库 `rusqlite 0.32`（bundled）。
- 目标格式：EPUB / TXT / AZW3-KF8 / MOBI / PDF / DOC。
- 四引擎：foliate（EPUB/MOBI/AZW3/FB2）· 漫画（CBZ/CBR）· PDF · TXT；
  路由在 `api.ts::engineOf()`。引擎给不出的能力**禁掉入口并在 title 说明原因**，不给点了没反应的按钮。

## 2. 代码位置与远端
- 代码：`D:\WorkBuddy(mr)\2026-09-22-14-39-45\ebook-reader\`
- 远端：`https://gitee.com/youngfuyi/agglsnread`（Gitee，公开），分支 `main`，已推。
- git 身份 `Young` / `agglsn@163.com`；`credential.helper = manager`（推送免密）。
- ⚠️ **目录位置已定案，不要再搬**（主人 09-29 取消搬迁）。
- ⚠️ **APP 名 `AgglsnRead` 已定案，不要再改**：改 `productName` 会动 WiX upgrade code，
  且从没打过安装版，现在改名最便宜。`identifier`（`com.agglsn.bookshelf`）与 Cargo 包名
  （`bookshelf`）刻意没动 —— 动则数据搬家 / 全量重编。

## 3. 当前进度
- Phase 1 / 2 / 3 全收口：TTS / AI 随手问 / 漫画 / 多设备同步 / macOS 适配 都已实现提交。
- 翻页动画 V-26 ~ V-34 全收口（`1bd09b0`，09-29）。
- **2026-10-05 提交 `84e29a8`**：
  - V-35 页码跨章连续（修 foliate relocate 真实字段 `detail.section.current` 而非不存在的
    `detail.index`；各章真实幅数累加 → 全书绝对页码连续不重置）；
  - V-37 对开单页在右（左偶右奇，首屏只标右页 1）；
  - V-36 划词浮层「关闭」与写笔记/问AI/网上探索同排、三按钮间距收窄。

## 4. 还挂着的（蒸馏，细节看 BUG_LIST.md）
- **移动端未开工**（主人说先不做）。
- **打包发布：从没打过 `tauri build`**。
- 一大串「待真机观感复验」项（V-1 ~ V-25 多数只在 `tsc`/esbuild 校验过、没在真窗口看过）
  —— 见 BUG_LIST「🔵 待真机验证」。配色/密度/间距这类只能看、推不出来。
- 与页码相关的坑（别重复踩）：foliate 的 `renderer.page` 是**幅号**不是页号，
  跨章要按 `detail.section.current` 累加；`renderer.pages` 比有效屏数多 2（分页模式，
  滚动模式不多）；对开每屏铺两列 → 绝对页号 ×2。

## 5. 主人的铁律（每条都反复强调，违反会被骂）
- **改完不要自动截图、不要自动起 dev server**。一行 CSS / 文案改完直接报；逻辑改动跑 `tsc`；
  只有他说「给我看看 / 没改好」才起服务。如实说「这处我没跑渲染验证」比默默跑十分钟更受欢迎。
- **他问「是不是这个命令 / 这个能不能用」时，只答，不要顺手执行一遍。**
  原话：「你不用猜我的意思，直接回答就可以了。我只是确认一下。」
- **非必要不起后台任务；不欢迎常驻进程**（用完即退，要留先问）。
- **缺陷先记进 `BUG_LIST.md`，不立即修**（例外：他当场报的功能挂了，问一句「现在修还是先攒着」）。
  他说「不用管了」→ 挪进「⚪ 不修」区留痕，别删。
- **改完立刻 `git diff` 扫一眼**（Edit 替换大段时夹带过旧文字，四项校验全绿也看不见）。
- **数据库写入铁律（全局最高优先级）**：任何写库操作必须先问、报库名、等确认。
- **提交节奏**：他说「先不要提交」就攒着，说「提交并推送」才提交。

## 6. 例行校验（每次改前端都跑）
1. `npx tsc --noEmit`
2. `npx esbuild <改动的 tsx/css> --loader:.tsx=tsx --format=esm --outdir=.build-check/x`
3. CSS 花括号收支（跳过注释再数 `{}`）
4. **类名交叉校验**（className 里的类名逐个在 `styles.css` 找规则 —— 最值钱，`tsc`/esbuild 都看不见「类名写了没样式」）

动 Rust 另加 `cargo check --lib`。
⚠️ **构建锁**：`tauri dev` 编译时 `cargo check/test` 报 `.cargo-build-lock` 拒绝访问 (os error 5) →
让主人关掉 dev 再跑；或把 `CARGO_TARGET_DIR` 指到项目外。

## 7. 各处的雷（最要命的一条，完整见 MEMORY.md）
| 领域 | 最要命的一条 |
|---|---|
| foliate-js | `view.search()` / `clearSearch()` **不能用**（漏可选链 → React 19 卸树 = 全白） |
| 主题与样式 | 五套主题**不写死 hex**；可关面板要常驻入口 |
| 朗读 TTS | WebView2 **没有**语音引擎 → 走 Rust 系统语音；调 WinRT 先 `RoInitialize` |
| AI 随手问 | 请求**必须从 Rust 发**（跨域）；地址填到 `/v1` 为止、**不猜** |
| 漫画引擎 | **页序必须自然排序**；挡 Zip Slip |
| 多设备同步 | 一台设备一个文件；书身份 = 全文 SHA-256；删除靠带时间墓碑 |
| macOS | 数据目录 / 窗口装饰 / build.target **三处跟 Windows 反着来**；**不能 Windows 交叉编译** |

## 8. 怎么接手
1. 读本文件。
2. 读 `ebook-reader/BUG_LIST.md`（完整缺陷清单，按 V 编号，含已修/待修/不修）。
3. 读 `.workbuddy/memory/MEMORY.md`（架构 / 雷区索引，指向 `MEMORY-DETAILS.md`）。
4. 动手前先跑第 6 节的校验四项。

> 长对话的处理：本助手无法从内部删除当前聊天会话。实际操作是 —— 在 WorkBuddy 里
> **新建一个会话**，把本文件路径贴给 AI（或直接说「读 AgglsnRead 的 PROJECT_HANDOFF.md」），
> 即可带着全部上下文重新开始，当前这个超长对话随你关闭。
