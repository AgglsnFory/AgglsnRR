(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = []
  const push = (s) => out.push(s)

  const root = () => document.documentElement
  const cssv = (n) => getComputedStyle(root()).getPropertyValue(n).trim()
  const lum = (c) => {
    const m = c.match(/[\d.]+/g)
    if (!m) return NaN
    const [r, g, b] = [+m[0] / 255, +m[1] / 255, +m[2] / 255].map((v) =>
      v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
    )
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const cr = (a, b) => {
    const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x)
    return (l1 + 0.05) / (l2 + 0.05)
  }

  // ---- 等书渲染 ----
  const findView = () => {
    for (const el of document.querySelectorAll('*')) {
      if (el.renderer && typeof el.renderer.getContents === 'function') return el
    }
    return null
  }
  for (let i = 0; i < 100; i++) {
    if (findView()) break
    await sleep(150)
  }

  // ---- 唤出标题栏 → 打开排版抽屉 ----
  window.dispatchEvent(new PointerEvent('pointermove', { clientY: 10, bubbles: true }))
  await sleep(400)
  const setBtn = [...document.querySelectorAll('.titlebar .tb-btn')].find(
    (b) => b.textContent.trim() === '排版',
  )
  if (!setBtn) return '❌ 找不到「排版」按钮'
  setBtn.click()
  await sleep(500)

  const measure = (tag) => {
    const paper = cssv('--reader-bg')
    const ink = cssv('--reader-fg')
    const accentVar = cssv('--reader-accent') || '(未设置)'
    const softVar = cssv('--reader-accent-soft') || '(未设置)'

    // ① 底部进度条
    const bar = document.querySelector('.reader-foot i')
    const barBg = bar ? getComputedStyle(bar).backgroundColor : null

    // ② 翻页热区悬浮层（伪元素）
    const zone = document.querySelector('.tap-zone')
    const zoneAfter = zone ? getComputedStyle(zone, '::after').backgroundImage : null

    // ③ 阅读态标题栏亮起来的按钮
    const tbBtn = document.querySelector(
      ".titlebar[data-surface='desk'] .titlebar-actions .tb-btn[data-on='true']",
    )
    const btnColor = tbBtn ? getComputedStyle(tbBtn).color : null
    const btnBg = tbBtn ? getComputedStyle(tbBtn).backgroundColor : null

    const dir = (c) => {
      if (!c || !paper) return '?'
      const d = lum(c) - lum(paper)
      return Math.abs(d) < 0.004 ? '≈与纸同亮' : d > 0 ? '比纸亮' : '比纸暗'
    }

    push(`【${tag}】`)
    push(`  纸 ${paper}   字 ${ink}`)
    push(`  --reader-accent = ${accentVar}   对比纸 ${/^#|rgb/.test(accentVar) ? cr(accentVar, paper).toFixed(2) + ':1' : '?'}`)
    push(`  --reader-accent-soft = ${softVar}`)
    push(`  ① 进度条底色 ${barBg}  → ${dir(barBg)}  对比纸 ${barBg ? cr(barBg, paper).toFixed(2) + ':1' : '?'}`)
    push(`  ② 热区悬浮层 ${zoneAfter}`)
    push(`  ③ 标题栏激活按钮  字 ${btnColor} → ${dir(btnColor)}  底 ${btnBg}`)
    push('')
  }

  // ---- 切到「自定义」主题 ----
  const customSwatch = document.querySelector(".swatch[data-swatch='custom']")
  if (!customSwatch) return '❌ 找不到「自定义」色板'
  customSwatch.click()
  await sleep(600)

  const dots = [...document.querySelectorAll('.paper-presets .paper-dot, .paper-presets button')]
  push(`找到纸色预设 ${dots.length} 颗`)
  push('')

  // 第 4 颗（索引 3）= 牛皮 #e8dcc4 亮纸；第 7 颗（索引 6）= 深灰 #1f2226 暗纸
  for (const [idx, name] of [
    [3, '牛皮 #e8dcc4（亮纸）'],
    [6, '深灰 #1f2226（暗纸）'],
  ]) {
    const d = dots[idx]
    if (!d) {
      push(`❌ 取不到第 ${idx + 1} 颗预设`)
      continue
    }
    d.click()
    await sleep(700)
    measure(name)
  }

  return out.join('\n')
})()
