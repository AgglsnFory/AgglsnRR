import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { api } from './api'
import { FLIP_EASE_DEFAULT } from './flipEase'
import { normalizeLibrarySort } from './librarySort'
import type { LibrarySort } from './librarySort'
import { BASE_ACCENT, adaptiveAccent, isDarkPaper, normHex, effectiveInk, suggestInk } from './palette'
import type { MeasureKey } from './readers/bookFrame'

export type ThemeName = 'auto' | 'light' | 'dark' | 'graphite' | 'sepia' | 'green' | 'custom'
export type FontKey = 'song' | 'hei' | 'kai' | 'mono'
/**
 * 正文字重档位：常规 400 / 适中 500 / 加粗 700。
 *
 * 三档是有依据的，但没有一档是「font-weight 一键搞定」的：
 *
 * - **中文字族实际只有「常规 + 粗体」两个字面**。所以 `500` 会被字体匹配规则
 *   判回 400（实测墨量与 400 逐位相同），`600` 与 `700` 落在同一个粗体字面上
 *   （实测 1291.7 / 1291.7、3009.9 / 3009.9、1572.3 / 1572.3，字宽也一致）。
 * - 因此「适中」是**常规字面 + 一层细描边**加厚出来的（比例见 MID_STROKE_RATIO），
 *   落在两档墨量的正中间；「加粗」直接用合成粗体。
 * - 早先试过在这之上再加一档「特粗」（粗体 + 更粗描边），那是画上去的粗，
 *   笔画密的字会发腻，已砍掉。
 *
 * 「加粗」用 700 而不是 600：黑体有真正的粗体字面，600 可能被匹配规则吸到 400
 * 那边去；宋体/楷体则由浏览器合成加粗，效果等同。
 */
export type FontWeight = 400 | 500 | 700
export const FONT_WEIGHTS: { value: FontWeight; label: string; hint: string }[] = [
  { value: 400, label: '常规', hint: '字体本来的粗细' },
  { value: 500, label: '适中', hint: '介于常规与加粗之间（中文字族靠描边加厚）' },
  { value: 700, label: '加粗', hint: '最粗的一档（宋体/楷体由浏览器合成）' },
]

/**
 * 「适中」档要给常规字面额外描多宽（**相对字号的比例**，0 = 不描）。
 *
 * 为什么需要这张表：中文字族只有「常规 + 粗体」两个字面，`font-weight: 500`
 * 会被字体匹配规则直接判回 400 字面 —— 实测墨量与 400 **逐位相同**（宋体
 * 273.2 / 273.2、楷体 329.9 / 329.9、黑体 570.0 / 570.0），等于什么都没发生。
 * 想要真的中间粗细，只能拿**常规字面**再叠一层 `text-stroke` 把笔画加厚。
 *
 * 系数是量出来的，不是拍的。目标是「描边加出来的墨量 = 粗体超出常规的一半」，
 * 即视觉上正落在两档中间。18px 下实测反解：
 *   宋体 0.253px → 比例 0.0141；楷体 0.364px → 0.0202；黑体 0.456px → 0.0253。
 * 三种字体差这么多，是因为各自的合成粗体力度不同（墨量增幅 宋体 +97%、
 * 楷体 +67%、黑体 +77%）—— 所以必须**按字体分表**，一个全局系数必然有一半是错的。
 * 表里取的是 18px 与 26px 两轮实测的折中值。
 *
 * ⚠️ 等宽那条是 0，因为它**有真实的中间字重**：Cascadia Mono 是可变字重字体，
 * 实测 `500` 比 `400` 重 19.7%（不是 0%），再描边就是画上去的假粗了。
 * 换到没有 500 字面的等宽字体（如 Consolas）时，「适中」会等同于常规 —— 这是
 * 字体能力所限，宁可退化成常规，也不要用描边硬凑出一个假字重。
 */
const MID_STROKE_RATIO: Record<FontKey, number> = {
  song: 0.0135,
  kai: 0.02,
  hei: 0.0245,
  mono: 0,
}

/** 「适中」档要描的宽度（px）。字号一变，粗细得跟着变，不能写死绝对值。 */
export function midStrokePx(fontFamily: FontKey, fontSize: number): number {
  const ratio = MID_STROKE_RATIO[fontFamily]
  if (!ratio) return 0
  return Math.round(fontSize * ratio * 100) / 100
}

