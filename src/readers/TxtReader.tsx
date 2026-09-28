import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import { FONT_FAMILIES } from '../prefs'
import type { PagePos, ReaderProps, TocItem } from './types'

interface Chapter {
  title: string
  text: string
}

/** 中文网文最常见的章节标题形态。命中即切章，命中不到就按长度硬切。 */
const HEADING =
  /^[ \t\u3000]{0,4}(?:第\s*[0-9零一二三四五六七八九十百千万两]{1,8}\s*[章节節回卷篇部集]|Chapter\s+[0-9IVXLC]+|CHAPTER\s+[0-9IVXLC]+|序章|楔子|引子|前言|序言|后记|尾声|终章)[^\n]{0,30}$/

const CHUNK_SIZE = 6000

function chunkByLength(text: string): Chapter[] {
  const out: Chapter[] = []
  let buf = ''
  for (const line of text.split('\n')) {
    buf += line + '\n'
    if (buf.length >= CHUNK_SIZE) {
      out.push({ title: `第 ${out.length + 1} 节`, text: buf })
      buf = ''
    }
  }
  if (buf.trim()) out.push({ title: `第 ${out.length + 1} 节`, text: buf })
  return out.length ? out : [{ title: '正文', text }]
}

function splitChapters(text: string): Chapter[] {
  const lines = text.split('\n')
  const marks: { title: string; start: number }[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (line && HEADING.test(line)) marks.push({ title: line, start: i })
  }
  if (marks.length === 0) return chunkByLength(text)

  const chapters: Chapter[] = []
  const head = lines.slice(0, marks[0].start).join('\n').trim()
  if (head) chapters.push({ title: '开篇', text: head })
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].start : lines.length
    const body = lines.slice(marks[i].start, end).join('\n').trim()
    if (body) chapters.push({ title: marks[i].title, text: body })
  }
  return chapters.length ? chapters : chunkByLength(text)
}

function paragraphs(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/^[\s\u3000]+/, '').trim())
    .filter(Boolean)
}

