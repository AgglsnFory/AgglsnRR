import { FONT_FAMILIES, MEASURE_LABELS, THEME_LABELS, usePrefs } from '../prefs'
import type { FontKey, ThemeName } from '../prefs'

const THEME_ORDER: ThemeName[] = ['auto', 'light', 'dark', 'sepia', 'green']
const MEASURE_ORDER = ['full', 'medium', 'narrow'] as const

function Slider({
  label,
  value,
  min,
  max,
  step,
  suffix,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  suffix: string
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
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  )
}

export default function TypeControls() {
  const { prefs, update } = usePrefs()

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
              onClick={() => update({ theme: t })}
            />
          ))}
        </div>
      </div>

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
      </div>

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
    </>
  )
}
