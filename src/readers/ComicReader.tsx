import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type ComicInfo } from '../api'
import type { ReaderProps } from './types'

/**
 * 漫画阅读器（CBZ / CBR）。
 *
 * 和别的引擎最大的不同是**页是图片，不是文字**。所以划线、批注、朗读、搜正文
 * 这些一律没有 —— 图片里没有可定位的文字层，给个按钮也只能是死的。
 *
 * 两个模式跟 PDF 共用同一套 `prefs.readerMode`：
 *   scrolled   一路往下排。长条漫（一张图几万像素高）只有这样才看得舒服
 *   paginated  一屏一页，双页对开时按日漫习惯可以右→左
 *
 * 页是从后端**按需**取的（`comic_page`），取回来转成 Blob URL。
 * 不留着全部 —— 一话几十 MB，合集能到几百 MB，全塞内存迟早出事。
 */

/**
 * 还没取到图片时，先按这个比例（高 / 宽）撑一块占位。
 *
 * 漫画单页大多在 1.4~1.5 之间，用它占位时滚动条不会乱跳；真图一到就由
 * 图片自己的尺寸接管（`height: auto`）。不是每页去测真实比例 ——
 * 那要在加载完再改一次高度，反而让正在看的页面跳一下，比一开始就不准更烦人。
 */
const PLACEHOLDER_RATIO = 1.45

/** 内存里最多留多少页的图片。一页几百 KB 到几 MB，24 页大致是几十 MB 的量级 */
const KEEP = 24

/** 当前页前后各预取几页。预取是为了「翻过去不用等」，太多了又白占带宽和内存 */
const AHEAD = 2