export default function TxtReader({
  book,
  prefs,
  frame,
  initialLocator,
  onProgress,
  onReady,
  onToc,
}: ReaderProps) {
  const [chapters, setChapters] = useState<Chapter[] | null>(null)
  const [index, setIndex] = useState(0)
  const [page, setPage] = useState(0)
  const [pages, setPages] = useState(1)
  /** 本章实测分出来多少**列**。页码是按列算的（一列就是一页），见下面进度上报那段 */
  const [columnCount, setColumnCount] = useState(1)
  const [error, setError] = useState<string | null>(null)

  const wrapRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  /** 剪裁盒。翻页动画复印「当前这一幅」用的就是它，见 onReady 里那个 pageSource */
  const clipRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const restored = useRef(false)
  const scrolled = prefs.readerMode === 'scrolled'
  const { cols, textW, gutter } = frame
  /** 翻一整幅（双页=2 列，单页=1 列）前进的距离 */
  const step = (textW + gutter) * cols

  // ---- 载入与分章 ----
  useEffect(() => {
    let cancelled = false
    api
      .readText(book.id)
      .then((text) => {
        if (!cancelled) setChapters(splitChapters(text))
      })
      .catch((e) => !cancelled && setError(String(e)))
    return () => {
      cancelled = true
    }
  }, [book.id])

  // ---- 恢复上次位置 ----
  useEffect(() => {
    if (!chapters || restored.current) return
    restored.current = true
    if (!initialLocator) return
    try {
      const loc = JSON.parse(initialLocator) as { c?: number; p?: number }
      if (typeof loc.c === 'number' && loc.c < chapters.length) {
        setIndex(loc.c)
        setPage(loc.p ?? 0)
      }
    } catch {
      /* 位置信息坏了就当从头读 */
    }
  }, [chapters, initialLocator])

  useEffect(() => {
    if (!chapters) return
    onToc(
      chapters.map((c, i): TocItem => ({ label: c.title, locator: String(i), level: 0 })),
    )
  }, [chapters, onToc])

  // ---- 版面测量 ----
  const [box, setBox] = useState({ w: 0, h: 0 })
  const [fontsReady, setFontsReady] = useState(false)
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    setBox({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [chapters, scrolled])

  useEffect(() => {
    let alive = true
    document.fonts?.ready.then(() => alive && setFontsReady(true))
    return () => {
      alive = false
    }
  }, [])

  // ---- 分页测算：先按整幅算「有几列」，再折成「几幅」 ----
  useLayoutEffect(() => {
    if (scrolled) return
    const el = innerRef.current
    if (!el || textW <= 0) {
      setPages(1)
      setColumnCount(1)
      return
    }
    const pitch = textW + gutter
    // 横向多栏：scrollWidth 会把溢出到视口外的列也算进来，这是列式分页的通用测法
    const columns = Math.max(1, Math.round((el.scrollWidth + gutter) / pitch))
    setColumnCount(columns)
    setPages(Math.max(1, Math.ceil(columns / cols)))
  }, [
    index,
    chapters,
    textW,
    gutter,
    cols,
    box.w,
    box.h,
    fontsReady,
    scrolled,
    prefs.fontSize,
    prefs.lineHeight,
    prefs.letterSpacing,
    prefs.fontFamily,
  ])

  const pageCount = scrolled ? 1 : pages
  const safePage = Math.min(page, pageCount - 1)

  /** 全书字数。TXT 没有页码，页码是拿它折算出来的 —— 见下面进度上报那段 */
  const bookChars = useMemo(
    () => chapters?.reduce((n, c) => n + c.text.length, 0) ?? 0,
    [chapters],
  )

  // ---- 进度上报 ----
  useEffect(() => {
    if (!chapters) return
    const chapter = chapters[index]
    if (!chapter) return
    const within = scrolled ? 0 : pageCount > 1 ? (safePage + 1) / pageCount : 1
    const percent = (index + within) / chapters.length

    /**
     * 页码：纯文本里没有「页」这回事，只能按当前排版折算一个出来。
     *
     * 拿**当前这一章实测的每列字数**去推，而不是塞一个「一页约多少字」的经验值：
     * 那个值换成 15 号字、或者开了双页对开就不对了，而实测值天然把字号、行距、
     * 窗口宽度、分栏全算了进去 —— 排版一变，页数本来就该跟着变。
     *   每列字数 = 本章字数 / 本章实测列数
     *   总页数   = 全书字数 / 每列字数
     * 前面各章按同一个「每列字数」折算，所以页码**沿全书单调连续**，
     * 不会出现「一进新章页码又跳回第 1 页」。
     *
     * 按**列**而不是按幅算：双页对开时一屏两页，屏幕上左右各要一个页码，
     * 而幅号乘不出列号（一翻是 +2 不是 +1）。所以一列就是一页，
     * `safePage × cols` 才是这一幅第一列的序号。
     *
     * 滚动模式下不给：那时一章就是一屏，「翻到第几页」不成立。
     */
    let pos: PagePos | undefined
    if (!scrolled && chapter.text.length > 0 && columnCount > 0) {
      const perCol = chapter.text.length / columnCount
      const total = Math.max(1, Math.round(bookChars / perCol))
      const before = chapters.slice(0, index).reduce((n, c) => n + c.text.length, 0)
      const first = Math.floor(before / perCol) + safePage * cols
      pos = { pages: Array.from({ length: cols }, (_, i) => Math.min(total, first + i + 1)) }
    }

    onProgress(
      JSON.stringify({ c: index, p: safePage }),
      Math.min(1, Math.max(0, percent)),
      pos,
    )
  }, [chapters, index, safePage, pageCount, scrolled, bookChars, cols, columnCount, onProgress])

  const goToChapter = useCallback((i: number, p = 0) => {
    setIndex(i)
    setPage(p)
  }, [])

  const next = useCallback(() => {
    if (scrolled) {
      scrollRef.current?.scrollBy({ top: scrollRef.current.clientHeight * 0.9, behavior: 'smooth' })
      return
    }
    if (safePage + 1 < pageCount) setPage(safePage + 1)
    else if (chapters && index + 1 < chapters.length) goToChapter(index + 1)
  }, [scrolled, safePage, pageCount, chapters, index, goToChapter])

  const prev = useCallback(() => {
    if (scrolled) {
      scrollRef.current?.scrollBy({ top: -scrollRef.current.clientHeight * 0.9, behavior: 'smooth' })
      return
    }
    if (safePage > 0) setPage(safePage - 1)
    else if (index > 0) goToChapter(index - 1, Number.MAX_SAFE_INTEGER)
  }, [scrolled, safePage, index, goToChapter])

  useEffect(() => {
    onReady({
      next,
      prev,
      goTo: (locator) => {
        const target = Number(locator)
        if (!Number.isNaN(target)) goToChapter(target)
      },
      // 翻页动画要复印「当前这一幅」。给那个**剪裁盒**而不是外层 `.txt-columns`：
      // 剪裁盒的矩形就是「看得见的那块版面」（宽 = 版心，高 = 正文区高），
      // 位置量一次就准；外层带上下边距与居中，克隆出来还得自己复原这两样。
      //
      // 为什么用 ref 而不是把节点存进 state：`onReady` 只在依赖变化时才跑，
      // 界面手上那个 `nav` 是**当次**的闭包 —— 只有读 ref 才能每次都拿到现节点。
      pageSource: () => clipRef.current,
    })
  }, [onReady, next, prev, goToChapter])

  if (error) return <div className="loading">打开失败：{error}</div>
  if (!chapters) return <div className="loading">正在载入…</div>

  const chapter = chapters[index]
  const body = paragraphs(chapter.text)
  const typeStyle = {
    fontSize: `${prefs.fontSize}px`,
    lineHeight: prefs.lineHeight,
    letterSpacing: `${prefs.letterSpacing}em`,
    fontFamily: FONT_FAMILIES[prefs.fontFamily].css,
    textAlign: prefs.align,
    textIndent: `${prefs.indent}em`,
  } as const

  if (scrolled) {
    return (
      <div ref={scrollRef} className="txt-scroll">
        <div style={{ width: `${textW}px`, margin: '0 auto' }}>
          <div className="txt-body">
            {body.map((p, i) => (
              <p key={i} style={typeStyle}>
                {p}
              </p>
            ))}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={wrapRef}
      className="txt-columns"
      style={{ paddingTop: prefs.marginY, paddingBottom: prefs.marginY }}
    >
      {/* 剪裁盒：宽度**正好等于版心**（不是纸张宽）。
          列是横向溢出的，版面之外那些列就是「下一页」；而 CSS 多列里
          **列不是裁切容器**，溢出的列会一路画到纸张上去。纸张比版心宽
          （两侧各一条 outerPad 白边，见 bookFrame），所以在纸张那层裁剪
          等于在左右各留一条缝 —— 缝里透出来的正是上一页的尾、下一页的头。
          宽度由 JS 注入，所以剪裁是跟着版心走的，改字号/栏宽都不用手工对。 */}
      <div ref={clipRef} className="txt-clip" style={{ width: `${frame.contentW}px` }}>
        <div
          ref={innerRef}
          className="txt-columns-inner"
          style={{
            width: `${frame.contentW}px`,
            columnWidth: `${textW}px`,
            columnGap: `${gutter}px`,
            transform: `translateX(-${safePage * step}px)`,
          }}
        >
          <div className="txt-body">
            {body.map((p, i) => (
              <p key={i} style={typeStyle}>
                {p}
              </p>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
