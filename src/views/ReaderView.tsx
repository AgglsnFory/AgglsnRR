import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { ComponentType, CSSProperties } from 'react'
import type { Book, Bookmark } from '../api'
import { api, engineOf, needsConvert } from '../api'
import type { Engine } from '../api'
import { usePrefs } from '../prefs'
import { computeFrame, opticalTopPad } from '../readers/bookFrame'
import FoliateReader from '../readers/FoliateReader'
import PdfReader from '../readers/PdfReader'
import TxtReader from '../readers/TxtReader'
import type { ReaderApi, ReaderProps, TocItem } from '../readers/types'
import TypeControls from '../components/TypeControls'
import TitleBar from '../components/TitleBar'

/**
 * 格式 → 引擎的落点表。
 * 分组本身定义在 api.ts（engineOf），这里只做「组名 → 组件」的映射，
 * 免得同一份清单在前后两处各写一遍然后慢慢漂移。
 */
const ENGINES: Record<Engine, ComponentType<ReaderProps>> = {
  foliate: FoliateReader,
  pdf: PdfReader,
  text: TxtReader,
}

/** 打开一本书要经过的准备阶段。见下方 prepare 的那个 effect。 */
type Prep = { state: 'converting' | 'ready' | 'error'; message?: string }

interface Props {
  book: Book
  onClose: () => void
  onNotify: (message: string) => void
}

type Drawer = 'toc' | 'marks' | 'settings' | null
type FlipDir = 'next' | 'prev'

/** 鼠标进入窗口顶端这一条，才唤出标题栏与功能按钮 —— 移到别处一律不打扰 */
const CHROME_HOTZONE = 64
/** 离开热区后再留这么久才收起。留一点缓冲，否则从顶端往下扫会「刚露头就没了」 */
const CHROME_LINGER = 420
/** 翻页动画半程时长（扬起一次 + 落下一次）。要跟 CSS 的 --flip-ms 一致 */
const FLIP_MS = 230
/** 首次进入的翻页指引停留多久，之后自己淡去 */
const TOUR_MS = 10000

const ChevronLeft = ({ size = 14 }: { size?: number }) => (
  <svg
    viewBox="0 0 16 16"
    width={size}
    height={size}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M9.9 3.5 5.4 8l4.5 4.5" />
  </svg>
)

const ChevronRight = ({ size = 26 }: { size?: number }) => (
  <svg
    viewBox="0 0 16 16"
    width={size}
    height={size}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.25"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M6.1 3.5 10.6 8l-4.5 4.5" />
  </svg>
)

const IconSpread = ({ on }: { on: boolean }) => (
  <svg
    viewBox="0 0 16 16"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.35"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {on ? (
      <>
        <path d="M8 3.4v9.2" />
        <rect x="1.8" y="3.4" width="5.4" height="9.2" rx="1" />
        <rect x="8.8" y="3.4" width="5.4" height="9.2" rx="1" />
      </>
    ) : (
      <rect x="4.3" y="2.8" width="7.4" height="10.4" rx="1.1" />
    )}
  </svg>
)

