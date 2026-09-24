/**
 * 翻页复印件（PageMirror）的对齐验证。
 *
 * 用**真的 PageMirror 类**，配一份复刻 foliate 排版方式的假正文，量两件事：
 *   ① 复印件里的元素，落在**屏幕**上的位置，是否与真正文里同一元素**逐像素相等**；
 *   ② 复印件是不是把当前这一幅（双页 = 两栏）**整幅**都抄对了。
 *
 * 为什么必须量、不能看：复印件的位移是算出来的（两个 iframe 的矩形差）。
 * 差一个符号就整体错一页 —— 而错一页的截图"看着也很正常"（一样有字、一样整齐）。
 * 唯一可靠的判据就是坐标相等。
 *
 * 跑法：npm run dev → 一次性无头 Edge（--dump-dom）取 #probe。
 * 不用常驻进程、不用 CDP 端口：本页是**同步**的，没有限时器，虚拟时间不会污染它。
 */

import '../../src/styles.css'
import { PageMirror } from '../../src/readers/pageMirror'

/** 一栏的宽度与栏间距 —— 两者之和正好是纸的一半，于是「一屏 = 2 栏」 */
const COL_W = 585
const COL_GAP = 15
const PAGE = COL_W + COL_GAP // 600
const VIEW_H = 600
/** 每个假段落固定 60px 高、每栏正好塞 10 段：段落号 → (栏号, 栏内 y) 是确定的，好对账 */
const BLOCK_H = 60
const PER_COL = 10
const BLOCKS = 400
/** 停在第 5 屏（0 起算）：左半是第 4 栏、右半是第 5 栏，被翻走的应当是第 5 栏 */
const AT_PAGE = 4

const out: string[] = []
const say = (s = '') => out.push(s)

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

/** 元素**在屏幕上的**矩形：iframe 里的 rect 是相对它自己的视口的，得加上 iframe 的位置 */
function screenRect(ifr: HTMLIFrameElement, el: Element) {
  const f = ifr.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  return { left: f.left + r.left, top: f.top + r.top, right: f.left + r.right, bottom: f.top + r.bottom }
}

const near = (a: number, b: number) => Math.abs(a - b) <= 0.6

function buildSource(): HTMLIFrameElement {
  const ifr = document.createElement('iframe')
  // 与 foliate 一致：只给同源
  ifr.setAttribute('sandbox', 'allow-same-origin')
  ifr.setAttribute('scrolling', 'no')
  $('strip').append(ifr)

  const doc = ifr.contentDocument!
  const set = (el: Element, styles: Record<string, string>) => {
    for (const [k, v] of Object.entries(styles)) (el as HTMLElement).style.setProperty(k, v, 'important')
  }
  // ⚠️ 这一段就是「复印件能不能对齐」的全部前提：foliate 把分栏参数写成
  // html/body 上的**行内 !important**（paginator.js:306-330），PageMirror 靠搬这两条还原排版。
  // 假正文这里照抄那份形状，才能验到真东西。
  set(doc.documentElement, {
    'box-sizing': 'border-box',
    'column-width': `${COL_W}px`,
    'column-gap': `${COL_GAP}px`,
    'column-fill': 'auto',
    height: `${VIEW_H}px`,
    padding: '0',
    overflow: 'hidden',
    'overflow-wrap': 'break-word',
    position: 'static',
    border: '0',
    margin: '0',
    'max-height': 'none',
    'max-width': 'none',
    'min-height': 'none',
    'min-width': 'none',
  })
  set(doc.body, { 'max-height': 'none', 'max-width': 'none', margin: '0', background: 'none' })

  for (let i = 0; i < BLOCKS; i++) {
    const p = doc.createElement('p')
    p.style.cssText = `margin:0;height:${BLOCK_H}px;overflow:hidden;font-size:16px`
    p.textContent = `B${String(i).padStart(4, '0')}`
    doc.body.append(p)
  }
  return ifr
}

function buildSheet(): HTMLSpanElement {
  const sheet = document.createElement('span')
  sheet.className = 'flip'
  sheet.dataset.dir = 'next'
  sheet.dataset.phase = '0'
  sheet.dataset.idle = 'false'
  sheet.innerHTML =
    '<span class="flip-face flip-front"><span class="flip-page"></span></span>'
  $('frame').append(sheet)
  return sheet
}

