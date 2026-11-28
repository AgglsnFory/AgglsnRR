import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { ComponentType, CSSProperties } from 'react'
import type { Annotation, Book, Bookmark, ChatMessage, LookupEntry, SystemVoice } from '../api'
import { api, engineOf, needsConvert } from '../api'
import type { Engine } from '../api'
import { DEFAULT_HIGHLIGHT, HIGHLIGHT_COLORS } from '../highlight'
import { flipEaseCss } from '../flipEase'
import { WEB_SEARCH, usePrefs } from '../prefs'
import { computeFrame, opticalTopPad, pageNoOffset } from '../readers/bookFrame'
import { PageMirror } from '../readers/pageMirror'
import FoliateReader from '../readers/FoliateReader'
import ComicReader from '../readers/ComicReader'
import PdfReader from '../readers/PdfReader'
import TxtReader from '../readers/TxtReader'
import type {
  ChapterRef,
  PagePos,
  ReaderApi,
  ReaderProps,
  SearchHit,
  SelectionAnchor,
  SelectionPayload,
  SpeechSource,
  TocItem,
} from '../readers/types'
import type { SpeechState } from '../readers/speech'
import { Speech, blocksOf, chunkIndexAt, listVoices, pickVoice } from '../readers/speech'
import TypeControls from '../components/TypeControls'
import TitleBar from '../components/TitleBar'

/**
 * 格式 → 引擎的落点表。
 * 分组本身定义在 api.ts（engineOf），这里只做「组名 → 组件」的映射，
 * 免得同一份清单在前后两处各写一遍然后慢慢漂移。
 */