export default function ReaderView({ book, onClose, onNotify }: Props) {
  const { prefs, update } = usePrefs()
  const [nav, setNav] = useState<ReaderApi | null>(null)
  const [toc, setToc] = useState<TocItem[]>([])
  const [marks, setMarks] = useState<Bookmark[]>([])
  const [percent, setPercent] = useState(book.percent || 0)
  const [drawer, setDrawer] = useState<Drawer>(null)
  /** 沉浸态：默认整条标题栏都不在，鼠标移到顶端才滑出 */
  const [chrome, setChrome] = useState(false)
  /** 首次进入的翻页指引 */
  const [tourOn, setTourOn] = useState(true)
  /** 翻页动画。phase 0=刚插入 1=扬起 2=落下；null = 静止 */
  const [flip, setFlip] = useState<{ dir: FlipDir; phase: 0 | 1 | 2 } | null>(null)
  const [stageW, setStageW] = useState(0)
  /** 转换重试计数：改它就重跑 prepare 的 effect */
  const [prepTry, setPrepTry] = useState(0)
  const [prep, setPrep] = useState<Prep>(() =>
    needsConvert(book.format) ? { state: 'converting' } : { state: 'ready' },
  )

  const stageRef = useRef<HTMLDivElement>(null)
  const latest = useRef({ locator: book.locator ?? '', percent: book.percent || 0 })
  const saveTimer = useRef<number | null>(null)
  const hideTimer = useRef<number | null>(null)
  const flipTimer = useRef<number | null>(null)
  const flipping = useRef(false)
  const reduceMotion = useRef(false)

  useEffect(() => {
    api
      .listBookmarks(book.id)
      .then(setMarks)
      .catch(() => {})
  }, [book.id])

  /**
   * 打开前的准备。
   *
   * 原生格式（epub/mobi/txt/pdf…）这里是个空操作，一次 IPC 就回来。
   * 需要 Calibre 的格式（doc/docx/rtf/odt/chm/lit）才是真活：第一次要几秒，
   * 之后命中缓存是毫秒级。
   *
   * **必须先把门关上再挂阅读器**：引擎一挂载就会去 readBytes，
   * 那时转换还没完成，拿到的会是「这本书还没有转换完成」这个错误 ——
   * 用户看到的就是一个莫名其妙的报错，而不是「正在转换」。
   */
  useEffect(() => {
    if (!needsConvert(book.format)) {
      setPrep({ state: 'ready' })
      return
    }
    let cancelled = false
    setPrep({ state: 'converting' })
    // 换书时把上一本的导航与目录清掉，避免转换期间还能翻上一本
    setNav(null)
    setToc([])
    api
      .prepareBook(book.id)
      .then(() => {
        if (!cancelled) setPrep({ state: 'ready' })
      })
      .catch((e) => {
        if (cancelled) return
        setPrep({ state: 'error', message: e instanceof Error ? e.message : String(e) })
      })
    return () => {
      cancelled = true
    }
  }, [book.id, book.format, prepTry])

  // ---- 版面几何：整个阅读区的尺寸都从这里出，三个引擎共用 ----
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => setStageW(el.clientWidth)
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    measure()
    return () => ro.disconnect()
  }, [])

  const frame = useMemo(
    () =>
      computeFrame({
        stageW,
        wantSpread: prefs.spread && prefs.readerMode === 'paginated',
        marginX: prefs.marginX,
        fontSize: prefs.fontSize,
        measure: prefs.measure,
      }),
    [stageW, prefs.spread, prefs.readerMode, prefs.marginX, prefs.fontSize, prefs.measure],
  )

  /**
   * 纸张左缘到阅读区左缘的距离。满宽档恒为 0；收窄档就是两侧露出的那条底色
   * （与纸张同色，所以看不出「边」）。
   * 翻页热区与首次指引必须靠它跟着纸张走 —— 否则纸张一收窄，热区就落在纸外面了，
   * 点虽然照样翻页，但「看到的可点区域」与「实际能点的区域」就对不上了。
   */
  const pageX = Math.max(0, Math.round((stageW - frame.frameW) / 2))

  /**
   * 翻页热区的宽度 = 纸张外缘到正文之间那条空白带。
   * 宽度直接取自几何（outerPad），所以它**永远压不到字** —— 中间整块留给划词。
   * 留 4px 内缩：光标停在带子边缘时不该已经贴到字上。
   */
  const tapW = Math.max(26, Math.round(frame.outerPad) - 4)

  /**
   * 顶部光学补偿：让「首行到纸张顶」与「末行到纸张底」的**期望值**相等。
   *
   * 天地留白天然不对称，但不是网格算错 —— 偏的是分页：栏顶永远是半 leading，
   * 栏底是半 leading + 分页余量（0～一个行高的随机值，均值＝半行）。
   * 两者相减，行高正好消掉，剩下「半个字号」。不按「当前这一页」去对齐：
   * 每页余量都不同，固定值必然在某些页补过头，补半个字号才是统计上正确的。
   */
  const topPad = opticalTopPad(prefs.fontSize)

  const flush = useCallback(() => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    const { locator, percent: pct } = latest.current
    void api.saveProgress(book.id, locator || null, pct).catch(() => {})
  }, [book.id])

  useEffect(() => flush, [flush])

  const handleProgress = useCallback(
    (locator: string, pct: number) => {
      latest.current = { locator, percent: pct }
      setPercent(pct)
      if (saveTimer.current) window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => {
        saveTimer.current = null
        void api.saveProgress(book.id, locator || null, pct).catch(() => {})
      }, 800)
    },
    [book.id],
  )

  const handleToc = useCallback((items: TocItem[]) => setToc(items), [])

  const close = useCallback(() => {
    flush()
    onClose()
  }, [flush, onClose])

  // ---- 系统「减少动态效果」：尊重它，别硬播动画 ----
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    reduceMotion.current = mq.matches
    const onChange = () => {
      reduceMotion.current = mq.matches
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  /**
   * 翻页：一张纸在 3D 里绕书脊（双页）或绕左/右缘（单页）翻过去。
   *
   * **换页的时机是关键：在动画的第 0 帧，而不是转到侧面时。**
   * 纸先在 t=0 盖上「要翻走的那半页」（不透明），同一帧里真正 next()，
   * 于是新页是从纸底下被逐段揭出来的 —— 这正是真书翻页的样子。
   *
   * 一开始我把换页放在纸转到侧面的那一刻（rotateY=±90°，投影为零宽），
   * 想法是「看不见切换」。实测推翻了：纸是从书脊向外收窄的，它让出来的
   * 是**外侧**那块，所以 0→90° 一路露出的都是**旧右页**，到 90° 整半页
   * 才硬跳成新页。副作用比原问题更大。
   *
   * 已知取舍：换页是整幅同时换的（实测步长正好 2 栏），所以左侧那半页的
   * 换新发生在 t=0（点下去的那一瞬），而不是随纸落下。没有快照就挡不住它；
   * 但被翻动的右页全程正确 —— 那是眼睛跟着走的地方。
   */
  const turn = useCallback(
    (dir: FlipDir) => {
      if (!nav) return
      const go = () => (dir === 'next' ? nav.next() : nav.prev())

      // 滚动模式没有「页」可翻；系统要求减少动效也直接跳，别硬演
      if (prefs.readerMode !== 'paginated' || reduceMotion.current) {
        go()
        return
      }
      if (flipping.current) return
      flipping.current = true
      setTourOn(false) // 已经会翻了，不用再教

      // flushSync：必须让这张纸**先真的进 DOM**，再换页。
      // 否则换页和插入可能落在两次绘制里，那半页会先闪一下新内容。
      flushSync(() => setFlip({ dir, phase: 0 }))
      go()

      // 双 rAF：等盖纸这一帧真的绘出来，再开始转。
      // 否则浏览器把「插入」和「转到 90°」合并成同一帧，transform 没有起始值，动画直接丢。
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          setFlip({ dir, phase: 1 })
          flipTimer.current = window.setTimeout(() => {
            setFlip({ dir, phase: 2 })
            flipTimer.current = window.setTimeout(() => {
              setFlip(null)
              flipping.current = false
            }, FLIP_MS + 70)
          }, FLIP_MS)
        }),
      )
    },
    [nav, prefs.readerMode],
  )

  useEffect(
    () => () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current)
      if (flipTimer.current) window.clearTimeout(flipTimer.current)
    },
    [],
  )

  // ---- 键盘 ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return
      if (e.key === 'Escape') {
        if (drawer) setDrawer(null)
        else close()
        return
      }
      if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault()
        turn('next')
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault()
        turn('prev')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [turn, drawer, close])

  // ---- 沉浸：只有指针进到窗口顶端才唤出，下移或离开窗口才收起 ----
  const showChrome = useCallback(() => {
    if (hideTimer.current) {
      window.clearTimeout(hideTimer.current)
      hideTimer.current = null
    }
    setChrome(true)
  }, [])

  const hideChrome = useCallback(() => {
    if (hideTimer.current) {
      window.clearTimeout(hideTimer.current)
      hideTimer.current = null
    }
    setChrome(false)
  }, [])

  const scheduleHide = useCallback(() => {
    // 计时器已在跑就说明已经开始倒计时，不要每次 mousemove 都重置 ——
    // 否则鼠标在正文里微动一下，标题栏就永远收不起来。
    if (hideTimer.current) return
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null
      setChrome(false)
    }, CHROME_LINGER)
  }, [])

  /**
   * 唤出/收起挂在 **window** 上，**不挂 reader-stage**。
   *
   * 挂 stage 会把标题栏抖到点不中——标题栏是 stage 的**兄弟**节点、盖在它上面：
   * 指针从正文往上移到标题栏，stage 立刻收到 pointerleave → setChrome(false) →
   * 标题栏收起、指针下面又变回 stage → 再唤出 → 再 leave …… 一秒钟闪好几轮，
   * 目标按钮一直在动，自然很难点。
   *
   * 挂 window 就没有「谁的边界」这回事：指针在标题栏上照样收得到事件，
   * 命中 .titlebar / .drawer 就一直常驻。
   */
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null
      // 落在标题栏或抽屉上：这些是**可点目标**，必须常驻，否则点不到
      if (t?.closest?.('.titlebar, .drawer')) {
        showChrome()
        return
      }
      if (e.clientY <= CHROME_HOTZONE) showChrome()
      else scheduleHide()
    }
    // relatedTarget 为空才是「指针真的出了窗口」；元素之间移动时它是非空的。
    // 再用坐标复核一次，避免个别浏览器的 pointerout 语义差异导致误收起。
    const onOut = (e: PointerEvent) => {
      if (e.relatedTarget) return
      const inside =
        e.clientX > 0 &&
        e.clientY > 0 &&
        e.clientX < window.innerWidth &&
        e.clientY < window.innerHeight
      if (!inside) hideChrome()
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerout', onOut, { passive: true })
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerout', onOut)
    }
  }, [showChrome, scheduleHide, hideChrome])

  // ---- 首次进入的翻页指引：教完自己退场 ----
  // 计时从「书真的排好了」才开始 —— 否则转换耗时会把教学时间吃掉一半。
  // 这里刻意读 prep.state 而不是下面那个 ready 常量：那个常量声明在渲染段，
  // 位置比本 effect 靠后，引用它会踩 TDZ。
  useEffect(() => {
    if (prep.state !== 'ready') return
    const t = window.setTimeout(() => setTourOn(false), TOUR_MS)
    return () => window.clearTimeout(t)
  }, [prep.state])

  const addMark = async () => {
    const { locator, percent: pct } = latest.current
    await api.addBookmark(book.id, locator, null, pct)
    setMarks(await api.listBookmarks(book.id))
    onNotify('已加书签')
  }

  const removeMark = async (id: number) => {
    await api.deleteBookmark(id)
    setMarks(await api.listBookmarks(book.id))
  }

  const Reader = ENGINES[engineOf(book.format)]
  const ready = prep.state === 'ready'
  // 转换期间纸张里是空的：热区点不出东西，指引带也教不了什么，一起收起来
  const showTapZones = prefs.readerMode === 'paginated' && ready
  const title = book.author ? `${book.title} · ${book.author}` : book.title
  // 抽屉开着时标题栏必须常驻，否则一移开鼠标就没法关掉它
  const chromeOn = chrome || drawer !== null

  return (
    <div className="reader" data-chrome={chromeOn ? 'on' : 'off'} data-tour={tourOn ? 'on' : 'off'}>
      <TitleBar
        surface="desk"
        hidden={!chromeOn}
        center={title}
        left={
          <button className="tb-btn" onClick={close} title="返回书库（Esc）">
            <ChevronLeft />
            书库
          </button>
        }
        right={
          <>
            <button
              className="tb-btn"
              data-on={drawer === 'toc'}
              onClick={() => setDrawer(drawer === 'toc' ? null : 'toc')}
            >
              目录
            </button>
            <button
              className="tb-btn"
              data-on={drawer === 'marks'}
              onClick={() => setDrawer(drawer === 'marks' ? null : 'marks')}
            >
              书签
            </button>
            <button className="tb-btn" onClick={() => void addMark()}>
              标记
            </button>
            <button
              className="tb-btn"
              data-on={prefs.readerMode === 'paginated' && prefs.spread}
              disabled={prefs.readerMode !== 'paginated'}
              title={
                prefs.readerMode !== 'paginated'
                  ? '滚动模式下没有对开'
                  : prefs.spread
                    ? '切到单页'
                    : '切到双页对开'
              }
              onClick={() => update({ spread: !prefs.spread })}
            >
              <IconSpread on={prefs.readerMode === 'paginated' && prefs.spread} />
              {prefs.spread ? '双页' : '单页'}
            </button>
            <button
              className="tb-btn"
              data-on={drawer === 'settings'}
              onClick={() => setDrawer(drawer === 'settings' ? null : 'settings')}
            >
              排版
            </button>
          </>
        }
      />

      <div
        className="reader-stage"
        ref={stageRef}
        style={
          {
            '--tap-w': `${tapW}px`,
            '--page-x': `${pageX}px`,
            '--flip-ms': `${FLIP_MS}ms`,
            '--page-top-pad': `${topPad}px`,
          } as CSSProperties
        }
      >
        <div className="book-area">
          <div
            className="book-frame"
            data-flipping={flip ? 'true' : 'false'}
            style={
              {
                width: `${frame.frameW}px`,
                // 中缝光晕得比中缝本身宽一圈，才盖得住两侧正文的留白
                '--spine-w': `${frame.gutter + 24}px`,
              } as CSSProperties
            }
          >
            {frame.cols === 2 && <span className="book-spine" aria-hidden />}
            <div className="reader-host">
              {ready ? (
                <Reader
                  book={book}
                  prefs={prefs}
                  frame={frame}
                  initialLocator={book.locator}
                  onProgress={handleProgress}
                  onReady={setNav}
                  onToc={handleToc}
                />
              ) : prep.state === 'converting' ? (
                <div className="reader-prep">
                  <span className="prep-spin" aria-hidden />
                  <p className="prep-title">正在用 Calibre 转换…</p>
                  <p className="prep-note">
                    首次打开这类文档要等几秒；转好之后会缓存复用，下次是秒开。
                  </p>
                </div>
              ) : (
                <div className="reader-prep" data-failed="true">
                  <p className="prep-title">打不开这本书</p>
                  {/* 后端把「去哪儿装 Calibre」也写在错误里了，原样透出更省事 */}
                  <pre className="prep-error">{prep.message}</pre>
                  <button className="btn btn-primary" onClick={() => setPrepTry((n) => n + 1)}>
                    重试
                  </button>
                </div>
              )}
            </div>

            {/* 翻页的那张纸。正面=扬起的这一面，背面=落下后朝人的一面（半透，像纸透光） */}
            {showTapZones && flip && (
              <span
                className="flip"
                data-dir={flip.dir}
                data-halves={frame.cols}
                data-phase={flip.phase}
                aria-hidden
              >
                <span className="flip-face flip-front" />
                <span className="flip-face flip-back" />
              </span>
            )}
          </div>
        </div>

        {/* 翻页热区：铺在纸张两侧的空白带里，宽度就是那条空白，所以不压字 */}
        {showTapZones && (
          <>
            <div className="tap-zone" data-side="left" title="上一页" onClick={() => turn('prev')} />
            <div className="tap-zone" data-side="right" title="下一页" onClick={() => turn('next')} />
          </>
        )}

        {/* 首次进入的指引：把「能点哪儿」直接画出来，10 秒后自己淡去 */}
        {showTapZones && (
          <div className="reader-tour" data-off={tourOn ? 'false' : 'true'} aria-hidden>
            <div className="tour-zone" data-side="left">
              <span className="tour-arrow">
                <ChevronLeft size={26} />
              </span>
              <span className="tour-label">上一页</span>
            </div>
            <div className="tour-zone" data-side="right">
              <span className="tour-arrow">
                <ChevronRight size={26} />
              </span>
              <span className="tour-label">下一页</span>
            </div>
            <p className="tour-note">点击两侧空白处翻页 · ← → 或空格也行 · 鼠标移到顶部显示菜单</p>
          </div>
        )}

        {drawer && (
          <div className="drawer">
            {/* 这里原本还有一个「收起」按钮，删掉了：
                抽屉头被顶栏压住（抽屉 y 0→47，顶栏 y 0→40），按钮根本点不到，
                而关抽屉靠的是再点一次顶栏的「排版 / 目录 / 书签」，并不缺入口。 */}
            <div className="drawer-head">
              <span>{drawer === 'toc' ? '目录' : drawer === 'marks' ? '书签' : '排版'}</span>
            </div>
            <div className="drawer-body">
              {drawer === 'toc' &&
                (toc.length === 0 ? (
                  <p className="drawer-note">这本书没有提供可用的目录信息。</p>
                ) : (
                  toc.map((item, i) => (
                    <button
                      key={`${item.locator}-${i}`}
                      className="toc-item"
                      data-level={item.level}
                      onClick={() => {
                        nav?.goTo(item.locator)
                        setDrawer(null)
                      }}
                    >
                      {item.label}
                    </button>
                  ))
                ))}

              {drawer === 'marks' &&
                (marks.length === 0 ? (
                  <p className="drawer-note">还没有书签。读到要紧处点「标记」。</p>
                ) : (
                  marks.map((m) => (
                    <div key={m.id} className="mark-row">
                      <button
                        className="toc-item"
                        onClick={() => {
                          nav?.goTo(m.locator)
                          setDrawer(null)
                        }}
                      >
                        {`${Math.round(m.percent * 100)}% · ${new Date(m.createdAt).toLocaleString('zh-CN')}`}
                      </button>
                      <button className="tb-btn" onClick={() => void removeMark(m.id)}>
                        删除
                      </button>
                    </div>
                  ))
                ))}

              {drawer === 'settings' && (
                <div className="group">
                  {/* 把几何里实测的字数/行交给面板 —— 面板自己算不出来，
                      它不知道舞台多宽。没有这个读数，用户分不清
                      「控件坏了」和「窗口本来就放不下这个目标字数」。 */}
                  <TypeControls measureChars={frame.textW / prefs.fontSize} />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="reader-foot">
        <i style={{ width: `${Math.round(percent * 100)}%` }} />
      </div>
      <div className="reader-hint">{`${Math.round(percent * 100)}%`}</div>
    </div>
  )
}
