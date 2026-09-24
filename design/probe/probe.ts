/**
 * 书页几何验证探针 —— 用**真的 foliate-js** 打开一本**真的 EPUB**，
 * 把 App 的几何、样式、DOM 结构原样搬过来，看双页对开是否真的成立，
 * 并确认「打开 EPUB 白屏」那个 BUG 已经修好。
 *
 * 为什么值得单独做：foliate 的分栏靠 CSS 多栏 + 一堆 CSS 变量协同出来，
 * 光读源码容易推错；而「白屏」这种失败在某些时序下连异常都不抛。
 *
 * 关键设计：**每一次 await 都带限时器**。上一次探针停在 open() ok 之后就没声了，
 * 有了限时器就能直接指出是哪一步不返回，而不是干等截图。
 *
 * 跑法：npm run dev  → 打开 http://localhost:1420/design/probe/
 * 生成样书：python tools/make-probe-epub.py
 */

import '../../src/styles.css'
import { MEASURE_CHARS, computeFrame, opticalTopPad } from '../../src/readers/bookFrame'
import { applyFoliateLayout } from '../../src/readers/applyFoliateLayout'
import {
  INK_SOFT,
  INK_TARGET,
  PAPER_PRESETS,
  contrastRatio,
  gradeInk,
  inkCandidates,
  isDarkPaper,
  judgePaper,
  maxContrast,
  normHex,
  readerColorVars,
  suggestInk,
} from '../../src/palette'
import { DEFAULT_PREFS, cssVar, readerColors, type Prefs } from '../../src/prefs'

const report = document.getElementById('report') as HTMLPreElement
const lines: string[] = []

function say(text: string) {
  lines.push(text)
  report.textContent = lines.join('\n')
}

/** 限时器：把「不返回」变成「明确报错」，避免探针自己静默挂死。 */
function lim<T>(p: Promise<T> | T, ms: number, label: string): Promise<T> {
  const t0 = performance.now()
  return Promise.race([
    Promise.resolve(p).then((v) => {
      say(`   ⏱ ${label} 用了 ${Math.round(performance.now() - t0)}ms`)
      return v
    }),
    new Promise<T>((_, rej) =>
      setTimeout(() => rej(new Error(`⏱ ${label} 超过 ${ms}ms 仍未返回`)), ms),
    ),
  ])
}

function box(label: string, el: Element | null | undefined) {
  if (!el) return say(`${label}: (不存在)`)
  const r = el.getBoundingClientRect()
  say(`${label}: ${Math.round(r.width)}×${Math.round(r.height)}`)
}

