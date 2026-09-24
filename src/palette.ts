/**
 * 纸色 / 字色 —— 自定义配色的颜色数学与「自动配字色」建议。
 *
 * 为什么要有这个模块，而不是直接把两个色值塞进 CSS：
 * 正文是长时间盯着看的东西，「字」与「纸」的**对比度**不够是真的伤眼。
 * 用户调背景这件事不能只是把颜色存下来，得有人在旁边算清楚：
 * 这对配色合不合格、不合格该改成什么、为什么这个背景色天生做不到。
 *
 * 建议算法有两条约束，缺一不可：
 *
 *   ① 合规 —— 用 WCAG 2.1 的对比度公式衡量，正文要过 AAA（≥ 7:1）。
 *      顺带一提，内置的四个主题实测是 8.7 ~ 17.3，所以「建议档」定在 9:1
 *      不是拍脑袋，是跟这套设计自己的水准线对齐。
 *
 *   ② 不脏 —— 字色必须**继承纸色的色相**，只是把饱和度压下去。
 *      羊皮纸配深棕字、豆沙绿配墨绿字、纸白配中性黑。
 *      直接把字设成纯黑最省事，但那是「印刷厂默认」，不是「这本书的配色」——
 *      暖纸配冷黑会显脏，纸质书早就把这件事解决过了。
 */

export interface Rgb {
  r: number
  g: number
  b: number
}

export interface Hsl {
  h: number
  s: number
  l: number
}

/** 建议档的目标对比度。略高于 AAA 下限，落在内置主题的水准线上 */
export const INK_TARGET = 9
/** 柔和档：刚过 WCAG AAA */
export const INK_SOFT = 7
/** WCAG AA。低于它就不是「好不好看」的问题，是「伤不伤眼」的问题 */
export const AA = 4.5

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** 只认 `#rgb` / `#rrggbb`，其余一律回退。手输、旧数据、脏数据都从这里过一遍 */
export function normHex(input: string, fallback = '#ffffff'): string {
  const s = String(input ?? '').trim()
  const m3 = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s)
  if (m3) return `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`.toLowerCase()
  const m6 = /^#?([0-9a-f]{6})$/i.exec(s)
  if (m6) return `#${m6[1]}`.toLowerCase()
  return fallback
}

export function hexToRgb(hex: string): Rgb {
  const h = normHex(hex)
  return {
    r: parseInt(h.slice(1, 3), 16),
    g: parseInt(h.slice(3, 5), 16),
    b: parseInt(h.slice(5, 7), 16),
  }
}

export function rgbToHex(c: Rgb): string {
  const to = (v: number) =>
    Math.round(clamp(v, 0, 255))
      .toString(16)
      .padStart(2, '0')
  return `#${to(c.r)}${to(c.g)}${to(c.b)}`
}

export function rgbToHsl(c: Rgb): Hsl {
  const r = c.r / 255
  const g = c.g / 255
  const b = c.b / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) return { h: 0, s: 0, l }
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h: number
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6
  else if (max === g) h = ((b - r) / d + 2) / 6
  else h = ((r - g) / d + 4) / 6
  return { h: h * 360, s, l }
}

