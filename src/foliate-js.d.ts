declare module 'foliate-js/*' {
  export class View extends HTMLElement {
    book: any
    renderer: any
    open(book: any): Promise<void>
    init(opts?: { lastLocation?: any; showTextStart?: boolean }): Promise<void>
    next(distance?: number): Promise<void>
    prev(distance?: number): Promise<void>
    /**
     * 跳转。**传数字就是"第几节"**（`resolveNavigation` 对 number 的处理是
     * `{ index: target }`，view.js:435）—— 朗读自动往下一章续的时候用它。
     * 传 CFI 字符串则按 CFI 定位。
     */
    goTo(target: any): Promise<void>
    goToFraction(fraction: number): Promise<void>
    close(): void
    getCFI(index: number, range: any): string
    /**
     * 最近一次 relocate 的位置（view.js:321 每次 relocate 都重新赋值）。
     *
     * 里面的 **`range` 就是"当前读到的位置"** —— 朗读要「从正在看的地方念起」
     * 全靠它。`cfi` 也在，但我们不用（拿 range 切段比拿 CFI 再解析回来直接得多）。
     *
     * ⚠️ `index`（第几节）**不在**这里面，要拿节号得比对
     * `renderer.getContents()[0].index`。
     *
     * ⚠️ 跳转之后这个值可能还是旧的（它靠 relocate 事件异步更新）——
     * 拿它的 range 之前必须确认它属于当前这一份文档，否则会拿旧的 range
     * 去切新文档，切出来是空的。
     */
    lastLocation?: { cfi?: string; range?: Range; fraction?: number } | null
    /**
     * 书的语言。是个**对象**（`{ canonical, locale, isCJK, direction }`），
     * 不是字符串 —— 上游把它当 locale 直接传给 `Intl.Segmenter` 会降级成 'en'，
     * 要拿语言就取 `canonical`。挑朗读语音也用它。
     */
    language?: { canonical?: string; isCJK?: boolean; direction?: string } | null
    /**
     * 把一条批注交给 foliate 去画。`value` 必须是 CFI 字符串。
     *
     * 除 `value` 以外的字段会被**原样**带进 `draw-annotation` 事件
     * （view.js:380），所以我们靠它把颜色之类的参数捎给自己的绘制回调。
     *
     * 命中不在当前渲染页里的 CFI 时它什么也不做（overlayer 只在当前页存在），
     * 所以每次换章都要重放一遍 —— 见 FoliateReader 里的注释。
     *
     * CFI 解析失败会**抛**（resolveNavigation 吞掉异常后返回 undefined，
     * 而调用处直接解构），调用方必须逐条 catch。
     */
    addAnnotation(annotation: { value: string } & Record<string, any>, remove?: boolean): Promise<any>
    deleteAnnotation(annotation: { value: string } & Record<string, any>): Promise<any>
    /**
     * ⚠️ **这个方法我们不用。** 2026-09-24 实测踩到它两个毛病（白屏 + 卡死）：
     *
     * 1. **它每找到一批就 `addAnnotation()` 往书里挂高亮**（view.js:547）。搜一个
     *    常用字能命中上千条 → 上千次 overlayer 重绘 + 上千个悬着的 async 任务
     *    → 界面直接卡死。
     * 2. **它读目录进度的两处漏了可选链**（view.js:549，同一个文件另外五处都写了
     *    `?.`）。`#tocProgress` 只在 `open()` 里赋值、在 `close()` 里被置成 `null`，
     *    所以搜索一旦跑到 view 被关掉之后，那一行就抛
     *    「Cannot read properties of null (reading 'getProgress')」。异常从 async
     *    generator 里冒出来没有接收者 → React 卸掉整棵树 → 白屏。
     *
     * 我们改用 `src/readers/foliateSearch.ts`：同样拿 foliate 的公开模块
     * （`searchMatcher` / `textWalker` / `section.createDocument()` / `view.getCFI()`）
     * 串一遍，但不加任何批注、每节之间可以停、单节出错只废这一节。
     *
     * 这两条声明留在类型文件里只为记录结论 —— 除非上游把 549 行的 `?.` 补上、
     * 并且去掉「边搜边加批注」，否则别回头用它。
     */
    search(opts: { query: string; index?: number }): AsyncGenerator<any>
    clearSearch(): void
  }
  export const makeBook: (file: any) => Promise<any>
}