const ENGINES: Record<Engine, ComponentType<ReaderProps>> = {
  foliate: FoliateReader,
  comic: ComicReader,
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

type Drawer = 'toc' | 'marks' | 'notes' | 'settings' | 'find' | 'speak' | 'ai' | null
type FlipDir = 'next' | 'prev'

/**
 * 抽屉头那行字。在这里写成表，而不是在 JSX 里叠五层三元 ——
 * 每加一个抽屉就得往里塞一层，到第四层已经看不出在比什么了。
 * （抽屉头目前被顶栏压住看不见，见 BUG_LIST 的 BUG-1；标题先备着，那里修好就能见人。）
 */
const DRAWER_TITLE: Record<NonNullable<Drawer>, string> = {
  toc: '目录',
  marks: '书签',
  notes: '笔记与高亮',
  settings: '排版',
  find: '搜索正文',
  speak: '朗读',
  ai: '问 AI',
}

/**
 * 结果最多渲染这么多条。
 *
 * 搜「的」这种字能出上千条 —— 全塞进 DOM 会让面板卡住，而且那种结果本来
 * 也不是给人一条条看的，该做的是把关键词写具体。
 */
const FIND_LIMIT = 300

/**
 * 发给模型的 system 提示。
 *
 * 三件事必须说清：**谁在问**（一个正在读书的人）、**问的是哪一段**（引文）、
 * **要什么样的回答**。少了最后一条，模型最常见的跑偏是把引文原样复述一遍
 * ——它看不出那到底是「问题」还是「要处理的材料」。
 *
 * 引文超长时截断：划满一整节的情况真会发生，而整节塞进去既慢又贵，
 * 且对回答没什么帮助（问的多半是其中某一句）。
 */
const QUOTE_LIMIT = 4000

function aiSystem(quote: string, chapter: string, title: string): string {
  const where = chapter ? `《${title}》的「${chapter}」里` : `《${title}》里`
  // 没划词也能问（顶栏那个入口就是这么进的）：这时**不能**说「划出了下面这段原文」，
  // 更不能给一个空的【原文】块 —— 那会让模型凭空编一段出来当作引用。
  // 说明白「没有指定原文」，它才会照问题本身回答。
  if (!quote.trim()) {
    return [
      `用户正在读${where}，接下来会提问，但没有指定某一段原文。`,
      '',
      '回答要求：直接回答问题本身；如果问的是书里的具体内容而你没有把握，',
      '就直说不确定，不要编造原文或情节；',
      '除用户明确要求详细展开外，控制在 200 字以内。用中文回答。',
    ].join('\n')
  }
  const body =
    quote.length > QUOTE_LIMIT
      ? `${quote.slice(0, QUOTE_LIMIT)}\n（后面还有很长，先截到这里）`
      : quote
  return [
    `用户正在读${where}，划出了下面这段原文，接下来会围绕它提问。`,
    '',
    '【原文】',
    body,
    '',
    '回答要求：直接回答问题本身，不要复述原文；没把握就说不确定；',
    '除用户明确要求详细展开外，控制在 200 字以内。用中文回答。',
  ].join('\n')
}

/**
 * 把命中的词在摘录里标出来。
 *
 * 不标的话用户得自己在整句里找那个字在哪儿 —— 尤其是摘录只截了一小段、
 * 关键词又刚好在中间的时候。
 *
 * 关键词要**转义**：用户搜的是普通字词，`(`、`*`、`[` 这些在正则里都是元字符，
 * 不转义轻则标不出来、重则整个面板抛错。
 */
function markHit(text: string, query: string) {
  if (!query) return text
  const pattern = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = text.split(new RegExp(`(${pattern})`, 'gi'))
  return parts.map((part, i) =>
    part.toLowerCase() === query.toLowerCase() ? <mark key={i}>{part}</mark> : part,
  )
}

/** 鼠标进入窗口顶端这一条，才唤出标题栏与功能按钮 —— 移到别处一律不打扰 */
const CHROME_HOTZONE = 64
/** 离开热区后再留这么久才收起。留一点缓冲，否则从顶端往下扫会「刚露头就没了」 */
const CHROME_LINGER = 420
/** 横向滑动一次走完的时长。要跟 CSS 的 --flip-ms 一致（那边只有兜底值）。
    缓动**不再写死**在这里或 CSS 里：由设置里的「起手速度 / 收尾速度」两个旋钮
    算出来（见 flipEase.ts），以 `--flip-ease` 注入 CSS。 */
const FLIP_MS = 340
/**
 * 起滑前留的那一帧。
 *
 * 纸落地与换页是**同一帧**做的事（见 turn()），起滑得再等一帧：
 * 浏览器必须先真的画过"纸还在原位"那一帧，`transition` 才有起点可以插值；
 * 同一次提交里把 transform 从 `translateX(0)` 改到 `translateX(-100%)`，
 * 出来的是**直接跳到位**，不是滑。
 *
 * ⚠️ 早先这里是 `FLIP_COVER = FLIP_FADE + 20`，等的是"帘子盖实"。
 * 帘子拆掉之后它等的东西不存在了 —— 只剩这**一帧**的等待本身还有意义。
 */
const FLIP_START_DELAY = 20
/** 首次进入的翻页指引停留多久，之后自己淡去 */
const TOUR_MS = 10000

/**
 * 笔记编辑弹层的内容。
 *
 * 「高亮」与「想法」在库里是同一条记录的两个可空列，所以这里也归于一个弹层：
 * 从划词浮层进来时默认就挂着高亮（只写想法的话，书上一点痕迹都没有，
 * 回头根本找不到自己写过什么）；从已有记录进来时带着它现在的颜色与文字。
 */
interface NoteDraft {
  /** 库里那条记录的主键；null = 还没存过 */
  id: number | null
  locator: string
  excerpt: string
  chapter: string | null
  percent: number
  /** null = 只要想法，不要高亮 */
  color: string | null
  text: string
}

/**
 * 有效阅读时长的两个参数。
 *
 * 判据是「用户刚才有没有动」：每 5 秒记一次账，但只有距上次交互不到 60 秒的那几拍
 * 才算数。挂在书上发呆、去接杯水回来，都不该进统计 —— 而这件事**只有前端**知道，
 * 后端看不到鼠标。
 */
const TICK_MS = 5000
const IDLE_MS = 60000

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

/** 「发出去」——一个朝上的箭头。与搜索那颗按钮同一个尺寸体系 */
const IconSend = () => (
  <svg
    viewBox="0 0 16 16"
    width="15"
    height="15"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.35"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M8 13.2V3.6" />
    <path d="M4 7.4 8 3.4l4 4" />
  </svg>
)

/** 顶栏的搜索按钮只有图标 —— 那里已经排了一整排按钮，再加两个字就挤了 */
const IconSearch = ({ size = 14 }: { size?: number }) => (
  <svg
    viewBox="0 0 16 16"
    width={size}
    height={size}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="7.1" cy="7.1" r="4.35" />
    <path d="M10.4 10.4 14.2 14.2" />
  </svg>
)

export default function ReaderView({ book, onClose, onNotify }: Props) {
  const { prefs, update } = usePrefs()
  const [nav, setNav] = useState<ReaderApi | null>(null)
  const [toc, setToc] = useState<TocItem[]>([])
  const [marks, setMarks] = useState<Bookmark[]>([])
  const [percent, setPercent] = useState(book.percent || 0)
  /**
   * 页脚要显示的页码。undefined = 这个引擎（或当前模式）给不出来，退回百分比。
   * **不进数据库** —— 可重排书的页码随字号和窗口变，存下来没有意义（见 PagePos）。
   */
  const [pagePos, setPagePos] = useState<PagePos | undefined>()
  /**
   * 当前所在章节，给顶栏那句「第三章 风起」和目录里的「你在这里」用。
   *
   * 单独一个 state 而不是并进 `pagePos`：滚动模式下没有页码、但章节照样是知道的，
   * 两者的可得性不一样。null = 引擎不知道（PDF / 漫画），或这本书的目录没覆盖到这一节。
   */
  const [chapterNow, setChapterNow] = useState<ChapterRef | null>(null)
  // 换书先清空：新引擎第一次 relocate 之前，顶栏不该挂着上一本书的章名
  useEffect(() => {
    setChapterNow(null)
  }, [book.id])
  const [drawer, setDrawer] = useState<Drawer>(null)
  /**
   * 目录面板里「当前这一章」那个按钮。打开面板时把它滚进视野 ——
   * 读到第 20 章的人打开目录，列表却从头开始，那高亮就等于没做。
   */
  const tocHereRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (drawer !== 'toc') return
    // 面板有 0.2s 的滑入动画，等它落位再滚 —— 否则滚的是动画中间态，滚完还会被撑回来
    const t = window.setTimeout(() => {
      tocHereRef.current?.scrollIntoView({ block: 'center', inline: 'nearest' })
    }, 220)
    return () => window.clearTimeout(t)
  }, [drawer])
  /**
   * 搜索框里正在打的字。
   * **它只是个受控输入框**，改了不触发搜索 —— 边打边搜会让每敲一个字都全书扫一遍，
   * 敲「中国人的」等于白搜三遍。真正开搜的是下面的 `findQuery`。
   */
  const [findText, setFindText] = useState('')
  /** 已经**提交**出去、正在搜（或搜完）的那个词。只有按回车/点搜索才会变 */
  const [findQuery, setFindQuery] = useState('')
  /**
   * 连按两次回车要能重搜，但 `setFindQuery` 传同一个值不会触发 effect。
   * 这个计数器就是用来捅一下的 —— 每次提交都 +1，effect 只把它当"再来一次"的信号。
   */
  const [findSeq, setFindSeq] = useState(0)
  const [hits, setHits] = useState<SearchHit[]>([])
  const [finding, setFinding] = useState(false)
  /**
   * 搜索进度：已搜完几节 / 共几节。
   * 一本书几十节、大书要好几秒，没有这个读数界面看着就跟死了一样。
   */
  const [findProg, setFindProg] = useState<{ done: number; total: number } | null>(null)
  /** 最近一次点开的是哪条结果 —— 跳了几次之后要知道自己刚才看的哪条 */
  const [lastHit, setLastHit] = useState<string | null>(null)

  /**
   * 朗读播放器。挂在 ref 上 —— 它自己管分段调度和播放状态，
   * 不需要参与渲染；下面那几个才是给界面看的快照。
   */
  const speech = useRef<Speech | null>(null)
  /**
   * 当前这一节的朗读来源。**会被换掉** —— 一章念完，`next()` 给一份新的。
   * （跟读高亮、下一章，都要从这份最新的里问，所以它必须跟着走。）
   */
  const speechSrc = useRef<SpeechSource | null>(null)
  /**
   * 这台机器上的语音清单。null = 还没问过（打开朗读面板时才问）。
   *
   * 这份清单**不是**浏览器的 `speechSynthesis.getVoices()` —— 那个在 WebView2 里
   * 永远是空的（微软把语音服务裁了，见 BUG_LIST 的 BUG-4）。这里是问 Rust 要的
   * 系统语音库。空数组和报错是两件事，所以下面还留了一个 `voiceErr` 分开说。
   */
  const [voiceList, setVoiceList] = useState<SystemVoice[] | null>(null)
  /** 问语音库时出的错。有它就别再说是「没装语音」—— 方向完全不同 */
  const [voiceErr, setVoiceErr] = useState<string | null>(null)
  const [speakState, setSpeakState] = useState<SpeechState>('idle')
  /** 念到第几段 / 共几段。0/0 = 还没装进播放器 */
  const [speakPos, setSpeakPos] = useState({ index: 0, total: 0 })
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
  /** 常驻的翻页纸元素（.flip）本身。打断重播时靠它直接操作过渡，避免重挂载丢 iframe 副本缓存 */
  const flipRef = useRef<HTMLSpanElement>(null)
  const pageMirror = useRef(new PageMirror())
  const latest = useRef({ locator: book.locator ?? '', percent: book.percent || 0 })
  const saveTimer = useRef<number | null>(null)
  const hideTimer = useRef<number | null>(null)
  const flipTimer = useRef<number | null>(null)
  const flipping = useRef(false)
  /** 划词查询的去抖计时器 */
  const dictTimer = useRef<number | null>(null)
  /**
   * 输入法组合状态 —— 搜索框回车用。
   *
   * 光看 `e.nativeEvent.isComposing` 不够。Windows 上的 Chromium 有个已知毛病：
   * 某些输入法在「回车选词上屏」时 `compositionend` 会**抢在 keydown 之前**触发，
   * 于是那个 keydown 拿到的 `isComposing` 是 `false`，看着就是个普通回车。
   * 而打拼音恰好是中文用户的主路径 —— 一踩就是「刚敲完一个词的拼音，
   * 全书搜索就开始了」。所以自己记一份组合状态，再加一小段时间窗兜底。
   */
  const composing = useRef(false)
  /** 最近一次组合结束的时刻（毫秒），配合上面那条 150ms 的窗口用 */
  const composeEndAt = useRef(0)
  /** 最近一次划词的时刻。翻页热区用它避开「拖选顺手翻页」 */
  const lastSelectAt = useRef(0)
  /**
   * 划词浮层（操作行 + 释义卡）。null = 不显示。
   *
   * 这几样凑成一个状态是因为它们**同源**：都由一次划词产生、贴在同一个位置、
   * 都要在选区消失时一起收起。拆成几个独立状态就得让它们同步生死，迟早漂掉。
   */
  const [sel, setSel] = useState<{
    /** 查词典用的词（截断到 40 字，整段话不在词典的语义里） */
    word: string
    /** 选中的完整原文 —— 存高亮时用的就是它 */
    excerpt: string
    /** 选区锚点。null = 这个引擎给不出定位（PDF / TXT），高亮入口会收起 */
    anchor: SelectionAnchor | null
    /** 每部词典一条（后端已排好序：中文释义在前） */
    entries: LookupEntry[] | null
    rect: SelectionPayload['rect']
    pending: boolean
  } | null>(null)

  /** 这本书的所有高亮与笔记 */
  const [notes, setNotes] = useState<Annotation[]>([])
  const [notesLoaded, setNotesLoaded] = useState(false)
  /** 笔记编辑弹层。null = 不显示 */
  const [noteDraft, setNoteDraft] = useState<NoteDraft | null>(null)

  /**
   * 划词「问 AI」。null = 这一轮还没问过。
   *
   * **刻意和 `sel` 分开存**：划词浮层在点「问 AI」之后就该收起来，而问答要留在
   * 抽屉里继续 —— 两者生命周期不同，绑成一个状态就得同步生死，
   * 迟早出现「浮层一关，答案也没了」。
   */
  const [ai, setAi] = useState<{
    /** 被问的那段原文。作为引文发出去 */
    quote: string
    /** 提问时所在的章节，一并当上下文 */
    chapter: string
    /** 已有的问答轮次。**不含 system** —— 那条每次现拼，换了引文立刻生效 */
    turns: ChatMessage[]
    /** 输入框里正在打的字 */
    draft: string
    busy: boolean
    /** 上一次失败的原因。原样显示服务端的话，不翻译成「请求失败」 */
    error: string
  } | null>(null)

  useEffect(() => {
    let alive = true
    setNotesLoaded(false)
    api
      .listAnnotations(book.id)
      .then((list) => {
        if (!alive) return
        setNotes(list)
        setNotesLoaded(true)
      })
      .catch(() => {
        if (alive) setNotesLoaded(true)
      })
    return () => {
      alive = false
    }
  }, [book.id])

  /**
   * 把批注画到书上。
   *
   * 依赖里带 `nav` 是必须的：这个 effect 一定会比阅读器先跑一轮（那时 nav 还是
   * null），批注要等引擎就绪之后才画得上。换章之后 foliate 自己会重放，
   * 见 FoliateReader 里 create-overlay 那段。
   *
   * 只画有颜色的 —— `note` 是读的时候才看的，书上不该留一块没有视觉含义的标记。
   */
  useEffect(() => {
    if (!notesLoaded) return
    nav?.paintAnnotations?.(
      notes
        .filter((a) => a.color)
        .map((a) => ({ id: a.id, locator: a.locator, color: a.color as string })),
    )
  }, [nav, notes, notesLoaded])

  const reloadNotes = useCallback(async () => setNotes(await api.listAnnotations(book.id)), [book.id])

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
        gutter: prefs.gutter,
      }),
    [
      stageW,
      prefs.spread,
      prefs.readerMode,
      prefs.marginX,
      prefs.fontSize,
      prefs.measure,
      prefs.gutter,
    ],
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

  /**
   * 页脚页码离纸张底边的距离。跟着「上下边距」走、并封顶 —— 换算在 bookFrame.ts，
   * 这里只是取一次。用 CSS 变量下发：页码在 `.book-frame` 里、百分比兜底在 `.reader` 上，
   * 两层都要读到，所以挂在最外那层（见下面 `.reader` 的 style）。
   */
  const footPad = pageNoOffset(prefs.marginY)

  const flush = useCallback(() => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    const { locator, percent: pct } = latest.current
    void api.saveProgress(book.id, locator || null, pct).catch(() => {})
  }, [book.id])

  useEffect(() => flush, [flush])

  /**
 * 位置历史：**刻意做成单一 state**（`{ stack, index }`）而不是
 * 「数组一个 state + 游标另一个 state」。
 *
 * 为什么：一次 `push` 要同时改两样东西（追加一条 + 移动游标），
 * 分成两个 `useState` 就有了「两次 set 之间读到旧值」的窗口——
 * 而 `push` 里要根据**旧游标**去截断数组，一旦拿到新值就截错。
 * 合成一个对象，一次 set 原子完成，不会有中间态。
 *
 * 为什么不用浏览器的 `window.history`：那是给**文档导航**用的，
 * 而这里是同一本书内部的位置跳转（点目录、点搜索结果、点书签、点批注）。
 * 塞进浏览器历史会让「关掉书再打开」时URL 里还挂着旧的片段，
 * 而且**后退键会连 Tauri 窗口自己的导航一起吃掉**，行为不可控。
 */
  const [hist, setHist] = useState<{ stack: string[]; index: number }>({
    stack: [],
    index: -1,
  })
  /**
   * 正在程序化跳转（后退/前进触发）—— 这期间引擎报上来的进度**不再入栈**。
   * 不加这个守卫会死循环：`goTo` → 进度变化 → `push` → 栈里多一条
   * → 用户再按后退，永远退不回原来的位置。
   *
   * 用 ref 而不是 state：它只是给「回调里读一下」的开关，
   * 变了不需要重渲染。
   */
  const navigating = useRef(false)

  const pushHistory = useCallback((locator: string) => {
    if (navigating.current) return
    setHist((h) => {
      // 退到第 N 步之后又跳去新地方 ⇒ 后面那些「前进」的路作废
      // （与浏览器同语义）
      const cut = h.index >= 0 ? h.stack.slice(0, h.index + 1) : h.stack
      const next = [...cut, locator]
      const trimmed = next.length > 100 ? next.slice(next.length - 100) : next
      return { stack: trimmed, index: trimmed.length - 1 }
    })
  }, [])

  /**
   * 后退 / 前进一步，返回该去的 locator（不能去时返回 null）。
   *
   * 读当前历史走 `histRef.current` 而不是 `setHist` 的 updater ——
   * updaker 必须是纯函数（React 19 的 StrictMode 下会调两次来暴露副作用），
   * 在里面给外层变量赋值既不保证跑一次、也不保证跑在调用点上。
   * `histRef` 由下面那个 effect 与 state 同步，读到的永远是当前值。
   *
   * `navigating` 守卫用 `setTimeout` 放开，而不是等引擎回报进度 ——
   * 有些引擎（漫画、PDF 滚动）在跳转后不一定立刻报进度，
   * 等它报会把守卫卡死，那期间用户所有跳转都不入栈。
   * 400ms 是「跳转 + 引擎上报」的余量。
   */
  const histRef = useRef(hist)
  useEffect(() => {
    histRef.current = hist
  }, [hist])

  const historyGo = useCallback((dir: -1 | 1): string | null => {
    const { stack, index } = histRef.current
    const next = index + dir
    if (next < 0 || next >= stack.length) return null
    const target = stack[next]
    setHist({ stack, index: next })
    navigating.current = true
    window.setTimeout(() => {
      navigating.current = false
    }, 400)
    return target
  }, [])

  const canGoBack = hist.index >= 0
  const canGoForward = hist.index < hist.stack.length - 1

  const handleProgress = useCallback(
    (locator: string, pct: number, pos?: PagePos, chapter?: ChapterRef | null) => {
      const prevLocator = latest.current.locator
      latest.current = { locator, percent: pct }
      setPercent(pct)
      setPagePos(pos)
      // 章节**变了才** setState：这个回调在连续翻页时会被引擎连着叫几十次，
      // 每次都 set 一个新对象会让整个 ReaderView（两千多行 JSX）白重渲染一轮。
      // 引擎每次都会新建 ChapterRef 对象，所以不能比引用，要比里面那两个字段。
      setChapterNow((cur) => {
        const next = chapter ?? null
        return cur?.label === next?.label && cur?.tocKey === next?.tocKey ? cur : next
      })
      // ---- 位置历史（前进/后退那两个按钮）----
      // 位置**变了**才记一笔：连续翻页时引擎会连着报几十次进度，
      // 每次都塞进栈里的话，一次回退就得按几十下。
      // 所以判据是「locator 真的不同」。
      if (locator && locator !== prevLocator) {
        pushHistory(locator)
      }
      if (saveTimer.current) window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => {
        saveTimer.current = null
        void api.saveProgress(book.id, locator || null, pct).catch(() => {})
      }, 800)
    },
    [book.id, pushHistory],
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
  const handleSelect = useCallback(
    (payload: SelectionPayload) => {
      if (dictTimer.current) window.clearTimeout(dictTimer.current)
      const excerpt = payload.text
      const picked = excerpt.slice(0, 40)
      if (!picked) {
        setSel(null)
        return
      }
      // 选区锚点只有 foliate 引擎给得出来。拿不到（PDF 是画布光栅化、TXT 是自研
      // 渲染，两者都没有 CFI）时浮层上就不出现高亮入口 —— 而不是给一个按下去
      // 没反应的按钮，那比不给更让人以为是坏了。
      const anchor = nav?.selectionAnchor?.() ?? null
      setSel({ word: picked, excerpt, anchor, entries: null, rect: payload.rect, pending: true })
      lastSelectAt.current = Date.now()
      dictTimer.current = window.setTimeout(() => {
        api
          .lookupWord(picked)
          .then((res) => {
            // 只认「还是这个词」的那次结果：慢一点的请求不该覆盖后来选中的词
            setSel((cur) =>
              cur?.word === picked ? { ...cur, entries: res?.entries ?? [], pending: false } : cur,
            )
          })
          .catch(() => {
            setSel((cur) =>
              cur?.word === picked ? { ...cur, entries: [], pending: false } : cur,
            )
          })
      }, 120)
    },
    [nav],
  )

  const close = useCallback(() => {
    flush()
    onClose()
  }, [flush, onClose])

  /**
   * 纸自己那层「面」的显形时刻表（0 → 半程 50% → 快滑出 90%）写在 CSS 的
   * `flip-sheen-grow` 里，这里只给时长：**整段滑动**，而且**不留延迟**。
   *
   * ⚠️ 曾经的做法是「按当前缓动曲线反推，等路程走到 2/3 才起跑」（2026-09-28 定）。
   * 2026-09-29 主人报「滑到边缘要消失时看到文字是挨着变浅的背景边缘的」——
   * 2/3 那条起跑线落在纸面上时，提亮带的左边界正好**切在正文中间**，
   * 于是看着像"字被一条变浅的边切了"。改成从起滑那一刻就是 0、
   * 全程均匀长出来，整张纸（连同两侧没字的空白带）才是一起显形、一起滑走的。
   * 于是 `SHEEN_AT` / `flipTimeAt` 这套反推也用不上了。
   */

  /**
   * 翻页：**当前这一页**变成一张纸盖在最前面滑走，而它**背后**早就换成新的一页了；
   * 等纸走完，露出来的正好是新页。
   *
   * 这是主人 2026-09-29 定的结构，原话「把当前页面渲染放在前面滑走，底层是新页，
   * 这样无论前层动画如何处理，看起来都会是正常的」——
   * 关键在于**责任划分**：滑动的整个过程里，底下**已经是**该出现的内容了，
   * 所以前层怎么动都不会露馅。滑一半、滑过界、甚至被当场撤掉，露出来的都是新页。
   * 动画的曲线、时长、提亮从此只是"这一页纸怎么走"的装饰，**不再承担任何
   * "藏住换页"的责任** —— 之前所有的闪字，根子都在让动画去背这个责任。
   *
   * 分三步，实际只跨**两帧**：
   * 1. 把当前页复印下来贴到纸上。必须在 `go()` **之前** ——
   *    换完页，那一页在文档里就不存在了，只能提前留一份。
   * 2. **同一帧**里：纸落地（不透明，内容就是此刻正看着的那一页）+ 换页。
   *    纸本来就与底下的真页**逐点相同**，换页又发生在它**背后** ——
   *    这一帧的画面与点击前**一模一样**，逐像素相同。
   * 3. 下一帧起滑（`FLIP_START_DELAY`）。
   *
   * ⚠️ 早先这里有一层「帘子」：纸以**全透明**出现、40ms 淡到不透明，换页被推迟到
   * 帘子盖实之后（`FLIP_COVER`）。那是**把事情搞反了** ——
   * 纸既然就是当前页本身，它一出场就盖得住，压根不需要"淡进来"；
   * 而帘子那半透明的几十毫秒，反倒是整段动画里**唯一会露馅的窗口**：
   * 那时纸还没实，底下换页的内容会从它中间透出来。帘子这条整条拆掉了。
   *
   * 纸是**整幅**的（双页时两页一起走）。早先只盖住被翻的那半页，另半页就在
   * 换页那一帧抢先换成新内容，看着像"只有一页在动"；整幅覆盖之后这个破绽没有了。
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

      // 滚动模式没有「页」可翻；动画开关关掉时直接跳页（无锁，连点不丢）
      if (prefs.readerMode !== 'paginated' || !prefs.pageAnim) {
        go()
        return
      }

      setTourOn(false) // 已经会翻了，不用再教

      // ⚠️ 手速快于动画时长时的策略（2026-10-19 改）：
      // 不再「丢弃」多余的按键（旧版 420ms 锁把快按直接吞了），也不「排队补翻」
      // （那样只有第一页有动画、其余静默跳，看不出在翻）。而是**每一按都播一段动画**——
      // 动画进行中又来新按键，就把上一段**瞬间无过渡归位**到起点、清掉它的计时器，
      // 立刻重播这一段。结果：每按一下都能看见翻页（知道在翻）；快速连按时上一段
      // 被打断重来，但**页一页都不丢**（每次按键都实打实 go() 了一页）。
      const el = flipRef.current
      if (flipTimer.current) {
        // 上一段还在播：打断它。把纸瞬间拉回 phase 0（关掉过渡 + 强制 reflow 提交），
        // 这样待会儿从重播的 phase 0 → phase 1 是「从起点往前滑」，而不是「先倒滑回来再滑」。
        window.clearTimeout(flipTimer.current)
        flipTimer.current = null
        if (el) {
          el.style.transition = 'none'
          el.setAttribute('data-phase', '0')
          void el.offsetWidth // 强制回流，让「无过渡的归位」成为新起点
        }
      }

      // ① 复印「要翻走的那一页」贴到纸上。必须在 go() **之前**：
      //    go() 一执行，那一页在文档里就不存在了，只能提前留一份。
      const src = nav.pageSource?.() ?? null
      const host = flipPageRef.current
      if (host && src) pageMirror.current.sync(host, src)

      // 引擎给不出「当前这一幅」时，纸上就是一块**纯纸色**在滑 —— 比"没有动画"更难看，
      // 而且很容易被当成"翻页坏了"。这种时候直接跳页（兜底）。
      // （2026-09-29 真机诊断已定案：四家引擎的源都给得出来、副本也贴得上，这条只是兜底。）
      if (!src) {
        if (el) el.style.transition = ''
        flipping.current = false
        go()
        setFlip(null)
        return
      }

      flipping.current = true

      // ② 纸落地（phase 0）+ 换页，落在**同一帧**里（flushSync 同一次提交，中间没有帧可露）。
      //    还原过渡：归位时临时关掉的过渡要在这里打开，重播的 phase 0 → phase 1 才会滑。
      flushSync(() => {
        setFlip({ dir, phase: 0 })
      })
      if (el) el.style.transition = ''
      go()

      // ③ 下一帧起滑（等浏览器画过上一步那一帧，transition 才有起点可以插值）。
      //    计时器复用同一个 ref：两段永远不会同时挂着，打断时清掉的就是上一段。
      flipTimer.current = window.setTimeout(() => {
        setFlip({ dir, phase: 1 })
        flipTimer.current = window.setTimeout(() => {
          setFlip(null)
          if (el) el.style.transition = ''
          flipping.current = false
          flipTimer.current = null
        }, FLIP_MS + 60)
      }, FLIP_START_DELAY)
    },
    [nav, prefs.readerMode, prefs.pageAnim, onNotify],
  )

  useEffect(
    () => () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current)
      if (flipTimer.current) window.clearTimeout(flipTimer.current)
      if (dictTimer.current) window.clearTimeout(dictTimer.current)
    },
    [],
  )

  // ---- 正文搜索 ----

  /**
   * 搜这本书。**只在提交后才跑** —— 按回车或点搜索图标。
   *
   * 这里曾经是「去抖 300ms 的边打边搜」。那条路对双方都不划算：敲「中国人的」
   * 要在中途白搜三遍，每遍都得逐节解压、建文档、跑匹配 —— 用户的感觉就是**打字卡**，
   * 而真正想要的那一轮还得等他停手。所以输入框现在纯粹是个输入框，
   * 改字不触发任何搜索；等词敲完整了、按回车，才动手。
   *
   * 结果**一节一节地进**（`onHits` 每次给一节的全部命中）：全搜完再显示的话，
   * 一本大书可能要几秒，界面上什么都不动，用户会以为死掉了。
   * **刻意不逐条进** —— 逐条会让 React 每命中一次就重渲染一遍整个阅读页，
   * 搜一个常用字就是上千次，那正是要避开的卡。
   */
  useEffect(() => {
    if (drawer !== 'find') return
    const q = findQuery.trim()
    if (!q) {
      setHits([])
      setFinding(false)
      setFindProg(null)
      nav?.clearSearch?.()
      return
    }
    let alive = true
    setFinding(true)
    setFindProg(null)
    setHits([])
    setLastHit(null)
    const run = nav?.searchBook
    if (!run) {
      setFinding(false)
      return
    }
    void run(
      q,
      (batch) => {
        if (alive) setHits((cur) => [...cur, ...batch])
      },
      (done, total) => {
        if (alive) setFindProg({ done, total })
      },
    )
      // 搜索内部已经把单节的错都吞了（坏包、畸形 HTML），这里只兜最后一层：
      // 万一还是冒出来，宁可停在这一轮搜索上，也绝不能变成没人接的异常 ——
      // 那会让 React 卸掉整棵树，也就是「页面整个空白」。
      .catch(() => 0)
      .finally(() => {
        if (alive) setFinding(false)
      })
    return () => {
      alive = false
      // 光把 alive 关掉只是「不再收结果」，底层那一轮还在逐节解压、建文档 ——
      // 得喊一声作废，它才会在下一节的边界上停手（foliateSearch 每节开头都查一次）。
      nav?.clearSearch?.()
    }
  }, [findQuery, findSeq, drawer, nav])

  /**
   * 把输入框里的词提交出去。回车、点图标都走这里。
   *
   * `findSeq` 必须跟着动：用户连按两次回车想重搜，但 `setFindQuery` 传同一个值
   * 不会引起重渲染，effect 也就不会重跑 —— 计数器就是用来捅这一下的。
   */
  const submitFind = useCallback(() => {
    const q = findText.trim()
    if (!q) return
    setFindQuery(q)
    setFindSeq((n) => n + 1)
  }, [findText])

  /*
   * 离开搜索就让还在跑的那一轮停手。
   *
   * 以前这里还兼着「擦掉书页上的搜索高亮」—— 那时高亮是借 foliate 的手画上去的，
   * 人走了会一直挂在书上。现在搜索是我们自己实现的，一个批注都没往书里加，
   * 所以只剩「停手」这一件事。
   */
  useEffect(() => {
    if (drawer !== 'find') nav?.clearSearch?.()
  }, [drawer, nav])

  // ---- 朗读 ----

  /**
   * 这一节念完了 —— 往下一章接。
   *
   * **按章接，不按页**：`nav.next()` 是"翻一页"，追着页念会让页面疯狂滚动，
   * 而且一页念完就翻页会把句子拦腰截断 —— 分页是**视觉**单位，不是语义单位。
   *
   * 空章节（整页插图的插页）直接跳过继续往下找。停下来"念"一段空气比跳过去更莫名其妙。
   */
  const advanceSection = useCallback(async () => {
    const sp = speech.current
    if (!sp) return
    let next = await (speechSrc.current?.next() ?? Promise.resolve(null))
    while (next) {
      const chunks = blocksOf(next.doc)
      if (chunks.length) {
        speechSrc.current = next
        sp.load(chunks, 0)
        // 上一节是「念完」收的尾，播放器这会儿已经回到 idle 了，得显式开念
        sp.start()
        return
      }
      next = await next.next()
    }
    // 走到这里 = 全书念完了
    speechSrc.current?.highlight(null)
    onNotify(`《${book.title}》已经念到末尾`)
  }, [book.title, onNotify])

  useEffect(() => {
    const sp = new Speech({
      onState: setSpeakState,
      onChunk: (index, chunk) => {
        setSpeakPos({ index, total: speech.current?.total ?? 0 })
        // 跟读高亮：**只画「正在念的这一段」，每念一段换一次**。
        // 不是每念一句就往上加一个 —— 那是搜索踩过的坑（上千个高亮把页面拖死），
        // 这里从头到尾只有一个，换的时候先把旧的摘掉。
        speechSrc.current?.highlight(chunk.range)
      },
      onEnd: () => {
        void advanceSection()
      },
      onError: (msg) => onNotify(`朗读出错了：${msg}`),
    })
    speech.current = sp
    return () => {
      sp.stop()
      speechSrc.current?.highlight(null)
      speech.current = null
    }
  }, [advanceSection, onNotify])

  /**
   * 把当前这一节装进播放器。
   *
   * 定位到**正在看的那一段**而不是从头 —— 点朗读的人十有八九是要从眼前这页
   * 接着听，而不是把这一章第一段重听一遍。
   */
  const armSpeech = useCallback((): boolean => {
    const sp = speech.current
    const src = nav?.speechSource?.() ?? null
    if (!sp || !src) return false
    const chunks = blocksOf(src.doc)
    if (!chunks.length) return false
    speechSrc.current = src
    sp.load(chunks, chunkIndexAt(chunks, src.at))
    return true
  }, [nav])

  /**
   * 播放器要用的那条语音。存的是**系统语音的 id** —— 换台机器找不到就退回"自动挑"。
   *
   * 定义位置**必须在 toggleSpeak 之前**：它进了那个 useCallback 的依赖数组，
   * 而依赖数组是渲染时求值的 —— 放到后面会踩 TDZ，一打开阅读页就报
   * "Cannot access 'pickedVoice' before initialization"。
   */
  const pickedVoice = useCallback(
    (list: SystemVoice[] | null) => {
      if (!list?.length) return null
      const want = prefs.speechVoice
      const hit = want ? list.find((v) => v.id === want) : undefined
      // 自动挑要按**书的语言**：中文书配英文语音，念出来是一串拼音
      return hit ?? pickVoice(list, nav?.speechSource?.()?.lang ?? null)
    },
    [prefs.speechVoice, nav],
  )

  /**
   * 问一次本机的语音库，记下来，并把"问到了什么"原样交给调用方。
   *
   * 为什么要把错误一起交出去，而不是只返回清单：**「一条语音都没有」和
   * 「根本问不到」是两件完全不同的事**。前者让用户去装语音包是对的，
   * 后者让他去装语音包就是白折腾 —— 界面必须答对方向。
   *
   * 具体问谁由 `speech.ts` 按平台定：Windows 问 Rust（WebView2 没有语音服务），
   * macOS / Linux 问浏览器自己。这里不关心。
   *
   * 只问一次：系统语音库不会自己变，每开一次面板都问一遍只是白等。
   */
  const loadVoices = useCallback(async (): Promise<{ list: SystemVoice[]; err: string | null }> => {
    if (voiceList) return { list: voiceList, err: null }
    try {
      const list = await listVoices()
      setVoiceList(list)
      setVoiceErr(null)
      return { list, err: null }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setVoiceList([])
      setVoiceErr(msg)
      return { list: [], err: msg }
    }
  }, [voiceList])

  /**
   * 顶栏那个按钮：空闲就开念，在念就暂停，暂停就继续。
   * 三种情况都把面板打开 —— 开始念之后用户总要看一眼"念到哪儿了、怎么调"。
   *
   * 是 async 为了等语音清单（第一次点的时候还没问过）。
   * **在没有语音的情况下绝不能装作开始念** —— 那会停在「正在念第 1 段」
   * 却一直没声音，用户只会以为程序坏了。
   */
  const toggleSpeak = useCallback(async () => {
    const sp = speech.current
    if (!sp) return
    setDrawer('speak')
    if (sp.currentState === 'speaking') return sp.pause()
    if (sp.currentState === 'paused') return sp.resume()
    if (!nav?.speechSource) return onNotify('这个格式还不支持朗读')

    const { list, err } = await loadVoices()
    if (!list.length) {
      return onNotify(
        err
          ? `读不到系统语音：${err}`
          : '这台机器上没有可用的语音 —— 朗读面板里写了怎么装',
      )
    }

    // 先把音色定下来再开念，否则第一段会用系统默认语音念，然后被新音色重念一遍
    sp.setVoice(pickedVoice(list)?.id ?? null)
    if (armSpeech()) sp.start()
    else onNotify('这一页拿不到可朗读的正文')
  }, [armSpeech, loadVoices, nav, onNotify, pickedVoice])

  /*
   * 打开朗读面板时才去问语音库 —— 不问就不付这个开销。
   * 问哪一边由平台定（见 `speech.ts` 的 speechChannel）：Windows 问 Rust 那边的
   * **系统**语音库（WebView2 自己的 `getVoices()` 恒为空，见 BUG-4），
   * macOS / Linux 问浏览器自己。
   */
  useEffect(() => {
    if (drawer !== 'speak' || voiceList !== null) return
    void loadVoices()
  }, [drawer, voiceList, loadVoices])

  useEffect(() => {
    speech.current?.setVoice(pickedVoice(voiceList)?.id ?? null)
  }, [voiceList, pickedVoice])

  // 语速同理：改了就立刻生效（正在念的会用新语速把当前这一段重念一遍）
  useEffect(() => {
    speech.current?.setRate(prefs.speechRate)
  }, [prefs.speechRate])

  // ---- 键盘 ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return
      // Ctrl/Cmd+F 接管成「搜这本书」。不接管的话 WebView 会弹它自带的页内查找，
      // 而那个找的是宿主 DOM —— 正文在 iframe 里，它永远数出 0 个结果。
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (nav?.searchBook) {
          e.preventDefault()
          setDrawer('find')
        }
        return
      }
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
  }, [turn, drawer, close, nav])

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

  // ---- 批注（高亮 + 笔记） ----

  /** 划完词直接上高亮，最常用的一条路，不经过弹层 */
  const addHighlight = async (color: string) => {
    const anchor = sel?.anchor
    if (!anchor) return
    const excerpt = sel?.excerpt ?? ''
    try {
      await api.addAnnotation({
        bookId: book.id,
        locator: anchor.locator,
        excerpt,
        color,
        chapter: anchor.chapter,
        percent: anchor.percent,
      })
      await reloadNotes()
      nav?.clearSelection?.()
      setSel(null)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    }
  }

  /**
   * 从划词浮层开一条草稿。
   *
   * 默认就带上高亮：只写想法的话，书上一点痕迹都没有 —— 回头读到这儿
   * 根本不知道自己在哪句旁边写过东西。不想要高亮可以在弹层里取消勾选。
   */
  const startNoteFromSelection = () => {
    const anchor = sel?.anchor
    if (!anchor) return
    const excerpt = sel?.excerpt ?? ''
    nav?.clearSelection?.()
    setSel(null)
    setNoteDraft({
      id: null,
      locator: anchor.locator,
      excerpt,
      chapter: anchor.chapter,
      percent: anchor.percent,
      color: DEFAULT_HIGHLIGHT,
      text: '',
    })
  }

  /** 打开一条已有批注：点书上的高亮，或点抽屉里的条目 */
  const editAnnotation = (item: Annotation) => {
    setDrawer(null)
    setNoteDraft({
      id: item.id,
      locator: item.locator,
      excerpt: item.excerpt,
      chapter: item.chapter,
      percent: item.percent,
      color: item.color,
      text: item.note ?? '',
    })
  }

  /**
   * 从划词浮层点进「问 AI」。
   *
   * 这条路的门槛是**得有一段选中的文字**。刻意不要求 CFI 锚点 ——
   * 所以 PDF / TXT 这些给不出定位的格式照样能问：问的是「这段话」而不是「这一处」，
   * 而「划了词才能问」这个限制本来就够自然，不必再叠一层格式门槛。
   *
   * 注意它会**新开一轮**（清掉上面的问答）：换了引文就是换了话题，
   * 把上一段的对话带进来只会串味。
   */
  const askAi = useCallback(() => {
    const cur = sel
    if (!cur?.excerpt) return
    setSel(null) // 浮层收起，视线交给抽屉
    setDrawer('ai')
    setAi({
      quote: cur.excerpt,
      chapter: cur.anchor?.chapter ?? '',
      turns: [],
      draft: '',
      busy: false,
      error: '',
    })
  }, [sel])

  /**
   * 当前选的搜索引擎。取不着就回落必应 —— 一个被改坏的设置
   * 不该把这颗按钮变成死的（`WEB_SEARCH` 是常量表，引用稳定，
   * 所以放进下面那个 useCallback 的依赖里不会每次重建）。
   */
  const webEngine = WEB_SEARCH[prefs.webSearch] ?? WEB_SEARCH.bing

  /**
   * 划词「网上探索」：把选中的文字交给系统默认浏览器去搜。
   *
   * 用的是**原文**（`excerpt`）而不是浮层上那个整洁的词条（`sel.word`）——
   * 后者是词典的检索键，长句会被截到 40 字；而「网上探索」往往正是为了
   * 找这句话的出处、看这本书之外的说法，截一半就搜不到了。
   *
   * ⚠️ 必须走 Rust 那条 `open_external`：WebView2 里的 `window.open` 归壳管，
   * 默认既不开系统浏览器、也不开新窗口，只会**什么都没发生**。
   *
   * 浮层**不关**：这个动作不看结果（浏览器会抢走焦点），回来时浮层还在，
   * 想换个搜索引擎再搜一次不必重新划词 —— 与「高亮」那排按钮一致。
   */
  const exploreWeb = useCallback(() => {
    const query = (sel?.excerpt ?? '').trim()
    if (!query) return
    void api
      .openExternal(webEngine.url + encodeURIComponent(query))
      .catch((e) => onNotify(e instanceof Error ? e.message : String(e)))
  }, [sel, webEngine, onNotify])

  /**
   * 顶栏那个「问 AI」入口。
   *
   * **已经聊过的会话原样恢复**，不重置 —— 用户关掉面板多半只是想腾出地方看书，
   * 回来时他要的是「接着刚才那句问」，而不是重新划一次词。
   * 只有从没进过（`ai` 还是 null）时才开一个空会话，此时没有引文也能直接问。
   *
   * 这里之所以要能创建空会话：顶栏是常驻入口，不像划词浮层那样自带一段原文。
   * 点进来只看到一句「去划一段文字」，等于把这个入口做成死的。
   */
  const openAi = useCallback(() => {
    setDrawer('ai')
    setAi((now) =>
      now ?? { quote: '', chapter: '', turns: [], draft: '', busy: false, error: '' },
    )
  }, [])

  /**
   * 提问（追问走的也是它）。
   *
   * 引文和书名**每次现拼进 system**，不塞进历史：这样追问时模型照样看得见原文，
   * 而用户重新划一段再问时，也不会和上一轮的引文串味。
   */
  const sendAi = useCallback(
    async (question?: string) => {
      if (!ai || ai.busy) return
      const q = (question ?? ai.draft).trim()
      if (!q) return
      if (!prefs.aiBase.trim()) {
        setAi({
          ...ai,
          error: '还没配服务地址。去「设置 → AI 随手问」点一个预设填好地址，再粘上自己的 Key。',
        })
        return
      }
      setAi({ ...ai, draft: '', busy: true, error: '' })
      try {
        const answer = await api.aiChat({
          base: prefs.aiBase,
          key: prefs.aiKey,
          model: prefs.aiModel,
          messages: [
            { role: 'system', content: aiSystem(ai.quote, ai.chapter, book.title) },
            ...ai.turns,
            { role: 'user', content: q },
          ],
        })
        // 用函数式更新：请求在路上时用户可能已经重新划词问了另一段，
        // 直接展开闭包里的 ai 会把那一轮覆盖掉
        setAi((now) =>
          now
            ? {
                ...now,
                busy: false,
                turns: [
                  ...now.turns,
                  { role: 'user', content: q },
                  { role: 'assistant', content: answer },
                ],
              }
            : now,
        )
      } catch (e) {
        setAi((now) =>
          now ? { ...now, busy: false, error: e instanceof Error ? e.message : String(e) } : now,
        )
      }
    },
    [ai, book.title, prefs.aiBase, prefs.aiKey, prefs.aiModel],
  )

  const removeAnnotation = async (id: number) => {
    try {
      await api.deleteAnnotation(id)
      await reloadNotes()
      setNoteDraft(null)
      onNotify('已删除')
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    }
  }

  const saveNote = async () => {
    const draft = noteDraft
    if (!draft) return
    const text = draft.text.trim()
    // 既没有高亮也没有想法，这条记录就没有存在理由。如果是编辑已有的那条，
    // 用户把两样都清掉的意思显然就是「不要了」—— 删掉比留一条空白更贴他的意图。
    if (!draft.color && !text) {
      if (draft.id) await removeAnnotation(draft.id)
      else setNoteDraft(null)
      return
    }
    try {
      if (draft.id) {
        await api.setAnnotationNote(draft.id, text || null)
        await api.setAnnotationColor(draft.id, draft.color)
      } else {
        await api.addAnnotation({
          bookId: book.id,
          locator: draft.locator,
          excerpt: draft.excerpt,
          note: text || null,
          color: draft.color,
          chapter: draft.chapter,
          percent: draft.percent,
        })
      }
      await reloadNotes()
      setNoteDraft(null)
      onNotify(draft.id ? '已保存' : '已记下')
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    }
  }

  /**
   * 点在书里已有的高亮上。foliate 的 overlayer 做了 hitTest，把命中的 CFI
   * 抛回来（view.js:395）—— 我们拿它在库里找回那条记录，开编辑弹层。
   */
  const handleAnnotationClick = (locator: string) => {
    const hit = notes.find((a) => a.locator === locator)
    if (hit) editAnnotation(hit)
  }

  /**
   * 有效阅读时长。
   *
   * 每 5 秒记一拍，但只有**距上次交互不到 60 秒**的那些拍才计入 —— 挂着书去接杯水、
   * 或者干脆去睡了，都不该算成「今天读了多久」。这件事只有前端知道，后端看不到鼠标，
   * 所以时长从这里给（见 db::add_session 的说明）。
   *
   * ⚠️ 上报要发**两次出口**，缺一不可（老注释说「关窗也会走到 cleanup」是错的）：
   * - 关书 / 切书：React 卸载 → effect cleanup 会跑 ✔
   * - **点窗口 × 或系统关闭：WebView 直接被销毁，React 根本不卸载** ✘
   *   光靠 cleanup 的话，读了两小时点一下 ×，这两小时不入统计、进度也停在
   *   最后一次节流保存处。所以额外挂 `pagehide` + `beforeunload` 兜底。
   *
   * 两个出口可能都会触发（关窗时 cleanup 跑不跑、顺序都不保证），
   * 用 `flushed` 标志保证**只上报一次**，时长不会被记两遍。
   */
  useEffect(() => {
    const startedAt = Date.now()
    const fromPercent = latest.current.percent
    let activeMs = 0
    let lastInput = Date.now()
    let flushed = false

    const bump = () => {
      lastInput = Date.now()
    }
    const onVisible = () => {
      // 从别的窗口切回来时立刻算「刚动过」，否则回来后的第一拍会被判成空闲
      if (!document.hidden) bump()
    }

    const flush = () => {
      if (flushed) return
      flushed = true
      const seconds = Math.round(activeMs / 1000)
      if (seconds < 5) return
      // IPC 是发出去就不管了，不等它回来 —— 页面可能马上就要消失
      void api
        .addReadingSession({
          bookId: book.id,
          startedAt,
          seconds,
          fromPercent,
          toPercent: latest.current.percent,
        })
        .catch(() => {})
    }

    window.addEventListener('pointermove', bump, { passive: true })
    window.addEventListener('pointerdown', bump, { passive: true })
    window.addEventListener('wheel', bump, { passive: true })
    window.addEventListener('keydown', bump)
    document.addEventListener('visibilitychange', onVisible)
    // 关窗兜底：`pagehide` 在 WebView 被销毁时更可靠，`beforeunload` 补一道
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)

    const timer = window.setInterval(() => {
      // 窗口不可见（最小化、切到别的应用）一律不计
      if (document.hidden) return
      if (Date.now() - lastInput > IDLE_MS) return
      activeMs += TICK_MS
    }, TICK_MS)

    return () => {
      window.clearInterval(timer)
      window.removeEventListener('pointermove', bump)
      window.removeEventListener('pointerdown', bump)
      window.removeEventListener('wheel', bump)
      window.removeEventListener('keydown', bump)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
      flush()
    }
  }, [book.id])

  const engine = engineOf(book.format)
  const Reader = ENGINES[engine]
  /** 漫画是图片页，没有字号行距可调 —— 排版抽屉里得换成它自己那几个开关 */
  const isComic = engine === 'comic'
  const ready = prep.state === 'ready'
  // 转换期间纸张里是空的：热区点不出东西，指引带也教不了什么，一起收起来
  const showTapZones = prefs.readerMode === 'paginated' && ready
  /**
   * 划词浮层贴在选区上方；但如果选区本来就靠顶（< 200px），压上去会顶出屏幕，
   * 那就翻到选区下面去。卡片是 fixed 定位，所以这里直接算视口坐标。
   */
  const selRect = sel?.rect ?? null
  const selBelow = !!selRect && selRect.top < 200
  const title = book.author ? `${book.title} · ${book.author}` : book.title
  /**
   * 顶栏书名右边那句「看到第几章」。
   *
   * **只显示章节，不显示页码**（2026-11-28 主人定）：页码在页脚已经有一份，
   * 顶栏再挂一遍是重复；而且可重排书的页码随字号与窗口变，摆在这里反而像"总页数"。
   *
   * 章名本身是**目录里的完整路径**（册/卷 › 章），由引擎拼好传上来 ——
   * 「剑来2：忽为远行客 · 第二章 先生」而不是光秃秃的「第二章 先生」。
   * 长度靠 `.tb-where` 的省略号收，全句悬停可见。
   */
  const whereText = chapterNow?.label ?? ''
  /** 目录里「你在这里」那一项的键。undefined = 不知道，目录就一项都不强调 */
  const tocHereKey = chapterNow?.tocKey
  // 抽屉开着时标题栏必须常驻，否则一移开鼠标就没法关掉它
  const chromeOn = chrome || drawer !== null

  // 结果太多就不全渲染：搜「的」这种字能出上千条，几千个 DOM 节点会让面板直接卡住，
  // 而且那种结果本来也不是给人一条条看的 —— 该做的是把关键词写具体。
  const shownHits = hits.length > FIND_LIMIT ? hits.slice(0, FIND_LIMIT) : hits

  /**
   * 输入框里的词，和正在显示的结果对不上 —— 也就是用户改了字但还没按回车。
   * 这时候列表里还是上一轮的结果，得说一句，否则他会以为搜索坏了。
   */
  const findDirty = findText.trim() !== findQuery

  /** 搜索面板顶上那句状态。写成 if 链而不是嵌套三元 —— 五种情况套起来已经读不懂了 */
  let findStat: string
  if (finding)
    findStat = findProg
      ? `正在搜索… 已找到 ${hits.length} 条（${findProg.done}/${findProg.total} 节）`
      : `正在搜索…`
  else if (!findQuery) findStat = '输入字词后按回车，书里每一处都会列出来'
  else if (findDirty) findStat = `下面是「${findQuery}」的结果 · 按回车搜新的字词`
  // 搜索到上限就自己停手（不再往下搜），所以这里说的是「到上限了」，
  // 而不是 foliate 那版的「共 N 条，只列出前 M 条」—— 那个数我们已经不数了，
  // 数它要把整本书搜完，而结果早就不给人一条条看了。
  else if (hits.length >= FIND_LIMIT)
    findStat = `已到 ${FIND_LIMIT} 条上限 —— 把关键词写具体些`
  else if (hits.length) findStat = `${hits.length} 条结果`
  else findStat = `没有找到「${findQuery}」`

  /**
   * 朗读面板顶上那句状态。同样写成 if 链 —— 它要说清的主要是**为什么不能念**：
   * 「没有语音」「问不到语音库」「这个格式不支持」是三件完全不同的事，
   * 答错方向用户永远修不好。
   *
   * 注意「没有语音」这一条现在**可以照做**：这里读的是系统语音库本身，
   * 系统里真没有，去设置里装一条就真的会有。（以前走浏览器那套时，
   * 这句引导是假的 —— WebView2 压根不问系统要，装多少条都没用。）
   */
  const speakReady = !!nav?.speechSource && !!voiceList?.length
  let speakStat: string
  if (!nav?.speechSource)
    speakStat =
      '这个格式还不支持朗读：PDF 是画布光栅化、连文字层都没有，TXT 也没有可定位的段落。'
  else if (voiceList === null) speakStat = '正在读取这台机器的语音…'
  else if (voiceErr) speakStat = `读不到系统语音：${voiceErr}`
  else if (!voiceList.length)
    speakStat =
      '系统语音库里一条语音都没有。去 Windows 设置 → 时间和语言 → 语音，装上一条中文语音再回到这里。'
  else if (!speakPos.total) speakStat = '点「开始朗读」，从你正在看的这一段念起。'
  else if (speakState === 'speaking')
    speakStat = `正在念第 ${speakPos.index + 1} / ${speakPos.total} 段`
  else if (speakState === 'paused') speakStat = `暂停在第 ${speakPos.index + 1} / ${speakPos.total} 段`
  else speakStat = `停在 ${speakPos.index + 1} / ${speakPos.total} 段`

  return (
    <div
      className="reader"
      data-chrome={chromeOn ? 'on' : 'off'}
      data-tour={tourOn ? 'on' : 'off'}
      /* 页码/百分比的底距挂在这层：`.page-nos` 在 `.book-frame` 里、
         `.reader-hint` 是 `.reader` 的直接子，两边都要读得到。 */
      style={{ '--page-foot-pad': `${footPad}px` } as CSSProperties}
    >
      <TitleBar
        surface="desk"
        hidden={!chromeOn}
        left={
          <>
            <button className="tb-btn" onClick={close} title="返回书库（Esc）">
              <ChevronLeft />
              书库
            </button>
            {/* 书名紧跟「书库」（原先在顶栏正中绝对居中，后来一度跟在「我的排版」后面 ——
                那个开关已搬到右侧那一组里去了）。
                居中时它两边都要留白，长书名（书名 + 作者常常几十个字）跟右侧那排互相挤；
                靠左就只剩右边一个方向要收缩。宽度上限 30%、超出省略，
                全名靠 `title` 悬停看，样式在 `.tb-book`。 */}
            <span className="tb-book" title={title}>
              {title}
            </span>
            {/* 「看到第几章」。紧贴书名右边，与书名同一条基线；
                两段各自省略、各自有 title 悬停看全 —— 书名长的时候先截书名、
                章名跟着收，不会把右侧那排入口挤出去。样式在 `.tb-where`。 */}
            {whereText && (
              <span className="tb-where" title={whereText}>
                {whereText}
              </span>
            )}
          </>
        }
        right={
          <>
            {/* 前进 / 后退（位置历史，2026-10-14 主人要的）。
                放在搜索按钮**左边**，只用图标。

                「位置历史」不是「上一页/下一页」：翻页走的是阅读区两侧的热区、
                方向键与空格，那些仍然管用；这两个管的是**跳转**——
                点目录、点搜索结果、点书签/批注之后，能原路退回去。
                数据在 `hist`（见上面那段注释），跟浏览器同语义：
                退回去之后又跳去别处，「前进」那条路就作废。 */}
            <button
              className="tb-btn tb-icon-btn"
              disabled={!canGoBack}
              title="退回上一个位置"
              aria-label="后退"
              onClick={() => {
                const to = historyGo(-1)
                if (to) nav?.goTo(to)
              }}
            >
              <ChevronLeft />
            </button>
            <button
              className="tb-btn tb-icon-btn"
              disabled={!canGoForward}
              title="前进到下一个位置"
              aria-label="前进"
              onClick={() => {
                const to = historyGo(1)
                if (to) nav?.goTo(to)
              }}
            >
              <ChevronRight size={14} />
            </button>
            <button
              className="tb-btn tb-icon-btn"
              data-on={drawer === 'find'}
              disabled={!nav?.searchBook}
              title={nav?.searchBook ? '搜索这本书的正文（Ctrl+F）' : '这个格式还不支持搜索正文'}
              aria-label="搜索正文"
              onClick={() => setDrawer(drawer === 'find' ? null : 'find')}
            >
              <IconSearch />
            </button>
            {/* ---- 第一组：**改变当前这本书怎么看 / 怎么念**的开关 ----
                与后面那排「打开某个面板」的入口不是一类，所以前后各一条竖线隔开。

                「我的排版」写的是**当前生效**的那一方 —— 精排过的书（诗集、图文、
                有版式设计的）想还原作者意图就切「原书排版」，扫出来的粗糙 EPUB
                留着「我的排版」；
                「朗读」三个状态一句话说清：空闲=朗读、在念=暂停、暂停=继续，
                文案跟着**播放器的真实状态**走、不是跟着面板开没开 ——
                这样即使面板关着，也能从这儿一眼看出「还在念」。 */}
            <span className="tb-sep" aria-hidden />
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
              data-on={speakState !== 'idle'}
              disabled={!nav?.speechSource}
              title={nav?.speechSource ? '从正在看的地方开始朗读' : '这个格式还不支持朗读'}
              onClick={toggleSpeak}
            >
              {speakState === 'speaking' ? '暂停' : speakState === 'paused' ? '继续' : '朗读'}
            </button>
            <span className="tb-sep" aria-hidden />
            {/* ---- 第二组：面板入口 ---- */}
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
            <button
              className="tb-btn"
              data-on={drawer === 'notes'}
              onClick={() => setDrawer(drawer === 'notes' ? null : 'notes')}
            >
              笔记{notes.length > 0 && <span className="tb-count">{notes.length}</span>}
            </button>
            {/* 「问 AI」的常驻入口。原先只有划词浮层里那一个入口 ——
                面板一关就再也找不回来（浮层要先划线才出）。
                点开时**不重置会话**，关掉再回来是接着问，不是从头问。 */}
            <button
              className="tb-btn"
              data-on={drawer === 'ai'}
              title={
                prefs.aiBase.trim()
                  ? '就着划出的原文问 AI；没划词也能直接问（同一个入口）'
                  : '还没配服务地址：设置 → AI 随手问'
              }
              onClick={() => (drawer === 'ai' ? setDrawer(null) : openAi())}
            >
              问 AI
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
            // 翻页那一套三个数：时长、缓动（由设置里的两个旋钮算）、提亮的时长。
            // 全部挂在这里，CSS 只读，不再自己算。
            // （原先是四个 —— `--flip-fade` 随帘子一起删了，见 styles.css 那条注释。）
            // ⚠️ 提亮**没有延迟**了（起跑线 = 起滑那一刻），所以只传时长；
            // 0 / 50% / 90% 三个档位在 CSS 的 flip-sheen-grow 里，见那条注释。
            '--flip-ms': `${FLIP_MS}ms`,
            '--flip-ease': flipEaseCss(prefs.flipEaseStart, prefs.flipEaseEnd),
            '--flip-sheen-ms': `${FLIP_MS}ms`,
            '--page-top-pad': `${topPad}px`,
          } as CSSProperties
        }
      >
        <div className="book-area">
          <div
            className="book-frame"
            /* 翻页动画期间挂上它。作用是**只留一个动的东西**：
               TXT 的正文条自己有一条 0.28s 的 transform 补间（见 .txt-columns-inner），
               翻页时它跟纸的 340ms 是两条独立的钟 —— 露出来的新页会自己"滑"过来，
               而不是被纸让开之后原地出现。主人原话：
               「点翻页时，正文正在阅读的文字看到下一页滑动过来」。
               CSS 里这条属性一开就把正文那条补间断掉，正文当场跳到新的一幅；
               动的只剩盖在上面那张纸。 */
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
                  onSelect={handleSelect}
                  onAnnotationClick={handleAnnotationClick}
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
                ref={flipRef}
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

            {/* 页码：一页一个数字，摆在**那一页**的正中下方。
                所以它必须挂在纸张里、按「列」分格 —— `--pg-inset` 是纸张外缘到正文的
                距离（bookFrame.outerPad），单页时左右对称、数字落回纸张正中，
                对开时左右两格各自居中。用网格而不是百分比：中缝宽度是几何算出来的，
                写死一个 25% 迟早跟中缝对不上。
                给不出页码时整行不渲染（滚动模式、还没排完版），退回页脚那个百分比。
                整行还受「页码」开关（prefs.pageNum）管 —— 关掉时这一块与那个百分比
                一起消失，底部只剩那条 1px 进度线。 */}
            {prefs.pageNum && pagePos && (
              <div
                className="page-nos"
                data-cols={pagePos.pages.length}
                style={
                  {
                    '--pg-inset': `${frame.outerPad}px`,
                    '--pg-gap': `${frame.gutter}px`,
                  } as CSSProperties
                }
              >
                {pagePos.pages.map((n, i) => (
                  <span key={i}>{n > 0 ? n : ''}</span>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 划词浮层：上面一条操作（高亮 / 写笔记），下面是词典释义。
            合在一张卡里是因为它们**同源** —— 都由这一次划词产生、贴同一个位置、
            一起收起；拆成两个浮层就得让它们同步生死，迟早会有一个赖着不走。
            fixed 定位：跟的是选区在**视口**里的位置，不是纸张里的（纸张会随窗口变）。 */}
        {sel && (
          <div
            className="dict-card"
            data-below={selBelow ? 'true' : 'false'}
            style={
              selRect
                ? {
                    // 水平居中于选区，并夹在视口内，免得靠边的词把卡片推出去
                    left: `${Math.min(
                      Math.max(selRect.left + selRect.width / 2, 180),
                      window.innerWidth - 180,
                    )}px`,
                    top: `${selBelow ? selRect.top + selRect.height + 10 : selRect.top - 10}px`,
                  }
                : undefined
            }
          >
            <div className="sel-actions">
              {sel.anchor ? (
                <>
                  <span className="sel-label">高亮</span>
                  {HIGHLIGHT_COLORS.map((c) => (
                    <button
                      key={c.value}
                      className="hl-dot"
                      style={{ '--hl': c.value } as CSSProperties}
                      title={`${c.name}色高亮`}
                      aria-label={`${c.name}色高亮`}
                      onClick={() => void addHighlight(c.value)}
                    />
                  ))}
                  <span className="sel-sep" />
                  <div className="sel-act-group">
                    <button className="sel-act" onClick={startNoteFromSelection}>
                      写笔记
                    </button>
                    <button
                      className="sel-act"
                      onClick={askAi}
                      title={
                        prefs.aiBase
                          ? '就着这段文字问 AI'
                          : '还没配置 —— 点了会告诉你去哪儿填'
                      }
                    >
                      问 AI
                    </button>
                    <button
                      className="sel-act"
                      onClick={exploreWeb}
                      title={`用${webEngine.label}搜索这段文字`}
                    >
                      网上探索
                    </button>
                    <button className="sel-close" onClick={() => setSel(null)} aria-label="关闭">
                      ×
                    </button>
                  </div>
                </>
              ) : (
                // PDF 是画布光栅化、TXT 是自研渲染，两者都给不出 CFI 定位。
                // 直说，而不是给一个按下去没反应的按钮。
                <>
                  <span className="sel-label">这个格式还不支持划线</span>
                  <div className="sel-act-group">
                    <button
                      className="sel-act"
                      onClick={askAi}
                      title={
                        prefs.aiBase
                          ? '就着这段文字问 AI'
                          : '还没配置 —— 点了会告诉你去哪儿填'
                      }
                    >
                      问 AI
                    </button>
                    <button
                      className="sel-act"
                      onClick={exploreWeb}
                      title={`用${webEngine.label}搜索这段文字`}
                    >
                      网上探索
                    </button>
                    <button className="sel-close" onClick={() => setSel(null)} aria-label="关闭">
                      ×
                    </button>
                  </div>
                </>
              )}
            </div>
            <div className="dict-head">
              <span className="dict-word">{sel.word}</span>
            </div>
            {sel.pending ? (
              <p className="dict-note">查询中…</p>
            ) : !sel.entries?.length ? (
              <p className="dict-note">
                词典里没有「{sel.word}」。想查词的话，去设置 →「离线词典」导入一部。
              </p>
            ) : (
              // 一部词典一块，**全部列出来**：装了英汉 + 汉英 + 现代汉语词典时，
              // 只看得到其中一部就等于让 SQLite 的返回顺序替用户挑了词典。
              // 顺序由后端定：有中文释义的（拼音 + 注释）排最上面。
              sel.entries.map((hit) => (
                <div className="dict-block" key={hit.book}>
                  <div className="dict-block-head">
                    {hit.entry !== sel.word && <span className="dict-lex">{hit.entry}</span>}
                    {hit.phonetic && <span className="dict-phon">{hit.phonetic}</span>}
                    <span className="dict-book">{hit.book}</span>
                  </div>
                  {/* 命中的是变体就如实说 —— 不然用户会以为 running 的解释本来就长这样 */}
                  {hit.approximated && (
                    <p className="dict-note">
                      这是 <b>{hit.entry}</b> 的解释（你选的是 {sel.word}）
                    </p>
                  )}
                  <pre className="dict-body">{hit.body}</pre>
                </div>
              ))
            )}
          </div>
        )}

        {/* 笔记编辑弹层。高亮与想法在这里一次改完 —— 它们在库里本就是同一条记录 */}
        {noteDraft && (
          <div className="note-modal" onClick={() => setNoteDraft(null)}>
            <div className="note-panel" onClick={(e) => e.stopPropagation()}>
              <div className="note-head">
                <span className="note-title">{noteDraft.id ? '编辑这条' : '写点什么'}</span>
                <button className="dict-close" onClick={() => setNoteDraft(null)} aria-label="关闭">
                  ×
                </button>
              </div>
              {noteDraft.excerpt && <p className="note-quote">{noteDraft.excerpt}</p>}
              <textarea
                className="note-input"
                autoFocus
                placeholder="这一段让你想到什么？"
                value={noteDraft.text}
                onChange={(e) =>
                  setNoteDraft((cur) => (cur ? { ...cur, text: e.target.value } : cur))
                }
                onKeyDown={(e) => {
                  // Ctrl/Cmd + Enter 保存：Esc 已经被「关弹层」占了，
                  // 而在这个输入框里敲回车应该就是换行
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    void saveNote()
                  }
                }}
              />
              <div className="note-foot">
                <span className="sel-label">高亮</span>
                {HIGHLIGHT_COLORS.map((c) => (
                  <button
                    key={c.value}
                    className="hl-dot"
                    data-on={noteDraft.color === c.value}
                    style={{ '--hl': c.value } as CSSProperties}
                    title={`${c.name}色高亮`}
                    aria-label={`${c.name}色高亮`}
                    onClick={() =>
                      // 再点一次取消高亮：想只留想法的人需要一条出路，
                      // 否则「高亮」就成了强制项
                      setNoteDraft((cur) =>
                        cur ? { ...cur, color: cur.color === c.value ? null : c.value } : cur,
                      )
                    }
                  />
                ))}
                <span className="note-spacer" />
                {noteDraft.id && (
                  <button
                    className="btn btn-danger"
                    onClick={() => void removeAnnotation(noteDraft.id as number)}
                  >
                    删除
                  </button>
                )}
                <button className="btn btn-primary" onClick={() => void saveNote()}>
                  保存
                </button>
              </div>
            </div>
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
          <>
            {/* 面板外点一下 = 收起。**这是一层透明遮罩，只为接住点击**，不压暗、不改配色。
                以前只有三个出口：Esc、再点一次顶栏那个按钮、或切到别的面板 ——
                前两个都要用户先知道，第三个还不适用于「朗读」（那个按钮是播放/暂停）。
                现在点在纸面上任何地方都能收起来。 */}
            <div className="drawer-scrim" onClick={() => setDrawer(null)} />
            <div className="drawer">
              {/* 这里原本还有一个「收起」按钮，删掉了：
                  抽屉头被顶栏压住（抽屉 y 0→47，顶栏 y 0→40），按钮根本点不到。
                  现在关抽屉的办法很多了：点面板外、按 Esc、或再点一次顶栏的入口。 */}
            <div className="drawer-head">
              <span>
                {drawer === 'notes'
                  ? `笔记与高亮（${notes.length}）`
                  : DRAWER_TITLE[drawer]}
              </span>
            </div>
            <div className="drawer-body">
              {drawer === 'toc' &&
                (toc.length === 0 ? (
                  <p className="drawer-note">这本书没有提供可用的目录信息。</p>
                ) : (
                  toc.map((item, i) => {
                    // 「你在这里」：只认引擎给的 tocKey，不按 label 猜 ——
                    // 目录里重名的章（每册都有「第一章」）按文字比会同时点亮好几项。
                    const here = !!tocHereKey && item.tocKey === tocHereKey
                    return (
                      <button
                        key={`${item.locator}-${i}`}
                        className="toc-item"
                        data-level={item.level}
                        data-on={here}
                        aria-current={here ? 'location' : undefined}
                        ref={here ? tocHereRef : undefined}
                        onClick={() => {
                          nav?.goTo(item.locator)
                          setDrawer(null)
                        }}
                      >
                        {item.label}
                      </button>
                    )
                  })
                ))}

              {drawer === 'marks' && (
                <>
                  {/* 「添加书签」原先在顶栏单占一个按钮（叫「标记」）。
                      它跟这个面板本来就是同一件事的两半 —— 一个加、一个看，
                      分在两处时用户得先知道「标记」就是加书签。
                      放在列表**前面**：一条书签都没有的时候它是唯一能做的事，
                      排在空列表下面就没道理了。 */}
                  <div className="mark-add">
                    <button className="btn" onClick={() => void addMark()}>
                      添加书签
                    </button>
                    <span className="mark-add-tip">记住现在这一页</span>
                  </div>

                  {marks.length === 0 ? (
                    <p className="drawer-note">还没有书签。读到要紧处，点上面的「添加书签」。</p>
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
                  )}
                </>
              )}

              {drawer === 'notes' &&
                (notes.length === 0 ? (
                  <p className="drawer-note">
                    还没有高亮或笔记。在正文里选中一段字，浮层上就能加。
                  </p>
                ) : (
                  notes.map((a) => (
                    <div key={a.id} className="mark-row note-row">
                      <button
                        className="note-item"
                        onClick={() => {
                          nav?.goTo(a.locator)
                          setDrawer(null)
                        }}
                      >
                        {a.excerpt && <span className="note-excerpt">{a.excerpt}</span>}
                        {a.note && <span className="note-text">{a.note}</span>}
                        <span className="note-meta">
                          {a.color && (
                            <i
                              className="note-swatch"
                              style={{ '--hl': a.color } as CSSProperties}
                            />
                          )}
                          {a.chapter ?? `${Math.round(a.percent * 100)}%`}
                        </span>
                      </button>
                      <button className="tb-btn" onClick={() => editAnnotation(a)}>
                        编辑
                      </button>
                    </div>
                  ))
                ))}

              {drawer === 'find' && (
                <>
                  <div className="find-bar">
                    <input
                      className="find-input"
                      type="search"
                      autoFocus
                      placeholder="输入字词，按回车搜索"
                      value={findText}
                      onChange={(e) => {
                        const v = e.target.value
                        setFindText(v)
                        // 清空输入框 = 撤销这次搜索，不用再按一次回车 ——
                        // 「把字删光」在任何搜索框里都是「我不要了」的意思
                        if (!v.trim()) setFindQuery('')
                      }}
                      onCompositionStart={() => {
                        composing.current = true
                      }}
                      onCompositionEnd={() => {
                        composing.current = false
                        composeEndAt.current = Date.now()
                      }}
                      onKeyDown={(e) => {
                        // 输入框里的 Esc 直接关掉整个搜索 ——
                        // 面板里没有更深的层级可退，先「退出输入框」是多余的一步
                        if (e.key === 'Escape') {
                          setDrawer(null)
                          return
                        }
                        if (e.key !== 'Enter') return
                        // 回车才开搜 —— 这就是这次改动的全部要点。边打边搜要在中途
                        // 白搜好几遍（每遍都是逐节解压 + 建文档 + 跑匹配），
                        // 用户感觉到的就是打字卡，而真正想要的那轮还得等他停手。
                        //
                        // 下面两道都是「选词上屏 ≠ 提交」的防护。中文输入法敲完拼音
                        // 按回车是选词，不是搜索；不看这两道，刚打完一个词的拼音
                        // 就会把全书搜一遍。
                        if (e.nativeEvent.isComposing || composing.current) return
                        if (Date.now() - composeEndAt.current < 150) return
                        e.preventDefault()
                        submitFind()
                      }}
                    />
                    <button
                      className="find-go"
                      onClick={submitFind}
                      disabled={!findText.trim() || finding}
                      title="开始搜索（回车）"
                    >
                      <IconSearch />
                    </button>
                  </div>
                  <p className="find-stat">{findStat}</p>
                  {shownHits.map((hit, i) => (
                    <button
                      key={`${hit.cfi}-${i}`}
                      className="find-hit"
                      data-on={lastHit === hit.cfi}
                      onClick={() => {
                        // ⚠️ 点结果**不关抽屉**。目录/书签那边点一下就关，
                        // 但搜索是一批结果挨个跳过去看，关掉就得重输关键词、
                        // 再等一遍全书扫描 —— 那是这个功能最常用的操作路径。
                        setLastHit(hit.cfi)
                        nav?.goTo(hit.cfi)
                      }}
                    >
                      {hit.chapter && <span className="find-chapter">{hit.chapter}</span>}
                      {/* 标词用的是 `findQuery` 而不是输入框里的字：列表里这些结果
                          属于已提交的那个词，拿正在打的新字去标会标错位置 */}
                      <span className="find-excerpt">
                        {markHit(hit.excerpt, findQuery)}
                      </span>
                    </button>
                  ))}
                </>
              )}

              {drawer === 'speak' && (
                <div className="group">
                  {/* 这句主要是回答「为什么不能念 / 现在念到哪儿了」——
                      见 speakStat 那段：没有语音和这个格式不支持是两回事 */}
                  <p className="speak-stat">{speakStat}</p>
                  {speakReady && (
                    <>
                      <div className="speak-row">
                        <button
                          className="tb-btn"
                          disabled={speakPos.index <= 0}
                          onClick={() => speech.current?.skip(-1)}
                        >
                          上一段
                        </button>
                        <button className="tb-btn" data-on onClick={toggleSpeak}>
                          {speakState === 'speaking'
                            ? '暂停'
                            : speakState === 'paused'
                              ? '继续'
                              : '开始朗读'}
                        </button>
                        <button
                          className="tb-btn"
                          disabled={speakPos.index >= speakPos.total - 1}
                          onClick={() => speech.current?.skip(1)}
                        >
                          下一段
                        </button>
                      </div>

                      <label className="speak-field">
                        <span className="speak-label">语速</span>
                        <input
                          type="range"
                          min={0.5}
                          max={2}
                          step={0.05}
                          value={prefs.speechRate}
                          onChange={(e) => update({ speechRate: Number(e.target.value) })}
                        />
                        <span className="speak-val">{prefs.speechRate.toFixed(2)}×</span>
                      </label>

                      <label className="speak-field">
                        <span className="speak-label">音色</span>
                        <select
                          value={prefs.speechVoice}
                          onChange={(e) => update({ speechVoice: e.target.value })}
                        >
                          <option value="">自动（按书的语言挑）</option>
                          {/* value 用系统给的 id，不是名字 —— 名字会重（同一个
                              Huihui 可能装了 SAPI5 和 OneCore 两个版本） */}
                          {voiceList?.map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.name}（{v.lang}
                              {v.gender ? ` · ${v.gender}` : ''}）
                              {v.default ? ' · 系统默认' : ''}
                            </option>
                          ))}
                        </select>
                      </label>

                      <p className="speak-tip">
                        这一章念完会自己接着念下一章；念到哪儿，书上就标到哪儿。
                      </p>
                    </>
                  )}
                </div>
              )}

              {drawer === 'ai' &&
                (ai ? (
                  <>
                    {/* 状态行只管三件事：在等、出错了、还是可以接着问。
                        出错时**原样显示服务端的话**（invalid api key / model not found /
                        余额不足），因为那才是用户唯一能拿去定位问题的东西；
                        把它翻译成「请求失败」，等于把最有用的线索扔了 */}
                    <p className="ai-stat" data-err={ai.error ? 'true' : 'false'}>
                      {ai.busy
                        ? '正在问…'
                        : ai.error
                          ? ai.error
                          : ai.turns.length
                            ? '接着问就行，它记得上面聊过的'
                            : ai.quote
                              ? '就着下面这段原文问它'
                              : '直接问就行；先划一段原文再问，它会答得更准'}
                    </p>

                    {/* 引文摆出来，让用户随时能确认「问的是哪一段」。
                        划了一整段时会很高，所以限高 + 内部滚动，别把面板撑爆。
                        没引文（从顶栏直接进来）时整块不渲染 —— 留一个空框在那儿，
                        用户会以为加载坏了 */}
                    {ai.quote && (
                      <div className="ai-quote">
                        {ai.quote}
                        {ai.chapter && <span className="ai-where">—— {ai.chapter}</span>}
                      </div>
                    )}

                    {ai.turns.map((m, i) => (
                      <div className="ai-turn" key={i} data-role={m.role}>
                        <div className="ai-turn-role">{m.role === 'user' ? '你' : 'AI'}</div>
                        <div className="ai-turn-body">{m.content}</div>
                      </div>
                    ))}
                    {ai.busy && (
                      <div className="ai-turn" data-role="assistant">
                        <div className="ai-turn-role">AI</div>
                        <div className="ai-turn-body ai-wait">…</div>
                      </div>
                    )}

                    {/* 还没问之前给几个现成的问法 —— 「划了词之后能拿它干什么」
                        不是每个用户都会自己想到，空面板只会让人不知道该打什么字。
                        这三个问法**全都依赖那段引文**，所以没引文时不给：
                        点了只会得到一段解释不了任何东西的回答 */}
                    {!ai.turns.length && !ai.busy && ai.quote && (
                      <div className="ai-quick">
                        {['这段话在说什么？', '逐句解释一下', '有什么言外之意？'].map((q) => (
                          <button key={q} className="ai-chip" onClick={() => void sendAi(q)}>
                            {q}
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="ai-ask">
                      <input
                        className="find-input"
                        value={ai.draft}
                        placeholder={ai.turns.length ? '接着问…' : '也可以自己打字问…'}
                        disabled={ai.busy}
                        onChange={(e) =>
                          setAi((now) => (now ? { ...now, draft: e.target.value } : now))
                        }
                        onCompositionStart={() => {
                          composing.current = true
                        }}
                        onCompositionEnd={() => {
                          composing.current = false
                          composeEndAt.current = Date.now()
                        }}
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter') return
                          // 与两处搜索同一个坑：中文输入法敲完拼音按回车是**选词**，
                          // 不是发送；而 Windows 上 compositionend 还会抢在 keydown 之前，
                          // 所以 isComposing 之外再留一个 150ms 的窗口兜底
                          if (e.nativeEvent.isComposing || composing.current) return
                          if (Date.now() - composeEndAt.current < 150) return
                          e.preventDefault()
                          void sendAi()
                        }}
                      />
                      <button
                        className="find-go"
                        onClick={() => void sendAi()}
                        disabled={ai.busy || !ai.draft.trim()}
                        title="发送（回车）"
                      >
                        <IconSend />
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="ai-stat">
                    划一段文字，点浮层上的「问 AI」问它；也可以直接用顶栏的「问 AI」开一段问答。
                  </p>
                ))}

              {drawer === 'settings' && (
                <div className="group">
                  {isComic ? (
                    /* 漫画是图片页：字号、行距、字体、缩进一个都用不上。
                        把那些控件摆出来只会让人以为「调了没反应」，
                        所以换成它真正有的那个开关。 */
                    <div className="field">
                      <label>
                        阅读方向
                        <b>{prefs.comicRtl ? '右 → 左' : '左 → 右'}</b>
                      </label>
                      <button
                        className="switch"
                        data-on={prefs.comicRtl}
                        onClick={() => update({ comicRtl: !prefs.comicRtl })}
                      >
                        <span className="switch-dot" aria-hidden />
                        右 → 左（日漫）
                        <em>{prefs.comicRtl ? '第一页在右边' : '第一页在左边'}</em>
                      </button>
                      <p className="ink-hint">
                        只有双页对开时看得出来 —— 单页模式翻页顺序是一样的。
                      </p>
                    </div>
                  ) : (
                    /* 把几何里实测的字数/行交给面板 —— 面板自己算不出来，
                        它不知道舞台多宽。没有这个读数，用户分不清
                        「控件坏了」和「窗口本来就放不下这个目标字数」。 */
                    <TypeControls measureChars={frame.textW / prefs.fontSize} />
                  )}
                </div>
              )}
            </div>
          </div>
          </>
        )}
      </div>

      <div className="reader-foot">
        <i style={{ width: `${Math.round(percent * 100)}%` }} />
      </div>
      {/* 页码给得出时它就画在纸上（见 .page-nos），这里只剩百分比这一个兜底 */}
      {prefs.pageNum && !pagePos && <div className="reader-hint">{`${Math.round(percent * 100)}%`}</div>}
    </div>
  )
}
