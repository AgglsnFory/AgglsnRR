(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = []
  const push = (s) => out.push(s)

  const cssv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim()

  const parse = (c) => {
    if (!c || typeof c !== 'string') return null
    const h = c.trim().match(/^#([0-9a-f]{6})$/i)
    if (h) {
      return [parseInt(h[1].slice(0, 2), 16), parseInt(h[1].slice(2, 4), 16), parseInt(h[1].slice(4, 6), 16), 1]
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
    return (
      0.2126 * g(p[0]) + 0.7152 * g(p[1]) + 0.0722 * g(p[2])
    )
    function g(v) {
      const x = v / 255
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    }
  }
  const cr = (a, b) => {
    if (isNaN(lum(a)) || isNaN(lum(b))) return NaN
    const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x)
    return (l1 + 0.05) / (l2 + 0.05)
  }
  const hexOf = (c) => {
    const p = parse(c)
    if (!p) return '(解析不了)'
    return '#' + p.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
  }
  const over = (c, paper) => {
    const p = parse(c)
    if (!p) return null
    if (p[3] >= 0.999) return hexOf(c)
    const q = parse(paper)
    if (!q) return null
    return '#' + [0, 1, 2].map((i) => Math.round(p[i] * p[3] + q[i] * (1 - p[3])).toString(16).padStart(2, '0')).join('')
  }
  const dir = (c, paper) => {
    if (!c || isNaN(lum(c)) || isNaN(lum(paper))) return '?'
    const d = lum(c) - lum(paper)
    if (Math.abs(d) < 0.004) return '❌≈同亮（看不出）'
    return d > 0 ? '比纸亮' : '比纸暗'
  }

  // ---- foliate 视图 ----
  const findView = () => {
    for (const el of document.querySelectorAll('*')) {
      if (el.renderer && typeof el.renderer.getContents === 'function') return el
    }
    return null
  }
  const docOf = () => findView()?.renderer?.getContents?.()[0]?.doc ?? null
  const paraStyle = (prop) => {
    const d = docOf()
    const p = d?.querySelector('p')
    return p ? d.defaultView.getComputedStyle(p)[prop] : null
  }

  // ---- ① 书库 → 点书卡 ----
  let card = null
  for (let i = 0; i < 80; i++) {
    card = document.querySelector('.grid .card')
    if (card) break
    await sleep(150)
  }
  if (!card) return '❌ 书库没出书卡'
  card.click()
  for (let i = 0; i < 120; i++) {
    if (findView()) break
    await sleep(150)
  }
  if (!findView()) return out.join('\n') + '\n❌ 书页没渲染'
  push('✅ 真 App + 真 foliate 已就绪（书库 → 点卡 → 开书）')

  // ---- ② 开排版抽屉 ----
  window.dispatchEvent(new PointerEvent('pointermove', { clientY: 10, bubbles: true }))
  await sleep(500)
  const setBtn = [...document.querySelectorAll('.titlebar .tb-btn')].find(
    (b) => b.textContent.trim() === '排版',
  )
  if (!setBtn) return out.join('\n') + '\n❌ 找不到「排版」按钮'
  setBtn.click()
  await sleep(600)
  push('✅ 已打开排版抽屉')

  const field = (txt) =>
    [...document.querySelectorAll('.drawer .field')].find((f) =>
      (f.querySelector('label')?.textContent ?? '').startsWith(txt),
    )

  // ---- ③ 切「自定义」→ 点「石墨」预设（第 7 颗，带配对字色）----
  const customSwatch = document.querySelector(".swatch[data-swatch='custom']")
  if (!customSwatch) return out.join('\n') + '\n❌ 找不到「自定义」色板'
  customSwatch.click()
  await sleep(700)

  const dots = [...document.querySelectorAll('.paper-presets .paper-dot')]
  push(`　纸色预设共 ${dots.length} 颗，其中带配对字色的 ${document.querySelectorAll(".paper-dot[data-pair='true']").length} 颗`)
  push('')
  const stone = dots.find((d) => (d.getAttribute('title') ?? '').includes('石墨'))
  if (!stone) return out.join('\n') + '\n❌ 找不到「石墨」预设'
  stone.click()
  await sleep(900)

  // ---- ④ 量全局配色与中缝 ----
  const paper = cssv('--reader-bg')
  const ink = cssv('--reader-fg')
  const spineLine = cssv('--spine-line')
  const spineInk = cssv('--spine-ink')
  const lineActual = over(spineLine, paper)
  const inkActual = over(spineInk, paper)

  push('【石墨预设点一下之后】')
  push(`  纸色 ${hexOf(paper)}   字色 ${hexOf(ink)}`)

  const pairBox = field('取色')
  push(`  取色器显示：${(pairBox?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)}`)
  push(`  正文对比度 ${cr(ink, paper).toFixed(2)}:1`)
  push('')
  push('【中缝：应始终比纸色暗】')
  push(`  --spine-line ${spineLine}  → 叠在纸上 ${lineActual}  ${dir(lineActual, paper)}  对比 ${cr(lineActual, paper).toFixed(3)}:1`)
  push(`  --spine-ink  ${spineInk}  → 叠在纸上 ${inkActual}  ${dir(inkActual, paper)}  对比 ${cr(inkActual, paper).toFixed(3)}:1`)
  push(`  期望（纸色 ×0.9）: ${hexOf('#' + [0, 1, 2].map((i) => Math.round(parse(paper)[i] * 0.9).toString(16).padStart(2, '0')).join(''))}`)
  const spine = document.querySelector('.book-spine')
  push(`  .book-spine 存在（双页时才有）：${spine ? '是' : '否'}`)
  push('')

  // ---- ⑤ 量四个「画在纸上」的强调色落点 ----
  const bar = document.querySelector('.reader-foot i')
  const barBg = bar ? getComputedStyle(bar).backgroundColor : null

  const zone = document.querySelector('.tap-zone')
  const zoneAfter = zone ? getComputedStyle(zone, '::after').backgroundImage : null
  const zs = zoneAfter && (zoneAfter.match(/color\(srgb[^)]*\)/) || zoneAfter.match(/rgba?\([^)]*\)/) || zoneAfter.match(/#[0-9a-f]{6}/i))
  const zoneActual = zs ? over(zs[0], paper) : null

  const tbBtn = document.querySelector(
    ".titlebar[data-surface='desk'] .titlebar-actions .tb-btn[data-on='true']",
  )
  const btnColor = tbBtn ? getComputedStyle(tbBtn).color : null
  const btnBg = tbBtn ? getComputedStyle(tbBtn).backgroundColor : null

  push('【强调色四个落点】')
  push(`  --reader-accent = ${cssv('--reader-accent')}`)
  push(`  ① 进度条      ${hexOf(barBg)}   ${dir(barBg, paper)}（对比纸 ${cr(barBg, paper).toFixed(2)}:1）`)
  push(`  ② 热区悬浮层  ${zoneActual}   ${dir(zoneActual, paper)}（对比纸 ${cr(zoneActual, paper).toFixed(2)}:1）`)
  push(
    `  ③ 标题栏激活  字 ${hexOf(btnColor)} ${dir(btnColor, paper)}（对比纸 ${cr(btnColor, paper).toFixed(2)}:1）` +
      `   底 ${hexOf(btnBg)}→叠加后 ${over(btnBg, paper)}`,
  )
  push(`  ④ 首次指引    色 ${hexOf(getComputedStyle(document.querySelector('.tour-zone') ?? document.body).color)}`)
  push('')
  push(`  对照你截图里的取样：按钮文字 #53a9ff、按钮底色叠后 #3f4d5d —— 上面两个数字应完全一致`)
  push('')

  // ---- ⑥ 字距 ----
  const lsF = field('字距')
  if (!lsF) {
    push('❌ 抽屉里找不到「字距」')
    return out.join('\n')
  }
  const lsInput = lsF.querySelector('input[type=range]')
  const nativeSet = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  // 取「正文里前 10 个字」的渲染宽度 —— 这是字距有没有真的排进去的硬证据：
  // 字距是加在每个字**后面**的，所以 10 个字宽 = 10×(字号 + 字距)。
  const firstNWidth = (n) => {
    const d = docOf()
    const p = d?.querySelector('p')
    const node = p?.firstChild
    if (!node || node.nodeType !== 3) return null
    const rg = d.createRange()
    rg.setStart(node, 0)
    rg.setEnd(node, Math.min(n, node.length))
    return +rg.getBoundingClientRect().width.toFixed(1)
  }
  push('【字距】')
  push(
    `  基线：控件「${lsF.querySelector('label b')?.textContent}」  前 10 字宽=${firstNWidth(10)}px  p.letter-spacing=${paraStyle('letterSpacing')}`,
  )
  for (const v of ['0.05', '0.2']) {
    nativeSet.call(lsInput, v)
    lsInput.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(1000)
    push(
      `  → ${v} em：控件「${lsF.querySelector('label b')?.textContent}」  前 10 字宽=${firstNWidth(10)}px  p.letter-spacing=${paraStyle('letterSpacing')}`,
    )
  }
  nativeSet.call(lsInput, '0')
  lsInput.dispatchEvent(new Event('input', { bubbles: true }))
  await sleep(900)
  push(`  复位：前 10 字宽=${firstNWidth(10)}px  p.letter-spacing=${paraStyle('letterSpacing')}`)

  return out.join('\n')
})()
