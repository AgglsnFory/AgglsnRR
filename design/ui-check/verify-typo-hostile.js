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

  // 量**正文元素 p**（不是 body）——修复后的规则是打到 p 上的，
  // 量 body 只会看到继承值，永远「看起来正常」，这个坑差点又踩一次。
  const probeP = () => {
    const d = getDoc()
    if (!d) return null
    const p = d.querySelector('p')
    if (!p) return null
    const cs = d.defaultView.getComputedStyle(p)
    const csBody = d.defaultView.getComputedStyle(d.body)
    return {
      pLH: cs.lineHeight,
      pAlign: cs.textAlign,
      bodyFS: csBody.fontSize,
      hostileInstalled: !!d.getElementById('__hostile__'),
    }
  }

  const fmt = (tag) => {
    const r = probeP()
    return `${tag}  p的line-height=${r?.pLH ?? '?'}  p的text-align=${r?.pAlign ?? '?'}  (字号 ${r?.bodyFS ?? '?'})`
  }

  // ---- 等书渲染 ----
  for (let i = 0; i < 100; i++) {
    if (probeP()) break
    await sleep(150)
  }
  if (!probeP()) return '❌ 书页没渲染出来'
  push(fmt('① 基线（无敌意 CSS）'))

  // ---- 注入敌意 CSS：模拟 EPUB 自带样式 ----
  // 刻意**不带 !important**，这才是真实 EPUB 的样子
  const inject = () => {
    const d = getDoc()
    if (!d || d.getElementById('__hostile__')) return
    const st = d.createElement('style')
    st.id = '__hostile__'
    st.textContent = `
      p { line-height: 5; text-align: right; }
      .calibre1 p { line-height: 4; }
    `
    d.head.appendChild(st)
  }
  inject()
  await sleep(200)
  push(fmt('② 注入敌意 CSS 后（p{line-height:5} 直接命中）'))

  // ---- 唤出抽屉，改行距 ----
  window.dispatchEvent(new PointerEvent('pointermove', { clientY: 10, bubbles: true }))
  await sleep(400)
  const btn = [...document.querySelectorAll('.titlebar .tb-btn')].find(
    (b) => b.textContent.trim() === '排版',
  )
  if (!btn) return out.join('\n') + '\n❌ 找不到「排版」按钮'
  btn.click()
  await sleep(500)

  const field = (txt) =>
    [...document.querySelectorAll('.drawer .field')].find((f) =>
      (f.querySelector('label')?.textContent ?? '').startsWith(txt),
    )
  const lhF = field('行距')
  const lhInput = lhF?.querySelector('input[type=range]')
  if (!lhInput) return out.join('\n') + '\n❌ 抽屉里找不到「行距」'
  const nativeSet = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  ).set

  const fs = parseFloat(probeP().bodyFS)
  for (const v of ['2.6', '1.3']) {
    nativeSet.call(lhInput, v)
    lhInput.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(800)
    inject() // foliate 重排可能换了 document，补一次
    const r = probeP()
    const expect = (fs * parseFloat(v)).toFixed(1) + 'px'
    const ok = r && Math.abs(parseFloat(r.pLH) - fs * parseFloat(v)) < 1
    push(
      fmt(`③ 行距滑块 → ${v}（期望 ${expect}）`) + `  ${ok ? '✅ 我们的值赢了敌意 CSS' : '❌ 被敌意 CSS 压住了'}`,
    )
  }

  // ---- 顺带验 text-align ----
  const alignBtn = [...document.querySelectorAll('.drawer .seg button')].find(
    (b) => b.textContent.includes('左'),
  )
  if (alignBtn) {
    alignBtn.click()
    await sleep(800)
    inject()
    const r = probeP()
    const ok = r && r.pAlign === 'left'
    push(fmt('④ 对齐 → 左') + `  ${ok ? '✅ 压住敌意 text-align:right' : '❌ 被压住'}`)
  }

  return out.join('\n')
})()