export function hslToRgb({ h, s, l }: Hsl): Rgb {
  const hh = (((h % 360) + 360) % 360) / 360
  if (s === 0) {
    const v = l * 255
    return { r: v, g: v, b: v }
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const f = (t: number) => {
    let x = t
    if (x < 0) x += 1
    if (x > 1) x -= 1
    if (x < 1 / 6) return p + (q - p) * 6 * x
    if (x < 1 / 2) return q
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6
    return p
  }
  return { r: f(hh + 1 / 3) * 255, g: f(hh) * 255, b: f(hh - 1 / 3) * 255 }
}

/** WCAG 2.1 相对亮度。注意不是简单的加权平均，要先去 sRGB 的伽马 */
export function relLuminance(c: Rgb): number {
  const ch = (v: number) => {
    const x = v / 255
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b)
}

function toRgb(v: string | Rgb): Rgb {
  return typeof v === 'string' ? hexToRgb(v) : v
}

/** WCAG 2.1 对比度，1 ~ 21。正文的合规线：AA = 4.5，AAA = 7 */
export function contrastRatio(a: string | Rgb, b: string | Rgb): number {
  const la = relLuminance(toRgb(a))
  const lb = relLuminance(toRgb(b))
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return (hi + 0.05) / (lo + 0.05)
}

export interface InkGrade {
  level: 'AAA' | 'AA' | 'weak' | 'bad'
  label: string
  /** 是否过 AA —— 用来决定要不要报警 */
  ok: boolean
}

export function gradeInk(ratio: number): InkGrade {
  if (ratio >= INK_SOFT) return { level: 'AAA', label: '优 · AAA', ok: true }
  if (ratio >= AA) return { level: 'AA', label: '良 · AA', ok: true }
  if (ratio >= 3) return { level: 'weak', label: '偏弱', ok: false }
  return { level: 'bad', label: '对比不足', ok: false }
}

/**
 * 这张纸是深色还是浅色 —— 决定字该往哪个方向走。
 *
 * 用 WCAG 亮度判，**不用** HSL 的 l：HSL 的 l 在黄色和蓝紫上给人的明暗感
 * 差得很远，拿它判方向整套配色会反。0.179 是「黑字」与「白字」能达到的
 * 最大对比度相等的那一点 —— 解 (L + 0.05)² = 1.05 × 0.05 得来；
 * 纸比它亮，深字的上限更高；比它暗，浅字的上限更高。
 */
export function isDarkPaper(hex: string): boolean {
  return relLuminance(hexToRgb(hex)) < 0.179
}

/**
 * 这张纸**最多**能做到多少对比度。
 *
 * 中间调的灰是天生残废：配黑配白都上不去。这是天花板，不是建议算法不够努力，
 * 所以要单独报出来，好让界面能劝用户把纸调浅或调深，而不是反复推荐同一个烂色。
 */
export function maxContrast(paperHex: string): number {
  return Math.max(contrastRatio('#000000', paperHex), contrastRatio('#ffffff', paperHex))
}

/**
 * 给这张纸配一个文字色。
 *
 * 做法：把纸色转成 HSL，**保留色相**、把饱和度压到三分之一并封在 5%~30%，
 * 然后从离纸最近的一端起步，一档一档往远离纸的方向推，第一个达标的就返回。
 *
 * 为什么用「往外推」而不是「搜最优」：对比度随亮度是单调的（往远离纸的方向
 * 一定单调升），所以第一个达标的档位就是「刚刚好」—— 最贴近纸色、
 * 又能达标的那一个。既不刺眼，也不需要写搜索。
 */
export function suggestInk(paperHex: string, target = INK_TARGET): string {
  const paper = hexToRgb(paperHex)
  const dark = isDarkPaper(paperHex)
  const { h, s } = rgbToHsl(paper)
  // 纸本身近中性时（如纯白、纯黑）就不该凭空造色，保持中性 ——
  // 否则「白纸配了一行偏蓝的字」会显得像没配好
  const sat = s < 0.03 ? 0 : clamp(s * 0.34, 0.05, 0.3)
  const start = dark ? 0.82 : 0.32
  const step = dark ? 0.006 : -0.006
  for (let i = 0; i <= 200; i++) {
    const l = start + step * i
    if (l > 1 || l < 0) break
    const rgb = hslToRgb({ h, s: sat, l })
    if (contrastRatio(rgb, paper) >= target) return rgbToHex(rgb)
  }
  // 整条路走完都没达标 —— 说明这张纸的上限就在那儿。
  // 此时不该交回一个"差一点点"的暗色（实测会给出 #010101 这种既难看
  // 又没意义的中间值），直接给纯黑 / 纯白：它就是这一侧的天花板，
  // 也正好等于界面上「最清晰」那一档的值，两处不会打架。
  return dark ? '#ffffff' : '#000000'
}

export interface PaperVerdict {
  /** 这张纸能达到的对比度上限 */
  ceiling: number
  /**
   * good       = 上限够到建议水准，正常配就好
   * tight      = 只能过 AA，到不了建议水准（中间调的纸多半如此）
   * impossible = 连 AA 都过不了 —— 任何字色都救不了这张纸
   */
  level: 'good' | 'tight' | 'impossible'
}

/**
 * 先判这张**纸**行不行，再谈字色。
 *
 * 顺序很重要：实测 #808080 这种中间调的灰，配黑或配白最多 5.3:1 ——
 * 能过 AA、却永远到不了 9:1。如果只看"当前这对配色合不合格"，
 * 它会被判为合格而完全不作声，用户就一直用着一张比建议水准差的纸。
 * 所以要把「纸的天花板」单独拎出来说。
 */
export function judgePaper(paperHex: string, target = INK_TARGET): PaperVerdict {
  const ceiling = maxContrast(paperHex)
  if (ceiling < AA) return { ceiling, level: 'impossible' }
  if (ceiling < target) return { ceiling, level: 'tight' }
  return { ceiling, level: 'good' }
}

export interface InkCandidate {
  key: 'rec' | 'soft' | 'max'
  label: string
  hint: string
  hex: string
  /** 现算的对比度 —— 界面上显示的就是它，不是估的 */
  ratio: number
}

/**
 * 三条建议。不是三个好看的色块，是三种**取舍**：
 * 推荐档跟内置主题同一水准，柔和档贴着 AAA 下限，最清晰档是天花板。
 * 每条都带实测对比度，用户能看见自己在换什么。
 */
export function inkCandidates(paperHex: string): InkCandidate[] {
  const mk = (
    key: InkCandidate['key'],
    label: string,
    hint: string,
    hex: string,
  ): InkCandidate => ({ key, label, hint, hex, ratio: contrastRatio(hex, paperHex) })
  const pure = isDarkPaper(paperHex) ? '#ffffff' : '#000000'
  const all = [
    mk('rec', '推荐', `目标 ${INK_TARGET}:1，与内置主题同一水准`, suggestInk(paperHex, INK_TARGET)),
    mk('soft', '柔和', `贴着 AAA ${INK_SOFT}:1，久读不刺眼`, suggestInk(paperHex, INK_SOFT)),
    mk('max', '最清晰', '最高对比，锐利但偏硬', pure),
  ]
  // 有些纸色下「推荐」和「柔和」会落到同一个值（起步就达标了），
  // 那就去掉重复项 —— 三个按钮里有俩长得一样，比只给两个更让人困惑
  return all.filter((c, i) => all.findIndex((o) => o.hex === c.hex) === i)
}

/** 真正拿去渲染的字色：开了自动就用推导值，否则用用户自己挑的 */
export function effectiveInk(paperColor: string, inkColor: string, inkAuto: boolean): string {
  const paper = normHex(paperColor)
  return inkAuto ? suggestInk(paper) : normHex(inkColor, suggestInk(paper))
}

/**
 * 「自定义」主题会借用的两套底座强调色。
 *
 * 只列 light / dark 两个，因为自定义纸色按明暗解析到的底座就只有这两个
 * （见 prefs.useResolvedTheme）。改 styles.css 里这两个主题的 `--accent`
 * 时必须同步这里，否则纸色一变强调色会跳到另一个蓝上。
 */
export const BASE_ACCENT = { light: '#007aff', dark: '#0a84ff' } as const

/**
 * 让强调色适配当前的纸。
 *
 * 为什么要做：强调色是**画在纸上的**（底部进度条、翻页热区的悬浮提示、
 * 阅读态标题栏上那几个亮起来的按钮字）。内置主题里纸和强调色是成对调过的，
 * 但自定义纸色一出来，这对就散了 —— 实测 `#e8dcc4`（牛皮）配浅色底座的
 * `#007aff` 只有 2.96:1，蓝字糊在纸上。规则很简单：
 *
 *   纸暗 → 强调色比纸**亮**；纸亮 → 强调色比纸**暗**。
 *
 * 做法：保留底座强调色的**色相与饱和度**（它还是那个蓝），只沿着明度
 * 远离纸色走，取第一个达到 AA 的档位。已经达标就**原样返回** ——
 * 内置主题的强调色是人工挑过的，一行都不要动。
 *
 * ⚠️ 明度是 HSL 的 l，而 WCAG 亮度对**高饱和**色并不随 l 单调
 * （蓝的绿分量是蓝分量的 10 倍权重，压暗时亮度甚至可能先升一下）。
 * 所以这里只"向外扫、取第一个达标"，不去假设单调性；扫不到就交白/黑。
 */
export function adaptiveAccent(paperHex: string, base: string, target = AA): string {
  const paper = hexToRgb(paperHex)
  if (contrastRatio(base, paper) >= target) return normHex(base)
  const { h, s, l } = rgbToHsl(hexToRgb(base))
  const dark = isDarkPaper(paperHex)
  const step = dark ? 0.006 : -0.006
  for (let i = 1; i <= 200; i++) {
    const nl = l + step * i
    if (nl > 1 || nl < 0) break
    const rgb = hslToRgb({ h, s, l: nl })
    if (contrastRatio(rgb, paper) >= target) return rgbToHex(rgb)
  }
  // 这张纸连纯白/纯黑都压不出 AA（中间调），那就给这一侧的天花板，
  // 跟 suggestInk 的处理保持一致
  return dark ? '#ffffff' : '#000000'
}

/** 自适应当前纸色的强调色 —— custom 主题之外都不需要，直接沿用底座 */
export function readerAccent(paperColor: string, base: string): string {
  return adaptiveAccent(normHex(paperColor), base)
}

/**
 * 「叠在纸上的淡色层」至少要与纸拉开多少对比度。
 * 1.35 是实测出来的下限：再低就属于「数值上确实变亮了，但眼睛看不出来」。
 */
export const VEIL_TARGET = 1.35

/**
 * 「极淡那一档」—— 翻页热区悬停时**整条**打底用的浓度。
 *
 * 刻意压在 VEIL_TARGET 之下：`veilColor` 给 veil 的定位是「保证一眼看得见」，
 * 但整条不再是主角了 —— 悬停时吸引视线的是叠在上面的椭圆光晕（用强档），
 * 整条只要「隐约知道这一条都能点」就够。1.35 → 1.12 大约是感知差的三分之一，
 * 对应内置主题那条 `color-mix(accent 3.5%)`（老的 9% 的三分之一多）。
 *
 * ⚠️ 这一档**必须**和光晕用不同的强度。同色同透明度叠在一起时，
 * 上面那层完全看不出来 —— 光晕会等于白做。
 */
export const VEIL_SOFT_TARGET = 1.12

/**
 * 把强调色**按纸反解**成一层可知觉的淡色（pre-blend 成实色）。
 *
 * 为什么不能像原来那样写死 `color-mix(accent 9%, transparent)`：
 * 叠加是**线性**的，感知**不是**。实测同一个 9%，
 * 在 `#1f2226` 深纸上叠出来只有 **1.13:1**（等于没叠，用户会说"没改到位"），
 * 在 `#ffffff` 上却有 1.3:1 看得出。同一组数值，深纸和浅纸的观感差一大截。
 *
 * 所以反过来解：以「合成色与纸的对比度」为目标，从小到大扫 alpha。
 * 单调性有保证 —— alpha 越大，合成色越靠近强调色，而强调色本身与纸的
 * 对比度 ≥AA（见 adaptiveAccent），所以这个函数一定能扫到解。
 *
 * 返回的是**已经混好纸色的实色**（不是半透明），这样「保证看得见」
 * 在像素上才真的成立，不受底下到底铺了什么影响。
 */
export function veilColor(paperHex: string, accentHex: string, target = VEIL_TARGET): string {
  const paper = hexToRgb(paperHex)
  const accent = hexToRgb(accentHex)
  for (let a = 0.08; a < 1.0001; a += 0.02) {
    const mix: Rgb = {
      r: Math.round(accent.r * a + paper.r * (1 - a)),
      g: Math.round(accent.g * a + paper.g * (1 - a)),
      b: Math.round(accent.b * a + paper.b * (1 - a)),
    }
    if (contrastRatio(mix, paper) >= target) return rgbToHex(mix)
  }
  // 连纯强调色都压不出目标（只可能出现在中间调纸上）→ 直接给强调色
  return normHex(accentHex)
}

/** 把纸色整体提亮 / 压暗一档（保留色相与饱和度）。用来一键救「中间调」那种废纸 */
export function shiftPaper(paperHex: string, deltaL: number): string {
  const { h, s, l } = rgbToHsl(hexToRgb(paperHex))
  return rgbToHex(hslToRgb({ h, s, l: clamp(l + deltaL, 0, 1) }))
}

/**
 * 中缝上的影：**始终比纸色暗**。
 *
 * 这一条以前是跟着**字色**走的（`color-mix(ink 14%, transparent)`）。
 * 浅纸深字时碰巧是对的（压下去一道影），深纸浅字时就反了 ——
 * 实测在 `#3b3b3b` 纸上叠出来是一道**亮线**，看着像纸裂了。
 * 物理上中缝是纸在中间卷下去，它只会挡光，不会发光，所以方向不该由字色决定。
 *
 * 改成从纸色自己派生：`factor = 0.9` 就是「取纸色的 90%」。
 *
 * ⚠️ 这里的判据是「**压完之后颜色有没有变**」，不是「对比度够不够」。
 * 一开始写成「对比度 < 1.04 就认为压不出来，改用亮线」，结果 `#1f2226`
 * 这种深灰纸（×0.9 后是 1.037:1）被判成"压不动"，中缝反而亮起来了 ——
 * 它明明还能暗下去，只是暗得不多。深色纸上的中缝本来就该是 barely there。
 * 只有真正**黑到底**的纸（纯黑 × 0.9 还是纯黑，颜色一个字节都没变）
 * 才反向提亮一点点 —— 中缝线的作用是给两页一个分界，看不见等于没有。
 */
export function spineTone(paperHex: string, factor: number): string {
  const paper = hexToRgb(paperHex)
  const shade = rgbToHex({ r: paper.r * factor, g: paper.g * factor, b: paper.b * factor })
  if (shade !== normHex(paperHex)) return shade
  return shiftPaper(paperHex, 0.03)
}

export interface PaperPreset {
  hex: string
  label: string
}

/**
 * 纸色预设。分浅深两组：浅色是纸质书的常见纸，深色是夜读。
 * 刻意**不**给中间调 —— 中间调的灰配什么字都不合格（见 maxContrast），
 * 摆在预设里等于给用户挖坑。
 *
 * 字色一律交给 `suggestInk` 自动推导，这里只挑纸。
 * （曾经的「石墨」`#3b3b3b` + `#b8b8b8` 这对人工配色已升格为
 * 独立主题 `graphite`，见 styles.css 的 `[data-theme='graphite']`。）
 */
export const PAPER_PRESETS: PaperPreset[] = [
  { hex: '#ffffff', label: '纸白' },
  { hex: '#f6f3ec', label: '象牙' },
  { hex: '#f4ecd8', label: '米黄' },
  { hex: '#e8dcc4', label: '牛皮' },
  { hex: '#dfead9', label: '豆沙绿' },
  { hex: '#e3ebf2', label: '雾蓝' },
  { hex: '#1f2226', label: '深灰' },
  { hex: '#000000', label: '纯黑' },
]

/** 把配色结果压成 CSS 变量。放在一处，App 与设计样张共用同一份，避免两处漂移。
 *
 * `accent` 只有自定义配色才传：那几个「画在纸上」的强调色（进度条、翻页热区
 * 的悬浮提示、阅读态标题栏亮起来的按钮）必须跟着纸走。不传就不写这两个变量，
 * CSS 里用 `var(--reader-accent, var(--accent))` 兜回主题自己的强调色 ——
 * 于是内置主题一个像素都不会变。 */
export function readerColorVars(
  paperColor: string,
  inkColor: string,
  accent?: string,
): Record<string, string> {
  const paper = normHex(paperColor)
  const ink = normHex(inkColor)
  const vars: Record<string, string> = {
    '--reader-bg': paper,
    '--reader-fg': ink,
    // 中缝的柔光与装订线**始终比纸色暗**（纸色的 93% / 90%）。
    // 曾经这两条跟着 ink 走，深纸浅字时会在中缝上画出一道**亮线** ——
    // 那是中缝在发光，物理上讲不通（见 spineTone）。
    '--spine-ink': spineTone(paper, 0.93),
    '--spine-line': spineTone(paper, 0.9),
    // 高亮块的透明度与混合模式。
    //
    // 这两个变量由 foliate 的 Overlayer 现读（overlayer.js:184-185，随 SVG 的
    // 内联 style 走 var(...)），而那个 SVG 是 `createSVGElement` 用**宿主**的
    // document 建的、挂在 paginator 的 shadow root 里 —— 所以变量必须落在宿主
    // 这边（styles.css 的 :root），注进书页 iframe 是没用的。
    //
    // 混合模式必须跟着纸的明暗翻面：
    //   浅纸配 multiply  → 像荧光笔压在纸上，字仍然清楚（normal 会让整块发灰蒙住字）
    //   深纸配 screen    → multiply 在深色上会压成一块墨，字反而看不见了
    '--overlayer-highlight-opacity': isDarkPaper(paper) ? '0.3' : '0.42',
    '--overlayer-highlight-blend-mode': isDarkPaper(paper) ? 'screen' : 'multiply',
  }
  if (accent) {
    const a = normHex(accent)
    vars['--reader-accent'] = a
    // 亮起来的按钮底色。浓度固定，跟着自适应后的强调色走
    vars['--reader-accent-soft'] = `color-mix(in srgb, ${a} 18%, transparent)`
    // 翻页热区 / 首次指引那两条**叠在纸上的淡色带**。不能写死 alpha ——
    // 同一个百分比在深纸和浅纸上观感差十倍（见 veilColor 的说明）。
    // 这里给的是已经混好纸色的**实色**，于是"保证看得见"在像素上成立。
    // 强弱两档：强档给椭圆光晕，极淡档给整条打底（见 VEIL_SOFT_TARGET）。
    vars['--reader-accent-veil'] = veilColor(paper, a)
    vars['--reader-accent-veil-soft'] = veilColor(paper, a, VEIL_SOFT_TARGET)
  }
  return vars
}
