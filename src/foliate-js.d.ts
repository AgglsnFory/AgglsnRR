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
