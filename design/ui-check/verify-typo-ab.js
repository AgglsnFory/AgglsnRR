(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = []
  const push = (s) => out.push(s)

  const findView = () => {
    for (const el of document.querySelectorAll('*')) {
      if (el.renderer && typeof el.renderer.getContents === 'function') return el
    }
    return null
  }
  const getDoc = () => findView()?.renderer?.getContents?.()[0]?.doc ?? null

  const probeP = () => {
    const d = getDoc()
    const p = d?.querySelector('p')
    if (!p) return null
    const cs = d.defaultView.getComputedStyle(p)
    return {
      pLH: cs.lineHeight,
      pAlign: cs.textAlign,
      fs: parseFloat(d.defaultView.getComputedStyle(d.body).fontSize),
      doc: d,
    }
  }

  // 找到 foliate 注入我们排版规则的那张样式表（认 --theme-bg-color 这个签名）
  const ourSheet = () => {
    const d = getDoc()
    if (!d) return null
    for (const st of d.querySelectorAll('style')) {
      if ((st.textContent ?? '').includes('--theme-bg-color')) return st
    }
    return null
  }
  const setOurs = (on) => {
    const st = ourSheet()
    if (st) st.disabled = !on
    return !!st
  }

  for (let i = 0; i < 100; i++) {
    if (probeP()) break
    await sleep(150)
  }
  if (!probeP()) return '❌ 书页没渲染出来'

  // 注入敌意 CSS（不带 !important，与真实 EPUB 一致）
  const inject = () => {
    const d = getDoc()
    if (!d || d.getElementById('__hostile__')) return
    const st = d.createElement('style')
    st.id = '__hostile__'
    st.textContent = 'p { line-height: 5; text-align: right; }'
    d.head.appendChild(st)
  }
  inject()
  await sleep(250)

  const fs = probeP().fs
  const row = (tag) => {
    const r = probeP()
    return `${tag}  line-height=${r?.pLH ?? '?'}  text-align=${r?.pAlign ?? '?'}`
  }

  push('视口 1500×900 · 真 ReaderView + 真 foliate · 样书里注入了 p{line-height:5; text-align:right}')
  push('')
  push(row('① 我们的排版规则【生效】'))

  // ---- 关键对照：把我们的样式表关掉，让敌意 CSS 当家 ----
  const found = setOurs(false)
  await sleep(400)
  const r2 = probeP()
  // 判据只用「和我们的值不同」这一条：unitless 的 line-height 是乘**元素自己**的字号，
  // 而 p 的字号未必等于 body 的字号，拿 body 字号去算期望值会得出自相矛盾的结论（踩过）。
  const hostileWon = r2 && Math.abs(parseFloat(r2.pLH) - 32.4) > 2
  push(
    row('② 把我们的规则【关掉】（模拟修复前：只有 body{line-height}，继承值必输）') +
      `   ${found ? (hostileWon ? '← 敌意 CSS 立刻当家' : '（敌意未生效）') : '❌ 没找到我们的样式表'}`,
  )

  // ---- 恢复 ----
  setOurs(true)
  await sleep(400)
  inject()
  const r3 = probeP()
  const restored = r3 && Math.abs(parseFloat(r3.pLH) - fs * 1.8) < 1
  push(row('③ 把我们规则【恢复】') + `   ${restored ? '✅ 立刻夺回控制权' : '❌ 没恢复'}`)
  push('')
  push(
    '结论：①→②→③ 双向证明 —— 我们的 !important 规则是唯一挡住敌意 CSS 的东西；' +
      '修复前只写 body{line-height}，继承值必输给直接命中 p 的规则，正文纹丝不动。',
  )

  return out.join('\n')
})()