/**
 * 把回读的字重收敛到现有档位。
 *
 * 必要性：字重档位改过两次（400/600/700 三档 → 400/700 两档 → 400/500/700）。
 * 库里的旧值若原样放行，控件会出现「所有按钮都不高亮、正文却是粗的」的鬼状态。
 * 600 当初的语义就是「加粗」，并入 700；500 现在是合法档位，保留；其余回常规。
 */
function normWeight(raw: unknown): FontWeight {
  const n = Number(raw)
  if (!Number.isFinite(n)) return 400
  if (n >= 600) return 700
  if (n >= 450) return 500
  return 400
}

/**
 * 回读章标题留白，钳到 [0, 24] em。
 * 非法值（NaN / 负数）会让 margin 变成 auto 或负值，把整段顶没；上限 24em
 * 是给滑块一个兜底 —— 手写进设置表的值再大也按 24 算，不会空出大半页。
 */
function normGap(raw: unknown, fallback: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(24, Math.max(0, n))
}
export type ReaderMode = 'paginated' | 'scrolled'

/**
 * 划词「网上探索」用哪家搜索引擎。
 *
 * 做成偏好而不是写死：**能不能上谷歌因网络而异**，写死就等于替用户
 * 把这件事决定了；而百度与必应哪个合口味也只有用户自己知道。
 */
export type WebSearchKey = 'bing' | 'baidu' | 'google'

/**
 * 搜索地址。⚠️ **只能有一个查询参数**（不带 `&`）——
 * Windows 那条「交给系统浏览器」的路要过 `cmd`，`&` 在 cmd 里不是普通字符。
 * 详见后端 `open_external` 的注释。
 */
export const WEB_SEARCH: Record<WebSearchKey, { label: string; url: string }> = {
  bing: { label: '必应', url: 'https://www.bing.com/search?q=' },
  baidu: { label: '百度', url: 'https://www.baidu.com/s?wd=' },
  google: { label: '谷歌', url: 'https://www.google.com/search?q=' },
}

