(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = []
  const push = (s) => out.push(s)

  const cssv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim()

  // 统一解析 #rrggbb / rgb() / rgba() / color(srgb r g b / a) → [r,g,b,(a)]，0-255
  // ⚠️ 两个坑都踩过：① 拿 /[\d.]+/ 去啃 #1f2226 会得到 "1"、"2226" 这种垃圾；
  //    ② color(srgb ...) 的分量是 **0~1 浮点**，当 0~255 用会算出 2038 这种数。
  const parse = (c) => {
    if (!c || typeof c !== 'string') return null
    const h = c.trim().match(/^#([0-9a-f]{6})$/i)
    if (h) {
      return [
        parseInt(h[1].slice(0, 2), 16),
        parseInt(h[1].slice(2, 4), 16),
        parseInt(h[1].slice(4, 6), 16),
        1,
      ]
    }
    const srgb = c.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/)
    if (srgb) {
      return [
        Math.round(+srgb[1] * 255),
        Math.round(+srgb[2] * 255),
        Math.round(+srgb[3] * 255),
        srgb[4] === undefined ? 1 : +srgb[4],
      ]
    }
    const fn = c.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/)
    if (fn) return [+fn[1], +fn[2], +fn[3], fn[4] === undefined ? 1 : +fn[4]]
    return null
  }

  const lum = (c) => {
    const p = parse(c)
    if (!p) return NaN
    const [r, g, b] = [p[0] / 255, p[1] / 255, p[2] / 255].map((v) =>
      v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
    )
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const cr = (a, b) => {
    if (isNaN(lum(a)) || isNaN(lum(b))) return NaN
    const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x)
    return (l1 + 0.05) / (l2 + 0.05)
  }
  const show = (c) => (isNaN(cr(c, c)) || parse(c) === null ? '(未设置)' : `对比纸 ${cr(c, cssv('--reader-bg')).toFixed(2)}:1`)
  // 「比纸亮 / 比纸暗」——用 WCAG 亮度差判定，别用眼睛
  const dir = (c, paper) => {
    if (!c || isNaN(lum(c)) || isNaN(lum(paper))) return '?'
    const d = lum(c) - lum(paper)
    if (Math.abs(d) < 0.004) return '❌≈同亮（几乎看不出）'
    return d > 0 ? '✅比纸亮' : '✅比纸暗'
  }
  // 把半透明层叠在纸上的**实际观感色**算出来（不透明就是它自己）
  const over = (c, paper) => {
    const p = parse(c)
    if (!p) return null
    if (p[3] >= 0.999) return c
    const q = parse(paper)
    if (!q) return null
    const mix = [0, 1, 2].map((i) => Math.round(p[i] * p[3] + q[i] * (1 - p[3])))
    return `rgb(${mix.join(', ')})`
  }

  // ---- ① 书库 → 点书卡进阅读态 ----
  let card = null
  for (let i = 0; i < 80; i++) {
    card = document.querySelector('.grid .card')
    if (card) break
    await sleep(150)
  }
  if (!card) return '❌ 书库没出书卡'
  card.click()
  push('✅ 已点书卡（真点击）进入阅读态')

  // ---- ② 等书页渲染 ----
  const findView = () => {
    for (const el of document.querySelectorAll('*')) {
      if (el.renderer && typeof el.renderer.getContents === 'function') return el
    }
    return null
  }
  for (let i = 0; i < 120; i++) {
    if (findView()) break
    await sleep(150)
  }
  if (!findView()) return out.join('\n') + '\n❌ 书页没渲染出来'
  push('✅ 书页已渲染（真 foliate）')

  // ---- ③ 唤出沉浸标题栏 → 打开排版抽屉 ----
  window.dispatchEvent(new PointerEvent('pointermove', { clientY: 10, bubbles: true }))
  await sleep(500)
  const setBtn = [...document.querySelectorAll('.titlebar .tb-btn')].find(
    (b) => b.textContent.trim() === '排版',
  )
  if (!setBtn) return out.join('\n') + '\n❌ 找不到「排版」按钮'
  setBtn.click()
  await sleep(500)
  push('✅ 已打开排版抽屉')
  push('')

  const measure = (tag) => {
    const paper = cssv('--reader-bg')
    const accentVar = cssv('--reader-accent')
    const veilVar = cssv('--reader-accent-veil')

    const bar = document.querySelector('.reader-foot i')
    const barBg = bar ? getComputedStyle(bar).backgroundColor : null

    const zone = document.querySelector('.tap-zone')
    const zoneAfter = zone ? getComputedStyle(zone, '::after').backgroundImage : null
    // 从 linear-gradient(…) 里抠出第一个色标
    const firstStop = zoneAfter && zoneAfter.match(/(?:color\(srgb[^)]*\)|rgba?\([^)]*\)|#[0-9a-f]{6})/i)
    const zoneActual = firstStop ? over(firstStop[0], paper) : null

    const tour = document.querySelector('.tour-zone')
    const tourBg = tour ? getComputedStyle(tour).backgroundImage : null
    const tourStop = tourBg && tourBg.match(/(?:color\(srgb[^)]*\)|rgba?\([^)]*\)|#[0-9a-f]{6})/i)
    const tourColor = tour ? getComputedStyle(tour).color : null

    const tbBtn = document.querySelector(
      ".titlebar[data-surface='desk'] .titlebar-actions .tb-btn[data-on='true']",
    )
    const btnColor = tbBtn ? getComputedStyle(tbBtn).color : null
    const btnBg = tbBtn ? getComputedStyle(tbBtn).backgroundColor : null

    push(`【${tag}】`)
    push(`  纸 ${paper}`)
    push(`  --reader-accent       ${accentVar || '(未设置！)'}   ${show(accentVar)}`)
    push(`  --reader-accent-veil  ${veilVar || '(未设置)'}   ${show(veilVar)}`)
    push(`  ① 进度条     ${barBg}   ${show(barBg)}   ${dir(barBg, paper)}`)
    push(`  ② 热区悬浮层  ${zoneActual ?? '?'}   ${show(zoneActual)}   ${dir(zoneActual, paper)}`)
    push(`  ③ 标题栏激活 字 ${btnColor}  ${show(btnColor)}  ${dir(btnColor, paper)}   底 ${btnBg}`)
    push(`  ④ 首次指引带 ${tourStop ? over(tourStop[0], paper) : '?'}   ${dir(tourStop ? over(tourStop[0], paper) : null, paper)}   箭头 ${tourColor} ${show(tourColor)}`)
    push('')
  }

  // ---- ④ 切「自定义」主题 ----
  const customSwatch = document.querySelector(".swatch[data-swatch='custom']")
  if (!customSwatch) return out.join('\n') + '\n❌ 找不到「自定义」色板'
  customSwatch.click()
  await sleep(600)
  push(`✅ 已切到「自定义」主题，纸色预设 ${document.querySelectorAll('.paper-presets .paper-dot').length} 颗`)
  push('')

  // ---- ⑤ 暗纸 / 亮纸 各量一次 ----
  const dots = [...document.querySelectorAll('.paper-presets .paper-dot')]
  for (const [idx, name] of [
    [6, '深灰 #1f2226（暗纸）'],
    [3, '牛皮 #e8dcc4（亮纸）'],
    [0, '纸白 #ffffff（亮纸）'],
  ]) {
    const d = dots[idx]
    if (!d) {
      push(`❌ 取不到第 ${idx + 1} 颗预设`)
      continue
    }
    d.click()
    await sleep(800)
    measure(name)
  }

  return out.join('\n')
})()
