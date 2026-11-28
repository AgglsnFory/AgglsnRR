# Issue / PR 标签方案

Gitee 的标签需要在仓库网页端创建（**仓库 → Issue → 标签 → 新建标签**），无法通过文件自动导入。本文给出建议的标签集，建好后 Issue 模板会自动关联对应标签。

## 类型标签（按 Issue 性质）

| 标签名 | 颜色 | 用途 |
|---|---|---|
| `bug` | #d73a4a 红 | 功能异常、崩溃、显示错误 |
| `enhancement` | #a2eeef 青 | 新功能或体验改进 |
| `documentation` | #0075ca 蓝 | 文档缺失或错误 |
| `question` | #d876e3 紫 | 使用咨询 |
| `refactor` | #fbca04 黄 | 重构 / 性能，无功能变化 |

## 状态标签（按处理进度）

| 标签名 | 颜色 | 用途 |
|---|---|---|
| `triage` | #ededed 灰 | 新提的、还没分类 |
| `accepted` | #0e8a16 绿 | 已确认，排队处理 |
| `in progress` | #1d76db 蓝 | 正在做 |
| `needs info` | #f9d0c4 橙 | 信息不足，等反馈 |
| `wontfix` | #ffffff 白 | 不修（留痕，别删） |
| `duplicate` | #cfd3d7 浅灰 | 重复 Issue |

## 模块标签（按代码区域）

| 标签名 | 用途 |
|---|---|
| `format:epub` | foliate / EPUB / MOBI / AZW3 相关 |
| `format:pdf` | PDF 引擎 |
| `format:comic` | 漫画（CBZ/CBR） |
| `format:text` | TXT / MD / HTML |
| `reader` | 排版、翻页、页码、主题 |
| `library` | 书库、标签、封面、扫描 |
| `annotation` | 书签、高亮、批注、笔记 |
| `sync` | 多设备同步 |
| `dict` | 离线词典、划词释义 |
| `tts` | 朗读 |
| `build` | 构建、打包、依赖、CI |

## 建议的最小起步集

如果不想一次建这么多，先建这 7 个即可：`bug` / `enhancement` / `documentation` / `question` / `accepted` / `in progress` / `wontfix`。其余按需要随时补。

> 提醒：Issue 模板里 `labels` 关联的标签**必须在仓库里已存在**才会生效；不存在的标签会被静默忽略。
