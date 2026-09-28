/**
 * 书页几何 —— 阅读版面的唯一来源。
 *
 * 一个「对开」的横切面（左右对称，所以书脊永远落在正中间）：
 *
 *   │← OUTER →│← 左页正文 textW →│← GUTTER →│← 右页正文 textW →│← OUTER →│
 *             └──────────────── .book-frame（纸张）────────────────┘
 *
 * 阅读态默认**全屏**：纸张就是整扇窗，四周不留书桌边，也不切圆角。
 * 用户也可以把「版面宽度」收到**适中 / 窄** —— 这时纸张比窗口窄、居中摆放
 * （.book-area 是 flex 居中），两侧露出的是与纸张**同色**的阅读底色，
 * 所以观感仍是「满屏一张纸」，只是版心窄了、中缝靠里了。
 * 无论哪种，翻页热区（tap-zone）都落在 OUTER 这条**没有字**的空白带里 ——
 * 这就是它压不到正文的原因，所以 outerPad 必须从几何里导出，
 * 而不是随手写个百分比；热区的位置也必须跟着纸张走（给样式注入 --page-x）。
 *
 * EPUB / TXT / PDF 三个引擎全部从这里取尺寸，不各算一遍 ——
 * 否则同一本书换个格式打开，会发现字号都一样但版面不一样。
 *
 * ⚠️ 中缝只有一条真实来源，见 build()。
 *    这里曾经犯过一次错：几何里写 GUTTER = 44px，渲染时却另行传 gap = 4%，
 *    两者各自生效、互不知情，纸上只剩一条 39px 的窄缝。
 */

/** 纸张外缘到窗口边缘的书桌留白。全屏阅读 = 0 */
export const DESK_INSET = 0
/** 中缝：左右两页正文之间的空档，相当于实体书的内白边 */
export const GUTTER = 72
/** 单页正文宽度的下限。再窄一行放不下几个汉字时，宁可降级单页 */
export const MIN_TEXT_W = 300

/**
 * 「版面宽度」档位 → 单列正文的目标**字数**（0 = 不限，纸张随窗口铺满）。
 *
 * 要控制的不是像素，是「一行放多少个汉字」—— 字号变了、窗口变了，
 * 合适的像素宽度都会跟着变，合适的**字数**不会。所以上限以字数为单位定。
 * 中文书籍惯例 25～40 字/行；超过 45 字，眼睛回行就开始找不准行首。
 *
 * 汉字是方块字，宽度 = 1em = 字号，于是：
 *
 *     单列正文宽度上限 = 目标字数 × 字号
 *
 * 再用 frameWForTextW() 反解成纸张宽度，跟窗口宽取小。
 */
export const MEASURE_CHARS = { full: 0, medium: 36, narrow: 28 } as const
export type MeasureKey = keyof typeof MEASURE_CHARS

/**
 * 目标字数**够不到**时的兜底比例（占「满宽单列行宽」的比例）。
 *
 * 为什么要有它：实测 1500px 的窗口放不下 36 字/行（需要 1544px），
 * 于是「适中」静默退化成满宽 —— 用户点了半天纸上一个像素都没动，直接判定
 * 「控件坏了」。窗口再窄一点（约 ≤1256px），「窄」也一起失效，
 * 三档里有两档是死的。兜底比例保证：够不到目标时，至少比满宽明显窄一档。
 *
 * 只在够不到时用，所以 1920 / 1440 这些够得着的窗口行为一个字都不变。
 */
const MEASURE_RATIO = { full: 1, medium: 0.9, narrow: 0.7 } as const

