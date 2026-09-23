(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = []
  const push = (s) => out.push(s)

  // 找到 foliate 的 view 元素：它的 shadow root 是 closed，
  // 但 renderer 是实例上的公开字段，所以从元素上取，别去穿透 shadow DOM。
  const findView = () => {
    for (const el of document.querySelectorAll('*')) {
      if (el.renderer && typeof el.renderer.getContents === 'function') return el
    }
    return null
  }

  const width = (sel) => document.querySelector(sel)?.getBoundingClientRect().width ?? -1

  // 量「书页里真正排出来的列宽」—— 量结构（众数整行宽 + 两个列起点之差），不量差距
  const measure = () => {
    const v = findView()
    const d = v?.renderer?.getContents?.()[0]?.doc
    if (!d || !d.body) return null
    const wFreq = new Map()
    const lFreq = new Map()
    const walker = d.createTreeWalker(d.body, NodeFilter.SHOW_TEXT)
    let acc = 0
    let n = walker.nextNode()
    while (n && acc < 3000) {
      const take = Math.min((n.textContent ?? '').length, 3000 - acc)
      if (take > 0) {
        const rg = d.createRange()
        rg.setStart(n, 0)
        rg.setEnd(n, take)
        for (const r of rg.getClientRects()) {
          if (r.width < 1 || r.height < 1) continue
          wFreq.set(Math.round(r.width), (wFreq.get(Math.round(r.width)) ?? 0) + 1)
          lFreq.set(Math.round(r.left), (lFreq.get(Math.round(r.left)) ?? 0) + 1)
        }
        acc += take
      }
      n = walker.nextNode()
    }
    const mode = (m) => [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0
    const starts = [...lFreq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map((e) => e[0])
      .sort((a, b) => a - b)
    const colW = mode(wFreq)
    return {
      lh: d.defaultView.getComputedStyle(d.body).lineHeight,
      fontSize: d.defaultView.getComputedStyle(d.body).fontSize,
      colW,
      gutter: starts.length === 2 ? starts[1] - starts[0] - colW : 0,
      charPerLine: +(colW / parseFloat(d.defaultView.getComputedStyle(d.body).fontSize)).toFixed(1),
    }
  }

  const line = (tag) => {
    const m = measure()
    return (
      `${tag}  行距=${m?.lh ?? '?'}  列宽=${m?.colW ?? '?'}px（${m?.charPerLine ?? '?'} 字/行）` +
      `  纸张=${Math.round(width('.book-frame'))}px  舞台=${Math.round(width('.reader-stage'))}px`
    )
  }

  // ---- 等真书渲染出来 ----
  for (let i = 0; i < 100; i++) {
    const m = measure()
    if (m && m.colW > 0) break
    await sleep(150)
  }
  if (!measure()) return '❌ 书页始终没渲染出来'

  // ---- 唤出沉浸式标题栏（指针进入顶端热区）----
  window.dispatchEvent(new PointerEvent('pointermove', { clientY: 10, bubbles: true }))
  await sleep(400)
  const settingsBtn = [...document.querySelectorAll('.titlebar .tb-btn')].find(
    (b) => b.textContent.trim() === '排版',
  )
  if (!settingsBtn) return '❌ 找不到「排版」按钮，标题栏没唤出'
  settingsBtn.click()
  await sleep(500)
  push('✅ 已打开排版抽屉（真按钮点击）')

  push(line('基线（满宽 / 行距 1.8）'))

  // ---- ① 拖行距 ----
  const field = (txt) =>
    [...document.querySelectorAll('.drawer .field')].find((f) =>
      (f.querySelector('label')?.textContent ?? '').startsWith(txt),
    )
  const lhF = field('行距')
  if (!lhF) return out.join('\n') + '\n❌ 抽屉里找不到「行距」'
  const lhInput = lhF.querySelector('input[type=range]')
  const nativeSet = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  ).set
  for (const v of ['2.6', '1.3']) {
    nativeSet.call(lhInput, v)
    lhInput.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(700)
    push(line(`行距滑块 → ${v}（控件显示 ${lhF.querySelector('label b')?.textContent}）`))
  }
  nativeSet.call(lhInput, '1.8')
  lhInput.dispatchEvent(new Event('input', { bubbles: true }))
  await sleep(700)

  // ---- ② 点版面宽度三档 ----
  const mF = field('版面宽度')
  if (!mF) return out.join('\n') + '\n❌ 抽屉里找不到「版面宽度」'
  for (const name of ['适中', '窄', '满宽']) {
    const b = [...mF.querySelectorAll('.seg button')].find((x) =>
      x.textContent.includes(name),
    )
    b?.click()
    await sleep(800)
    push(line(`版面宽度 → ${name}（控件显示 ${mF.querySelector('label b')?.textContent}）`))
  }

  return out.join('\n')
})()
