(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const OLD = new URLSearchParams(location.search).has('oldspine')

  let card = null
  for (let i = 0; i < 80; i++) {
    card = document.querySelector('.grid .card')
    if (card) break
    await sleep(150)
  }
  if (!card) return '❌ 书库没出书卡'
  card.click()
  await sleep(2000)
  window.dispatchEvent(new PointerEvent('pointermove', { clientY: 10, bubbles: true }))
  await sleep(500)
  const setBtn = [...document.querySelectorAll('.titlebar .tb-btn')].find(
    (b) => b.textContent.trim() === '排版',
  )
  setBtn?.click()
  await sleep(500)
  document.querySelector(".swatch[data-swatch='custom']")?.click()
  await sleep(700)
  const stone = [...document.querySelectorAll('.paper-presets .paper-dot')].find((d) =>
    (d.getAttribute('title') ?? '').includes('石墨'),
  )
  stone?.click()
  await sleep(900)

  // 关掉抽屉，好让中缝完整可见
  setBtn?.click()
  await sleep(600)

  const paper = getComputedStyle(document.documentElement).getPropertyValue('--reader-bg').trim()
  if (OLD) {
    // 复刻「修复前」：中缝跟着**字色**走（ink 14% / 7% 半透明），且不加 veil
    document.documentElement.style.setProperty(
      '--spine-line',
      'color-mix(in srgb, #b8b8b8 14%, transparent)',
    )
    document.documentElement.style.setProperty(
      '--spine-ink',
      'color-mix(in srgb, #b8b8b8 7%, transparent)',
    )
    await sleep(400)
  }
  const line = getComputedStyle(document.documentElement).getPropertyValue('--spine-line').trim()
  return `${OLD ? '【修复前】' : '【修复后】'} 纸=${paper}  --spine-line=${line}`
})()
