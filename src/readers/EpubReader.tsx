import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { applyFoliateLayout } from './applyFoliateLayout'
import type { ReaderProps, TocItem } from './types'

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

export default function EpubReader({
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
        const file = new File([bytes], `${book.title}.epub`, { type: 'application/epub+zip' })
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

        applyTypography()
        cbRef.current.onToc(flattenToc(view.book?.toc))
        cbRef.current.onReady({
          next: () => void view.next(),
          prev: () => void view.prev(),
          goTo: (locator: string) => void view.goTo(locator),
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
  }, [book.id, book.title, applyTypography])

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
