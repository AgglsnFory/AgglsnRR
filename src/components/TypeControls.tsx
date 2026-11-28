import {
  AA,
  INK_TARGET,
  PAPER_PRESETS,
  contrastRatio,
  effectiveInk,
  gradeInk,
  inkCandidates,
  isDarkPaper,
  judgePaper,
  normHex,
  shiftPaper,
} from '../palette'
import { FLIP_EASE_RANGE, flipFeel } from '../flipEase'
import { FONT_FAMILIES, FONT_WEIGHTS, MEASURE_LABELS, THEME_LABELS, usePrefs } from '../prefs'
import type { FontKey, ThemeName } from '../prefs'
import { MEASURE_CHARS } from '../readers/bookFrame'

const THEME_ORDER: ThemeName[] = ['auto', 'light', 'dark', 'graphite', 'sepia', 'green', 'custom']
const MEASURE_ORDER = ['full', 'medium', 'narrow'] as const

function Slider({
  label,
  value,
  min,
  max,
  step,
  suffix,
  note,
  disabled,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  suffix: string
  /** 滑杆下面的小字：说清"这个数到底管什么手感"。`<b>` 里只有一个数字，说不清 */
  note?: string
  disabled?: boolean
  onChange: (v: number) => void
}) {
  return (
    <div className="field">
      <label>
        {label}
        <b>{`${value}${suffix}`}</b>
      </label>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      {note && <div className="sld-note">{note}</div>}
    </div>
  )
}

function ColorField({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (v: string) => void
}) {
  return (
    <label className="color-field">
      <span className="color-field-label">{label}</span>
      {/* 取色器本身藏在色块下面：原生 input[type=color] 在 Windows 上长得
          跟这套界面完全不搭，但它的取色对话框好用、能吸屏幕上的颜色 —— 留着它，
          只把它变成一个可以点的色块 */}
      <span className="color-chip" style={{ background: value }}>
        <input type="color" value={value} onChange={(e) => onChange(e.target.value)} />
      </span>
      <code>{value.toUpperCase()}</code>
    </label>
  )
}

/**
 * 自定义配色。
 *
 * 这个面板真正做的事不是「给你两个取色器」，而是**在你调背景的时候，
 * 一直在旁边算这对配色行不行**：
 *  - 预览卡里那段正文就是用你当前选的两个颜色渲染的，不是示意图；
 *  - 对比度是现算的 WCAG 值，不是估的；
 *  - 三条建议各自带着实测对比度，点一下即用；
 *  - 如果这张纸**天生**做不到（中间调的灰配黑配白都上不去），直接说明并给一键救法。
 */