export interface Prefs {
  theme: ThemeName
  fontSize: number
  lineHeight: number
  /**
   * 字距（em）。0 = 字体本来的间距，正数拉开。
   *
   * 单位取 em 而不是 px：字距是**相对字号**的排印参数，
   * 用 px 的话调一次字号，之前调好的字距观感就变了。
   */
  letterSpacing: number
  marginX: number
  marginY: number
  fontFamily: FontKey
  /**
   * 正文**字重档位**：常规 400 / 适中 500 / 加粗 700，默认常规。
   *
   * 三档的来由写在 `FontWeight` 上：中文字族只有「常规 + 粗体」两个字面，
   * 中档靠给常规字面加一层细描边（`midStrokePx`）落在两者之间。
   *
   * 只作用于**正文承载元素**（p / li / blockquote 那一批），不动 h1~h6、pre、code：
   * 标题本来就已经是粗的，再压一层只会把层级抹平；代码块该保持等宽细体。
   *
   * ⚠️ 它属于「我的排版」那套参数，所以开关落在 `applyFoliateLayout` 的
   * typography() 里 —— 打开「用书的格式」时会跟着一起关掉，否则那个开关
   * 又变成半个谎言（字号回去了、粗细没回去）。
   */
  fontWeight: FontWeight
  align: 'justify' | 'left'
  indent: number
  /**
   * 章标题**上方**留白（em，相对正文字号）。默认 4em。
   *
   * 与 `headingGapBottom` 配套，让用户自己定「换章处空多少」。用 em 而非 px：
   * 调大字号时留白同比放大，观感不跑。只作用于被 markHeadings 标记的章标题，
   * 且属于「我的格式」那套参数 —— 切到「书的格式」时整套撤销。
   */
  headingGapTop: number
  /** 章标题**下方**留白（em）。默认 2em（上:下 = 2:1）。 */
  headingGapBottom: number
  readerMode: ReaderMode
  /**
   * 分页模式下翻页是否播放滑动动画。默认开。
   *
   * ⚠️ 这个开关**故意不跟随系统**的「减少动态效果」（Windows 辅助功能 /
   * macOS 辅助功能里的动效开关）：本应用里的翻页动画是**功能本身**的一部分
   * （它承担「旧页滑走 → 新页露出」的过渡，没有它换页会硬跳），
   * 而不是装饰性的点缀。系统那个开关是给全平台通用的过渡效果准备的，
   * 拿它来砍掉阅读器的核心观感并不合适 —— 要不要播，由用户在这里说了算。
   */
  pageAnim: boolean
  /**
   * 翻页动画的**起手**与**收尾**速度（各 0~100，只在这个开关打开时用得上）。
   *
   * 为什么要给用户调：翻页手感是主观的 —— 有人要"啪"地一下走完，有人要最后那截
   * 慢慢滑进去。原来这两个数是写死在 CSS 里的常数，改一次就得重新编译，
   * 而这类"差一点点"的观感只有在真机上边看边调才定得下来。
   *
   * 这两个数**不直接等于曲线参数**，映射与理由统一写在 `src/flipEase.ts`
   * （起手 → 第一个控制点的高度；收尾 → 第二个控制点的横坐标，**值大 = 收得急**）。
   * 提亮的起跑时刻也由同一条曲线推出，所以改这里不用再去动 CSS。
   */
  flipEaseStart: number
  flipEaseEnd: number
  /**
   * 页脚那行字（页码 / 给不出页码时的百分比）是否显示。默认开。
   *
   * 一个开关管**整行**，不做「页码关掉、百分比留着」那种拆法 ——
   * 它们是同一块地方的两个分支（给得出页码就画数字，给不出才退回百分比），
   * 只关掉其中一个，等于关不掉：数字没了位置还在，看着像坏了。
   *
   * 底部那条 1px 进度线**不受这个开关管**，它本来就是常驻的。
   */
  pageNum: boolean
  /**
   * 是否改用**电子书自带的排版**（字号/行距/字距/字体/对齐/首行缩进一律不注入），
   * 让书按自己的 CSS 渲染。默认关 —— 也就是沿用你调好的排版。
   *
   * 为什么要有这个开关：精排过的书（诗集、图文书、有版式设计的文学书）
   * 自带一套排版，我们那几条 `!important` 会把它整平；而扫出来的粗糙 EPUB
   * 恰恰相反，非压一套参数上去不可。两种书都要读，所以这不该是「谁对」的问题，
   * 得让用户一键切换着看。
   *
   * 注意：切到「书的排版」时**只放走排版**，纸色/字色/强调色仍然由我们定 ——
   * 否则深色主题下打开一本白底书会直接把人晃瞎。
   */
  bookStyle: boolean
  /** 分页模式下是否双页对开（窗口太窄会自动降级为单页） */
  spread: boolean
  /**
   * 双页中缝宽度（px）：左右两页正文之间的装订空白。
   *
   * ⚠️ 只影响「两页正文之间的距离」，**不影响** `marginX`（额外页内留白）：
   * 外白边固定 = BASE_OUTER + marginX，中缝怎么调都不会带动它。
   * 单页模式没有中缝，此值不参与渲染。
   */
  gutter: number
  /**
   * 漫画对开时按**右→左**排（日漫的阅读方向）。
   *
   * 只有漫画用得上，也只有对开时看得出来：日式漫画的第一页在右边，
   * 双页若按左→右摆，左右两页的内容就接反了。西式漫画和条漫保持默认的关。
   */
  comicRtl: boolean
  /**
   * 版面宽度上限。full = 满宽（纸张随窗口铺满，也是历史行为），
   * medium / narrow = 按「每行多少字」收窄版心，纸张居中。
   * 具体字号见 bookFrame.MEASURE_CHARS。
   */
  measure: MeasureKey
  /**
   * 自定义配色的纸色（hex）。
   *
   * ⚠️ 这三个字段必须是**扁平的字符串/布尔**，不能做成 { paper, ink } 嵌套对象 ——
   * `update()` 用 `String(v)` 落库，对象会被存成 "[object Object]"，
   * 回读时整份设置就废了。算法上的分组放在 palette.ts，存储上保持扁平。
   */
  paperColor: string
  /** 自定义配色的字色（hex，仅 inkAuto 关闭时生效） */
  inkColor: string
  /**
   * 字色是否跟随纸色自动推导。默认开。
   * 用户在取色器里手挑字色会把它关掉 —— 开了自动还让手动改，两边会互相打架。
   */
  inkAuto: boolean
  /**
   * 朗读语速。1 = 正常，范围 0.5~2.5。
   *
   * 存进偏好而不是留在组件里：语速是「调一次就成了习惯」的东西，
   * 每进一次阅读器都要重调一遍会让人烦。
   */
  speechRate: number
  /**
   * 朗读用的语音，存**系统语音的 id**（后端 `tts_voices` 给的那个）。
   * 空串 = 自动挑一条（中文书挑中文语音）。
   *
   * 存 id 而不是清单下标：清单顺序在不同机器、甚至同机器不同开机状态上都会变，
   * 存下标迟早挑到另一条语音。换台机器找不到这个 id 时自动回落到"自动挑"。
   */
  speechVoice: string
  /**
   * 划词「问 AI」用的服务地址、Key 和模型名（三件一起配置）。
   *
   * 走的是 **OpenAI 兼容** 的 `/chat/completions`，所以商汤 / DeepSeek / 通义 /
   * 本地 Ollama 都是同一条路 —— 换家只改这三行，不碰代码。
   * 地址填到 `/v1` 为止，`/chat/completions` 由后端补。
   *
   * Key 是**明文**存在 library.db 的 settings 表里的，与其它设置同一张表；
   * 这个库跟着 exe 走（便携式）。要更严的存法得换系统凭据管理器，目前没做。
   */
  aiBase: string
  aiKey: string
  aiModel: string
  /**
   * 划词「网上探索」用哪家搜索引擎。默认必应 —— 国内直连可用，
   * 结果页也比百度干净些。想换在「设置 → 网上探索」。
   */
  webSearch: WebSearchKey
  /**
   * 多设备同步的目录。空串 = 还没开同步。
   *
   * 这是一个**网盘客户端正在同步的文件夹**（坚果云 / OneDrive / iCloud Drive…）。
   * 每台设备只往里面写自己那一个 `device-*.json`，别人的只读不改，
   * 所以不需要任何服务器，也就没有「服务停了同步就断」这回事 ——
   * 网盘照常传文件，我们各写各的。见 `src-tauri/src/sync.rs`。
   *
   * 这个值是**每台设备自己的**，不在同步范围内（同步目录不可能自己同步自己）。
   */
  syncDir: string
  /**
   * **书库首页**的排序方式。默认「最近打开」。
   *
   * 默认值不是随手挑的：后端 `list_books` 本来就按「最近打开优先，其次书名」
   * 返回，所以默认档与加这个下拉之前**顺序完全一致**，不给老用户惊喜。
   *
   * 它只影响「书库」页；「最近在读」页有自己的固定语义（按打开时间倒序），
   * 不受这里影响 —— 否则那一页会变成「排序随便改改就少了几本」的迷惑现场。
   */
  librarySort: LibrarySort
  /**
   * **允许同时开多个界面**（多个进程，各看一本书）。
   *
   * 默认 `true` —— 加这个开关之前本来就能多开，默认关掉等于悄悄改了老行为。
   *
   * 它管两件事：书架上「在新窗口打开」能不能用；以及关掉之后再启动一份时，
   * 是把已经开着的那份拎到前台（关），还是另起一个窗口（开）。
   * 两个进程共用一个书库（WAL + busy_timeout 兜住并发写），阅读进度各记各的 ——
   * 同一本书在两个窗口里读，后保存的那个会覆盖先前的，这一点没有更好的解法。
   */
  multiInstance: boolean
}

