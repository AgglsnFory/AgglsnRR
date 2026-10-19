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
/**
 * 中缝**默认值**（px）：左右两页正文之间的空档，相当于实体书的内白边。
 *
 * ⚠️ 这只是 `Prefs.gutter` 的初值。中缝宽度已交给用户调节（见 `Prefs.gutter`），
 * 几何函数 `build / frameWForTextW / computeFrame` 全部改用传入的 `gutterPx`。
 */
export const GUTTER = 72
/**
 * 外白边的**固定基准**：用户的「额外页内留白」（`marginX`）就加在它上面。
 *
 * ⚠️ 关键约束：它**不跟中缝走**。中缝滑块只改「两页正文之间的空档」，
 * 外白边始终 = BASE_OUTER + marginX。
 *
 * 曾经的写法是 `outer = 中缝 + marginX`（把「外白边不小于内白边」写进几何），
 * 后果是：双页把中缝拉大后切回单页，单页左右白边也跟着变宽 ——
 * 主人明确要求「调中缝不能影响额外页内留白」，所以两者必须解耦。
 */
export const BASE_OUTER = 72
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
  /**
   * **给 foliate 的宿主宽度**（不是纸张宽度）。
   *
   * 平时等于 `frameW`（宿主就是纸），只有中缝大到 foliate 的网格塞不下时才比纸宽
   * —— 那时宿主两头会伸出纸外，靠 `.book-frame` / `.reader-host` 的
   * `overflow: hidden` 裁掉。看不出来，但外白边因此稳住了。推导见 build() 上面那段。
   */
  hostW: number
}

/**
 * foliate 的 #top 是一张五列网格（paginator.js:469-475 的内联样式）：
 *
 *     [HG][HG][track3][HG][HG]      HG = --_gap/2
 *     #container 跨中间三列        → C = 2HG + track3 = g + track3
 *     track3 的上限 = --_max-width − --_gap = maxInline·cols − g
 *
 * ⚠️ `--_gap` 是**百分比**（我们传 `gapPct`），它在 grid-template-columns 里
 *    按 **#top 的宽度**（也就是宿主宽度 H，不是容器宽 C）解析：
 *
 *         g = a · H          （a = gapPct/100）
 *
 *    而 iframe 里真正的栏间距是 paginator.js:727 那条反解出来的
 *    `gapCss = a/(1−a) · C`。要让 gapCss 正好等于用户要的中缝，就取
 *    `a = gutter / (gutter + C)`（此时 a·H 按宿主宽解析出来的 g 也就等于 gutter，
 *    前提是 H = C + gutter —— 见下面那条铁律）。
 *
 * ---- 外白边为什么会被中缝顶大（2026-10-19 第二次真机诊断的结论）----
 *
 * 正文左缘离纸边的距离 = 网格左边两条轨道 + iframe 自己的左内边距：
 *
 *     outer = col1 + gapCss/2
 *     col1 ≥ g/2 = a·H/2                      （轨道 1 是 minmax(g/2, 1fr)）
 *     gapCss/2 = gutter/2                     （反解保证栏间距就是 gutter）
 *
 * 代入 a = gutter/(gutter + C)、H ≥ C：
 *
 *     outer ≥ gutter·H / (2(gutter+C)) + gutter/2 ≥ gutter/2 + gutter/2 = gutter
 *
 * **也就是 outer 恒 ≥ gutter，跟怎么调参数无关。** 容器不可能比宿主宽，
 * 于是「保住 outer 不变」等价于 `H ≥ C + gutter`：
 *
 *     H ≥ (W − 2·outer + gutter) + gutter
 *
 * 宿主 = 纸（H = W）时代进去只剩 `gutter ≤ outer` —— 这就是主人实测的
 * 「中缝一过 70 出头（他的 outer 正好 72）外白边就跟着一起涨」。
 * 那不是算错，是 foliate 的网格里**结构性**的下限；我上一版把上限猜成
 * 2·outer（176）是错的，差了一倍，所以 92~176 这一段仍然在涨。
 *
 * 唯一的出路：**让宿主比纸宽**。H = C + gutter 时上面取等号，
 * outer 精确等于 `BASE_OUTER + marginX`，与中缝完全无关；
 * 宿主多出来的那 2·(gutter − outer) 全长在纸外面，被 overflow:hidden 裁掉。
 * 见 BookFrame.hostW。
 */
function build(cols: 1 | 2, frameW: number, marginX: number, gutterPx: number): BookFrame {
  const gutter = cols === 2 ? gutterPx : 0
  // 外白边 = 固定基准 + 用户额外留白。**与中缝无关** —— 中缝只管两页之间的空档
  const outer = BASE_OUTER + marginX
  // 容器宽：由 outer = (frameW − C)/2 + gutter/2 反解
  //   C = frameW − 2·outer + gutter
  // 单页没有中缝，直接按外白边收。
  // ⚠️ 中缝 > 2·outer 时 C 会超过纸张 —— 不钳。正文由宿主宽度兜住
  //    （见 hostW），钳了反而把 outer 顶大，那正是要修的病。
  const container = cols === 2 ? frameW - outer * 2 + gutterPx : frameW - outer * 2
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
    gapPct: cols === 2 ? (gutterPx / (gutterPx + size)) * 100 : 0,
    // 用反解式而不是 outer + gutter/2：前者把 maxInline 取整的零头也算进去，
    // 热区宽度才不会比真实的空白带多出半像素。
    outerPad: (frameW - size) / 2 + gutter / 2,
    // 宿主宽 = 容器 + 一条中缝。中缝小的时候它还不如纸宽，那就照旧用纸宽
    // （那种情况网格本来就有富余，外白边已经恒定了）。
    hostW: cols === 2 ? Math.max(frameW, size + gutterPx) : frameW,
  }
}