export default function ComicReader({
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
  const infoRef = useRef<ComicInfo | null>(null)

  /** 已经拿到 Blob URL 的页：页号 -> URL。页号从 1 开始，跟 locator 一致 */
  const pool = useRef<Map<number, string>>(new Map())
  /** 正在取的页号。防止同一页被预取和当前页两条路径同时请求两遍 */
  const busy = useRef<Set<number>>(new Set())
  /** 淘汰用的「最近用过」顺序，最新的在前 */
  const used = useRef<number[]>([])
  const restored = useRef(false)

  const scrolled = prefs.readerMode === 'scrolled'
  const cols = scrolled ? 1 : frame.cols
  /** 右→左。只有分页对开时看得出来 —— 单页模式翻页顺序是一样的 */
  const rtl = !scrolled && prefs.comicRtl

  const [info, setInfo] = useState<ComicInfo | null>(null)
  /** pool 的快照。用它驱动重渲染 —— 直接读 ref 改了不会重画 */
  const [urls, setUrls] = useState<Map<number, string>>(new Map())
  const [page, setPage] = useState(1)
  const [error, setError] = useState<string | null>(null)

  const cbRef = useRef({ onProgress, onReady, onToc })
  cbRef.current = { onProgress, onReady, onToc }

  const total = info?.pages.length ?? 0

  // ---- 打开：解压 + 拿页列表 ----
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const data = await api.comicOpen(book.path)
        if (cancelled) {
          // 解压跑完之前人就走了 —— 把刚解出来的这堆图收掉，别留在磁盘上
          void api.comicClose(data.dir).catch(() => {})
          return
        }
        infoRef.current = data
        setInfo(data)
        // 漫画没有目录。给空数组而不是不给 —— onToc 不调用的话，
        // 顶栏那个「目录」会一直停在上一本书的目录上
        cbRef.current.onToc([])
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      cancelled = true
      const dir = infoRef.current?.dir
      infoRef.current = null
      // 关书就把解出来的图删掉：一本几十上百 MB，攒着不清，看十几本就是几个 G
      if (dir) void api.comicClose(dir).catch(() => {})
      // Blob URL 不 revoke 会一直占着内存，直到整个页面被关掉
      for (const url of pool.current.values()) URL.revokeObjectURL(url)
      pool.current.clear()
      busy.current.clear()
      used.current = []
    }
  }, [book.path])

  // ---- 取一页（已缓存就只是「用了一下」，更新淘汰顺序）----
  const ensure = useCallback(async (n: number) => {
    const data = infoRef.current
    if (!data || n < 1 || n > data.pages.length) return
    if (pool.current.has(n)) {
      used.current = [n, ...used.current.filter((k) => k !== n)]
      return
    }
    if (busy.current.has(n)) return
    busy.current.add(n)
    try {
      const bytes = await api.comicPage(data.dir, data.pages[n - 1].name)
      const url = URL.createObjectURL(new Blob([bytes]))
      pool.current.set(n, url)
      used.current = [n, ...used.current.filter((k) => k !== n)]
      while (used.current.length > KEEP) {
        const dead = used.current.pop()
        if (dead === undefined) break
        const old = pool.current.get(dead)
        if (old) URL.revokeObjectURL(old)
        pool.current.delete(dead)
      }
      setUrls(new Map(pool.current))
    } catch {
      // 单页取不到就空着，不该让整本书翻不下去
    } finally {
      busy.current.delete(n)
    }
  }, [])

  // ---- 当前页 + 前后各预取几页 ----
  useEffect(() => {
    if (!info) return
    void ensure(page)
    for (let d = 1; d <= AHEAD; d += 1) {
      void ensure(page + d)
      void ensure(page - d)
    }
  }, [info, page, ensure])

  // ---- 恢复上次看到的地方 ----
  useEffect(() => {
    if (!info || restored.current) return
    restored.current = true
    const target = Number(initialLocator)
    if (Number.isFinite(target) && target >= 1 && target <= info.pages.length) {
      setPage(Math.floor(target))
    }
  }, [info, initialLocator])

  /** 双页时每一幅的起始页（跟 PDF 一致：永远是奇数页起） */
  const spreadStart = cols === 2 ? Math.floor((page - 1) / 2) * 2 + 1 : page
  const slots = useMemo(
    () =>
      Array.from({ length: cols }, (_, i) => spreadStart + i).filter((n) => n >= 1 && n <= total),
    [cols, spreadStart, total],
  )

  // ---- 进度上报 ----
  useEffect(() => {
    if (!total) return
    // 漫画也是固定版式：一页就是一张图，页码就是图片序号。
    // 日漫对开时左右顺序是反的（CSS 把 .comic-spread 设成 row-reverse），
    // 所以这里也翻一道 —— 交给界面的永远是「屏幕上从左到右」的顺序
    const shown = rtl ? [...slots].reverse() : slots
    cbRef.current.onProgress(String(page), Math.min(1, page / total), { pages: shown })
  }, [page, total, slots, rtl])

  // ---- 对外 API ----
  useEffect(() => {
    cbRef.current.onReady({
      next: () => {
        if (scrolled) {
          scrollRef.current?.scrollBy({
            top: scrollRef.current.clientHeight * 0.92,
            behavior: 'smooth',
          })
          return
        }
        setPage((p) => Math.min(total || p, p + cols))
      },
      prev: () => {
        if (scrolled) {
          scrollRef.current?.scrollBy({
            top: -scrollRef.current.clientHeight * 0.92,
            behavior: 'smooth',
          })
          return
        }
        setPage((p) => Math.max(1, p - cols))
      },
      goTo: (locator) => {
        const raw = Number(locator)
        if (!Number.isFinite(raw)) return
        const target = Math.min(total || raw, Math.max(1, Math.floor(raw)))
        setPage(cols === 2 ? Math.floor((target - 1) / 2) * 2 + 1 : target)
        if (scrolled) {
          // 直接用元素滚，别拿「页号 × 固定高度」算 —— 每页高矮差得远，算出来是错的。
          // 等一帧：这一下可能刚刚才把目标页插进 DOM
          requestAnimationFrame(() => {
            scrollRef.current
              ?.querySelector(`[data-slot="${target}"]`)
              ?.scrollIntoView({ block: 'start' })
          })
        }
      },
      // 翻页动画要复印「当前这一幅」。给整幅而不是里面某一张 `.comic-page`：
      // 对开时那是**一张纸上的两页**，只抄一页会让纸缺半边。
      // 里面的 `<img src=blob:…>` 克隆一份就够 —— 解码后的位图是共享的，
      // 不会因为多一份就走一遍网络或解码。
      //
      // 滚动模式下这一幅不存在（渲染的是另一棵子树），ref 自然是 null，
      // 复印件落在空档上，正好 —— 滚动模式本来就没有翻页动画。
      pageSource: () => spreadRef.current,
    })
  }, [total, scrolled, cols])

  // ---- 滚动模式：跟着滚动更新当前页（预取和进度都靠它）----
  const onScroll = () => {
    const root = scrollRef.current
    if (!scrolled || !root) return
    const rootTop = root.getBoundingClientRect().top
    let cur = 1
    for (const el of root.querySelectorAll<HTMLElement>('[data-slot]')) {
      // 顶边已经贴到视口上沿的最后一个，就是现在这一页。
      // 一旦遇到第一个还没到的就停 —— 通常只跑到当前页
      if (el.getBoundingClientRect().top - rootTop <= 1) cur = Number(el.dataset.slot)
      else break
    }
    setPage((p) => (p === cur ? p : cur))
  }

  if (error) return <div className="loading">打开失败：{error}</div>
  if (!info) {
    // 第一次打开要把整包解开，几百 MB 的话得等几秒。直说在做什么，
    // 别只转个圈 —— 用户会以为是卡死了，然后去点别的地方
    return <div className="loading">正在准备这本漫画，第一次打开要先解压…</div>
  }

  if (scrolled) {
    return (
      <div ref={stageRef} className="comic-stage" data-flow="scroll">
        <div ref={scrollRef} className="txt-scroll" onScroll={onScroll}>
          <div className="comic-flow">
            {info.pages.map((_, i) => {
              const n = i + 1
              const url = urls.get(n)
              return (
                <div
                  key={n}
                  data-slot={n}
                  className="comic-slot"
                  style={
                    url ? undefined : { height: `${Math.round(frame.textW * PLACEHOLDER_RATIO)}px` }
                  }
                >
                  {url && <img src={url} alt={`第 ${n} 页`} draggable={false} />}
                </div>
              )
            })}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={stageRef}
      className="comic-stage"
      data-flow="page"
      style={{ width: frame.textW }}
    >
      <div
        ref={spreadRef}
        className="comic-spread"
        data-rtl={rtl ? 'true' : undefined}
        style={{ gap: `${frame.gutter}px`, paddingTop: prefs.marginY, paddingBottom: prefs.marginY }}
      >
        {slots.map((n) => {
          const url = urls.get(n)
          return (
            <div key={n} className="comic-page">
              {url && <img src={url} alt={`第 ${n} 页`} draggable={false} />}
            </div>
          )
        })}
      </div>
    </div>
  )
}
