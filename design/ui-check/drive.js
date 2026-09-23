(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const out = []
  for (let i = 0; i < 60 && !document.querySelector('.swatches'); i++) await sleep(100)
  const field = (txt) =>
    [...document.querySelectorAll('.field')].find((f) =>
      (f.querySelector('label')?.textContent ?? '').startsWith(txt),
    )

  // ---- 行距：模拟真用户拖动 range ----
  const lhF = field('行距')
  if (!lhF) return '❌ 找不到「行距」字段'
  const lhLabel = () => lhF.querySelector('label b')?.textContent
  const lhInput = lhF.querySelector('input[type=range]')
  out.push(
    `行距 初始：label=${lhLabel()} range.value=${lhInput?.value} ` +
      `min=${lhInput?.min} max=${lhInput?.max} step=${lhInput?.step} type=${lhInput?.type}`,
  )
  const nativeSet = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  ).set
  nativeSet.call(lhInput, '2.5')
  lhInput.dispatchEvent(new Event('input', { bubbles: true }))
  lhInput.dispatchEvent(new Event('change', { bubbles: true }))
  await sleep(250)
  out.push(`行距 设为 2.5 后：label=${lhLabel()} range.value=${lhInput?.value}`)
  nativeSet.call(lhInput, '1.3')
  lhInput.dispatchEvent(new Event('input', { bubbles: true }))
  await sleep(250)
  out.push(`行距 设为 1.3 后：label=${lhLabel()} range.value=${lhInput?.value}`)

  // ---- 版面宽度 ----
  const mF = field('版面宽度')
  if (!mF) return out.join('\n') + '\n❌ 找不到「版面宽度」字段'
  const seg = () => {
    const bs = [...mF.querySelectorAll('.seg button')]
    return bs.map((b) => `${b.textContent}${b.dataset.on === 'true' ? '*' : ''}`).join(' ')
  }
  out.push(`版面宽度 初始：label=${mF.querySelector('label b')?.textContent}  seg=${seg()}`)
  const click = async (name) => {
    const b = [...mF.querySelectorAll('.seg button')].find((x) => x.textContent.includes(name))
    if (!b) return out.push(`  ❌ 没有「${name}」按钮`)
    b.click()
    await sleep(250)
    out.push(
      ` 点「${name}」后：label=${mF.querySelector('label b')?.textContent}  seg=${seg()}`,
    )
  }
  await click('适中')
  await click('窄')
  await click('满宽')

  // ---- 字号（对照组：用户没抱怨这个）----
  const fsF = field('字号')
  if (fsF) {
    const inp = fsF.querySelector('input[type=range]')
    const before = fsF.querySelector('label b')?.textContent
    nativeSet.call(inp, '22')
    inp.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(250)
    out.push(`字号 22（对照组）：${before} → ${fsF.querySelector('label b')?.textContent}`)
  }
  return out.join('\n')
})()