async function main() {
  const stage = document.getElementById('stage') as HTMLElement
  const host = document.getElementById('host') as HTMLElement
  const frameEl = document.getElementById('frame') as HTMLElement

  const prefs: Prefs = { ...DEFAULT_PREFS }

  // 窗口一换尺寸结论就跟着变，没法前后比对。
  // 用 ?w=1040 把舞台钉成一个确定宽度，几何才是可复现的。
  const q = new URLSearchParams(location.search)
  const pinW = Number(q.get('w')) || 0
  // 高度也要能钉死：上下边距是随窗口高度变的，不钉住就没法前后比对。
  // 标题栏是 absolute（不占布局），所以 shell 高 = 纸张高。
  const pinH = Number(q.get('h')) || 711
  if (pinW || q.get('h')) {
    const shell = document.querySelector('.shell') as HTMLElement
    shell.style.width = `${pinW || 1040}px`
    shell.style.height = `${pinH}px`
    shell.style.margin = '0 auto'
  }

  // 版面宽度档位也能从地址栏钉：?m=medium / ?m=narrow（默认 full）
  const measureQ = q.get('m')
  if (measureQ === 'full' || measureQ === 'medium' || measureQ === 'narrow') {
    prefs.measure = measureQ
  }

  // 自定义配色：?c=%23f4ecd8 指定纸色，字色走**同一套**自动推导
  // —— 探针页不许自己另算一遍颜色，否则又变成"验一个不存在的界面"
  const customPaper = q.get('c') ? normHex(q.get('c')!, '') : ''
  if (customPaper) {
    prefs.theme = 'custom'
    prefs.paperColor = customPaper
    prefs.inkAuto = true
  }
  // ?c2= 用来验「书已打开后再换热纸色」这条最容易出错的路径（见文件末尾）
  const switchPaper = q.get('c2') ? normHex(q.get('c2')!, '') : ''

  // 等两帧再量：vite 注入的 styles.css 与 pin 之后的重排都要落定，
  // 否则量到的是没样式的中间态（实测踩过，量出来是 500×450 这种假尺寸）
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null))))

  // ---- 先量舞台：白屏最常见的原因就是「容器没高度」----
  box('stage', stage)

  const stageW = stage.clientWidth
  const frame = computeFrame({
    stageW,
    wantSpread: true,
    marginX: prefs.marginX,
    fontSize: prefs.fontSize,
    measure: prefs.measure,
  })

  // ⚠️ 注入宽度必须**先于**量 .book-frame。
  // 真机上这个宽度是 ReaderView 用内联 style 注入的（styles.css 里 .book-frame
  // 只有 height:100%，宽度全靠内联值撑；里面的 .reader-host 是 absolute，不撑父级）。
  // 探针页没有 React，得自己注入 —— 上一版把 box('frame') 写在注入之前，
  // 报告里就冒出「frame: 0×674」，看着像塌了，其实只是量的时机不对。
  frameEl.style.width = `${frame.frameW}px`
  await new Promise((r) => requestAnimationFrame(r))

  // 热区宽度也由几何导出，跟 ReaderView 用同一份 ——
  // 否则截出来的热区宽度不是真机的，等于在验一个不存在的界面
  const tapW = Math.max(26, Math.round(frame.outerPad) - 4)
  stage.style.setProperty('--tap-w', `${tapW}px`)
  // 热区/指引的位置偏移，真机由 ReaderView 注入；满宽档为 0
  stage.style.setProperty('--page-x', `${Math.max(0, Math.round((stageW - frame.frameW) / 2))}px`)
  stage.style.setProperty('--flip-ms', '340ms')
  // 顶部光学补偿也要跟真机一致，否则量到的上下留白不是用户看到的那个
  const topPad = opticalTopPad(prefs.fontSize)
  stage.style.setProperty('--page-top-pad', `${topPad}px`)
  await new Promise((r) => requestAnimationFrame(r))

  box('frame', frameEl)
  box('host', host)
  say(`顶部光学补偿 --page-top-pad=${topPad}px（= 字号 ${prefs.fontSize}px ÷ 2）`)

  say(`stage=${stageW}px → cols=${frame.cols} textW=${frame.textW} gutter=${frame.gutter}`)
  say(`                frameW=${frame.frameW} maxInline=${frame.maxInline} gap=${frame.gapPct}%`)
  say(`外白边 outerPad=${frame.outerPad.toFixed(1)}px → 热区 --tap-w=${tapW}px`)
  say(
    tapW < frame.outerPad
      ? `✅ 热区(${tapW}) 窄于外白边(${frame.outerPad.toFixed(1)}) → 整条都在空白里，压不到正文`
      : `❌ 热区比外白边还宽，会盖住正文`,
  )

  const base = {
    wantSpread: true,
    marginX: prefs.marginX,
    fontSize: prefs.fontSize,
    measure: prefs.measure,
  }
  const probes = [700, 820, 900, 1000, 1180, 1280, 1440, 1920]
  say(
    `computeFrame 边界：${probes
      .map((w) => `${w}→${computeFrame({ ...base, stageW: w }).cols}栏`)
      .join('  ')}`,
  )

  // ---- 版面宽度三档：目标字数 vs 实际到手 ----
  // 几何是纯函数，真机所用即此处所算；「frameW → 真实列宽」这条映射
  // 已由满宽档的真 foliate 渲染锚定过（列宽 504 / 中缝 72 逐像素吻合）。
  say(`—— 版面宽度三档（窗口 ${stageW}px、字号 ${prefs.fontSize}px、双页）——`)
  for (const m of ['full', 'medium', 'narrow'] as const) {
    const f = computeFrame({ ...base, stageW, measure: m })
    const target = MEASURE_CHARS[m]
    const got = f.textW / prefs.fontSize
    say(
      `  ${m.padEnd(6)} 纸张 ${String(f.frameW).padStart(4)}px（占窗口 ${((f.frameW / stageW) * 100).toFixed(0)}%）` +
        `  列宽 ${String(f.textW).padStart(4)}px → ${got.toFixed(1)} 字/行` +
        (target > 0 ? `  目标 ${target} 字` : '  不限'),
    )
    if (target > 0) {
      say(
        Math.abs(got - target) <= 1
          ? `         ✅ 达成目标（差 ≤1 字，取整所致）`
          : got < target
            ? `         ⚠️ 本窗口放不下 ${target} 字，已退到能给的最宽`
            : `         ❌ 比目标还宽`,
      )
    }
  }

  // ---- 配色：内置基线 / 自动配字色 / 中间调天花板 ----
  // 这一段是**纯数学 + 读 CSS 令牌**，不依赖渲染；
  // 自定义配色要在它之后才生效，否则内联变量会污染"内置主题基线"的读数。
  say('—— 自定义配色（WCAG 2.1 对比度）——')
  const root = document.documentElement
  const keepTheme = root.dataset.theme ?? 'light'
  say('内置主题基线（现读 styles.css 的 --reader-bg / --reader-fg，现算）：')
  for (const t of ['light', 'dark', 'sepia', 'green'] as const) {
    root.dataset.theme = t
    const p = cssVar('--reader-bg')
    const i = cssVar('--reader-fg')
    const r = contrastRatio(i, p)
    say(`  ${t.padEnd(6)} ${p} / ${i} → ${r.toFixed(2)}:1  ${gradeInk(r).label}`)
  }
  root.dataset.theme = keepTheme

  say(`预设纸色 → 自动配字色（目标 ${INK_TARGET}:1）：`)
  let presetFail = 0
  for (const p of PAPER_PRESETS) {
    const ink = suggestInk(p.hex)
    const r = contrastRatio(ink, p.hex)
    const ceil = maxContrast(p.hex)
    const bad = ceil >= INK_SOFT && r < INK_SOFT
    if (bad) presetFail += 1
    say(
      `  ${p.label} ${p.hex} → ${ink}  ${r.toFixed(2)}:1` +
        `  该纸上限 ${ceil.toFixed(1)}:1  ${bad ? '❌ 达标失败' : '✅'}`,
    )
  }
  say(
    presetFail === 0
      ? `✅ ${PAPER_PRESETS.length} 个预设全部达到 AAA（${INK_SOFT}:1）以上`
      : `❌ 有 ${presetFail} 个预设没达标`,
  )

  // 对标：苹果 iBooks 的羊皮纸是人工调过的成品，我们的算法对同一张纸
  // 应该落到它附近 —— 落在附近说明"继承纸色色相"这条规则是对的，
  // 落成纯黑就说明算法丢掉了纸的温度
  const APPLE = { paper: '#f4ecd8', ink: '#4a3f35' }
  const ourSepia = suggestInk(APPLE.paper)
  say(
    `对标 iBooks 羊皮纸：它的成品 ${APPLE.paper}/${APPLE.ink} = ` +
      `${contrastRatio(APPLE.ink, APPLE.paper).toFixed(2)}:1；` +
      `本算法给出 ${ourSepia} = ${contrastRatio(ourSepia, APPLE.paper).toFixed(2)}:1`,
  )

  // 对抗用例：中间调的灰配黑配白都上不去，这是纸的天花板，
  // 界面必须能识别出来并劝用户换纸，而不是反复推同一个烂建议
  say('对抗用例（纸色本身就做不到的，要能识别出来）：')
  for (const c of ['#808080', '#8a8a8a', '#c8102e', '#fdfdfd', '#0b1020']) {
    const v = judgePaper(c)
    const ink = suggestInk(c)
    const r = contrastRatio(ink, c)
    const tag =
      v.level === 'impossible'
        ? '⚠️ 连 AA 都过不了 → 界面应劝退换纸'
        : v.level === 'tight'
          ? '⚠️ 能过 AA 但到不了建议水准 → 界面必须提示"已用到上限"'
          : `${v.level} ✅`
    say(`  ${c}  建议 ${ink} ${r.toFixed(2)}:1  上限 ${v.ceiling.toFixed(1)}:1  [${tag}]`)
  }

  // 三条建议之间的差别要真的拉开，否则用户点哪个都一样
  const cands = inkCandidates('#f4ecd8')
  say(
    `建议三档（米黄纸）：${cands.map((c) => `${c.label} ${c.hex} ${c.ratio.toFixed(2)}:1`).join('  |  ')}`,
  )

  // ---- 自定义配色落地（放到最后，免得内联变量污染上面的基线读数）----
  if (customPaper) {
    const { paper, ink } = readerColors(prefs)
    root.dataset.theme = isDarkPaper(paper) ? 'dark' : 'light'
    for (const [k, v] of Object.entries(readerColorVars(paper, ink))) {
      root.style.setProperty(k, v)
    }
    say(
      `自定义配色已应用：纸 ${paper} → 字 ${ink}（${contrastRatio(ink, paper).toFixed(2)}:1）` +
        `  底座 data-theme=${root.dataset.theme}`,
    )
  }

  // ---- 打开真书 ----
  const buf = await lim(fetch('./sample.epub').then((r) => r.arrayBuffer()), 8000, 'fetch epub')
  say(`epub 载入 ${(buf.byteLength / 1024).toFixed(1)} KB`)

  const file = new File([buf], 'sample.epub', { type: 'application/epub+zip' })
  const foliate: any = await lim(import('foliate-js/view.js'), 8000, 'import foliate')
  const view = new foliate.View()
  view.style.display = 'block'
  view.style.width = '100%'
  view.style.height = '100%'
  host.appendChild(view)

  let loadedSection = -1
  let relocated = 0
  view.addEventListener('load', (e: any) => {
    loadedSection = e.detail?.index ?? -2
  })
  view.addEventListener('relocate', () => {
    relocated += 1
  })

  await lim(view.open(file), 15000, 'view.open()')
  say(`open() ok  sections=${view.book?.sections?.length ?? '?'} toc=${view.book?.toc?.length ?? '?'}`)

  // 量一下渲染器落地后容器还是不是有高度
  const pag = view.renderer
  say(`renderer=<${pag?.tagName?.toLowerCase() ?? '?'}>  sections=${pag?.sections?.length ?? '?'}`)
  box('foliate-view', view)

  // ---- 修好的写法：始终传对象。foliate 的 init 没有 `= {}` 默认值 ----
  await lim(view.init({}), 15000, 'view.init({})')
  say(`init({}) ok  ← 修复后的调用；load 事件 index=${loadedSection} relocate=${relocated} 次`)

  applyFoliateLayout(view.renderer, prefs, frame)
  await new Promise((r) => setTimeout(r, 900))

  const renderer = view.renderer
  const contents = renderer.getContents?.() ?? []
  const doc: Document | undefined = contents[0]?.doc
  const cs = doc ? doc.defaultView!.getComputedStyle(doc.documentElement) : null
  const bodyBox = doc?.body?.getBoundingClientRect()
  const text = doc?.body?.textContent ?? ''

  say(`分页：page=${renderer.page ?? '?'} pages=${renderer.pages ?? '?'} contents=${contents.length}`)
  if (cs) {
    say(`html: columnWidth=${cs.columnWidth} columnGap=${cs.columnGap} columnCount=${cs.columnCount}`)
    say(`      padding=${cs.padding}`)
  }
  if (bodyBox) say(`body: ${Math.round(bodyBox.width)}×${Math.round(bodyBox.height)}`)

  // 自定义配色在**真渲染**里落没落下来：书页 body 的颜色与壳层的颜色都要对上，
  // 光看变量定义了不算数 —— foliate 是子组件，effect 比 App 早跑，
  // 「变量写对了但书页还是旧色」正是这条链路最容易出的错
  if (customPaper) {
    const readerEl = document.querySelector('.reader') as HTMLElement | null
    const shellBg = readerEl ? getComputedStyle(readerEl).backgroundColor : '(无 .reader)'
    const bodyBg = doc ? doc.defaultView!.getComputedStyle(doc.body).backgroundColor : '(无 body)'
    const bodyFg = doc ? doc.defaultView!.getComputedStyle(doc.body).color : '(无 body)'
    const want = normHex(prefs.paperColor)
    say(`自定义配色落地检查（设定纸色 ${want}）：`)
    say(`  .reader 背景 = ${shellBg}`)
    say(`  书页 body 背景 = ${bodyBg}   字色 = ${bodyFg}`)
    say(`  装订线 --spine-line=${cssVar('--spine-line')}   --spine-ink=${cssVar('--spine-ink')}`)
  }

  // ---- 真渲染实测：从字形的实际落点反推列宽与中缝 ----
  // 上面那些都是「按源码推出来的应该」，这一段量的是「屏幕上真的落成了什么」。
  // 中缝曾经错成 39px 就是推演与实渲染脱节造成的，所以每次都要量一遍。
  if (doc) {
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
    // 单个段落可能不足 300 字，要跨节点累计 —— 否则会静默采不到样本（踩过一次）。
    // 范围要够大：正文先填满左栏才轮到右栏，只取开头几百字会全落在同一栏里，
    // 永远拼不出一行「左右两栏都有」的样本。
    const ranges: Range[] = []
    let acc = 0
    let node = walker.nextNode() as Text | null
    while (node && acc < 3000) {
      const take = Math.min((node.textContent ?? '').length, 3000 - acc)
      if (take > 0) {
        const rg = doc.createRange()
        rg.setStart(node, 0)
        rg.setEnd(node, take)
        ranges.push(rg)
        acc += take
      }
      node = walker.nextNode() as Text | null
    }
    say(`取样 ${ranges.length} 个文本节点 / 累计 ${acc} 字`)

    // ⚠️ 两个坑都踩过：
    //  1) 文档是全篇一次分栏的，同一 y 上会同时出现「第1页左栏/右栏/第2页左栏…」，
    //     取最左两个算差距会跨页，算出 372px 这种鬼数。
    //  2) 段落首行有 2 字缩进，短行是常态；用「相邻两矩形的最小间隔」会被缩进带偏。
    // 稳的量法是量结构不量差距：列起点是等距的，间距 = 列宽 + 中缝。
    const rects: { l: number; r: number }[] = []
    for (const rg of ranges) {
      for (const r of rg.getClientRects()) {
        if (r.width < 1 || r.height < 1) continue
        rects.push({ l: r.left, r: r.right })
      }
    }
    // 众数宽度 = 整行宽度（两端对齐的正文里，整行行数远多于末行与缩进行）
    const wFreq = new Map<number, number>()
    const lFreq = new Map<number, number>()
    for (const x of rects) {
      const w = Math.round(x.r - x.l)
      const l = Math.round(x.l)
      wFreq.set(w, (wFreq.get(w) ?? 0) + 1)
      lFreq.set(l, (lFreq.get(l) ?? 0) + 1)
    }
    const pick = (m: Map<number, number>, skip = 0) =>
      [...m.entries()].sort((a, b) => b[1] - a[1]).slice(skip)[0]
    const colW = pick(wFreq)?.[0] ?? 0
    // 列起点取出现次数最多的两个（缩进行起点出现次数少，不会挤进前二）
    const starts = [...lFreq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map((e) => e[0])
      .sort((a, b) => a - b)
    if (colW && starts.length === 2) {
      const gut = starts[1] - starts[0] - colW
      const ok = Math.abs(colW - frame.textW) < 2 && Math.abs(gut - frame.gutter) < 2
      say(`列起点 ${starts.join(' / ')}（间距 ${starts[1] - starts[0]}）  整行宽 ${colW}`)
      say(`实测字形：列宽=${colW}px 中缝=${gut}px`)
      say(`${ok ? '✅' : '❌'} 实测 vs 几何：列宽 ${frame.textW} / 中缝 ${frame.gutter}`)
    } else {
      say(`⚠️ 样本不足，跳过实测（cols=${frame.cols}，${rects.length} 个矩形）`)
    }
  }

  say(`正文首行：「${text.trim().slice(0, 28)}」  共 ${text.replace(/\s/g, '').length} 字`)

  // ---- 垂直留白实测：栏内「首行到顶」和「末行到底」是否一样 ----
  // 用户反馈「上下边距看起来不一致，上面要调大」。肉眼判断不了，
  // 而且这里有一个**结构性**的偏：每栏最后一段的 0.55em 下外边距会落在栏底，
  // 于是下留白天然比上留白多半行 —— 眼睛读到的是「上面挤」。
  // 量法：documentElement 在 iframe 内从 (0,0) 起（foliate 已把它的 margin 归零、
  // height 设为栏高），所以首行 top 就是「栏顶到首行」的空隙，不需要知道 iframe 在哪。
  if (doc) {
    const deRect = doc.documentElement.getBoundingClientRect()
    const colH = deRect.height
    const hostRect = host.getBoundingClientRect()
    const frameRect = frameEl.getBoundingClientRect()
    // 光学补偿把宿主整体往下推，所以「纸张顶」比「宿主顶」更靠上
    const padTop = hostRect.top - frameRect.top
    const padBottom = frameRect.bottom - hostRect.bottom
    const colPitch = frame.textW + frame.gutter
    const rows: { t: number; b: number; l: number }[] = []
    const w2 = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
    let acc2 = 0
    let n2 = w2.nextNode() as Text | null
    while (n2 && acc2 < 9000) {
      const take = Math.min((n2.textContent ?? '').length, 9000 - acc2)
      if (take > 0) {
        const rg = doc.createRange()
        rg.setStart(n2, 0)
        rg.setEnd(n2, take)
        for (const r of rg.getClientRects()) {
          if (r.width < 1 || r.height < 1) continue
          rows.push({ t: r.top, b: r.bottom, l: r.left })
        }
        acc2 += take
      }
      n2 = w2.nextNode() as Text | null
    }
    // 逐栏统计，不只看第一栏 —— 分页余量是 0～行高 的随机值，
    // 只看一栏会得出「补过头」或「没补够」的假结论，要靠分布说话。
    const colCount = Math.ceil((rows.reduce((m, r) => Math.max(m, r.l), 0) + 1) / colPitch)
    const topGaps: number[] = []
    const botGaps: number[] = []
    for (let k = 0; k < colCount; k++) {
      const lo = k * colPitch - 1
      const hi = (k + 1) * colPitch - 1
      const inCol = rows.filter((r) => r.l >= lo && r.l < hi)
      if (!inCol.length) continue
      topGaps.push(Math.min(...inCol.map((r) => r.t)) - deRect.top)
      botGaps.push(deRect.bottom - Math.max(...inCol.map((r) => r.b)))
    }
    if (topGaps.length) {
      const outer = hostRect.height - colH // grid 的 row1 + row3（上下等分）
      const lineH = prefs.fontSize * prefs.lineHeight
      const inTop = topGaps[0]
      // 只统计「排满的栏」：余量 ≥ 一个行高说明这栏本来就没排满
      // （章节末尾，或下一段受 widows/orphans 保护整段搬走），
      // 那不是分页余量，算进来会把均值抬高，进而误判补偿量。
      const full = botGaps.filter((b) => b < lineH)
      const use = full.length ? full : botGaps
      const avgBot = use.reduce((a, b) => a + b, 0) / use.length
      // 让天地期望相等所需的补偿量 = 下空隙均值 − 上空隙
      const need = avgBot - inTop
      const vTop = padTop + outer / 2 + inTop
      const vBot = padBottom + outer / 2 + avgBot
      say(
        `栏高 ${Math.round(colH)}px  宿主高 ${Math.round(hostRect.height)}px  grid 上下外边距各 ${(outer / 2).toFixed(1)}px`,
      )
      say(`栏内上空隙 ${inTop.toFixed(1)}px（恒定 ≈ 半 leading）   共 ${botGaps.length} 栏`)
      say(
        `栏内下空隙（分页余量）：${botGaps
          .map((b) => (b < lineH ? b.toFixed(1) : `${b.toFixed(1)}*`))
          .join(' / ')}    （* = 未排满，不计入）`,
      )
      say(
        `  排满栏均值 ${avgBot.toFixed(1)}px   行高 ${lineH.toFixed(1)}px   半行 ${(lineH / 2).toFixed(1)}px（余量均匀分布在 0～行高）`,
      )
      say(
        `👉 视觉留白期望：上 ${vTop.toFixed(1)}px（grid ${(outer / 2).toFixed(1)} + 栏内 ${inTop.toFixed(1)} + 补偿 ${padTop}）`,
      )
      say(
        `                  下 ${vBot.toFixed(1)}px（grid ${(outer / 2).toFixed(1)} + 栏内 ${avgBot.toFixed(1)}）   差 ${(vBot - vTop).toFixed(1)}px`,
      )
      say(
        Math.abs(topPad - need) <= 5
          ? `✅ 补偿量得当：实补 ${topPad}px ≈ 所需 ${need.toFixed(1)}px（= 下空隙均值 − 上空隙）`
          : `⚠️ 补偿量偏差：所需 ${need.toFixed(1)}px，实补 ${topPad}px`,
      )
    } else {
      say(`⚠️ 取样未覆盖任何一栏，垂直留白未测`)
    }

    // 中缝装订线：要贯穿整张纸。曾经画 5%~95%，上下各断 33px
    const spine = document.querySelector('.book-spine')
    if (spine) {
      const a = getComputedStyle(spine, '::after')
      say(
        `中缝装订线：top=${a.top}  bottom=${a.bottom}  → ${
          parseFloat(a.top) <= 1 && parseFloat(a.bottom) <= 1 ? '✅ 贯穿整张纸' : '❌ 上下仍有断口'
        }`,
      )
    }
  }

  // ---- 翻页步长实测 ----
  // 双页对开时 next() 到底前进「一整幅」还是「一栏」？这决定翻页动画该做成
  // 「翻一张纸」还是「滚一栏」。几何推导这次已经错过两次，直接量。
  // 量法：翻一页，看 #container 的位移是列距的几倍。「应然」不参与判断。
  {
    const r = renderer as any
    const read = () => ({
      pos: r.containerPosition as number,
      page: r.page as number,
      pages: r.pages as number,
      size: r.size as number,
    })
    const pitch = frame.textW + frame.gutter
    const b = read()
    say(
      `翻页前：page=${b.page} pages=${b.pages} size=${Math.round(b.size)} 列距=${pitch}` +
        `  → size/列距=${(b.size / pitch).toFixed(3)}`,
    )
    await lim(r.next(), 8000, 'renderer.next()')
    await new Promise((res) => setTimeout(res, 400))
    const a = read()
    // containerPosition 是 scrollLeft，翻页后**变大**，所以取 a − b（上一版写成 b − a，报出 -2.00）
    const step = (a.pos - b.pos) / pitch
    say(`翻页后：page=${a.page} pos ${Math.round(b.pos)}→${Math.round(a.pos)}  步长=${step.toFixed(2)} 栏`)
    say(
      Math.abs(step - 2) < 0.2
        ? `✅ 一次 next() 前进一整幅对开（2 栏）→ 翻页动画可以做成「翻一张纸」`
        : Math.abs(step - 1) < 0.2
          ? `❌ 只前进 1 栏 = 滚动式 → 翻页动画必须另作处理`
          : `⚠️ 步长 ${step.toFixed(2)} 栏（既不是 1 也不是 2，需复核）`,
    )
    // 量完翻回开头再交截图：停在章末的话右栏半空，交付图看着像排版坏了
    await lim(r.prev(), 8000, 'renderer.prev()')
    await new Promise((res) => setTimeout(res, 400))
  }

  // ---- 运行中调「行距 / 版面宽度」到底有没有生效（2026-09-23 用户报告）----
  // 用户报告这两个「调了没反应」。几何是纯函数、必然跟着变，所以问题只可能出在
  // 「几何与样式都变了，但 foliate 没有重排」这一段 —— 也就是
  // ① setStyles() 只换了样式表、并不调 render()；② max-inline-size 属性有没有被吃进去。
  // 判据不看"应该变成多少"，看 iframe 内 body 的 computed line-height 与**实测整行宽**：
  // 这两样才是用户眼睛真正看到的东西。
  {
    // 复用「量结构不量差距」的量法（见上面那段长注释）。每次都重新取 doc：
    // foliate 的 render() 会重载 section，先前抓到的 doc 会失效。
    const readTypo = () => {
      const d = renderer.getContents?.()[0]?.doc as Document | undefined
      if (!d) return null
      const wFreq = new Map<number, number>()
      const lFreq = new Map<number, number>()
      const walker = d.createTreeWalker(d.body, NodeFilter.SHOW_TEXT)
      let acc = 0
      let n = walker.nextNode() as Text | null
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
        n = walker.nextNode() as Text | null
      }
      const modeOf = (m: Map<number, number>) =>
        [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0
      const starts = [...lFreq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map((e) => e[0])
        .sort((a, b) => a - b)
      const colW = modeOf(wFreq)
      return {
        lh: d.defaultView!.getComputedStyle(d.body).lineHeight,
        colW,
        gut: starts.length === 2 ? starts[1] - starts[0] - colW : 0,
      }
    }
    const settle = () => new Promise((r) => setTimeout(r, 700))

    say('—— 运行中调「行距 / 版面宽度」是否生效 ——')
    const b0 = readTypo()
    say(
      `  基准：行距 ${prefs.lineHeight} → computed ${b0?.lh ?? '?'}` +
        `   列宽 ${b0?.colW ?? '?'}px  中缝 ${b0?.gut ?? '?'}px`,
    )

    for (const lh of [2.6, 1.3]) {
      prefs.lineHeight = lh
      applyFoliateLayout(view.renderer, prefs, frame)
      await settle()
      const got = readTypo()
      const want = prefs.fontSize * lh
      const ok = got ? Math.abs(parseFloat(got.lh) - want) < 1.5 : false
      say(
        `  行距 ${lh} → computed ${got?.lh ?? '?'}（期望 ${want.toFixed(1)}px）  列宽 ${got?.colW ?? '?'}px` +
          `  ${ok ? '✅ 已重排' : '❌ 没跟上 —— 样式表换了但 foliate 没重排'}`,
      )
    }
    prefs.lineHeight = 1.8
    applyFoliateLayout(view.renderer, prefs, frame)
    await settle()

    for (const m of ['medium', 'narrow', 'full'] as const) {
      const f2 = computeFrame({
        stageW,
        wantSpread: true,
        marginX: prefs.marginX,
        fontSize: prefs.fontSize,
        measure: m,
      })
      frameEl.style.width = `${f2.frameW}px`
      applyFoliateLayout(view.renderer, prefs, f2)
      await settle()
      const got = readTypo()
      const ok = got ? Math.abs(got.colW - f2.textW) < 3 : false
      say(
        `  版面 ${m.padEnd(6)} 纸张 ${String(f2.frameW).padStart(4)}px  几何列宽 ${String(f2.textW).padStart(4)}px` +
          ` → 实测 ${got?.colW ?? '?'}px  ${ok ? '✅ 已重排' : '❌ 没跟上（max-inline-size 变了但列没重算）'}`,
      )
    }
    // 复原，别让后面的截图交出一张走样的版面
    frameEl.style.width = `${frame.frameW}px`
    applyFoliateLayout(view.renderer, prefs, frame)
    await settle()
    say(`  已复原：纸张 ${frame.frameW}px / 行距 ${prefs.lineHeight}`)
  }

  // ---- 反向验证：确认那个 BUG 确实是库的签名问题 ----
  // 解构发生在函数入口，抛错前不改动状态，所以放最后测是安全的。
  try {
    await (view as any).init(undefined)
    say('⚠️ init(undefined) 竟然没抛错 —— 前提变了，需要复核')
  } catch (e) {
    say(`✅ init(undefined) 确实抛错：${(e as Error).message.slice(0, 72)}`)
  }

  // ---- 换热纸色：模拟用户拖动取色器（**不重新加载书页**）----
  // 这一测针对一个已确认的库行为：foliate 在 iframe load 时把
  // `docBackground` 抓走存起来（paginator.js:253），随后把 body 背景清成 none，
  // 改成由它自己的 #background 层来画。而 setStyles() 只重画那一层、
  // **不会**重新抓背景（paginator.js:1146-1149 传的还是那个旧的 docBackground）。
  // 结果就是：改了纸色，书页仍然刷成旧色。
  // 唯一的活口是它读的 `--theme-bg-color`（paginator.js:675）—— 每次都是现读的。
  if (switchPaper) {
    say(`—— 热切换纸色：${prefs.paperColor} → ${switchPaper}（不重载书页）——`)
    prefs.paperColor = switchPaper
    const { paper, ink } = readerColors(prefs)
    root.dataset.theme = isDarkPaper(paper) ? 'dark' : 'light'
    for (const [k, v] of Object.entries(readerColorVars(paper, ink))) {
      root.style.setProperty(k, v)
    }
    applyFoliateLayout(view.renderer, prefs, frame)
    await new Promise((r) => setTimeout(r, 700))
    const d2 = renderer.getContents?.()[0]?.doc
    say(`  重注样式后，书页 body 背景 = ${d2 ? d2.defaultView!.getComputedStyle(d2.body).backgroundColor : '?'}`)
    say(`  --theme-bg-color = ${d2 ? d2.defaultView!.getComputedStyle(d2.documentElement).getPropertyValue('--theme-bg-color').trim() || '(未设置)' : '?'}`)
    say(`  → 最终**画出来**的纸色看截图的众数配色（png-probe --dominant）`)
  }

  document.title = 'probe-done'
}

main().catch((e) => say(`❌ ${e?.message ?? e}`))