export const DEFAULT_PREFS: Prefs = {
  // 主人当前用的就是 sepia（羊皮纸），设为默认：新装/清空设置后落在这套主题上。
  // 只改代码默认值，已存过 theme 的用户（含主人自己）不受影响。
  theme: 'sepia',
  fontSize: 18,
  lineHeight: 1.8,
  // 默认 0 —— 字体排印师定好的间距，不给老用户惊喜
  letterSpacing: 0,
  // 额外页内留白：加在外白边上（中缝不动，纸张也始终铺满窗口）。
  // 纸张铺满后外白边有一个下限 = 中缝 72px，所以这个值从 0 起算才有意义
  marginX: 16,
  marginY: 40,
  fontFamily: 'song',
  // 默认常规 —— 与加这个档位之前的行为完全一致
  fontWeight: 400,
  align: 'justify',
  indent: 2,
  // 章标题上下留白：默认与加滑块之前写死的 4em / 2em 一致，不给老用户惊喜
  headingGapTop: 4,
  headingGapBottom: 2,
  readerMode: 'paginated',
  pageAnim: true,
  // 起手比原先快一点、收尾比原先慢一点（原先写死那条等效于 32 / 37）
  flipEaseStart: FLIP_EASE_DEFAULT.start,
  flipEaseEnd: FLIP_EASE_DEFAULT.end,
  // 默认显示 —— 与加这个开关之前的行为一致，不给老用户惊喜
  pageNum: true,
  // 默认「用我调的排版」—— 与加这个开关之前的行为完全一致，不给老用户惊喜
  bookStyle: false,
  spread: true,
  // 中缝默认 72 —— 与加这个滑块之前的行为完全一致，不给老用户惊喜
  gutter: 72,
  // 默认左→右。不能猜「漫画多半是日漫」—— 猜错了整本书的页序都是反的，
  // 而这类错误在单页模式下根本看不出来，用户会很久才发现不对
  comicRtl: false,
  // 默认满宽 —— 与加这个档位之前的行为完全一致，不给老用户惊喜
  measure: 'full',
  // 自定义配色的初值：米黄纸 + 它对应的深棕字。
  // 就算用户从没进过自定义，这两个值也得是「已配好的一对」，
  // 免得一切过去先看到一双难看的配色
  paperColor: '#ffffff',
  inkColor: suggestInk('#ffffff'),
  inkAuto: true,
  // 系统语音的正常语速。不改它 —— 一上来就是 1.25 倍会让人以为念错了
  speechRate: 1,
  // 空串 = 按书的语言自动挑。中文书配英文语音念出来是一串拼音
  speechVoice: '',
  // AI 三件默认留空：不给「看起来像配好了、其实连不上」的假默认值。
  // 设置面板里有预设按钮，点一下就填好地址和模型名，只剩 Key 要自己粘。
  aiBase: '',
  aiKey: '',
  aiModel: '',
  // 不猜「用户肯定上谷歌」：谷歌在国内要代理，写死等于把这个功能做成坏的
  webSearch: 'bing',
  // 空串 = 没开同步。不猜一个「像那么回事」的目录：同步涉及把阅读记录写到
  // 用户自己的网盘里去，必须是用户明确选了一个目录才开始
  syncDir: '',
  // 与后端 list_books 的 ORDER BY 同序 —— 加这个下拉之前书架就是这么排的
  librarySort: 'recent',
  // 之前本来就能多开（Tauri 不装 single-instance 插件就是多实例），
  // 默认保持原样；要「只留一个界面」得由用户自己关
  multiInstance: true,
}

