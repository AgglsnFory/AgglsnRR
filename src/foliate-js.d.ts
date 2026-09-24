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
  }
  export const makeBook: (file: any) => Promise<any>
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