/**
 * 顶部光学补偿 = **字号的一半**。
 *
 * 天地留白天然不对称，但**不是**网格算错（grid 的 row1 / row3 一模一样），
 * 偏的是分页本身。两个量实测（1256×674 / 18px / 1.8 行高）：
 *
 *   栏内上空隙 = 半 leading = (行高 − 字号) / 2 = (32.4 − 18) / 2 = 7.2   （实测恒为 9.0）
 *   栏内下空隙 = 分页余量 ≈ 半行 = 行高 / 2 ≈ 16                   （实测 9.2 / 15.0 / 15.0 …）
 *
 * 「分页余量」= 栏高减掉整行内容后的剩余，取值 0～一个行高，均匀分布 → 均值就是半行。
 *
 * 两者相减，行高正好消掉：
 *
 *     需要补的 = 行高/2 − (行高 − 字号)/2 = 字号 / 2
 *
 * 所以补「半个字号」，天地的**期望值**就相等。这个量随字号自适应，
 * 不需要知道行高，也不受窗口高矮影响。
 *
 * 刻意**不**去对齐「当前这一页」：每页余量本来就不同，任何固定值都会在
 * 某些页补过头；补半个字号是统计意义上唯一正确的选择。
 *
 * 补在顶部而不是砍掉底部：版心略偏下本就是书籍排版惯例，
 * 砍底部会让末行贴着纸边。
 *
 * ⚠️ 补在 `.reader-host` 的 top 偏移上，**不是**给 foliate 的宿主加 padding。
 * 后者会让 foliate 算出的栏高与 iframe 实际高度对不上（内容被裁）。
 * 偏移父容器则干净：foliate 自己的 ResizeObserver 盯着 #container
 * （paginator.js:422/550），宿主一矮它就自动重排，不存在时序问题。
 */
export function opticalTopPad(fontSize: number): number {
  return Math.round(fontSize / 2)
}

/**
 * 页码离**纸张底边**的距离。
 *
 * 页码长在「正文区」与「纸张边缘」之间那条空白带里 —— 那就是纸质书的页脚位置，
 * 而那条带子的高度正是用户的「上下边距」（`Prefs.marginY`；四个引擎都按它给正文
 * 留上下白：foliate 走 `renderer` 的 `margin`，另外三家直接给容器加 padding）。
 * 所以边距调大时页码必须跟着往上走：否则带子越宽、页码越缩在纸的最下沿，
 * 看着像掉出去了，而不是「页脚」。
 *
 * 但要**封顶**：这个滑块最大能拉到 140px，页码照比例跟上就会爬到页面中部、
 * 跟正文抢视线（那时也早就不像页脚了）。`PAGE_NO_MAX` 就是那个「页码离下边距的
 * 最大距离」—— 到顶之后边距再加，页码就停在那儿。
 *
 * 边距拉到最小时（8px）页码会贴近纸底、甚至压住末行 —— 那时正文本来就贴着纸边，
 * 没有地方留给页脚了。这是「把边距调到极小」的必然代价，不另做特殊处理。
 */
const PAGE_NO_MAX = 56
/* 比例与封顶都是主人看着真机调出来的：0.8 那档在默认边距（40）下页码落在 32px，
   他说「太上了」，收到 0.7 —— 默认边距下 28px。再要动就调这两个数。 */
const PAGE_NO_RATIO = 0.7
export function pageNoOffset(marginY: number): number {
  return Math.min(PAGE_NO_MAX, Math.round(marginY * PAGE_NO_RATIO))
}

export interface BookFrame {
  /** 一屏几页 */
  cols: 1 | 2
  /** 单页正文列宽（px，也是 foliate 实际渲染出来的列宽） */
  textW: number
  /** 两页正文之间的空档，单页为 0 */
  gutter: number
  /** 正文区总宽 = textW·cols + gutter·(cols−1) */
  contentW: number
  /** 纸张总宽（含两侧白边），也是 .book-frame 的宽度 */
  frameW: number
  /** 给 foliate 的 max-inline-size */
  maxInline: number
  /** 给 foliate 的 gap 百分比数值 */
  gapPct: number
  /**
   * 纸张外缘 → 正文的实际距离 = (frameW − 容器宽)/2 + gap/2。
   * 翻页热区就铺在这一条里：整条都是空白，所以永远不会挡住字。
   */
  outerPad: number
}

/**
 * foliate 的 #top 是一张五列网格（paginator.js 的内联样式）：
 *
 *     [HG][HG][track3][HG][HG]      HG = --_gap/2
 *     #container 跨中间三列        → C = 2HG + track3
 *     track3 的上限 = --_max-width − --_gap = maxInline·cols − g%·纸张宽
 *
 * ⚠️ 注意上限里的 `--_gap` 是**百分比按纸张宽解析**得到的 px，不是 foliate 算出的 gap。
 *    两个值都等于 g%·P，所以 track3 吃满上限时正好与 2HG 抵消：
 *
 *     C   = g%·P + (maxInline·cols − g%·P) = maxInline·cols
 *     gap = g/(1−g) · C
 *
 * 于是 `g = GUTTER / (GUTTER + C)` 就能让 gap 精确等于 GUTTER 像素；
 * 而 列宽 = C/cols − gap、外白边 = (P−C)/2 + gap/2 全部随之确定。
 *
 * 前提是 track3 真能吃满上限（P ≥ C + GUTTER）。本文件按
 * C = P − GUTTER − 2·marginX 反推，这个条件恒成立。
 */