export const MEASURE_LABELS: Record<MeasureKey, string> = {
  full: '满宽',
  medium: '适中',
  narrow: '窄',
}

export const FONT_FAMILIES: Record<FontKey, { label: string; css: string }> = {
  song: {
    label: '宋体 · 衬线',
    css: '"Songti SC", SimSun, "Source Han Serif SC", "Noto Serif CJK SC", Georgia, serif',
  },
  hei: {
    label: '黑体 · 无衬线',
    css: '"Microsoft YaHei", "PingFang SC", "Source Han Sans SC", "Noto Sans CJK SC", system-ui, sans-serif',
  },
  kai: {
    label: '楷体',
    css: '"Kaiti SC", KaiTi, STKaiti, "Songti SC", serif',
  },
  mono: {
    label: '等宽',
    css: '"Cascadia Mono", Consolas, "Courier New", monospace',
  },
}

/** 读取已生效的主题变量。阅读区配色以 styles.css 为唯一来源，避免两处定义漂移。 */
export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

/**
 * 阅读区**真正**要用的纸色、字色与强调色。
 *
 * 抽出来是必须的：`applyFoliateLayout` 是**子组件**，它的 effect 比 App 的早跑。
 * 如果它去读 documentElement 上的 CSS 变量，自定义配色这一轮读到的是上一次的值
 * —— 界面会"点一下不生效、再点一下才对"。所以自定义这条路直接由 prefs 推导，
 * 完全不依赖 DOM 里已经写没写；其余主题才回落到 CSS 令牌。
 *
 * `accent` 是「画在纸上」的那几个强调色（进度条、翻页热区悬浮、阅读态标题栏
 * 亮起来的按钮字）。自定义纸色下它必须跟着纸走，所以同样由 prefs 推导；
 * 内置主题直接回落到主题自己的 `--accent`，一个像素都不改。
 */
export function readerColors(
  p: Prefs,
  read: (name: string) => string = cssVar,
): { paper: string; ink: string; accent: string } {
  if (p.theme === 'custom') {
    const paper = normHex(p.paperColor)
    return {
      paper,
      ink: effectiveInk(paper, p.inkColor, p.inkAuto),
      accent: adaptiveAccent(paper, isDarkPaper(paper) ? BASE_ACCENT.dark : BASE_ACCENT.light),
    }
  }
  return {
    paper: read('--reader-bg'),
    ink: read('--reader-fg'),
    // 先问自适应值，没有就问主题自己的强调色
    accent: read('--reader-accent') || read('--accent'),
  }
}

