import { useEffect, useMemo, useRef, useState } from 'react'
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { api } from '../api'
import type { ReaderProps, TocItem } from './types'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

interface PageProps {
  doc: any
  page: number
  width: number
  render: boolean
}

function PdfPage({ doc, page, width, render }: PageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  /** 正在进行的渲染任务。缩放/回收时必须 cancel，否则会在同一张 canvas 上并发渲染 */
  const taskRef = useRef<{ cancel: () => void; promise: Promise<void> } | null>(null)

  useEffect(() => {
    // ⚠️ `render` 变 false（滚出可视区被回收）时**必须把位图内存还掉**：
    // 只把页号从 `rendered` 集合里删掉，canvas 的 backing store 还那么大，
    // 内存一点没省。把宽高置 0 是浏览器明确释放 canvas 像素内存的手段。
    if (!render) {
      taskRef.current?.cancel()
      taskRef.current = null
      const canvas = canvasRef.current
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
      return
    }
    let cancelled = false
    void (async () => {
      const pdfPage = await doc.getPage(page)
      if (cancelled) return
      const base = pdfPage.getViewport({ scale: 1 })
      const scale = width / base.width
      const viewport = pdfPage.getViewport({ scale })
      const canvas = canvasRef.current
      if (!canvas) return
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.floor(viewport.width * ratio)
      canvas.height = Math.floor(viewport.height * ratio)
      canvas.style.width = `${Math.floor(viewport.width)}px`
      canvas.style.height = `${Math.floor(viewport.height)}px`
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const task = pdfPage.render({
        canvasContext: ctx,
        viewport,
        transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
      })
      taskRef.current = task
      await task.promise
      if (taskRef.current === task) taskRef.current = null
    })().catch(() => {
      /* 单页渲染失败不该打断整本书 */
    })
    return () => {
      cancelled = true
      // 缩放窗口 / 快速翻页会连着改 width，上一次的渲染还没画完就被新的覆盖 ——
      // pdf.js 不允许同一 canvas 并发渲染，不 cancel 就会抛，被下面 catch 吞掉，
      // 症状是「页面停在旧比例」。
      taskRef.current?.cancel()
      taskRef.current = null
    }
  }, [doc, page, width, render])

  // 组件卸载时也要还掉位图，别把最后一页的显存留在已卸载的节点上
  useEffect(
    () => () => {
      taskRef.current?.cancel()
      const canvas = canvasRef.current
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
    },
    [],
  )

  return (
    <div className="pdf-page">
      <canvas ref={canvasRef} />
    </div>
  )
}

async function buildOutline(doc: any): Promise<TocItem[]> {
  let outline: any[] | null = null
  try {
    outline = await doc.getOutline()
  } catch {
    return []
  }
  if (!outline?.length) return []
  const out: TocItem[] = []
  const walk = async (items: any[], level: number) => {
    for (const item of items) {
      let page = 1
      try {
        const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest
        if (dest?.[0]) page = (await doc.getPageIndex(dest[0])) + 1
      } catch {
        /* 目标解析不了就退化成第 1 页 */
      }
      out.push({ label: item.title || `第 ${page} 页`, locator: String(page), level })
      if (item.items?.length) await walk(item.items, level + 1)
    }
  }
  await walk(outline, 0)
  return out
}

