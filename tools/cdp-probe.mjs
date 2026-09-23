/**
 * 探针驱动器 —— 用 CDP 真实驱动一个无头 Edge，跑 design/probe/，把报告面板原文取回来。
 *
 * 为什么不用 `--virtual-time-budget` + `--dump-dom`：
 * 虚拟时间会在页面 idle 时快进，把探针内部的限时器直接推爆，
 * 于是「open() 超时」这类**假警报**就出来了（实测踩过）。
 * 这里用真实时钟轮询，拿到的是真结果。
 *
 * 用法：
 *   1. 先起无头 Edge：
 *      msedge.exe --headless=new --remote-debugging-port=9222 \
 *        --user-data-dir=<tmp> about:blank
 *   2. PROBE_VIEWPORT=1040x711 node tools/cdp-probe.mjs [url]
 *
 * ⚠️ 视口必须用 CDP 显式钉死，别指望 --window-size：实测窗口给了 1040×711，
 *    视口却还是 500×450，截图只拍到左上角一片 —— 而 getClientRects() 是相对
 *    布局视口的，量出来的数照样对，于是「数据全绿、图是错的」这种最难发现的情况就出现了。
 */

import { setTimeout as sleep } from 'node:timers/promises'

const PORT = Number(process.env.CDP_PORT ?? 9222)
const URL_ = process.argv[2] ?? 'http://localhost:1420/design/probe/'
const DEADLINE_MS = Number(process.env.PROBE_DEADLINE_MS ?? 60000)

async function targets() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json`)
  return r.json()
}

async function main() {
  // 等 Edge 起来
  let list = []
  for (let i = 0; i < 40; i++) {
    try {
      list = await targets()
      if (list.some((t) => t.type === 'page')) break
    } catch {
      /* 还没起 */
    }
    await sleep(250)
  }
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error(`连不上 CDP :${PORT}，先手动起无头 Edge`)

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  let id = 0
  const pending = new Map()
  const logs = []
  let exception = ''

  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
      return
    }
    if (m.method === 'Runtime.consoleAPICalled') {
      const text = (m.params.args ?? [])
        .map((a) => a.value ?? a.description ?? a.type)
        .join(' ')
      logs.push(`[${m.params.type}] ${text}`)
    }
    if (m.method === 'Runtime.exceptionThrown') {
      exception = m.params.exceptionDetails?.exception?.description
        ?? m.params.exceptionDetails?.text ?? ''
    }
  })

  await new Promise((r, j) => {
    ws.addEventListener('open', r, { once: true })
    ws.addEventListener('error', j, { once: true })
  })

  const send = (method, params) =>
    new Promise((resolve) => {
      const i = ++id
      pending.set(i, resolve)
      ws.send(JSON.stringify({ id: i, method, params }))
    })

  await send('Runtime.enable')
  await send('Page.enable')

  // 视口钉死（见文件头的说明）。不设就直接用浏览器的默认视口，容易拍歪。
  const vp = process.env.PROBE_VIEWPORT ?? ''
  if (/^\d+x\d+$/.test(vp)) {
    const [w, h] = vp.split('x').map(Number)
    await send('Emulation.setDeviceMetricsOverride', {
      width: w,
      height: h,
      deviceScaleFactor: 1,
      mobile: false,
    })
    console.log(`视口已钉死：${w}×${h}`)
  }

  await send('Page.navigate', { url: URL_ })

  const readExpr = `document.title + "\\u0000" + (document.getElementById('report')?.textContent ?? '')`

  const t0 = Date.now()
  let out = ''
  while (Date.now() - t0 < DEADLINE_MS) {
    const r = await send('Runtime.evaluate', { expression: readExpr, returnByValue: true })
    out = r.result?.result?.value ?? ''
    if (out.startsWith('probe-done')) break
    await sleep(400)
  }

  const [title, ...rest] = out.split('\u0000')
  const report = rest.join('\u0000')

  console.log('──────── 探针报告 ────────')
  console.log(report || '(空)')
  console.log('──────── 结束状态 ────────')
  console.log(`title = ${title || '(未完成)'}   耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  if (logs.length) console.log('控制台：\n' + logs.join('\n'))
  if (exception) console.log('未捕获异常：\n' + exception)

  // 截图前可选地改一下页面状态（例如把沉浸态的 data-chrome 关掉），顺便回显返回值
  if (process.env.PROBE_EXPR) {
    const r = await send('Runtime.evaluate', {
      expression: process.env.PROBE_EXPR,
      returnByValue: true,
      awaitPromise: true,
    })
    if (r.result?.exceptionDetails) {
      console.log('PROBE_EXPR 执行失败：', JSON.stringify(r.result.exceptionDetails.text))
    } else if (r.result?.result?.value !== undefined) {
      // 随手把结果打出来：这样量任何数值都不用再写一次性脚本
      console.log('PROBE_EXPR →', JSON.stringify(r.result.result.value))
    }
    await sleep(500)
  }

  // 真实鼠标悬停（`PROBE_HOVER="x,y"`）。
  //
  // 为什么必须有这个：CSS 的 `:hover` **没法用 JS 合成** ——
  // `el.dispatchEvent(new PointerEvent('mouseover'))` 不会让 `:hover` 生效，
  // 所以「悬浮时才出现的那层提示」在探针里永远量不到，只能靠人肉看截图。
  // 走 CDP 的 Input.dispatchMouseEvent 才是真鼠标事件，`:hover` 才会真的命中。
  if (process.env.PROBE_HOVER) {
    const [hx, hy] = process.env.PROBE_HOVER.split(',').map(Number)
    // 先移开再移入：有些实现只在坐标**变化**时才更新 hover 链
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5, buttons: 0 })
    await sleep(120)
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hx, y: hy, buttons: 0 })
    await sleep(500)
    console.log(`鼠标已悬停到 ${hx},${hy}`)
  }

  // 顺手截个图存档
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  if (shot.result?.data) {
    const { writeFile } = await import('node:fs/promises')
    const file = process.env.PROBE_SHOT ?? 'design/probe/last-run.png'
    await writeFile(file, Buffer.from(shot.result.data, 'base64'))
    console.log(`截图已存：${file}`)
  }

  ws.close()
}

main().catch((e) => {
  console.error('❌', e.message ?? e)
  process.exitCode = 1
})