export const THEME_LABELS: Record<ThemeName, string> = {
  auto: '跟随系统',
  light: '日间',
  dark: '夜间',
  graphite: '石墨',
  sepia: '羊皮纸',
  green: '豆沙绿',
  custom: '自定义',
}

/** 主题色板里「自定义」不出现在 data-theme 上 —— 它要解析成 light/dark 底座 */
export type ResolvedTheme = 'light' | 'dark' | 'graphite' | 'sepia' | 'green'

function systemTheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/**
 * 把用户选的主题解析成真正挂在 `<html data-theme>` 上的那个。
 *
 * 「自定义」不走独立的 CSS 块：整份应用配色（侧栏、设置面板、边框、强调色）
 * 数十个令牌，为它抄一份出来必然跟另外几个主题漂移。所以只按纸色的明暗
 * 借 light / dark 当底座，阅读区那四个变量再由 App 以内联 CSS 变量覆盖
 * —— 内联的优先级高于 `[data-theme]` 选择器，正好盖住底座，不必打补丁。
 */
export function useResolvedTheme(theme: ThemeName, paperColor: string): ResolvedTheme {
  const [sys, setSys] = useState(systemTheme)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => setSys(mq.matches ? 'dark' : 'light')
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  if (theme === 'custom') return isDarkPaper(normHex(paperColor)) ? 'dark' : 'light'
  return theme === 'auto' ? sys : theme
}

interface PrefsContextValue {
  prefs: Prefs
  ready: boolean
  update: (patch: Partial<Prefs>) => void
}

const PrefsContext = createContext<PrefsContextValue>({
  prefs: DEFAULT_PREFS,
  ready: false,
  update: () => {},
})

export function PrefsProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    api
      .getSettings()
      .then((stored) => {
        const merged = { ...DEFAULT_PREFS } as Record<string, unknown>
        for (const key of Object.keys(DEFAULT_PREFS)) {
          const raw = stored[key]
          if (raw === undefined) continue
          const fallback = DEFAULT_PREFS[key as keyof Prefs]
          // 设置以字符串落库，回读时必须按默认值的类型还原。
          // 布尔尤其不能原样用：字符串 "false" 是 truthy，会把开关永久钉死在「开」。
          merged[key] =
            typeof fallback === 'number'
              ? Number(raw)
              : typeof fallback === 'boolean'
                ? raw === 'true'
                : raw
        }
        setPrefs({
          ...(merged as unknown as Prefs),
          // 颜色来自外部存储，进渲染前必须过一遍规范化 ——
          // 一个畸形的 hex 会让 --reader-bg 整条失效，纸直接变成透明
          paperColor: normHex(String(merged.paperColor), DEFAULT_PREFS.paperColor),
          inkColor: normHex(String(merged.inkColor), DEFAULT_PREFS.inkColor),
          // 字重同理：旧版三档残留的 600 要并进「加粗」，否则控件全不高亮
          fontWeight: normWeight(merged.fontWeight),
          // 留白来自外部存储，钳到滑块范围内 —— 畸形值会让标题 margin 失效
          headingGapTop: normGap(merged.headingGapTop, DEFAULT_PREFS.headingGapTop),
          headingGapBottom: normGap(merged.headingGapBottom, DEFAULT_PREFS.headingGapBottom),
          // 排序值来自外部存储，认不出来就回默认档 —— 让 sort 拿到 undefined
          // 会把书架次序变成随机的（比较器返回 undefined，sort 当 0 处理）
          librarySort: normalizeLibrarySort(merged.librarySort),
        })
      })
      .catch(() => {})
      .finally(() => setReady(true))
  }, [])

  const update = useCallback((patch: Partial<Prefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch }
      for (const key of Object.keys(patch)) {
        void api.setSetting(key, String(next[key as keyof Prefs]))
      }
      return next
    })
  }, [])

  const value = useMemo(() => ({ prefs, ready, update }), [prefs, ready, update])
  return <PrefsContext.Provider value={value}>{children}</PrefsContext.Provider>
}

export function usePrefs(): PrefsContextValue {
  return useContext(PrefsContext)
}
