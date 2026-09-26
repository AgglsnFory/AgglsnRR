/**
 * 朗读引擎 —— 把一页正文切成「能念的段」，交给**系统语音**念，并管住播放状态。
 *
 * ## 声音不是浏览器给的，是 Windows 给的
 *
 * 原本用的是 `window.speechSynthesis`（Web Speech API）。它在这个应用里一条语音都
 * 拿不到 —— `getVoices()` 恒返回空数组。根因在 WebView2：微软明确把语音服务裁掉了
 * （WebView2Feedback#2660，By Design，无恢复计划）。所以声音改从 Rust 侧要，
 * 走 `Windows.Media.SpeechSynthesis`，详见 `src-tauri/src/tts.rs` 与 BUG_LIST 的 BUG-4。
 *
 * 对我们这一层来说，唯一的变化是**末端那一下**：
 * 以前是 `speechSynthesis.speak(utterance)`，现在是
 * 「要一段 WAV 字节 → 丢给 `<audio>` 播」。切段、进度、跳段、跟读高亮全都不动。
 *
 * ## 为什么不用 foliate 自带的 tts.js
 *
 * 那个模块产出的是 **SSML**（`<speak><mark name="3"/>…`），给 cerence 那类
 * 认 SSML 的引擎用的。我们的合成器只吃纯文本，塞 SSML 进去会把标签一个个念出来。
 * 但它有两个判断是对的，这里照着重写：
 * ① 按**块元素**切分，而不是按标点把整章切成一句句 —— 块是作者的语义单位，
 *    也正好是「上一段 / 下一段」的单位（列表里那些 blockTags 就是抄它的）；
 * ② 记住每一段在文档里的 **Range** —— 跟读高亮和「跳到这一段」都要用它。
 *
 * ## 一次只合成一段，不把整章塞成一条音频
 *
 * 塞成一整条听着更连贯，但会同时丢掉三样东西：进度、暂停、跳段。
 *
 * ## 暂停是真的暂停
 *
 * 换成 `<audio>` 之后，暂停就是 `pause()` —— 接着放不会重念半句。
 * （以前用 Web Speech 时不行：它的 `pause()` 在长句上会静默失败，
 * 所以只能「取消掉、记住第几段、继续时从头重念」—— 那段历史现在没必要了。）
 * 唯一的例外是**还没合成完就按了暂停**：那时候压根没有声音可停，
 * 只能把在途的合成作废，等继续时重新合成这一段。
 */

import { api } from '../api'
import type { SystemVoice } from '../api'

/**
 * 当成「一段」的标签。抄自 foliate tts.js 的 blockTags ——
 * 那套是照 HTML 内容模型的"流内容/块级"挑的，比我自己拍脑袋列一份可靠。
 */
const BLOCK_TAGS = new Set([
  'article', 'aside', 'audio', 'blockquote', 'caption',
  'details', 'dialog', 'div', 'dl', 'dt', 'dd',
  'figure', 'footer', 'form', 'figcaption',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li',
  'main', 'math', 'nav', 'ol', 'p', 'pre', 'section', 'tr',
])

export type SpeechState = 'idle' | 'speaking' | 'paused'

/** 一段能念的正文 */
export interface SpeechChunk {
  /**
   * 这一段的纯文本。**原样取，不做空白折叠** ——
   * 将来要把「念到第几个字」映射回 DOM 时，折叠过就对不上位置了。
   */
  text: string
  /** 这一段在书页文档里的范围。跟读高亮、跳段都用它 */
  range: Range
}

export interface SpeechHandlers {
  onState?: (state: SpeechState) => void
  /** 开始念第 index 段（0 起）。界面用它显示进度、画跟读高亮 */
  onChunk?: (index: number, chunk: SpeechChunk) => void
  /** 这一节全部念完 —— 调用方决定要不要翻下一章接着念 */
  onEnd?: () => void
  /** 合成/播放真出了错。别静默吞掉 —— 那样界面会停在「正在念第 1 段」却永远没声音 */
  onError?: (message: string) => void
}

/**
 * 把一页正文切成若干段。
 *
 * 用 Range 的起止来框定，而不是直接收 `block.textContent`：一页里
 * 块是**嵌套**的（`div > p` 是常态），按元素收会把同一个 div 里所有
 * 段落的文字重复收好几遍。Range 的算法是「从这个块元素的起点，
 * 到下一个块元素的起点之前」，父级块自然只框住子块之外的那部分
 * （通常就是空白，会被下面这一步滤掉）。
 */
