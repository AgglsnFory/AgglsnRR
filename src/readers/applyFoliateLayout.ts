import { FONT_FAMILIES, cssVar, readerColors } from '../prefs'
import type { Prefs } from '../prefs'
import type { BookFrame } from './bookFrame'

/**
 * 把主题与排版参数注入 foliate 的书页。
 *
 * foliate 只开了一个口子：renderer.setStyles() 写 CSS + 一组 setAttribute 控版面。
 * 抽成独立模块是因为设计样张（design/probe）也要用同一份 —— 否则「样张好看、
 * 真机不对」这种漂移迟早会发生。
 */
export function applyFoliateLayout(renderer: any, p: Prefs, f: BookFrame): void {
  if (!renderer) return

  // 纸色/字色走 readerColors() 而不是直接读 CSS 变量：自定义配色时
  // 本函数所在的子组件 effect 比 App 早跑，读 DOM 会拿到上一轮的值。
  const { paper: bg, ink: fg } = readerColors(p)
  const accent = cssVar('--accent')

  renderer.setAttribute('flow', p.readerMode === 'scrolled' ? 'scrolled' : 'paginated')
  // margin 只吃「单值」：foliate 内部用 parseFloat 读，传 "40px 64px" 会把第二个值静默丢掉。
  renderer.setAttribute('margin', `${p.marginY}px`)
  // 双页对开全靠这两个属性：max-column-count 定一屏几列，max-inline-size 定单页宽度。
  // 可用宽度不够时 foliate 会自己把列缩窄，不需要我们再算一遍。
  renderer.setAttribute('max-column-count', String(f.cols))
  renderer.setAttribute('max-inline-size', `${f.maxInline}px`)
  renderer.setAttribute('gap', `${f.gapPct}%`)
  // ⚠️ 刻意**不**设 `animated`。
  // 它会让 foliate 用 translateX 把整条正文滑过去 —— 那是幻灯片，不是翻书。
  // 翻页动画改由 ReaderView 的 .flip 层接管：一张纸在 3D 里绕书脊翻过去。
  // 少了这个属性后，`#scrollTo` 走同步分支（containerPosition = offset），
  // 依然正常返回，不会挂住 —— 已核对 paginator.js:930 的两个分支。

  renderer.setStyles(`
    /* ⚠️ 这一行是「纸色」真正的落点，不是可选项。
       foliate 在 iframe load 时把当时的背景抓走存成 docBackground
       （paginator.js:253），紧接着用**内联**样式把 body 背景清成 none
       （paginator.js:254），改由它自己的 #background 层来画那张纸。
       于是有两个后果：
         ① 下面 body 里的 background 其实被那条内联 none 压住了，永远不生效
            —— 它唯一的作用是"被 foliate 在 load 那一刻读到"；
         ② setStyles() 重画那一层时传的还是**旧的** docBackground
            （paginator.js:1146-1149），所以光靠重注样式，书页会一直刷成旧纸色。
       唯一的活口就是 --theme-bg-color：它每次重画都是**现读**的
       （paginator.js:675，命中就把背景色整个换成它）。
       薄薄一行，换来的是「拖动取色器时书页真的跟着变」，
       以及「EPUB 自带背景时也不会把我们的纸色盖掉」。
       ——是不是设了它之后就一定能覆盖整个版心？实测：版心内的纸色
       与 .reader 完全一致（截图众数 73.6% 命中设定值），没有露底。 */
    :root { --theme-bg-color: ${bg}; }
    html { font-size: ${p.fontSize}px; }
    body {
      font-size: 1rem;
      line-height: ${p.lineHeight};
      font-family: ${FONT_FAMILIES[p.fontFamily].css};
      text-align: ${p.align};
      text-indent: 0;
      color: ${fg};
      /* 见上面那段注释：这条会被 foliate 的内联 background:none 压住，
         它只在"被 foliate 读到"的那一刻起作用，真正画纸的是 --theme-bg-color */
      background: ${bg};
      /* 中文排版三件套：避头尾断行、标点悬挂、西文连字。缺了会有廉价感 */
      line-break: strict;
      hanging-punctuation: allow-end;
      overflow-wrap: break-word;
      word-break: normal;
      hyphens: auto;
      -webkit-hyphens: auto;
    }
    p { text-indent: ${p.indent}em; margin: 0 0 0.55em; }
    h1, h2, h3, h4, h5, h6, blockquote, li, td, th, figcaption, caption { text-indent: 0; }
    img, svg, video { max-width: 100%; height: auto; }
    a { color: ${accent}; }
    ::selection { background: color-mix(in srgb, ${accent} 26%, transparent); }
  `)
}
