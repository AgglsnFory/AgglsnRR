/**
 * 翻页动画的速度曲线 —— 一根 `cubic-bezier`，两个旋钮。
 *
 * 为什么单独一个模块，而不是把四个数直接写进 CSS：这条曲线**不只驱动位移**。
 * 纸快滑出去时要提亮一点（见 styles.css 的 `flip-sheen-grow`），而"起亮"的
 * 时刻定在**路程走到 2/3** 那一刻 —— 那是曲线的函数。换了曲线，那个时刻就变了，
 * 所以它必须由同一份数学推出来。两边各写一份常数，迟早对不上，
 * 而症状是"纸亮了但还没怎么动"这种最难归因的观感问题。
 *
 * 四个控制点里锁死两个：
 *   - `x1 = 0.22`：起手的**时间**刻度。锁死它，一个旋钮才只管一件事。
 *   - `y2 = 1`：收尾速度**收到 0**（水平落地）。最后一下是"滑进去"而不是"撞到位"。
 *
 * 剩下两个各管一头：
 *   - 起手（0~100）→ `y1`。`y1 / x1` 就是起步瞬间的瞬时速度
 *     （相对全程平均速度的倍数：3.64 就是"起手是平均速度的 3.6 倍"）。
 *   - 收尾（0~100）→ `x2`。⚠️ **`x2` 越大，末尾越快** —— 曲线更早贴近终点，
 *     最后那截爬得短。所以这个映射是**正的**（值大 = 收得急），
 *     别按"数大 = 慢"的直觉反着写。固定 `y1 = 0.80` 实测：`x2 = 0.22` 时
 *     最后 5% 的路程要花掉 48% 的时间，`x2 = 0.60` 时只花 31%。
 *
 * ⚠️ 两个旋钮不是正交的：总时长固定，起手一快，留给自己收尾的时间自然就多
 * —— 把"起手"往右拉，下面那行"最后 5% 路程用掉多少时间"也会跟着变大。
 * 这是三次贝塞尔的自由度的极限（只有两个可调点），不是映射写错了；
 * 界面上两个滑杆各自把**实测**读数写在小字里，用户看得到这个联动。
 */

/** 一条缓动曲线的四个控制点（x1, y1, x2, y2），与 CSS 的 cubic-bezier 同序 */
export type Ease4 = readonly [number, number, number, number]

/** 起手控制点锁死：只让"高度"变 */
const X1 = 0.22
/** 收尾控制点锁死：只让"横坐标"变。y=1 = 水平落地，收尾速度正好为 0 */
const Y2 = 1

/** 两个旋钮的默认档。原先写死的那条曲线（0.22, 0.61, 0.36, 1）在这套映射下等效于 32 / 37
    —— 默认 70 / 45 就是"起手快一点、收尾慢一点"：
    起手斜率 2.77 → 3.64、最后 5% 的路程用掉的时间 34% → 40%。 */
export const FLIP_EASE_DEFAULT = { start: 70, end: 45 } as const

/** 滑杆的量程 */
export const FLIP_EASE_RANGE = { min: 0, max: 100, step: 5 } as const

/* ---- 两个旋钮 → 两个控制点：默认档与两头量程 ----

   ⚠️ 默认档（70 / 45）**必须**仍然算出 (y1, x2) = (0.80, 0.391)，也就是主人现在
   手上这一档的手感。在这之上把两头拉开，让"拖到头"真的看得出来。

   为什么非拉不可（2026-09-28 主人："那个动画速度的调整好像没有效果"）：
   上一版两头只够到 y1 0.45~0.95、x2 0.22~0.60，实测"拖到头"与默认档的**最大位置差
   只有 30~40px**（纸宽 520px 的 6~8%），摊在 340ms 的滑动里人眼抓不住 ——
   不是没接线，是幅度太小。这一版拉到 0.33~1.00（y1）与 0.28~0.95（x2），
   两个对角（起手0/收尾100 与 起手100/收尾0）最大位置差 ≈ 262px。 */

/** 起手：0 → 1/3，70 → 0.80（= 现状），100 → 1.0。一次线性，默认档正好落在线上 */
const Y1_LO = 1 / 3
const Y1_HI = 1
/* ⚠️ 上限压在 1.0：`y1 > 1` 会让曲线在中段**冲过终点再退回来**
   （实测 y1 = 1.2 时进度走到 105%），纸会滑过头再弹回来。 */

/** 收尾：默认档仍算 0.391（沿用原来那条式子），但两头要够到 0.28 与 0.95 ——
    从 0.391 同时够到这两头，上下斜率差四倍，所以只能分段线性。
    实测每拖 5 格：默认档以下 3px、以上 7~11px（纸宽 520px）。
    「末尾更慢」是**往右**那个方向，所以有感觉的那半段正好在右半边。 */
const X2_AT_MIN = 0.28
const X2_AT_MAX = 0.95
const X2_DEFAULT = 0.22 + 0.0038 * FLIP_EASE_DEFAULT.end // = 0.391，与上一版一致
/* ⚠️ x2 **必须大于 x1 = 0.22**：否则曲线在 x 方向不再单调，纸会中途倒退。
   0.28 是留了 0.06 余量的下限，别再往下调。 */

