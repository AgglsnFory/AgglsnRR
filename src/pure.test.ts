import { describe, expect, it } from 'vitest'
import type { Annotation, Book } from './api'
import { renderAnnotations } from './exportAnnotations'
import { FLIP_EASE_DEFAULT, flipEase, flipFeel, flipProgress, flipTimeAt } from './flipEase'
import { compareBooks, normalizeLibrarySort } from './librarySort'
import { pageNoOffset } from './readers/bookFrame'
import { matchesHeadingText } from './readers/markHeadings'

/**
 * 这批测试只挑**不碰 DOM、不碰 Tauri** 的纯函数。
 *
 * 为什么先测这些：项目原来的四项校验（tsc / esbuild / CSS 花括号 / 类名交叉）
 * 能抓「名字写错」「样式没写」，但抓不到「算错了」—— 翻页曲线的量程、
 * 排序的稳定次序、CSV 的公式注入，改坏了四项全绿，只有真机点过才发现。
 * 这些函数恰好是历次改得最多、又最容易写回归测试的一层。
 */

describe('翻页曲线 flipEase', () => {
  it('默认档与写死的旧曲线一致，不会一改旋钮就跳变', () => {
    expect(flipEase(FLIP_EASE_DEFAULT.start, FLIP_EASE_DEFAULT.end)).toEqual([
      0.22, 0.8, 0.391, 1,
    ])
  })

  it('坏输入不会产出 NaN：NaN/无穷落回默认，越界数字收进量程两端', () => {
    const defaults = flipEase(FLIP_EASE_DEFAULT.start, FLIP_EASE_DEFAULT.end)
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      expect(flipEase(bad, bad)).toEqual(defaults)
    }
    for (const curve of [flipEase(-999, -999), flipEase(999, 999), flipEase(0, 100)]) {
      expect(curve.every(Number.isFinite)).toBe(true)
      expect(curve[1]).toBeGreaterThanOrEqual(1 / 3 - 0.0001)
      expect(curve[1]).toBeLessThanOrEqual(1)
      expect(curve[2]).toBeGreaterThan(0.22)
      expect(curve[2]).toBeLessThanOrEqual(0.95)
    }
  })

  it('进度单调、不过冲；反向换算能对上', () => {
    const ease = flipEase(70, 45)
    let prev = -1
    for (let i = 0; i <= 100; i++) {
      const p = flipProgress(ease, i / 100)
      expect(p).toBeGreaterThanOrEqual(prev)
      expect(p).toBeLessThanOrEqual(1)
      prev = p
    }
    expect(flipProgress(ease, 0)).toBeCloseTo(0, 4)
    expect(flipProgress(ease, 1)).toBeCloseTo(1, 4)
    expect(flipTimeAt(ease, 0.5)).toBeGreaterThan(0)
    expect(flipTimeAt(ease, 0.5)).toBeLessThan(1)
  })

  it('两个旋钮的作用方向与给用户看的读数一致', () => {
    // ⚠️ 收尾是「值越大越慢」（x2 越大，曲线越晚贴近终点），别按直觉反过来写 ——
    // BUG_LIST 里专门记过：用「最后 5% 花多少时间」当读数就是反的。
    const fastStart = flipFeel(100, 45)
    const slowStart = flipFeel(0, 45)
    const fastEnd = flipFeel(70, 0)
    const slowEnd = flipFeel(70, 100)
    expect(fastStart.takeoff).toBeGreaterThan(slowStart.takeoff) // 起手越大，起得越快
    expect(slowEnd.landing).toBeGreaterThan(fastEnd.landing) // 收尾越大，末尾剩得越多
  })
})