function CustomColors() {
  const { prefs, update } = usePrefs()

  const paper = normHex(prefs.paperColor)
  const ink = effectiveInk(paper, prefs.inkColor, prefs.inkAuto)
  const ratio = contrastRatio(ink, paper)
  const grade = gradeInk(ratio)
  const candidates = inkCandidates(paper)
  const darkPaper = isDarkPaper(paper)
  // 先判纸，再判这对配色 —— 中间调的灰「能过 AA 但到不了建议水准」，
  // 只看当前配色的话它会被判为合格而一声不吭（实测 #808080 上限 5.3:1）
  const paperVerdict = judgePaper(paper)
  const paperPreset = PAPER_PRESETS.find((p) => p.hex === paper)

  return (
    <div className="custom-colors">
      <div className="field">
        <label>
          纸色预设
          <b>{paperPreset?.label ?? '自定义'}</b>
        </label>
        <div className="paper-presets">
          {PAPER_PRESETS.map((p) => (
            <button
              key={p.hex}
              className="paper-dot"
              style={{ background: p.hex }}
              data-on={p.hex === paper}
              title={`${p.label} ${p.hex.toUpperCase()}`}
              // 只改纸色，字色交给自动档 ——
              // 「调背景时自动给出文字颜色」的那一步
              onClick={() => update({ paperColor: p.hex })}
            />
          ))}
        </div>
      </div>

      <div className="field">
        <label>取色</label>
        <div className="color-fields">
          <ColorField
            label="纸色"
            value={paper}
            // 只改纸色，字色交给自动档 ——
            // 这就是「调背景时自动给出文字颜色」的那一步
            onChange={(v) => update({ paperColor: normHex(v, paper) })}
          />
          <ColorField
            label="字色"
            value={ink}
            // 手挑字色 = 要自己说了算，所以顺手关掉自动档。
            // 反之如果自动还开着，改一次纸色就把手动选择冲掉，两边会互相打架
            onChange={(v) => update({ inkColor: normHex(v, ink), inkAuto: false })}
          />
        </div>
        <button
          className="switch"
          data-on={prefs.inkAuto}
          onClick={() => update({ inkAuto: !prefs.inkAuto })}
        >
          <span className="switch-dot" aria-hidden />
          自动配字色
          <em>{prefs.inkAuto ? '跟着纸色走' : '已手动'}</em>
        </button>
      </div>

      <div className="field">
        <label>
          预览
          <b data-level={grade.level}>
            {ratio.toFixed(1)}:1 · {grade.label}
          </b>
        </label>
        <div className="ink-preview" style={{ background: paper, color: ink }}>
          <p>
            夜色渐深，她合上书，把信按原来的折痕折好——那个位置，她一伸手就能碰到。
          </p>
        </div>
      </div>

      <div className="field">
        <label>字色建议</label>
        <div className="ink-candidates">
          {candidates.map((c) => (
            <button
              key={c.key}
              className="ink-cand"
              style={{ background: paper, color: c.hex }}
              data-on={ink === c.hex}
              data-flag={c.key === 'rec' && !grade.ok ? 'fix' : undefined}
              title={c.hint}
              onClick={() => update({ inkColor: c.hex, inkAuto: false })}
            >
              <span className="ink-cand-name">{c.label}</span>
              <span className="ink-cand-ratio">{c.ratio.toFixed(1)}:1</span>
            </button>
          ))}
        </div>
      </div>

      {paperVerdict.level === 'impossible' ? (
        <p className="ink-warn">
          <b>这张纸天生做不到。</b>
          中间调的纸配黑字或白字最多只有 {paperVerdict.ceiling.toFixed(1)}:1，怎么调字色都过不了
          AA 的 {AA}:1。把纸调浅或调深就好了。
          <span className="ink-warn-actions">
            <button onClick={() => update({ paperColor: shiftPaper(paper, 0.22) })}>
              调浅一档
            </button>
            <button onClick={() => update({ paperColor: shiftPaper(paper, -0.22) })}>
              调深一档
            </button>
          </span>
        </p>
      ) : paperVerdict.level === 'tight' ? (
        <p className="ink-warn" data-level="tight">
          <b>这张纸偏中间调。</b>
          最多只能到 {paperVerdict.ceiling.toFixed(1)}:1 —— 已用到上限（现在 {ratio.toFixed(1)}
          :1），比建议的 {INK_TARGET}:1 低。读是能读，但把纸调浅或调深会舒服不少。
          <span className="ink-warn-actions">
            <button onClick={() => update({ paperColor: shiftPaper(paper, 0.22) })}>
              调浅一档
            </button>
            <button onClick={() => update({ paperColor: shiftPaper(paper, -0.22) })}>
              调深一档
            </button>
          </span>
        </p>
      ) : !grade.ok ? (
        <p className="ink-warn" data-level="weak">
          当前字色只有 {ratio.toFixed(1)}:1，长时间读会累。这张纸能做到{' '}
          {paperVerdict.ceiling.toFixed(1)}:1，点上面的「推荐」（目标 {INK_TARGET}:1）即可。
        </p>
      ) : !prefs.inkAuto ? (
        <p className="ink-hint">已改为手动配色，换纸色时字色不会跟着变。</p>
      ) : (
        <p className="ink-hint">
          字色跟着纸色走：换纸色就自动配一次，方向按纸的明暗来（现在是
          {darkPaper ? '深纸配浅字' : '浅纸配深字'}）。
        </p>
      )}
    </div>
  )
}