async function run() {
  const source = buildSource()
  const sheet = buildSheet()
  const slot = sheet.querySelector('.flip-page') as HTMLSpanElement

  // 复刻 foliate 的横向滚动：分栏靠 #container.scrollLeft 走动
  $('container').scrollLeft = AT_PAGE * PAGE

  // ?nosheet=1 → 把纸收起来（只留真页），用来跟「有纸」的截图做**像素对照**：
  // 两者在纸覆盖的那块区域里的墨迹率应当基本相等。若复印件没画出来，
  // 「有纸」那边会是一片空白纸 —— 几何量不出来（rect 照样对），只有像素能戳穿。
  if (new URLSearchParams(location.search).has('nosheet')) sheet.style.display = 'none'

  const mirror = new PageMirror()
  mirror.sync(slot, source)

  // 等一帧，让复印件的排版落地（量之前先成型 —— 否则量到的是中间态）
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

  const mIfr = slot.querySelector('iframe') as HTMLIFrameElement | null
  /**
   * 期望露出来的那两栏：纸现在是**整幅**（#frame 宽 1200 = 两栏），所以屏上两栏都在纸内。
   * ⚠️ 这里踩过一次：本样张的滚动步长是**一栏**（container 宽 1200 = 两栏，scrollLeft 每次 +600），
   * 所以 scrollLeft = AT_PAGE*600 时屏上正好是第 AT_PAGE 栏与第 AT_PAGE+1 栏。
   * 第一版误按「步长 = 两栏」写成 AT_PAGE*2+1，于是量到 B0050 却判成 FAIL ——
   * 数据是对的、判据是错的，这种错最容易被当成产品缺陷去改代码。
   */
  const col0 = AT_PAGE
  const expectCols = [col0, col0 + 1]

  say(`源 iframe   clientW=${source.clientWidth} clientH=${source.clientHeight}`)
  if (!mIfr) {
    say('❌ 复印件根本没被创建（PageMirror.sync 没落地）')
    return
  }
  say(`复印件 iframe clientW=${mIfr.clientWidth} clientH=${mIfr.clientHeight}`)
  say(`复印件 offset  left=${mIfr.style.left} top=${mIfr.style.top}`)
  say(`纸（.flip）     left=${sheet.getBoundingClientRect().left} w=${sheet.getBoundingClientRect().width}`)
  say()

  if (mIfr.clientWidth !== source.clientWidth) {
    say(`❌ 宽度不一致：复印件 ${mIfr.clientWidth} vs 源 ${source.clientWidth} —— 列宽会变、断行会变`)
  }

  const srcPs = [...source.contentDocument!.querySelectorAll('p')]
  const mirPs = [...mIfr.contentDocument!.querySelectorAll('p')]
  say(`段落数：源 ${srcPs.length} / 复印件 ${mirPs.length}`)
  if (srcPs.length !== mirPs.length) say('❌ 段落数不一致 —— 内容没搬全')

  // 纸的矩形（此刻还没转，就是它的真实盒子）
  const s = sheet.getBoundingClientRect()

  let matched = 0
  let worst = 0
  const inWindow: string[] = []
  const bad: string[] = []
  for (let i = 0; i < srcPs.length; i++) {
    const a = screenRect(source, srcPs[i])
    // 只关心落在纸里的那些段落 —— 纸外的（还没露出来的栏）不参与，不需要对齐
    if (a.right <= s.left || a.left >= s.right || a.bottom <= s.top || a.top >= s.bottom) continue
    const b = screenRect(mIfr, mirPs[i])
    const d = Math.max(
      Math.abs(a.left - b.left),
      Math.abs(a.top - b.top),
      Math.abs(a.right - b.right),
      Math.abs(a.bottom - b.bottom),
    )
    worst = Math.max(worst, d)
    inWindow.push(srcPs[i].textContent ?? '')
    if (near(a.left, b.left) && near(a.top, b.top)) matched++
    else bad.push(`${srcPs[i].textContent} 源(${a.left.toFixed(1)},${a.top.toFixed(1)}) 复印(${b.left.toFixed(1)},${b.top.toFixed(1)})`)
  }

  say(`纸内可见段落 ${inWindow.length} 个：${inWindow.join(' ')}`)
  say(`期望：第 ${expectCols.join('、')} 栏，即 B${String(col0 * PER_COL).padStart(4, '0')}…B${String((col0 + 2) * PER_COL - 1).padStart(4, '0')}`)
  say(`位置对齐：${matched}/${inWindow.length} 个落在同一像素位置，最大偏差 ${worst.toFixed(2)}px`)
  if (bad.length) bad.slice(0, 6).forEach((x) => say(`  ✗ ${x}`))

  const okSet =
    inWindow.length === PER_COL * 2 && inWindow[0] === `B${String(col0 * PER_COL).padStart(4, '0')}`
  const okPos = inWindow.length > 0 && matched === inWindow.length
  say()
  say(`RESULT: ${okSet && okPos ? 'PASS' : 'FAIL'}（切片${okSet ? '对' : '错'} / 位置${okPos ? '对' : '错'}）`)
}

void run().finally(() => {
  $('probe').textContent = out.join('\n')
  document.title = 'mirror-check-done'
})
