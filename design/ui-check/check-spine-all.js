(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = []
  const push = (s) => out.push(s)

  const cssv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim()
  const parse = (c) => {
    if (!c) return null
    const h = c.trim().match(/^#([0-9a-f]{6})$/i)
    if (h)
      return [
        parseInt(h[1].slice(0, 2), 16),
        parseInt(h[1].slice(2, 4), 16),
        parseInt(h[1].slice(4, 6), 16),
        1,
      ]
    const fn = c.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/)
    if (fn) return [+fn[1], +fn[2], +fn[3], fn[4] === undefined ? 1 : +fn[4]]
    return null
  }
  const lum = (c) => {
    const p = parse(c)
    if (!p) return NaN
    const g = (v) => {
      const x = v / 255
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * g(p[0]) + 0.7152 * g(p[1]) + 0.0722 * g(p[2])
  }
  const cr = (a, b) => {
    if (isNaN(lum(a)) || isNaN(lum(b))) return NaN
    const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x)
    return (l1 + 0.05) / (l2 + 0.05)
  }
  const over = (c, paper) => {
    const p = parse(c)
    if (!p) return null
    const q = parse(paper)
    if (!q) return null
    const m = [0, 1, 2].map((i) => Math.round(p[i] * (p[3] ?? 1) + q[i] * (1 - (p[3] ?? 1))))
    return '#' + m.map((v) => v.toString(16).padStart(2, '0')).join('')
  }
  const arrow = (c, paper) => {
    if (!c || isNaN(lum(c)) || isNaN(lum(paper))) return '?'
    return lum(c) > lum(paper) ? '亮' : '暗'
  }

  let card = null
  for (let i = 0; i < 80; i++) {
    card = document.querySelector('.grid .card')
    if (card) break
    await sleep(150)
  }
  if (!card) return '❌ 书库没出书卡'
  card.click()
  await sleep(1500)
  window.dispatchEvent(new PointerEvent('pointermove', { clientY: 10, bubbles: true }))
  await sleep(500)
  const setBtn = [...document.querySelectorAll('.titlebar .tb-btn')].find(
    (b) => b.textContent.trim() === '排版',
  )
  setBtn?.click()
  await sleep(500)
  document.querySelector(".swatch[data-swatch='custom']")?.click()
  await sleep(700)

  const dots = [...document.querySelectorAll('.paper-presets .paper-dot')]
  push(`遍历 ${dots.length} 个纸色预设，看中缝线与柔光是不是**始终比纸暗**：`)
  push('')
  push('  纸色      名称     中缝线(合成)        对纸      方向   柔光(合成)        对纸      方向')
  let bad = 0
  for (const d of dots) {
    const title = d.getAttribute('title') ?? ''
    const label = title.split(' ')[0]
    d.click()
    await sleep(650)
    const paper = cssv('--reader-bg')
    const line = over(cssv('--spine-line'), paper)
    const soft = over(cssv('--spine-ink'), paper)
    const dl = arrow(line, paper)
    const ds = arrow(soft, paper)
    if (dl !== '暗' || ds !== '暗') bad++
    push(
      `  ${paper.padEnd(9)} ${label.padEnd(7)} ${line}  ${cr(line, paper).toFixed(3)}:1  ${dl === '暗' ? '✅暗' : '⚠️' + dl}   ` +
        `${soft}  ${cr(soft, paper).toFixed(3)}:1  ${ds === '暗' ? '✅暗' : '⚠️' + ds}`,
    )
  }
  push('')
  push(bad === 0 ? '✅ 全部为「比纸暗」' : `⚠️ 有 ${bad} 处不是「比纸暗」（见上）`)
  return out.join('\n')
})()