function build(cols: 1 | 2, frameW: number, marginX: number): BookFrame {
  const gutter = cols === 2 ? GUTTER : 0
  // 外白边 = 内白边 + 用户额外留白（实体书里外白边从不小于内白边）
  const outer = GUTTER + marginX
  // 容器宽：由 外白边 = (frameW − C)/2 + GUTTER/2 反解；单页没有中缝，直接按外白边收
  const container = cols === 2 ? frameW - GUTTER - marginX * 2 : frameW - outer * 2
  const maxInline = Math.round(container / cols)
  const size = maxInline * cols // 实际容器宽（foliate 内部按整数 px 算）
  const textW = maxInline - gutter // 实际渲染出来的列宽
  const contentW = textW * cols + gutter * (cols - 1)

  return {
    cols,
    textW,
    gutter,
    contentW,
    frameW,
    maxInline,
    gapPct: cols === 2 ? (GUTTER / (GUTTER + size)) * 100 : 0,
    // 用反解式而不是 GUTTER+marginX：前者把 maxInline 取整的零头也算进去，
    // 热区宽度才不会比真实的空白带多出半像素。
    outerPad: (frameW - size) / 2 + gutter / 2,
  }
}

/**
 * `build()` 的**逆运算**：要让单列正文宽正好等于 textW，纸张该多宽。
 *
 * 和 build() 是同一组公式的正反面，改一处必须同步改另一处：
 *   双页  container = frameW − GUTTER − 2·marginX，textW = container/2 − GUTTER
 *   单页  container = frameW − 2·(GUTTER + marginX)，textW = container
 */
function frameWForTextW(cols: 1 | 2, textW: number, marginX: number): number {
  return cols === 2 ? 2 * (textW + GUTTER) + GUTTER + marginX * 2 : textW + 2 * (GUTTER + marginX)
}

export interface FrameInput {
  /** 阅读区可用宽度（阅读态是全窗口宽） */
  stageW: number
  /** 用户是否要双页对开 */
  wantSpread: boolean
  /** 额外页内留白，加在外白边上（中缝不动） */
  marginX: number
  /** 正文字号。用来把「每行字数」换算成像素 */
  fontSize: number
  /** 版面宽度档位。省略 = 满宽（纸张随窗口铺满），与旧行为一致 */
  measure?: MeasureKey
}

export function computeFrame({
  stageW,
  wantSpread,
  marginX,
  fontSize,
  measure = 'full',
}: FrameInput): BookFrame {
  // 纸张最多铺满整个窗口。窄窗口留个地板，免得算出没有意义的负数
  const avail = Math.max(MIN_TEXT_W + GUTTER * 2, Math.floor(stageW) - DESK_INSET * 2)
  // 双页要放得下两页 MIN_TEXT_W 的正文，否则老实降级单页
  const spreadW = Math.floor((avail - GUTTER - marginX * 2) / 2) - GUTTER
  const cols: 1 | 2 = wantSpread && spreadW >= MIN_TEXT_W ? 2 : 1

  // 版面宽度上限：目标字数 × 字号 → 反解成纸张宽度，再跟窗口取小。
  // 只在窗口**比目标宽**时生效；窗口本来就窄的话 cap ≥ avail，min() 放行 ——
  // 物理上放不下的行宽，任何档位都变不出来，此时「满宽」本就是唯一可能。
  const chars = MEASURE_CHARS[measure]
  if (chars === 0) return build(cols, avail, marginX)

  const full = build(cols, avail, marginX)
  const target = chars * fontSize
  // 目标行宽够得到就用它（1920 下「适中=36 字、窄=28 字」正是这条）；
  // 够不到时退到比例兜底 —— 宁可比设计目标窄一点，也不能什么都不做
  const textW = target <= full.textW ? target : full.textW * MEASURE_RATIO[measure]
  const cap = frameWForTextW(cols, textW, marginX)

  return build(cols, Math.min(avail, Math.round(cap)), marginX)
}