export function blocksOf(doc: Document): SpeechChunk[] {
  const body = doc.body
  if (!body) return []

  const out: SpeechChunk[] = []
  let from: Range | null = null

  const flush = (endAt: Element | null) => {
    if (!from) return
    if (endAt) from.setEndBefore(endAt)
    else from.setEndAfter(body.lastChild ?? body)
    // 空块跳过：图片、分隔线、只放样式的 div 都会切出没有文字的块，
    // 留着它们会让"上一段/下一段"点到一段空气上
    if (from.toString().trim()) out.push({ text: from.toString(), range: from.cloneRange() })
  }

  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_ELEMENT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!BLOCK_TAGS.has((node as Element).tagName.toLowerCase())) continue
    flush(node as Element)
    from = doc.createRange()
    from.setStart(node as Element, 0)
  }
  flush(null)

  return out
}

/**
 * 这个位置落在第几段上。
 *
 * 定位口径是**段首**：给的位置在某段中间时，返回的就是那一段 ——
 * 「从这一段开始念」比「从这一段的第三个字开始念」听起来自然得多，
 * 而且要精确到字就得把段内偏移一路映射回 DOM，为半句话不值当。
 */
export function chunkIndexAt(chunks: SpeechChunk[], at: Range | null): number {
  if (!at || !chunks.length) return 0
  let idx = 0
  for (let i = 0; i < chunks.length; i++) {
    // 两个 Range 不在同一个文档里会抛 WrongDocumentError —— 翻章之后
    // 调用方可能还拿着上一章的 Range，这里当"对不上"处理，别让它炸出去
    let cmp: number
    try {
      cmp = chunks[i].range.compareBoundaryPoints(Range.START_TO_START, at)
    } catch {
      return 0
    }
    if (cmp <= 0) idx = i
    else break
  }
  return idx
}

/**
 * 从清单里挑一条念这本书的语音。
 * 书的语言是中文就优先中文语音 —— 拿英文语音念中文，出来的是一串拼音。
 *
 * 语言对不上的时候优先**系统默认**那条，而不是清单第一条：
 * 清单的顺序是注册表的顺序，没有意义，第一条很可能是个没人用的语音。
 */
export function pickVoice(list: SystemVoice[], lang: string | null): SystemVoice | null {
  if (!list.length) return null
  const base = (lang ?? '').toLowerCase().split('-')[0]
  if (base) {
    const same = list.find((v) => v.lang.toLowerCase().split('-')[0] === base)
    if (same) return same
  }
  return list.find((v) => v.default) ?? list[0]
}

/** 把各种抛出来的东西捏成一句人话（Tauri 拒绝时给的是字符串，不是 Error） */
function messageOf(e: unknown): string {
  if (typeof e === 'string') return e
  if (e instanceof Error) return e.message
  return String(e)
}

export class Speech {
  private chunks: SpeechChunk[] = []
  private index = 0
  private state: SpeechState = 'idle'
  private voiceId: string | null = null
  private rate = 1
  /**
   * 代际计数。
   *
   * 换段、暂停、停下、换参数 —— 只要旧的那一段还想回调，都会先撞上这个数。
   * 合成是异步的（一次要几十到几百毫秒），不加这个的话：切到下一段之后，
   * 上一段的合成才回来，于是**两段一起放**或者跳着念。
   */
  private gen = 0
  private handlers: SpeechHandlers
  /** 播放器只建一个。每段新建一个 `<audio>` 会攒下一堆没人放的节点 */
  private audio: HTMLAudioElement | null = null
  /** 当前这段音频的 blob 地址。换段/停下时要还回去，否则每念一段漏一份音频的内存 */
  private blobUrl: string | null = null
  /** 暂停住的是「已经出声的这一段」：接着放就行，不用重新合成 */
  private resumable = false

  constructor(handlers: SpeechHandlers = {}) {
    this.handlers = handlers
  }

  get currentState(): SpeechState {
    return this.state
  }
  get position(): number {
    return this.index
  }
  get total(): number {
    return this.chunks.length
  }
  /** 当前这一段（暂停时就是"待会儿从这里接着念"的那一段） */
  get currentChunk(): SpeechChunk | null {
    return this.chunks[this.index] ?? null
  }

  /** 换一章：装进新的段落表。正在念的话就直接从 startAt 接着念 */
  load(chunks: SpeechChunk[], startAt = 0) {
    this.cancel()
    this.chunks = chunks
    this.index = Math.min(Math.max(startAt, 0), Math.max(chunks.length - 1, 0))
    if (this.state === 'speaking') this.speakCurrent()
    else if (chunks.length) this.handlers.onChunk?.(this.index, chunks[this.index])
  }

  setVoice(voiceId: string | null) {
    this.voiceId = voiceId
    this.replay()
  }

