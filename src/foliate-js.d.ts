declare module 'foliate-js/*' {
  export class View extends HTMLElement {
    book: any
    renderer: any
    open(book: any): Promise<void>
    init(opts?: { lastLocation?: any; showTextStart?: boolean }): Promise<void>
    next(distance?: number): Promise<void>
    prev(distance?: number): Promise<void>
    goTo(target: any): Promise<void>
    goToFraction(fraction: number): Promise<void>
    close(): void
    getCFI(index: number, range: any): string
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
