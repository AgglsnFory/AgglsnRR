(async () => {
  const P = await import('/src/palette.ts')
  const rows = []
  const lum = (hex) => P.relLuminance(P.hexToRgb(hex))

  for (const { hex, label } of P.PAPER_PRESETS) {
    const paper = P.normHex(hex)
    const dark = P.isDarkPaper(paper)
    const base = dark ? P.BASE_ACCENT.dark : P.BASE_ACCENT.light
    const accent = P.adaptiveAccent(paper, base)

    // 需求：纸暗 → 强调色必须比纸【亮】；纸亮 → 必须比纸【暗】
    const dLum = lum(accent) - lum(paper)
    const dirOK = dark ? dLum > 0 : dLum < 0
    const cr = P.contrastRatio(accent, paper)

    rows.push(
      `${label.padEnd(4)} 纸 ${paper} ${dark ? '暗' : '亮'}  ` +
        `底座 ${base}  成品 ${accent}  ` +
        `对比度 ${cr.toFixed(2)}:1  ` +
        `Δ亮度 ${dLum >= 0 ? '+' : ''}${dLum.toFixed(4)}  ` +
        `${dirOK ? '✅方向对' : '❌方向反了'}  ${cr >= 4.5 ? '' : '⚠️不过AA'}`,
    )
  }

  // 几个临界样本：中间调、以及内置主题用到的纸色
  const extra = ['#808080', '#767676', '#e8dcc4', '#1f2226']
  for (const hex of extra) {
    const paper = P.normHex(hex)
    const dark = P.isDarkPaper(paper)
    const base = dark ? P.BASE_ACCENT.dark : P.BASE_ACCENT.light
    const accent = P.adaptiveAccent(paper, base)
    const dLum = lum(accent) - lum(paper)
    rows.push(
      `边界 ${paper} ${dark ? '暗' : '亮'}  底座 ${base}  成品 ${accent}  ` +
        `对比度 ${P.contrastRatio(accent, paper).toFixed(2)}:1  ` +
        `Δ亮度 ${dLum >= 0 ? '+' : ''}${dLum.toFixed(4)}  ` +
        `${(dark ? dLum > 0 : dLum < 0) ? '✅' : '❌'}`,
    )
  }

  // readerColorVars 到底写没写 --reader-accent
  const vars = P.readerColorVars('#1f2226', '#e8e8e8', P.adaptiveAccent('#1f2226', P.BASE_ACCENT.dark))
  rows.push('')
  rows.push('readerColorVars(深纸) 产出的键：' + Object.keys(vars).join(', '))
  rows.push('  --reader-accent = ' + vars['--reader-accent'])
  rows.push('  --reader-accent-soft = ' + vars['--reader-accent-soft'])

  // 内置主题不该受影响
  const vars2 = P.readerColorVars('#ffffff', '#000000')
  rows.push('readerColorVars(不传 accent) 产出的键：' + Object.keys(vars2).join(', '))

  return rows.join('\n')
})()
