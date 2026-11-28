import type { Book } from './api'

/**
 * 书库首页的排序方式。
 *
 * **为什么在前端排、不改后端 SQL**：`list_books` 的 ORDER BY 是
 * 「最近打开优先，其次书名」，而「最近在读」页正靠这个次序（它自己也按
 * `last_opened_at` 排）。把排序键做成后端参数，等于让「书库页选的排序」
 * 和「最近在读页的固定语义」共用一条 SQL，改一处就会波及另一处。
 * 几百本书在 `useMemo` 里跑一遍 localeCompare 是可以忽略的开销。
 *
 * **为什么方向写死在档位里**（书名 A→Z / Z→A 各占一档），不另设升降序开关：
 * 时间、进度、大小这三档反着看几乎没有意义，为了统一再多一个箭头按钮，
 * 只会让顶栏更挤，而一个下拉已经能说清所有意图。
 *
 * 值用字符串而不是数字：它要落进 prefs 的 settings 表（值是 TEXT），
 * 数字会经历一次 String/Number 往返，字符串省掉这层转换。
 */
export type LibrarySort =
  | 'recent'
  | 'added'
  | 'titleAsc'
  | 'titleDesc'
  | 'author'
  | 'progress'
  | 'size'

export const LIBRARY_SORTS: { value: LibrarySort; label: string }[] = [
  { value: 'recent', label: '最近打开' },
  { value: 'added', label: '最近添加' },
  { value: 'titleAsc', label: '书名 A→Z' },
  { value: 'titleDesc', label: '书名 Z→A' },
  { value: 'author', label: '作者 A→Z' },
  { value: 'progress', label: '阅读进度' },
  { value: 'size', label: '文件大小' },
]

/**
 * 中文按**拼音**排。
 *
 * `zh-Hans-CN` 在 Chromium（ICU）里的排序规则就是拼音序，不需要额外引拼音库。
 * `numeric: true` 是给「第2卷 / 第10卷」这类书名用的 —— 没有它就是纯字符比较，
 * `10` 会排在 `2` 前面（后端 order_chapters 那边做过同样的处理，口径一致）。
 * `sensitivity: 'base'` 让全角字母、大小写不参与比较（书名里混排很常见）。
 */
const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' })

/**
 * 书库排序比较器。**同值必须有确定的先后**，否则 React 重渲染时顺序会跳。
 *
 * 每一档都以书名兜底（书名也相同再按 id），所以「同一时间添加的一批书」
 * 在两次渲染之间的次序是稳定的，不会来回抖。
 */
export function compareBooks(a: Book, b: Book, key: LibrarySort): number {
  const byTitle = () => collator.compare(a.title, b.title)

  switch (key) {
    case 'recent':
      return (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0) || byTitle()
    case 'added':
      return b.addedAt - a.addedAt || byTitle()
    case 'titleAsc':
      return byTitle() || a.id - b.id
    case 'titleDesc':
      return collator.compare(b.title, a.title) || b.id - a.id
    case 'author': {
      const x = a.author?.trim() ?? ''
      const y = b.author?.trim() ?? ''
      // 没写作者的沉到最后。不能拿空串直接去比：空串比任何字都小，
      // 那批书会全部挤在最上面，看起来像「作者排序坏了」。
      if (!x !== !y) return x ? -1 : 1
      return collator.compare(x, y) || byTitle()
    }
    case 'progress':
      return b.percent - a.percent || byTitle()
    case 'size':
      return b.size - a.size || byTitle()
  }
}

/**
 * 把回读的值收敛到已知档位。
 *
 * 必要性同 `normWeight`：手改过数据库、或将来删档位后，库里会留着一个
 * 谁都不认识的字符串 —— 直接塞给 `<select value>` 会让它显示空白，
 * 而且排序落进 switch 的 `default`（这里没有 default，会返回 undefined），
 * `Array.prototype.sort` 拿到 undefined 会当成 0，书架次序就成了随机的。
 */
export function normalizeLibrarySort(raw: unknown): LibrarySort {
  return LIBRARY_SORTS.some((s) => s.value === raw) ? (raw as LibrarySort) : 'recent'
}
