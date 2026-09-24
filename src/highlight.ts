/**
 * 高亮的四档颜色。
 *
 * 刻意用**固定色**而不是主题的强调色：高亮是写在纸上的东西（荧光笔），
 * 它的意义就在于「这是我挑的那一种颜色」。跟着主题走的话，
 * 换一次主题，「我标的蓝那几条」第二天就变绿了。
 *
 * 跟着纸走的是**透明度与混合模式**，不是色相 —— 见 styles.css 里
 * `--overlayer-highlight-*` 那两个变量（浅纸 multiply / 深纸 screen）。
 */
export interface HighlightColor {
  name: string
  value: string
}

export const HIGHLIGHT_COLORS: HighlightColor[] = [
  { name: '黄', value: '#f2c94c' },
  { name: '绿', value: '#6fcf7f' },
  { name: '蓝', value: '#5fa8f5' },
  { name: '粉', value: '#f28fb1' },
]

export const DEFAULT_HIGHLIGHT = HIGHLIGHT_COLORS[0].value

/** 颜色值反查名字，给列表里说「黄色高亮」用 */
export function highlightName(value: string | null): string {
  return HIGHLIGHT_COLORS.find((c) => c.value === value)?.name ?? '自定义'
}

/** 一条批注有没有「真内容」。高亮与想法都没有的记录不该存在（后端也会挡） */
export function hasContent(color: string | null, note: string | null): boolean {
  return !!color || !!note?.trim()
}
