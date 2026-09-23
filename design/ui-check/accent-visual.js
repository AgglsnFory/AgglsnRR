(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  // ---- 进阅读态 ----
  let card = null
  for (let i = 0; i < 80; i++) {
    card = document.querySelector('.grid .card')
    if (card) break
    await sleep(150)
  }
  if (!card) return '❌ 书库没出书卡'
  card.click()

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
  if (!findView()) return '❌ 书页没渲染'

  // ---- 唤出标题栏 → 排版抽屉 → 自定义 → 指定纸色 ----
  window.dispatchEvent(new PointerEvent('pointermove', { clientY: 10, bubbles: true }))
  await sleep(450)
  const setBtn = [...document.querySelectorAll('.titlebar .tb-btn')].find(
    (b) => b.textContent.trim() === '排版',
  )
  if (!setBtn) return '❌ 找不到「排版」'
  setBtn.click()
  await sleep(450)

  const custom = document.querySelector(".swatch[data-swatch='custom']")
  if (!custom) return '❌ 找不到「自定义」'
  custom.click()
  await sleep(600)

  const idx = Number(window.__PAPER_IDX ?? 6)
  const dots = [...document.querySelectorAll('.paper-presets .paper-dot')]
  if (!dots[idx]) return `❌ 没有第 ${idx + 1} 颗纸色预设`
  dots[idx].click()
  await sleep(700)

  // ---- 收起抽屉，好让截图干净 ----
  setBtn.click()
  await sleep(500)

  const read = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim()

  const paper = read('--reader-bg')
  const accent = read('--reader-accent')

  // `?old=1` → 把 veil 换回**修复前**的 `color-mix(accent 9%, transparent)`，
  // 好拍一张「改之前长什么样」的对照图。同一套页面状态，只差这一个变量。
  if (new URLSearchParams(location.search).get('old') === '1') {
    document.documentElement.style.setProperty(
      '--reader-accent-veil',
      `color-mix(in srgb, ${accent} 9%, transparent)`,
    )
  }

  return [
    `纸 ${paper}`,
    `accent ${accent}`,
    `veil ${read('--reader-accent-veil') || '(未设置)'}`,
    `左热区 ${JSON.stringify(
      document.querySelector(".tap-zone[data-side='left']")?.getBoundingClientRect().toJSON() ?? null,
    )}`,
    `右热区 ${JSON.stringify(
      document.querySelector(".tap-zone[data-side='right']")?.getBoundingClientRect().toJSON() ?? null,
    )}`,
  ].join('\n')
})()