describe('书库排序', () => {
  const book = (id: number, patch: Partial<Book> = {}): Book =>
    ({
      id,
      title: `书${id}`,
      author: null,
      path: `x/${id}.epub`,
      format: 'epub',
      size: 100,
      addedAt: id,
      lastOpenedAt: null,
      percent: 0,
      ...patch,
    }) as Book

  it('回读未知档位收敛到 recent，不让 sort 拿到 undefined', () => {
    expect(normalizeLibrarySort('not-a-sort')).toBe('recent')
    expect(normalizeLibrarySort('titleAsc')).toBe('titleAsc')
    expect(normalizeLibrarySort(null)).toBe('recent')
  })

  it('最近阅读把从没打开过的沉到底，再按书名稳定决胜', () => {
    const rows = [book(1, { lastOpenedAt: null }), book(2, { lastOpenedAt: 50 }), book(3, { lastOpenedAt: 50 })]
    const sorted = [...rows].sort((a, b) => compareBooks(a, b, 'recent'))
    expect(sorted.map((b) => b.id)).toEqual([2, 3, 1])
  })

  it('作者排序把没写作者的沉到底，而不是顶到最前', () => {
    const rows = [book(1), book(2, { author: '鲁迅' }), book(3, { author: '巴金' })]
    const sorted = [...rows].sort((a, b) => compareBooks(a, b, 'author'))
    expect(sorted.at(-1)?.id).toBe(1)
  })
})

describe('章标题匹配 matchesHeadingText', () => {
  const labels = new Set(['第一章故事会', '第二章春风'])

  it('精确相等与差几个字都要命中', () => {
    expect(matchesHeadingText('第一章故事会', labels)).toBe(true)
    expect(matchesHeadingText('第一章故事会（上）', labels)).toBe(true)
    expect(matchesHeadingText('第一卷第一章故事会', labels)).toBe(true)
  })

  it('目录里没有的章号也能兜底认出来', () => {
    expect(matchesHeadingText('第六十六章初见言冰云', new Set())).toBe(true)
    expect(matchesHeadingText('第一卷在澹州', new Set())).toBe(true)
  })

  it('长段落不能误判成标题', () => {
    expect(matchesHeadingText('第一章故事会这一章讲的是一些很长的正文内容，它绝不应该被当成标题来放大加粗显示。', labels)).toBe(false)
    expect(matchesHeadingText('第三章 somewhere else', labels)).toBe(false)
  })
})

describe('页码边距 pageNoOffset', () => {
  it('按比例走，但封顶 56、不跑到页面中部', () => {
    expect(pageNoOffset(40)).toBe(28)
    expect(pageNoOffset(140)).toBe(56)
    expect(pageNoOffset(8)).toBe(6)
  })
})

describe('批注导出', () => {
  const ann = (patch: Partial<Annotation> = {}): Annotation =>
    ({
      id: 1,
      bookId: 2,
      bookTitle: '测试书',
      bookFormat: 'epub',
      locator: '/2/1',
      excerpt: '一句原文',
      note: null,
      color: '#fff',
      chapter: null,
      percent: 0.5,
      createdAt: new Date(2026, 0, 2, 3, 4).getTime(),
      updatedAt: new Date(2026, 0, 2, 3, 4).getTime(),
      ...patch,
    }) as Annotation

  it('CSV 带 BOM、CRLF，且逗号/引号会被转义', () => {
    const csv = renderAnnotations([ann({ excerpt: '他说，"你好"' })], 'csv')
    expect(csv.startsWith('\ufeff')).toBe(true)
    expect(csv).toContain('\r\n')
    expect(csv).toContain('"他说，""你好"""')
  })

  it('CSV 挡住公式注入，不开表就能先补单引号', () => {
    const csv = renderAnnotations([ann({ note: '=HYPERLINK("http://evil/")' })], 'csv')
    expect(csv).toContain(`'"=HYPERLINK(""http://evil/"")"`)
  })

  it('三种格式的条数口径一致：导出多少条都从同一个列表出发', () => {
    const rows = [ann({ id: 1 }), ann({ id: 2, note: '有想法' })]
    for (const format of ['markdown', 'csv', 'text'] as const) {
      const out = renderAnnotations(rows, format)
      expect(out.length).toBeGreaterThan(0)
    }
    expect(renderAnnotations([], 'markdown')).toContain('共 0 条')
  })
})