  setRate(rate: number) {
    this.rate = Math.min(Math.max(rate, 0.5), 2.5)
    this.replay()
  }

  start() {
    if (!this.chunks.length) return
    this.state = 'speaking'
    this.handlers.onState?.('speaking')
    this.speakCurrent()
  }

  pause() {
    if (this.state !== 'speaking') return
    // 已经出声了：停在那儿。`<audio>` 的暂停是干净的，继续时不会重念半句
    if (this.audio && !this.audio.paused && this.audio.currentTime > 0) {
      this.resumable = true
      this.audio.pause()
    } else {
      // 还没合成完就按了暂停 —— 没有声音可停，只能把在途的合成作废，
      // 等继续时从头合成这一段。代价是这一段的合成白做一次
      this.cancel()
    }
    this.state = 'paused'
    this.handlers.onState?.('paused')
  }

  resume() {
    if (this.state !== 'paused') return
    this.state = 'speaking'
    this.handlers.onState?.('speaking')
    if (this.resumable && this.audio) {
      this.resumable = false
      const gen = this.gen
      void this.audio.play().catch((e: unknown) => {
        if (gen !== this.gen) return
        this.fail(messageOf(e))
      })
      return
    }
    this.speakCurrent()
  }

  stop() {
    this.cancel()
    this.state = 'idle'
    this.handlers.onState?.('idle')
  }

  /** 跳到第 index 段。正在念就立刻改念它，否则只把位置挪过去 */
  seek(index: number) {
    if (!this.chunks.length) return
    this.index = Math.min(Math.max(index, 0), this.chunks.length - 1)
    if (this.state === 'speaking') this.speakCurrent()
    else this.handlers.onChunk?.(this.index, this.chunks[this.index])
  }

  /** 上一段 / 下一段。到头了就不动，不绕回去 —— 听书绕回开头很吓人 */
  skip(delta: number) {
    const next = this.index + delta
    if (next < 0 || next >= this.chunks.length) return
    this.seek(next)
  }

  /** 作废在途的一切（正在合成的、正在放的），并让旧回调全部失效 */
  private cancel() {
    this.gen++
    this.resumable = false
    this.stopAudio()
  }

  /** 参数（语速、音色）变了 —— 正在念就用新参数把当前这一段重合成一遍 */
  private replay() {
    if (this.state !== 'speaking') return
    this.speakCurrent()
  }

  private ensureAudio(): HTMLAudioElement {
    if (!this.audio) this.audio = new Audio()
    return this.audio
  }

  /** 停掉声音、把 blob 还掉。**先摘回调再停** —— 否则这一步自己会触发「念完了」 */
  private stopAudio() {
    const a = this.audio
    if (a) {
      a.onended = null
      a.pause()
      a.removeAttribute('src')
    }
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl)
      this.blobUrl = null
    }
  }

  private speakCurrent() {
    const chunk = this.chunks[this.index]
    if (!chunk) return this.finish()

    const gen = ++this.gen
    this.resumable = false
    this.stopAudio()
    this.handlers.onChunk?.(this.index, chunk)
    void this.playChunk(chunk, gen)
  }

  private async playChunk(chunk: SpeechChunk, gen: number) {
    let bytes: ArrayBuffer
    try {
      bytes = await api.ttsSpeak(chunk.text, this.voiceId, this.rate)
    } catch (e) {
      // 用户已经换段/暂停/退出了 —— 这个错是那次取消失败的副产物，不是故障
      if (gen !== this.gen) return
      this.fail(messageOf(e))
      return
    }
    // 合成期间用户换了段/暂停/退出：这段录出来了也不要了
    if (gen !== this.gen) return

    const audio = this.ensureAudio()
    this.blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
    audio.src = this.blobUrl
    // 语速在合成的时候已经揉进音频里了，这里**不能再叠一层倍速** ——
    // 叠了声音会被拉得又薄又怪，而不是像真人说快一点
    audio.playbackRate = 1

    audio.onended = () => {
      if (gen !== this.gen) return
      this.index++
      if (this.index >= this.chunks.length) this.finish()
      else this.speakCurrent()
    }

    try {
      await audio.play()
    } catch (e) {
      if (gen !== this.gen) return
      this.fail(messageOf(e))
    }
  }

  /** 出错就停下并报出去 —— 停在「正在念第 N 段」却永远没声音是最糟的表现 */
  private fail(message: string) {
    this.stop()
    this.handlers.onError?.(message)
  }

  private finish() {
    this.stopAudio()
    this.state = 'idle'
    this.handlers.onState?.('idle')
    this.handlers.onEnd?.()
  }
}
