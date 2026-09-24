import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { ComponentType, CSSProperties } from 'react'
import type { Book, Bookmark, LookupEntry } from '../api'
import { api, engineOf, needsConvert } from '../api'
import type { Engine } from '../api'
import { usePrefs } from '../prefs'
import { computeFrame, opticalTopPad } from '../readers/bookFrame'
import { PageMirror } from '../readers/pageMirror'
import FoliateReader from '../readers/FoliateReader'
import PdfReader from '../readers/PdfReader'
import TxtReader from '../readers/TxtReader'
import type { ReaderApi, ReaderProps, SelectionPayload, TocItem } from '../readers/types'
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
/** 横向滑动一次走完的时长。要跟 CSS 的 --flip-ms 一致（那边只有兜底值）。
    缓动在 CSS 里，是收在 0 斜率的 easeOut —— 起手利落、越接近到位越慢。 */
const FLIP_MS = 340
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
  const [flip, setFlip] = useState<{ dir: FlipDir; phase: 0 | 1 } | null>(null)
  const [stageW, setStageW] = useState(0)
  /** 转换重试计数：改它就重跑 prepare 的 effect */
  const [prepTry, setPrepTry] = useState(0)
  const [prep, setPrep] = useState<Prep>(() =>
    needsConvert(book.format) ? { state: 'converting' } : { state: 'ready' },
  )

  const stageRef = useRef<HTMLDivElement>(null)
  /** 纸上放复印件的那块（.flip-page）。页码同步以它为基准 */
  const flipPageRef = useRef<HTMLSpanElement>(null)
  const pageMirror = useRef(new PageMirror())
  const latest = useRef({ locator: book.locator ?? '', percent: book.percent || 0 })
  const saveTimer = useRef<number | null>(null)
  const hideTimer = useRef<number | null>(null)
  const flipTimer = useRef<number | null>(null)
  const flipping = useRef(false)
  /** 划词查询的去抖计时器 */
  const dictTimer = useRef<number | null>(null)
  /** 最近一次划词的时刻。翻页热区用它避开「拖选顺手翻页」 */
  const lastSelectAt = useRef(0)
  /** 划词释义卡。null = 不显示 */
  const [dictCard, setDictCard] = useState<{
    /** 用户选中的词（原样，含大小写） */
    word: string
    /** 每部词典一条（后端已排好序：中文释义在前） */
    entries: LookupEntry[] | null
    rect: SelectionPayload['rect']
    pending: boolean
  } | null>(null)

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

  /**
   * 划词查询。
   *
   * 两道闸门都是为了「别在用户还没选完时就乱查」：
   *   ① 去抖 120ms —— 拖选过程中 mouseup 可能触发多次
   *   ② 超过 40 字不查 —— 整段话不在词典的语义里，查了只会是一串前缀匹配，
   *      徒增噪音；真要看长句该用全文搜索
   *
   * 选区清空（点击别处）时把卡片收掉，不留一个悬空的框。
   */
  const handleSelect = useCallback((payload: SelectionPayload) => {
    if (dictTimer.current) window.clearTimeout(dictTimer.current)
    const picked = payload.text.slice(0, 40)
    if (!picked) {
      setDictCard(null)
      return
    }
    setDictCard({ word: picked, entries: null, rect: payload.rect, pending: true })
    lastSelectAt.current = Date.now()
    dictTimer.current = window.setTimeout(() => {
      api
        .lookupWord(picked)
        .then((res) => {
          // 只认「还是这个词」的那次结果：慢一点的请求不该覆盖后来选中的词
          setDictCard((cur) =>
            cur?.word === picked ? { ...cur, entries: res?.entries ?? [], pending: false } : cur,
          )
        })
        .catch(() => {
          setDictCard((cur) =>
            cur?.word === picked ? { ...cur, entries: [], pending: false } : cur,
          )
        })
    }, 120)
  }, [])

  const close = useCallback(() => {
    flush()
    onClose()
  }, [flush, onClose])

  /**
   * 翻页：整幅**复印件**横向滑出，新的一幅从对侧露出来。
   *
   * **换页的时机是关键：在动画的第 0 帧。**
   * 纸先在 t=0 盖上「当前这一幅」（不透明），同一帧里真正 next()，
   * 于是滑动全程：滑走的永远是旧内容、露出来的永远是新的 —— 一次空白都不会有。
   *
   * 纸是**整幅**的（双页时两页一起走）。早先只盖住被翻的那半页，另半页就在 t=0
   * 抢先换成新内容，看着像"只有一页在动"；整幅覆盖之后这个破绽没有了。
   *
   * 方向：next 整幅向左退场（新的自右缘露出来），prev 镜像。
   *
   * ⚠️ 是否播动画**只看 prefs.pageAnim，不看系统偏好**。
   * 这里原先读 `matchMedia('(prefers-reduced-motion: reduce)')` 并在系统开了
   * 「减少动态效果」时直接跳页 —— 结果是：系统那个开关开着的人**永远看不到翻页动画**，
   * 而且因为它是静默生效的，看起来就像"这个功能根本没做出来"。
   * 系统开关管的是全平台的通用过渡，不该替用户决定阅读器的核心观感；
   * 要不要播，交给设置里的开关。
   */
  const turn = useCallback(
    (dir: FlipDir) => {
      if (!nav) return
      const go = () => (dir === 'next' ? nav.next() : nav.prev())

      // 划词时不要顺手翻页：从左边缘起手拖选，mousedown/mouseup 都落在热区上，
      // 浏览器照样会补一个 click 出来。而此刻用户要的是查词，不是翻页。
      //
      // 判据用「刚才有没有划过词」而不是 window.getSelection()：选区在书页的
      // iframe 里，宿主文档的 getSelection() 永远是空的，读它等于没判断。
      if (Date.now() - lastSelectAt.current < 600) return

      // 滚动模式没有「页」可翻；动画开关关掉时直接跳页
      if (prefs.readerMode !== 'paginated' || !prefs.pageAnim) {
        go()
        return
      }
      if (flipping.current) return
      flipping.current = true
      setTourOn(false) // 已经会翻了，不用再教

      // 复印「要翻走的那一页」贴到纸上。必须在 go() **之前**：
      // go() 一执行，那一页在文档里就不存在了，只能提前留一份。
      // （拿不到正文 iframe 时它什么都不做，纸上就还是原来那张没有内容的白纸。）
      pageMirror.current.sync(flipPageRef.current, nav.pageFrame?.() ?? null)

      // flushSync：必须让这张纸**先真的画出来**，再换页。
      // 否则盖纸与新内容可能落在两次绘制里，那半页会先闪一下新内容。
      flushSync(() => setFlip({ dir, phase: 0 }))
      go()

      // 双 rAF：等盖纸这一帧真的绘出来，再开始滑。
      // 否则浏览器把「插入」和「滑到位」合并成同一帧，transform 没有起始值，动画直接丢。
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          setFlip({ dir, phase: 1 })
          flipTimer.current = window.setTimeout(() => {
            setFlip(null)
            flipping.current = false
          }, FLIP_MS + 60)
        }),
      )
    },
    [nav, prefs.readerMode, prefs.pageAnim],
  )

  useEffect(
    () => () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current)
      if (flipTimer.current) window.clearTimeout(flipTimer.current)
      if (dictTimer.current) window.clearTimeout(dictTimer.current)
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
  /**
   * 释义卡贴在选区上方；但如果选区本来就靠顶（< 200px），压上去会顶出屏幕，
   * 那就翻到选区下面去。卡片是 fixed 定位，所以这里直接算视口坐标。
   */
  const dictRect = dictCard?.rect ?? null
  const dictBelow = !!dictRect && dictRect.top < 200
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
            {/* 一眼看出「现在用的是谁的排版」，所以按钮上写的是**当前生效**的那一方，
                与旁边的「双页/单页」同一个套路。精排过的书（诗集、图文、有版式设计的）
                想还原作者意图就切「原书排版」；扫出来的粗糙 EPUB 留着「我的排版」。 */}
            <button
              className="tb-btn"
              data-on={prefs.bookStyle}
              title={
                prefs.bookStyle
                  ? '现在用电子书自带的字号/行距/字体，点一下换回你自己调的'
                  : '现在用你调的字号/行距/字体，点一下换回电子书自带的'
              }
              onClick={() => update({ bookStyle: !prefs.bookStyle })}
            >
              {prefs.bookStyle ? '原书排版' : '我的排版'}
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
                  onSelect={handleSelect}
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

            {/* 滑走的那一层纸：上面贴着「要翻走的那一页」的复印件。

                ⚠️ 常驻挂载，不是翻页时才插：复印件要有**稳定的容器**才能活着 ——
                iframe 一旦被搬动、或连同父级一起被卸载，它的 document 就被销毁、内容全丢。
                静止时用 data-idle 整张收起来，既不占画面也不挡字。 */}
            {showTapZones && (
              <span
                className="flip"
                data-dir={flip?.dir ?? 'next'}
                data-phase={flip ? flip.phase : 0}
                data-idle={flip ? 'false' : 'true'}
                aria-hidden
              >
                <span className="flip-face flip-front">
                  {/* 复印件槽位：与纸同框；PageMirror 以它的矩形为基准摆位 */}
                  <span className="flip-page" ref={flipPageRef} />
                </span>
              </span>
            )}
          </div>
        </div>

        {/* 划词释义卡。fixed 定位：它跟的是选区在**视口**里的位置，
            而不是纸张里的位置（纸张会随窗口尺寸变化） */}
        {dictCard && (
          <div
            className="dict-card"
            data-below={dictBelow ? 'true' : 'false'}
            style={
              dictRect
                ? {
                    // 水平居中于选区，并夹在视口内，免得靠边的词把卡片推出去
                    left: `${Math.min(
                      Math.max(dictRect.left + dictRect.width / 2, 180),
                      window.innerWidth - 180,
                    )}px`,
                    top: `${dictBelow ? dictRect.top + dictRect.height + 10 : dictRect.top - 10}px`,
                  }
                : undefined
            }
          >
            <div className="dict-head">
              <span className="dict-word">{dictCard.word}</span>
              <button
                className="dict-close"
                onClick={() => setDictCard(null)}
                aria-label="关闭"
              >
                ×
              </button>
            </div>
            {dictCard.pending ? (
              <p className="dict-note">查询中…</p>
            ) : !dictCard.entries?.length ? (
              <p className="dict-note">
                词典里没有「{dictCard.word}」。没装词典的话，去设置 →「离线词典」导入一部。
              </p>
            ) : (
              // 一部词典一块，**全部列出来**：装了英汉 + 汉英 + 现代汉语词典时，
              // 只看得到其中一部就等于让 SQLite 的返回顺序替用户挑了词典。
              // 顺序由后端定：有中文释义的（拼音 + 注释）排最上面。
              dictCard.entries.map((hit) => (
                <div className="dict-block" key={hit.book}>
                  <div className="dict-block-head">
                    {hit.entry !== dictCard.word && <span className="dict-lex">{hit.entry}</span>}
                    {hit.phonetic && <span className="dict-phon">{hit.phonetic}</span>}
                    <span className="dict-book">{hit.book}</span>
                  </div>
                  {/* 命中的是变体就如实说 —— 不然用户会以为 running 的解释本来就长这样 */}
                  {hit.approximated && (
                    <p className="dict-note">
                      这是 <b>{hit.entry}</b> 的解释（你选的是 {dictCard.word}）
                    </p>
                  )}
                  <pre className="dict-body">{hit.body}</pre>
                </div>
              ))
            )}
          </div>
        )}

        {/* 翻页热区：铺在纸张两侧的空白带里，宽度就是那条空白，所以不压字。
            ⚠️ 刻意**不给 title** —— 那是浏览器原生 tooltip，鼠标停一会儿就弹出来，
            压在纸上很脏；热区的反馈交给悬停光柱就够了。
            可访问名称改用 aria-label 保住（tooltip 本来也不该当无障碍名用）。 */}
        {showTapZones && (
          <>
            <div
              className="tap-zone"
              data-side="left"
              aria-label="上一页"
              onClick={() => turn('prev')}
            />
            <div
              className="tap-zone"
              data-side="right"
              aria-label="下一页"
              onClick={() => turn('next')}
            />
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