export default function TypeControls({ measureChars }: { measureChars?: number }) {
  const { prefs, update } = usePrefs()

  // 主题色板里「自定义」那一格直接画用户当前的配色，
  // 让人不用点进去就知道自己那对颜色长什么样
  const customPaper = normHex(prefs.paperColor)
  const customInk = effectiveInk(customPaper, prefs.inkColor, prefs.inkAuto)

  // 版面宽度：目标字数 vs 本窗口实测。差距讲明白，
  // 否则「点了没反应」和「窗口本来就不够宽」在界面上长得一模一样
  const measureTarget = MEASURE_CHARS[prefs.measure]
  const measureShort =
    measureTarget > 0 && measureChars !== undefined && measureChars < measureTarget - 1

  // 两个速度旋钮折算成"手感"（读法见 flipEase.ts）。每次渲染重算是刻意的：
  // 几十步二分，比 memo 的依赖数组更好维护 —— 拖动滑杆本来就该立刻反映出来。
  const feel = flipFeel(prefs.flipEaseStart, prefs.flipEaseEnd)

  return (
    <>
      <div className="field">
        <label>
          主题
          <b>{THEME_LABELS[prefs.theme]}</b>
        </label>
        <div className="swatches">
          {THEME_ORDER.map((t) => (
            <button
              key={t}
              className="swatch"
              data-swatch={t}
              data-on={prefs.theme === t}
              title={THEME_LABELS[t]}
              style={
                t === 'custom'
                  ? {
                      // 1px 过渡带（不是硬色标）：硬色标在 45° 上是没抗锯齿的
                      // 阶梯边，22px 下就是毛边。CSS 里的兜底渐变同理。
                      background: `linear-gradient(135deg, ${customPaper} 0 calc(50% - 0.5px), ${customInk} calc(50% + 0.5px) 100%)`,
                    }
                  : undefined
              }
              onClick={() => update({ theme: t })}
            />
          ))}
        </div>
      </div>

      {prefs.theme === 'custom' && <CustomColors />}

      <div className="field">
        <label>阅读方式</label>
        <div className="seg">
          <button
            data-on={prefs.readerMode === 'paginated'}
            onClick={() => update({ readerMode: 'paginated' })}
          >
            分页翻页
          </button>
          <button
            data-on={prefs.readerMode === 'scrolled'}
            onClick={() => update({ readerMode: 'scrolled' })}
          >
            连续滚动
          </button>
        </div>

        {/* 下面两个开关原先摆在阅读态顶栏最右那一组，主人要求收进这里 ——
            它们和「阅读方式」本来就是同一件事的几个面：一屏放几页、页脚显不显示
            页码。收到面板里还顺带解决了「沉浸态顶栏一收起就点不到」的问题。

            双页在滚动模式下**留着不藏、只禁用**：藏起来的话，滚动模式的用户
            打开面板会以为这个功能不存在；禁用 + 写明原因才说得清。 */}
        <button
          className="switch"
          data-on={prefs.readerMode === 'paginated' && prefs.spread}
          disabled={prefs.readerMode !== 'paginated'}
          onClick={() => update({ spread: !prefs.spread })}
        >
          <span className="switch-dot" aria-hidden />
          双页对开
          <em>
            {prefs.readerMode !== 'paginated'
              ? '滚动模式下没有对开'
              : prefs.spread
                ? '左右两页'
                : '一次一页'}
          </em>
        </button>

        <button
          className="switch"
          data-on={prefs.pageNum}
          onClick={() => update({ pageNum: !prefs.pageNum })}
        >
          <span className="switch-dot" aria-hidden />
          页码
          <em>{prefs.pageNum ? '显示' : '已隐藏'}</em>
        </button>
      </div>

      {prefs.readerMode === 'paginated' && (
        <>
          <div className="field">
            <label>翻页动画</label>
            <button
              className="switch"
              data-on={prefs.pageAnim}
              onClick={() => update({ pageAnim: !prefs.pageAnim })}
            >
              <span className="switch-dot" aria-hidden />
              横向滑动
              <em>{prefs.pageAnim ? '滑走旧页' : '直接跳页'}</em>
            </button>
            {/*
              这里**不读**系统的「减少动态效果」。系统那个开关管的是全平台的通用过渡，
              拿它决定阅读器的翻页观感并不合适 —— 而且它是静默生效的，
              开着系统开关的人只会以为"这功能没做出来"。
              要不要播，由这个开关说了算。
            */}
          </div>

          {/*
            起手 / 收尾速度。这两个数不直接等于缓动曲线的参数 ——
            映射与理由统一写在 src/flipEase.ts，这里只负责把"手感"翻译成人话：
            `<b>` 里那个数（0~100）用户看不懂，下面那行小字才说得清。
            关掉「横向滑动」时**留着不藏、只禁用**（与上面「双页对开」同一个做法）：
            藏起来的话，用户会以为这两个设置不存在。
          */}
          <Slider
            label="起手速度"
            value={prefs.flipEaseStart}
            min={FLIP_EASE_RANGE.min}
            max={FLIP_EASE_RANGE.max}
            step={FLIP_EASE_RANGE.step}
            suffix=""
            disabled={!prefs.pageAnim}
            note={
              prefs.pageAnim
                ? `前 10% 的时间走掉 ${Math.round(feel.takeoff * 100)}% 的路程`
                : '「横向滑动」关着，先把它打开'
            }
            onChange={(v) => update({ flipEaseStart: v })}
          />
          <Slider
            label="收尾速度"
            value={prefs.flipEaseEnd}
            min={FLIP_EASE_RANGE.min}
            max={FLIP_EASE_RANGE.max}
            step={FLIP_EASE_RANGE.step}
            suffix=""
            disabled={!prefs.pageAnim}
            note={
              prefs.pageAnim
                ? `最后三成时间走 ${Math.round(feel.landing * 100)}% 的路程 —— 往右拖 = 末尾更慢`
                : '「横向滑动」关着，先把它打开'
            }
            onChange={(v) => update({ flipEaseEnd: v })}
          />
        </>
      )}

      <div className="field">
        <label>字体</label>
        <select
          value={prefs.fontFamily}
          onChange={(e) => update({ fontFamily: e.target.value as FontKey })}
        >
          {(Object.keys(FONT_FAMILIES) as FontKey[]).map((k) => (
            <option key={k} value={k}>
              {FONT_FAMILIES[k].label}
            </option>
          ))}
        </select>
      </div>

      {/* 字重紧跟在字体后面：换字体与换粗细是同一件事的两个面，摆在一起才好对比。
          三档（常规 / 适中 / 加粗），但**只有一档是字体自己给的**：中文字族只有
          「常规 + 粗体」两个字面，「适中」是给常规字面加一层细描边凑出来的，
          「加粗」走合成粗体（黑体有真粗体）。理由见 prefs 的 FontWeight。
          宋体 / 楷体连粗体字面都没有，两档都靠浏览器合成、笔画密的字会发糊 ——
          这点**只写在按钮的 title 里**，不在面板上挂常驻说明（用户嫌吵）。 */}
      <div className="field">
        <label>
          字重
          <b>{FONT_WEIGHTS.find((w) => w.value === prefs.fontWeight)?.label}</b>
        </label>
        <div className="seg">
          {FONT_WEIGHTS.map((w) => (
            <button
              key={w.value}
              data-on={prefs.fontWeight === w.value}
              title={w.hint}
              onClick={() => update({ fontWeight: w.value })}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <label>对齐</label>
        <div className="seg">
          <button data-on={prefs.align === 'justify'} onClick={() => update({ align: 'justify' })}>
            两端对齐
          </button>
          <button data-on={prefs.align === 'left'} onClick={() => update({ align: 'left' })}>
            左对齐
          </button>
        </div>
      </div>

      <Slider
        label="字号"
        value={prefs.fontSize}
        min={12}
        max={32}
        step={1}
        suffix=" px"
        onChange={(v) => update({ fontSize: v })}
      />
      <Slider
        label="行距"
        value={prefs.lineHeight}
        min={1.2}
        max={3}
        step={0.1}
        suffix=""
        onChange={(v) => update({ lineHeight: v })}
      />
      {/* 单位是 em（相对字号），所以换字号时观感不会跑掉 */}
      <Slider
        label="字距"
        value={prefs.letterSpacing}
        min={0}
        max={0.2}
        step={0.01}
        suffix=" em"
        onChange={(v) => update({ letterSpacing: Math.round(v * 100) / 100 })}
      />
      <div className="field">
        <label>
          版面宽度
          <b>{MEASURE_LABELS[prefs.measure]}</b>
        </label>
        <div className="seg">
          {MEASURE_ORDER.map((m) => (
            <button key={m} data-on={prefs.measure === m} onClick={() => update({ measure: m })}>
              {MEASURE_LABELS[m]}
            </button>
          ))}
        </div>
        {/* 把「本窗口实测多少字/行」写出来。没有它，用户分不清
            「控件坏了」和「窗口本来就不够宽」—— 后者是实测踩到的真事：
            1500px 窗口放不下 36 字，点「适中」纸上一个像素都不动。 */}
        {measureChars !== undefined && (
          <p className="ink-hint measure-hint">
            {`本窗口实测 ${measureChars.toFixed(1)} 字/行`}
            {measureShort
              ? `　·　放不下目标的 ${measureTarget} 字，已按比例收窄（比满宽窄，但达不到目标）`
              : ''}
          </p>
        )}
      </div>

      <Slider
        label="额外页内留白"
        value={prefs.marginX}
        min={0}
        max={120}
        step={4}
        suffix=" px"
        onChange={(v) => update({ marginX: v })}
      />
      <Slider
        label="中缝宽度"
        value={prefs.gutter}
        min={0}
        max={200}
        step={4}
        suffix=" px"
        disabled={!(prefs.readerMode === 'paginated' && prefs.spread)}
        note={
          prefs.readerMode === 'paginated' && prefs.spread
            ? '左右两页正文之间的装订空白 —— 只调中缝，不影响「额外页内留白」'
            : '开「双页对开」才能调中缝'
        }
        onChange={(v) => update({ gutter: v })}
      />
      <Slider
        label="上下边距"
        value={prefs.marginY}
        min={8}
        max={140}
        step={4}
        suffix=" px"
        onChange={(v) => update({ marginY: v })}
      />
      <Slider
        label="段首缩进"
        value={prefs.indent}
        min={0}
        max={4}
        step={0.5}
        suffix=" 字"
        onChange={(v) => update({ indent: v })}
      />
      <Slider
        label="标题上方留白"
        value={prefs.headingGapTop}
        min={0}
        max={12}
        step={0.5}
        suffix=" em"
        note="章标题与上文的距离；只影响章标题，「书的格式」下不生效"
        onChange={(v) => update({ headingGapTop: v })}
      />
      <Slider
        label="标题下方留白"
        value={prefs.headingGapBottom}
        min={0}
        max={12}
        step={0.5}
        suffix=" em"
        onChange={(v) => update({ headingGapBottom: v })}
      />
    </>
  )
}