/**
 * 批注的绘制层。foliate 的 view 在每次创建 overlayer 时
 * 通过 `draw-annotation` 事件把「画什么」交给我们 —— 它自己不认识高亮，
 * 只提供一个 `draw(func, opts)` 的口子，func 就从这里来。
 */
declare module 'foliate-js/overlayer.js' {
  /** 一块高亮的矩形（CSS 像素，文档坐标系） */
  export interface OverlayRect {
    left: number
    top: number
    right: number
    bottom: number
    width: number
    height: number
  }
  export const Overlayer: {
    /** 荧光笔式实心块。透明度与混合模式由书页里的 --overlayer-highlight-* 控制 */
    highlight(rects: OverlayRect[], options?: { color?: string; padding?: number }): SVGElement
    underline(rects: OverlayRect[], options?: { color?: string; width?: number; padding?: number }): SVGElement
    outline(rects: OverlayRect[], options?: { color?: string; width?: number; padding?: number; radius?: number }): SVGElement
  }
}

/**
 * foliate 随包带的 zip 读取器（@zip.js/zip.js 的打包版）。
 * 精确声明优先于上面的通配声明，所以它按这一份走。
 *
 * 只声明我们真用到的部分 —— 目前是 epubRepair.ts 里「列一遍包内条目」那一次。
 * 它和 foliate 的 makeZipLoader 用的是同一个读取器，行为一致。
 */
/**
 * foliate 的正文匹配器。
 *
 * 它把「遍历文档取出一串串文本」和「在这一串里找词」拆成两件事：`text-walker.js`
 * 负责前者，`searchMatcher` 把两者接起来，返回一个
 * `(doc, query) => Iterable<{ range, excerpt }>` 的生成器函数。
 *
 * 这正是 `view.search()` 内部用的那两个东西（view.js:531-534）—— 我们自己串
 * 全书搜索时直接用它们，不必再经过那条会炸的路径。
 */
declare module 'foliate-js/search.js' {
  /** `excerpt` 是三段式：命中点之前的一段 / 命中的原文 / 之后的一段（两端带省略号） */
  export interface SearchExcerpt {
    pre: string
    match: string
    post: string
  }
  export interface SearchResult {
    /** 命中处的真实 DOM Range —— 交给 `view.getCFI(index, range)` 就得到 CFI */
    range: Range
    excerpt: SearchExcerpt
  }
  export function searchMatcher(
    textWalker: any,
    opts: {
      /** locale 字符串（不是 `Intl.Locale` 对象）。默认 'en' */
      defaultLocale?: string
      matchCase?: boolean
      matchDiacritics?: boolean
      /** 整词匹配。中文别开 —— 中文没有词边界 */
      matchWholeWords?: boolean
    },
  ): (doc: Document, query: string) => Generator<SearchResult>
}

/** 按文本节点遍历文档（跳过 script / style）。foliate 也是这么喂给 searchMatcher 的 */
declare module 'foliate-js/text-walker.js' {
  export function textWalker(
    doc: Document,
    cb: (strs: string[], makeRange: (...args: any[]) => Range) => any,
  ): any
}

declare module 'foliate-js/vendor/zip.js' {
  export interface ZipEntry {
    filename: string
    directory?: boolean
    uncompressedSize?: number
  }
  export class ZipReader {
    constructor(reader: BlobReader)
    getEntries(): Promise<ZipEntry[]>
    close(): Promise<void>
  }
  export class BlobReader {
    constructor(blob: Blob)
  }
  export function configure(options: { useWebWorkers?: boolean }): void
}
