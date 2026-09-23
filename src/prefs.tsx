import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { api } from './api'
import type { MeasureKey } from './readers/bookFrame'

export type ThemeName = 'auto' | 'light' | 'dark' | 'sepia' | 'green'
export type FontKey = 'song' | 'hei' | 'kai' | 'mono'
export type ReaderMode = 'paginated' | 'scrolled'

export interface Prefs {
  theme: ThemeName
  fontSize: number
  lineHeight: number
  marginX: number
  marginY: number
  fontFamily: FontKey
  align: 'justify' | 'left'
  indent: number
  readerMode: ReaderMode
  /** 分页模式下是否双页对开（窗口太窄会自动降级为单页） */
  spread: boolean
  /**
   * 版面宽度上限。full = 满宽（纸张随窗口铺满，也是历史行为），
   * medium / narrow = 按「每行多少字」收窄版心，纸张居中。
   * 具体字号见 bookFrame.MEASURE_CHARS。
   */
  measure: MeasureKey
}

export const DEFAULT_PREFS: Prefs = {
  theme: 'light',
  fontSize: 18,
  lineHeight: 1.8,
  // 额外页内留白：加在外白边上（中缝不动，纸张也始终铺满窗口）。
  // 纸张铺满后外白边有一个下限 = 中缝 72px，所以这个值从 0 起算才有意义
  marginX: 16,
  marginY: 40,
  fontFamily: 'song',
  align: 'justify',
  indent: 2,
  readerMode: 'paginated',
  spread: true,
  // 默认满宽 —— 与加这个档位之前的行为完全一致，不给老用户惊喜
  measure: 'full',
}

export const MEASURE_LABELS: Record<MeasureKey, string> = {
  full: '满宽',
  medium: '适中',
  narrow: '窄',
}

export const FONT_FAMILIES: Record<FontKey, { label: string; css: string }> = {
  song: {
    label: '宋体 · 衬线',
    css: '"Songti SC", SimSun, "Source Han Serif SC", "Noto Serif CJK SC", Georgia, serif',
  },
  hei: {
    label: '黑体 · 无衬线',
    css: '"Microsoft YaHei", "PingFang SC", "Source Han Sans SC", "Noto Sans CJK SC", system-ui, sans-serif',
  },
  kai: {
    label: '楷体',
    css: '"Kaiti SC", KaiTi, STKaiti, "Songti SC", serif',
  },
  mono: {
    label: '等宽',
    css: '"Cascadia Mono", Consolas, "Courier New", monospace',
  },
}

/** 读取已生效的主题变量。阅读区配色以 styles.css 为唯一来源，避免两处定义漂移。 */
export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

export const THEME_LABELS: Record<ThemeName, string> = {
  auto: '跟随系统',
  light: '日间',
  dark: '夜间',
  sepia: '羊皮纸',
  green: '豆沙绿',
}

function systemTheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function useResolvedTheme(theme: ThemeName): Exclude<ThemeName, 'auto'> {
  const [sys, setSys] = useState(systemTheme)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => setSys(mq.matches ? 'dark' : 'light')
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return theme === 'auto' ? sys : theme
}

interface PrefsContextValue {
  prefs: Prefs
  ready: boolean
  update: (patch: Partial<Prefs>) => void
}

const PrefsContext = createContext<PrefsContextValue>({
  prefs: DEFAULT_PREFS,
  ready: false,
  update: () => {},
})

export function PrefsProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    api
      .getSettings()
      .then((stored) => {
        const merged = { ...DEFAULT_PREFS } as Record<string, unknown>
        for (const key of Object.keys(DEFAULT_PREFS)) {
          const raw = stored[key]
          if (raw === undefined) continue
          const fallback = DEFAULT_PREFS[key as keyof Prefs]
          // 设置以字符串落库，回读时必须按默认值的类型还原。
          // 布尔尤其不能原样用：字符串 "false" 是 truthy，会把开关永久钉死在「开」。
          merged[key] =
            typeof fallback === 'number'
              ? Number(raw)
              : typeof fallback === 'boolean'
                ? raw === 'true'
                : raw
        }
        setPrefs(merged as unknown as Prefs)
      })
      .catch(() => {})
      .finally(() => setReady(true))
  }, [])

  const update = useCallback((patch: Partial<Prefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch }
      for (const key of Object.keys(patch)) {
        void api.setSetting(key, String(next[key as keyof Prefs]))
      }
      return next
    })
  }, [])

  const value = useMemo(() => ({ prefs, ready, update }), [prefs, ready, update])
  return <PrefsContext.Provider value={value}>{children}</PrefsContext.Provider>
}

export function usePrefs(): PrefsContextValue {
  return useContext(PrefsContext)
}
