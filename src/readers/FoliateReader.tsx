import { useCallback, useEffect, useRef, useState } from 'react'
import { api, needsConvert } from '../api'
import { applyFoliateLayout } from './applyFoliateLayout'
import type { ReaderProps, TocItem } from './types'

/**
 * foliate 引擎的阅读器。不只是 EPUB —— foliate 自己就带 MOBI/KF8/FB2/CBZ 解析，
 * 而且它是**按文件内容嗅探**的（`isMOBI` / `isFB2` / `isZip`），不看扩展名。
 *
 * 所以这一层对所有 foliate 家族格式一视同仁：把字节流喂给 `view.open()` 即可。
 * 唯一要按格式区分的是那两个**给文件起名**的地方 —— foliate 拿它当内部标识，
 * 同时也是它报错信息里有意义的提示（别让一本 MOBI 报错时报出 .epub）。
 */

/** 有些容器给 foliate 一个贴近真实的 MIME 会更好认；其余交给内容嗅探。 */
const MIME: Record<string, string> = {
  epub: 'application/epub+zip',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/x-mobipocket-ebook',
  azw: 'application/x-mobipocket-ebook',
  prc: 'application/x-mobipocket-ebook',
  fb2: 'application/x-fictionbook+xml',
  cbz: 'application/vnd.comicbook+zip',
}

function flattenToc(items: any[], level = 0, out: TocItem[] = []): TocItem[] {
  for (const item of items ?? []) {
    const label = String(item?.label ?? '').trim()
    if (item?.href) {
      out.push({ label: label || '(无标题)', locator: String(item.href), level })
    }
    if (item?.subitems?.length) flattenToc(item.subitems, level + 1, out)
  }
  return out
}

/** foliate 的 relocate 会给出 CFI 字符串；存它、回跳也用它（goTo 认 CFI 字符串）。 */
function cfiOf(detail: any): string {
  return typeof detail?.cfi === 'string' ? detail.cfi : ''
}

export default function FoliateReader({
  book,
  prefs,
  frame,
  initialLocator,
  onProgress,
  onReady,
  onToc,
}: ReaderProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<any>(null)
  const initial = useRef(initialLocator)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)

  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
  const frameRef = useRef(frame)
  frameRef.current = frame
  const cbRef = useRef({ onProgress, onReady, onToc })
  cbRef.current = { onProgress, onReady, onToc }

  /** 已经挂过转发器的书页 document（每翻一章就换一份，靠 load 事件续挂） */
  const hookedDocs = useRef(new WeakSet<Document>())

  /**
   * 把书页 iframe 里的按键转回宿主。
   *
   * 书页在 iframe 里，**键事件不会冒泡到宿主 window** —— ReaderView 那个唯一的
   * keydown 监听器收不到它，于是「刚打开书，方向盘/空格不能翻页；先用鼠标点一下
   * 左右边缘就可以」：边缘热区是宿主的元素，点它才把焦点带回宿主文档。
   *
   * 挂载点用 foliate 自己的 `load` 事件（每章一份新 document），再补一次
   * getContents() 兜住「监听器装上之前首页已经加载完」那把空档。
   * 只在翻页模式转发：滚动模式里书页自己就能滚，转发会变成双倍滚动。
   */
  const hookKeys = useCallback((doc: Document | null | undefined) => {
    if (!doc || hookedDocs.current.has(doc)) return
    hookedDocs.current.add(doc)
    doc.addEventListener('keydown', (e) => {
      if (prefsRef.current.readerMode !== 'paginated') return
      // 原样重发到宿主窗口：宿主只有一个监听器，焦点在哪一边都能管
      window.dispatchEvent(new KeyboardEvent('keydown', { key: e.key }))
    })
  }, [])

  /** 把主题与排版参数注进书页。foliate 唯一的口子是 renderer.setStyles()。 */
  const applyTypography = useCallback(() => {
    applyFoliateLayout(viewRef.current?.renderer, prefsRef.current, frameRef.current)
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let cancelled = false
    let view: any = null

    void (async () => {
      try {
        const bytes = await api.readBytes(book.id)
        // 需要 Calibre 转换的格式，后端在 readBytes 里递上来的已经是转换产物，
        // 名字要按 EPUB 起；foliate 原生支持的格式则保留真实扩展名。
        const ext = needsConvert(book.format) ? 'epub' : book.format
        const file = new File([bytes], `${book.title}.${ext}`, {
          type: MIME[ext] ?? 'application/octet-stream',
        })
        const foliate: any = await import('foliate-js/view.js')
        if (cancelled) return

        view = new foliate.View()
        view.style.display = 'block'
        view.style.width = '100%'
        view.style.height = '100%'
        host.appendChild(view)
        viewRef.current = view

        view.addEventListener('relocate', (e: any) => {
          const detail = e.detail ?? {}
          cbRef.current.onProgress(cfiOf(detail), Number(detail.fraction) || 0)
        })

        await view.open(file)
        if (cancelled) return

        // ⚠️ view.init() 的参数**必须**是对象。
        // foliate 的签名是 `async init({ lastLocation, showTextStart })`，
        // 没有 `= {}` 默认值 —— 传 undefined 会直接抛
        // 「Cannot destructure property 'lastLocation' of 'undefined'」，
        // 表现成「打开 EPUB 失败、白屏」。没有历史进度就传空对象。
        await view.init(initial.current ? { lastLocation: initial.current } : {})
        if (cancelled) return

        // 键盘转发：先补挂当前这一页，再跟着后续每次章节加载续挂
        view.renderer?.addEventListener('load', (e: any) => hookKeys(e.detail?.doc))
        for (const c of view.renderer?.getContents?.() ?? []) hookKeys(c.doc)

        applyTypography()
        cbRef.current.onToc(flattenToc(view.book?.toc))
        cbRef.current.onReady({
          next: () => void view.next(),
          prev: () => void view.prev(),
          goTo: (locator: string) => void view.goTo(locator),
          // 正文 iframe：翻页时要把「当前这一页」复印到那张纸上。
          //
          // ⚠️ 不要用 `view.renderer.document` —— 那个 `document` 属于 paginator 内部的
          // `class View`（paginator.js:200），renderer 本身是 `<foliate-paginator>`（:416），
          // **没有这个属性**。表达式恒为 undefined → pageFrame() 恒为 null →
          // PageMirror.sync() 第一句就 return，复印件一次都没成功过，纸上永远是空白。
          // foliate 真正对外暴露正文文档的是 getContents()，与上面 hookKeys 同一来源。
          pageFrame: () => {
            const doc = view?.renderer?.getContents?.()?.[0]?.doc as Document | undefined
            return (doc?.defaultView?.frameElement ?? null) as HTMLIFrameElement | null
          },
        })
        setReady(true)
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    })()

    return () => {
      cancelled = true
      try {
        view?.close()
      } catch {
        /* 尚未初始化 */
      }
      host.innerHTML = ''
      viewRef.current = null
    }
  }, [book.id, book.title, applyTypography, hookKeys])

  useEffect(() => {
    if (ready) applyTypography()
  }, [prefs, frame, ready, applyTypography])

  if (error) return <div className="loading">打开失败：{error}</div>

  return (
    <div className="reader-fill">
      {!ready && <div className="loading">正在排版…</div>}
      <div ref={hostRef} className="reader-fill" />
    </div>
  )
}