/**
 * `build()` 的**逆运算**：要让单列正文宽正好等于 textW，纸张该多宽。
 *
 * 和 build() 是同一组公式的正反面，改一处必须同步改另一处：
 *   双页  container = frameW − 2·outer + gutterPx，textW = container/2 − gutterPx
 *   单页  container = frameW − 2·outer，textW = container
 * 其中 outer = BASE_OUTER + marginX（与中缝无关）。
 */
function frameWForTextW(cols: 1 | 2, textW: number, marginX: number, gutterPx: number): number {
  const outer = BASE_OUTER + marginX
  return cols === 2 ? 2 * textW + gutterPx + outer * 2 : textW + outer * 2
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
  /**
   * 双页中缝宽度（px）。
   *
   * 只影响「两页正文之间的空档」：外白边用的是固定的 BASE_OUTER + marginX，
   * 不跟这个值走。单页模式不使用它，但双页降级判定要按它留位置。
   */
  gutter: number
}

export function computeFrame({
  stageW,
  wantSpread,
  marginX,
  fontSize,
  measure = 'full',
  gutter,
}: FrameInput): BookFrame {
  // 纸张最多铺满整个窗口。窄窗口留个地板，免得算出没有意义的负数
  const avail = Math.max(MIN_TEXT_W + GUTTER * 2, Math.floor(stageW) - DESK_INSET * 2)
  const outer = BASE_OUTER + marginX
  /**
   * ⚠️ 中缝**不再钳上限**。
   *
   * 上一版钳在 2·outer，理由写的是「foliate 把 gap 的一半算进外白边」——
   * 那个推导漏了网格左边还有一条 `--_gap/2` 的轨道，真实下限是 outer ≥ gutter
   * 而不是 outer ≥ gutter/2。钳在 176 等于根本没钳（92 那里就已经开始涨了），
   * 主人报的「过了 70 就跟着涨」正是这个（他的 outer = 72）。
   * 正确的解不是钳，而是把宿主放宽（bookFrame 的 hostW），这样任意中缝都成立。
   */
  const g = Math.max(0, gutter)

  // 双页要放得下两页 MIN_TEXT_W 的正文 + 一条中缝 + 两侧外白边，否则老实降级单页。
  // 外白边固定 = BASE_OUTER + marginX，与中缝无关。
  const spreadW = Math.floor((avail - outer * 2 - g) / 2)
  const cols: 1 | 2 = wantSpread && spreadW >= MIN_TEXT_W ? 2 : 1

  // 版面宽度上限：目标字数 × 字号 → 反解成纸张宽度，再跟窗口取小。
  // 只在窗口**比目标宽**时生效；窗口本来就窄的话 cap ≥ avail，min() 放行 ——
  // 物理上放不下的行宽，任何档位都变不出来，此时「满宽」本就是唯一可能。
  const chars = MEASURE_CHARS[measure]
  if (chars === 0) return build(cols, avail, marginX, g)

  /**
   * ⚠️ 反解纸张宽度时固定用**默认中缝 GUTTER**，不跟用户的中缝走。
   *
   * 用一个会变的中缝反解，会得到「中缝越大 → 纸张越宽」（要保住行宽就得多给纸），
   * 而纸张一旦撞上窗口就被 min() 钳住 —— 于是纸张宽忽宽忽窄、正文宽还会跌进
   * 兜底比例（实测「适中」档中缝 120→160 时纸张 1592→1474、正文 648→569）。
   * 用户要的是「中缝只吃正文，纸和留白都别动」，所以基准钉死。
   */
  const base = build(cols, avail, marginX, GUTTER)
  const target = chars * fontSize
  // 目标行宽够得到就用它（1920 下「适中=36 字、窄=28 字」正是这条）；
  // 够不到时退到比例兜底 —— 宁可比设计目标窄一点，也不能什么都不做
  const textW = target <= base.textW ? target : base.textW * MEASURE_RATIO[measure]
  const cap = frameWForTextW(cols, textW, marginX, GUTTER)
  const capped = build(cols, Math.min(avail, Math.round(cap)), marginX, g)

  // 中缝极大时，被收窄的纸再扣掉中缝就可能算出负数正文宽 —— 那种情况退回满宽，
  // 宁可放弃「适中/窄」这一档，也不能把正文挤没。
  return capped.textW >= MIN_TEXT_W ? capped : build(cols, avail, marginX, g)
}
