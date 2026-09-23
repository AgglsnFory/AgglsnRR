import { FONT_FAMILIES, cssVar } from '../prefs'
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

  const bg = cssVar('--reader-bg')
  const fg = cssVar('--reader-fg')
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
    html { font-size: ${p.fontSize}px; }
    body {
      font-size: 1rem;
      line-height: ${p.lineHeight};
      font-family: ${FONT_FAMILIES[p.fontFamily].css};
      text-align: ${p.align};
      text-indent: 0;
      color: ${fg};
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