export default function PdfReader({
  book,
  prefs,
  frame,
  initialLocator,
  onProgress,
  onReady,
  onToc,
}: ReaderProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  /** 分页模式下的这一幅。翻页动画复印「当前这一幅」用的就是它，见 onReady */
  const spreadRef = useRef<HTMLDivElement>(null)
  const docRef = useRef<any>(null)
  const restored = useRef(false)
  const scrolled = prefs.readerMode === 'scrolled'
  const cols = scrolled ? 1 : frame.cols

  const [numPages, setNumPages] = useState(0)
  const [page, setPage] = useState(1)
  const [avail, setAvail] = useState({ w: 0, h: 0 })
  const [ratio, setRatio] = useState(1.414)
  const [rendered, setRendered] = useState<Set<number>>(new Set())
  const [error, setError] = useState<string | null>(null)

  const cbRef = useRef({ onProgress, onReady, onToc })
  cbRef.current = { onProgress, onReady, onToc }

  // ---- 载入 PDF ----
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const bytes = await api.readBytes(book.id)
        const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise
        if (cancelled) {
          void doc.destroy()
          return
        }
        docRef.current = doc
        setNumPages(doc.numPages)
        const first = await doc.getPage(1)
        if (cancelled) return
        const viewport = first.getViewport({ scale: 1 })
        setRatio(viewport.height / viewport.width)
        cbRef.current.onToc(await buildOutline(doc))
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      cancelled = true
      void docRef.current?.destroy?.()
      docRef.current = null
    }
  }, [book.id])

  // ---- 可用区域测量 ----
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => setAvail({ w: el.clientWidth, h: el.clientHeight })
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    measure()
    return () => ro.disconnect()
  }, [])

  // ---- 页面渲染宽度：宽度与高度双重约束，取小的那个 ----
  const pageW = useMemo(() => {
    const byHeight = avail.h > 0 ? (avail.h - prefs.marginY * 2) / ratio : Infinity
    return Math.max(160, Math.floor(Math.min(frame.textW, byHeight)))
  }, [frame.textW, avail.h, ratio, prefs.marginY])

  /** 当前这一幅的第一页（双页时永远是奇数页，奇数页在右，跟实体书一致） */
  const spreadStart = cols === 2 ? Math.floor((page - 1) / 2) * 2 + 1 : page
  const slots = useMemo(
    () =>
      Array.from({ length: cols }, (_, i) => spreadStart + i).filter((n) => n >= 1 && n <= numPages),
    [cols, spreadStart, numPages],
  )

  // ---- 恢复上次位置 ----
  useEffect(() => {
    if (!numPages || restored.current) return
    restored.current = true
    const target = Number(initialLocator)
    if (Number.isFinite(target) && target >= 1 && target <= numPages) setPage(Math.floor(target))
  }, [numPages, initialLocator])

  // ---- 进度上报 ----
  useEffect(() => {
    if (!numPages) return
    // PDF 是固定版式，页码就是文件里那个页码，不用估也不用折算。
    // 报的是**这一幅上看得见的那几页**（对开时两个，单页时一个），顺序与它们
    // 在屏幕上从左到右的顺序一致 —— .pdf-spread 是普通 flex，slots 就是这个顺序
    cbRef.current.onProgress(String(page), Math.min(1, page / numPages), { pages: slots })
  }, [page, numPages, slots])

  // ---- 翻页 / 跳转 API ----
  useEffect(() => {
    const stepSize = scrolled ? 1 : cols
    cbRef.current.onReady({
      next: () => {
        if (scrolled) {
          scrollRef.current?.scrollBy({
            top: scrollRef.current.clientHeight * 0.92,
            behavior: 'smooth',
          })
          return
        }
        setPage((p) => Math.min(numPages, p + stepSize))
      },
      prev: () => {
        if (scrolled) {
          scrollRef.current?.scrollBy({
            top: -scrollRef.current.clientHeight * 0.92,
            behavior: 'smooth',
          })
          return
        }
        setPage((p) => Math.max(1, p - stepSize))
      },
      goTo: (locator) => {
        const target = Number(locator)
        if (!Number.isFinite(target)) return
        const clamped = Math.min(numPages || target, Math.max(1, target))
        setPage(cols === 2 ? Math.floor((clamped - 1) / 2) * 2 + 1 : clamped)
        setRendered((prev) => new Set(prev).add(clamped))
        const el = scrollRef.current
        if (el && scrolled) el.scrollTop = (clamped - 1) * (frame.textW * ratio + 16)
      },
      // 翻页动画要复印「当前这一幅」。给整幅（`.pdf-spread`）而不是里面某个
      // `.pdf-page`：对开时那是**一张纸上的两页**，只抄一页会让纸缺半边。
      // 里面是 canvas，`cloneNode` 搬不动位图 —— 那件事由 PageMirror 负责，
      // 引擎这边只管把节点交出去。
      //
      // 滚动模式下这一幅不存在（渲染的是另一棵子树），ref 自然是 null，
      // 复印件落在空档上，正好 —— 滚动模式本来就没有翻页动画。
      pageSource: () => spreadRef.current,
    })
  }, [numPages, scrolled, cols, frame.textW, ratio])

  // ---- 滚动模式：按可视区懒渲染 ----
  const placeholderHeight = frame.textW * ratio + 16

  useEffect(() => {
    if (!scrolled || !numPages) return
    const root = scrollRef.current
    if (!root) return
    const slotsEls = Array.from(root.querySelectorAll<HTMLElement>('[data-slot]'))
    const obs = new IntersectionObserver(
      (entries) => {
        const hits: number[] = []
        const misses: number[] = []
        for (const e of entries) {
          const n = Number((e.target as HTMLElement).dataset.slot)
          if (e.isIntersecting) hits.push(n)
          else misses.push(n)
        }
        if (!hits.length && !misses.length) return
        setRendered((prev) => {
          const next = new Set(prev)
          for (const h of hits) next.add(h)
          // ⚠️ **必须回收**，不能只 add。每张已渲染的位图是
          // `viewport.width*ratio × viewport.height*ratio`（DPR 上限 2），
          // 典型窗口下每页 4~8 MB；一路滚完几百页就是 GB 级 —— WebView
          // 先卡死后白屏/被杀。对照 `ComicReader` 有 `KEEP = 24` 的淘汰，
          // 这边原先一个都没有。
          //
          // rootMargin 是 800px，所以「离开可视区」已经含上下预缓冲余量，
          // 回头再滚回来会重新渲染（那才是权衡：内存 vs 回头重绘的 CPU）。
          for (const m of misses) next.delete(m)
          if (next.size === prev.size && hits.every((h) => prev.has(h))) return prev
          return next
        })
      },
      { root, rootMargin: '800px 0px' },
    )
    slotsEls.forEach((s) => obs.observe(s))
    return () => obs.disconnect()
  }, [scrolled, numPages, frame.textW, ratio])

  const onScroll = () => {
    if (!scrolled || !scrollRef.current || !placeholderHeight) return
    const current = Math.min(
      numPages,
      Math.max(1, Math.round(scrollRef.current.scrollTop / placeholderHeight) + 1),
    )
    setPage((p) => (p === current ? p : current))
  }

  if (error) return <div className="loading">打开失败：{error}</div>
  if (!numPages) return <div className="loading">正在载入 PDF…</div>

  if (scrolled) {
    return (
      <div ref={stageRef} className="pdf-stage" data-flow="scroll">
        <div ref={scrollRef} className="txt-scroll" onScroll={onScroll}>
          {Array.from({ length: numPages }, (_, i) => i + 1).map((n) => (
            <div key={n} data-slot={n} style={{ height: `${placeholderHeight}px` }}>
              <PdfPage
                doc={docRef.current}
                page={n}
                width={frame.textW}
                render={rendered.has(n)}
              />
            </div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div ref={stageRef} className="pdf-stage" data-flow="page">
      <div
        ref={spreadRef}
        className="pdf-spread"
        style={{ gap: `${frame.gutter}px`, paddingTop: prefs.marginY, paddingBottom: prefs.marginY }}
      >
        {slots.map((n) => (
          <PdfPage key={n} doc={docRef.current} page={n} width={pageW} render />
        ))}
      </div>
    </div>
  )
}
