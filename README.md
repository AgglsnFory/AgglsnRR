# AgglsnRR

一个本地优先、极简的桌面电子书阅读器。把书加进书架就能读，书库、进度、笔记、批注全部存在本机，不依赖任何账号或云服务。

基于 **Tauri 2 + React 19 + TypeScript + Vite 6 + Rust**，前端跑 WebView，后端与数据都在本地。

## 特性

- **多格式**：EPUB / MOBI / AZW3 / KF8 / FB2 / TXT / Markdown / HTML / PDF / CBZ / CBR；DOC / DOCX / RTF / ODT / CHM 等经由本机 Calibre 转换后阅读。按内容嗅探格式，不只看扩展名。
- **四种阅读引擎**：foliate（流式电子书）· 漫画（CBZ/CBR，右→左翻页）· PDF（pdf.js 逐页渲染）· 纯文本。引擎给不了的能力会禁掉入口并说明原因，不给点了没反应的按钮。
- **阅读排版**：字号、行距、字间距、段首缩进、页边距、双页中缝、正文字重三档、标题字号与上下留白；五套内置主题 + 自定义纸色/墨色/强调色，日夜跟随。
- **阅读工具**：全文搜索、目录跳转（高亮当前章）、书签、高亮与批注、划词释义与「问 AI」、离线词典、系统 TTS 朗读、跨章连续页码。
- **书库管理**：标签、最近在读、阅读统计、失效图书清理、多设备同步（一台设备一个同步文件）。
- **多实例**：可同时开多个窗口对照阅读（默认开）；也可在设置里锁成单实例。
- **检查更新**：从本仓库的 Gitee Releases 查新版本，有更新给下载入口。

## 安装

### 从源码运行（开发）

需要 Node.js 18+、Rust（stable）、以及 [Tauri 2 的系统依赖](https://v2.tauri.app/start/prerequisites/)。Windows 上还需 WebView2（Win11 自带）。

```bash
# 安装前端依赖
npm install

# 启动开发模式（Vite + Tauri 一起起）
npm run tauri dev
```

### 构建安装包

```bash
npm run build:update
```

产物在 `src-tauri/target/release/bundle/`，并生成 `src-tauri/target/release/latest.json`。在线更新的签名、构建和发布步骤见 [UPDATE.md](UPDATE.md)。

> 本项目的 `identifier` 与 Cargo 包名为 `bookshelf`（历史原因），产品名显示为 `AgglsnRR`。已有数据目录请勿随意改这两项，否则书库要搬家。

## 快速上手

1. 首次启动，点顶栏的 **添加图书**（选文件）或 **添加目录**（批量扫一个文件夹）。书是「引用式」加入的 —— 只记录路径，不复制、不改动你的原文件。
2. 在书架点任意一本书进入阅读。
3. 阅读中按 **← / →** 或 **PageUp / PageDown** 翻页，**空格**下一页，**Ctrl/Cmd + F** 全文搜索，**Esc** 关面板。
4. 点顶栏排版按钮调字号、字体、主题；左下角 **AgglsnRR** 按钮里有设置、检查更新、数据目录、意见反馈、关于、退出。

## 示例

一个典型使用流程：

```text
添加目录  →  选中 D:\电子书
  ↓（自动扫描建索引、抓封面）
书架按「最近打开 / 书名 / 作者 / 进度 / 大小」排序，按标签筛选
  ↓ 点开一本书
阅读：目录看当前章高亮、划词查词典或问 AI、给段落加高亮与批注
  ↓ 关闭
进度、书签、批注自动存回本机书库，下次打开接着读
```

书库数据默认放在应用数据目录（菜单 → **打开数据目录** 可直接定位），核心是 `library.db`（SQLite）。备份时把整个数据目录复制走即可。

## 项目结构

```text
src/                 前端 React
  api.ts             Tauri 命令封装、格式路由
  prefs.tsx          偏好设置（主题、排版、排序…）
  views/             页面（书库 / 阅读 / 搜索 / 笔记 / 统计）
  readers/           四种阅读引擎与排版注入
  components/        侧栏、书卡、设置面板、菜单等
src-tauri/           Rust 后端
  src/lib.rs         命令注册与应用入口
  src/db.rs          书库 SQLite
  src/dict.rs        离线词典
  src/update.rs      检查更新
  src/instance.rs    单实例 / 多开
```

## 许可证

本项目采用 **木兰宽松许可证，第 2 版（Mulan PSL v2）**。详见 [LICENSE](LICENSE)。

这是一个宽松许可证：允许复制、使用、修改、分发（含商用），需保留许可证副本与版权声明；附带专利授权，但发起专利诉讼会终止授权；无商标授权；按「现状」提供、无担保。完整条款以 LICENSE 为准。

## 联系方式

- 问题与建议：[Gitee Issues](https://gitee.com/youngfuyi/agglsnread/issues)
- 邮箱：agglsn@163.com
- 项目主页：<https://gitee.com/youngfuyi/agglsnread>

想参与贡献？请先读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

![输入图片说明](pictures/Arr01.webp)![输入图片说明](pictures/Arr02.webp)![输入图片说明](pictures/Arr03.webp)![输入图片说明](pictures/Arr04.webp)![输入图片说明](pictures/Arr06.webp)![输入图片说明](pictures/Arr07.webp)![输入图片说明](pictures/Arr08.webp)![输入图片说明](pictures/Arr09.webp)![输入图片说明](pictures/Arr10.webp)