/** 分段线性：能保住默认档不动，同时让两头各自拉到想要的量程 */
function knob(v: number, at0: number, at100: number, atDefault: number): number {
  const d = FLIP_EASE_DEFAULT.end
  return v <= d
    ? at0 + (atDefault - at0) * (v / d)
    : atDefault + (at100 - atDefault) * ((v - d) / (100 - d))
}

/**
 * 提亮的起跑线：**路程**走到这里才开始长。
 *
 * ⚠️ **当前未接线**（2026-09-29 起）。提亮档位改成了固定的三个百分比
 * （起滑 0 / 半程 50% / 快滑出 90%，写死在 styles.css 的 `flip-sheen-grow`），
 * 不再按曲线反推毫秒，所以这条与下面的 `flipTimeAt()` 现在都没有调用点。
 * 留着是因为"路程 ↔ 时间"的换算本身是通用的，将来要再用得上；
 * 谁要用先想清楚为什么不用现成的那三个百分比。
 */
export const SHEEN_AT = 2 / 3

const fallback = (v: unknown, def: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : def

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/** 收 4 位小数：`0.45 + 0.005 * 80` 在 IEEE754 里会算出 0.8500000000000001，直接拼进 CSS 很难看 */
const round4 = (v: number): number => Math.round(v * 1e4) / 1e4

/** 两个旋钮 → 一条曲线。入参容错：库里存坏的值只当默认档，不能让曲线算成 NaN */
export function flipEase(start: number, end: number): Ease4 {
  const s = clamp(fallback(start, FLIP_EASE_DEFAULT.start), 0, 100)
  const e = clamp(fallback(end, FLIP_EASE_DEFAULT.end), 0, 100)
  const y1 = Y1_LO + (Y1_HI - Y1_LO) * (s / 100)
  const x2 = knob(e, X2_AT_MIN, X2_AT_MAX, X2_DEFAULT)
  return [X1, round4(y1), round4(x2), Y2]
}

/** 交给 CSS 的那串（注入到 `--flip-ease`） */
export function flipEaseCss(start: number, end: number): string {
  const [x1, y1, x2, y2] = flipEase(start, end)
  return `cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`
}

/** 三次贝塞尔在一个维度上的取值（P0 = 0、P3 = 1，所以只需要两个控制点） */
function bez(p1: number, p2: number, t: number): number {
  const u = 1 - t
  return 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t
}

/**
 * 二分求根。`f` 在 [0,1] 上单调，32 步够到 1e-9 —— 比闭式解好读，
 * 而且不必担心三次方程的判别式分支（那才是容易写错的地方）。
 */
function solve(f: (t: number) => number, target: number): number {
  let lo = 0
  let hi = 1
  for (let i = 0; i < 32; i++) {
    const mid = (lo + hi) / 2
    if (f(mid) < target) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

/** 时间（0~1）→ 位移进度（0~1）。与浏览器跑 `cubic-bezier` 的结果一致 */
export function flipProgress(ease: Ease4, time: number): number {
  const t = solve((k) => bez(ease[0], ease[2], k), clamp(time, 0, 1))
  return bez(ease[1], ease[3], t)
}

/** 位移进度（0~1）→ 时间（0~1）。反向用：把"路程走到哪儿"换算成"第几毫秒"
 *  ⚠️ 与上面的 `SHEEN_AT` 一样，**当前没有调用点**（2026-09-29 提亮改成固定档位）。 */
export function flipTimeAt(ease: Ease4, progress: number): number {
  return solve((k) => flipProgress(ease, k), clamp(progress, 0, 1))
}

export interface FlipFeel {
  /** 前 10% 的**时间**走掉多少**路程**（0~1）—— 起手快不快 */
  takeoff: number
  /** 走到 70% 的时间时**还剩**多少**路程**（0~1）—— 收尾慢不慢 */
  landing: number
}

/**
 * 把一条曲线的"手感"读成两个数，给设置面板当说明用。
 *
 * 为什么不直接把 y1 / x2 显示出来：那两个数只有写过这条曲线的人才看得懂，
 * 用户要判断的是"起步是不是够快、最后是不是够慢"，那就报这两个百分比。
 *
 * ⚠️ 收尾这个读数**特意**用"还剩多少路程"，而不是"最后 5% 的路程花了多少时间"。
 * 后者听起来更贴题，实测却是**反的**：`x2` 越大，曲线越早贴近终点，
 * 那最后 5% 的路程反而收得更快（x2 = 0.28 时花 45% 时间、x2 = 0.95 时只花 18%）。
 * 而人眼看到的"末尾慢"是**另一件事** —— 走到七成时间时纸还在动、还没到位。
 * 两个指标方向相反，报错的那个会让用户按着读数往反方向调。
 */
export function flipFeel(start: number, end: number): FlipFeel {
  const ease = flipEase(start, end)
  return {
    takeoff: flipProgress(ease, 0.1),
    landing: 1 - flipProgress(ease, 0.7),
  }
}
