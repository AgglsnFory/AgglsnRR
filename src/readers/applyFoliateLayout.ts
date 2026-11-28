import { FONT_FAMILIES, midStrokePx, readerColors } from '../prefs'
import type { Prefs } from '../prefs'
import type { BookFrame } from './bookFrame'
import {
  HEADING_BLOCK_CLASS,
  HEADING_BOOST_CLASS,
  HEADING_CLASS,
} from './markHeadings'

/**
 * 把主题与排版参数注入 foliate 的书页。
 *
 * foliate 只开了一个口子：renderer.setStyles() 写 CSS + 一组 setAttribute 控版面。
 * 抽成独立模块是因为设计样张（design/probe）也要用同一份 —— 否则「样张好看、
 * 真机不对」这种漂移迟早会发生。
 */
export function applyFoliateLayout(renderer: any, p: Prefs, f: BookFrame): void {
  if (!renderer) return

  // 纸色/字色/强调色走 readerColors() 而不是直接读 CSS 变量：自定义配色时
  // 本函数所在的子组件 effect 比 App 早跑，读 DOM 会拿到上一轮的值。
  const { paper: bg, ink: fg, accent } = readerColors(p)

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

  // 图片宽度上限 = 一列正文的宽度。分页时列宽是 `textW`；滚动模式下列宽由
  // foliate 按 `max-inline-size` 撑满（body 的 max-width 就是 maxInline），
  // 两者口径不同，所以要分别给 —— 给错了只会让插图比正文窄或宽一截。
  const imgCap = p.readerMode === 'scrolled' ? f.maxInline : f.textW

  renderer.setStyles(`${shell(fg, bg, accent, imgCap)}${p.bookStyle ? '' : typography(p)}`)
}

/**
 * 外壳：底色、字色、链接色、图片兜底 —— 这几样**永远**由我们定，
 * 不管用户选了「书的格式」还是「我的格式」。
 *
 * 底色不让步的理由很实际：书自带的 `body { background: white }` 比主题更强势，
 * 让书说了算就等于放弃了日夜主题 —— 深色主题下打开一本白底书会直接把人晃瞎。
 * 图片那两条也留着：它们是防止版面被一张超宽图撑破的兜底，不是排版偏好。
 */
function shell(fg: string, bg: string, accent: string, imgCap: number): string {
  // 兜底：几何还没算出来时（textW 为 0）不能写 0px，那会把插图整个压没。
  const cap = imgCap > 0 ? `${imgCap}px` : '100%'
  return `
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
    body {
      color: ${fg};
      /* 见上面那段注释：这条会被 foliate 的内联 background:none 压住，
         它只在"被 foliate 读到"的那一刻起作用，真正画纸的是 --theme-bg-color */
      background: ${bg};
    }
    /* ---- 插图不许比自己所处的那一列更宽 ----
       分栏排版里，内容一旦越过自己的列**不会被裁掉**，而是直接画进相邻列的
       地盘 —— CSS 多列里「列」不是裁切容器。于是超宽插图的右半截留在下一列的
       位置上，翻页之后就从新页的左缘露出来一条。
       ⚠️ 这条必须 !important，落点比看上去讲究：
       foliate 给图片钉宽度时是**先读一次 computed style 再决定钉什么**
       （paginator.js 的 setImageSize）：它信任作者写的 max-width，只对高度强制。
       而它读的那一刻（章节 load → 我们的样式表已注入 → 才 render → columnize）
       正好在我们之后，所以这里加 !important 会被它**原样采纳**并钉到元素上。
       这是它留给我们的口子，不是硬碰。（它的 setStyles 在 #goTo 的 onLoad 里，
       比 #beforeRender → columnize 早一步，时序见 paginator.js:1040-1046。）
       ⚠️ 宽度用 px 而不是 100%：百分比是相对**包含块**解析的，书上但凡有个
       比列还宽的 div/figure 包着插图，100% 就跟着一起超；px 直接钉死在列宽上，
       包含块再宽也没用。（max-width 只会收窄、不会撑大，所以钉 px 是安全的。） */
    img, svg, video { max-width: ${cap} !important; height: auto; }

    /* ---- 独占一段的插图不能被首行缩进推出去 ----
       缩进是把**整行**右移，而已经占满列宽的插图右移多少就溢出多少。
       只管「图是这一段第一个孩子」那种（常见的 <p><img></p> 与 <p><a><img></a></p>）：
       正文里夹着行内小图标的那种段落不动它，缩进照旧。
       ⚠️ 单独成规则，不要跟别的选择器合并 —— :has() 在旧内核上不认，
       浏览器会把**整条规则**丢掉，合并了就等于把别的声明一起丢掉。 */
    p:has(> img:first-child),
    p:has(> svg:first-child),
    p:has(> video:first-child),
    p:has(> a:first-child > img),
    p:has(> a:first-child > svg) { text-indent: 0 !important; }
    a { color: ${accent}; }
    ::selection { background: color-mix(in srgb, ${accent} 26%, transparent); }
  `
}

/**
 * 用户调的排版。**全部集中在这一个函数里**，因为「原文格式」按钮要能整套关掉它。
 *
 * 关掉的判据很简单：只要有一条漏在外面，那个参数就仍然以 `!important` 压在书上，
 * 「原文格式」就变成半个谎言 —— 用户会看到字号变回去了、行距没变，比不给开关更糟。
 */
function typography(p: Prefs): string {
  return `
    html { font-size: ${p.fontSize}px; }
    body {
      font-size: 1rem;
      line-height: ${p.lineHeight};
      letter-spacing: ${p.letterSpacing}em;
      font-family: ${FONT_FAMILIES[p.fontFamily].css};
      text-align: ${p.align};
      text-indent: 0;
      /* 中文排版三件套：避头尾断行、标点悬挂、西文连字。缺了会有廉价感。
         保留在这里是因为书自己的 CSS 基本不管这些。 */
      line-break: strict;
      hanging-punctuation: allow-end;
      overflow-wrap: break-word;
      word-break: normal;
      hyphens: auto;
      -webkit-hyphens: auto;
    }

    /* ⚠️ 排版参数必须打到**真正承载正文的元素**上，而且要 !important。
       原因是一个很容易被忽略的 CSS 事实：**继承来的值永远输给直接命中**。

       我们原来只写「body { line-height }」，而 EPUB 里几乎每本都有
       「p { line-height: 1.5 }」这类规则 —— 它直接命中 p，我们的值只是从 body
       继承下来，不管谁写在后面、谁更具体，都是它赢。于是**行距滑块看起来
       "调了没反应"**：正文压根没在看我们那条规则（实测复现见 probe 的对抗用例）。
       text-align 同理（EPUB 常写「p { text-align: justify }」）。
       ⚠️ 注意：这里是 JS 模板字符串内部，注释里**不能出现反引号**，
       否则模板串会被提前截断 ——这个坑本轮真踩了一次。

       所以把这几条下沉到正文元素并加 !important。刻意**不**包含
       h1~h6 / pre / code：标题该有自己的行距与居中，代码该保持等宽，
       把用户的正文参数强加给它们反而是破坏。 */
    body p, body div, body li, body dd, body dt, body blockquote,
    body td, body th, body figcaption, body caption, body section, body article {
      line-height: ${p.lineHeight} !important;
      font-family: ${FONT_FAMILIES[p.fontFamily].css} !important;
      letter-spacing: ${p.letterSpacing}em !important;
    }
    body p, body li, body blockquote, body dd, body td, body th, body figcaption {
      text-align: ${p.align} !important;
    }
    ${p.fontWeight > 400 ? boldRules(p) : ''}
    p { text-indent: ${p.indent}em !important; margin: 0 0 0.55em; }
    h1, h2, h3, h4, h5, h6, blockquote, li, td, th, figcaption, caption { text-indent: 0; }

    /* ---- 章标题兜底（见 markHeadings.ts）----
       标题元素由目录文字精确定位后打上标记 class。这里只兜底**字号下限**与
       **粗细**：书原本就够大的标题（如剑来 1.667em）只加粗、不动字号；偏小的
       （如庆余年 1.125em）才放大到 1.5 倍正文。居中、颜色、上下边距等一律
       不动 —— 那是书的排版，不属于「正文参数」，不该被我们接管。
       ⚠️ 用 rem 不用 em：html 的 font-size 就是字号滑块值、body 是 1rem，
       于是 1.5rem = 正文的 1.5 倍；用 em 会在多层 span 嵌套里逐层累乘。
       这段只在「我的格式」下注入 —— 「原文格式」整套 typography 都不进，
       标题也就原样保留。 */
    .${HEADING_CLASS} { font-weight: 700; }
    .${HEADING_BOOST_CLASS} { font-size: 1.5rem; }

    /* ---- 章标题：不首行缩进、靠左、上下留白 ----
       标记打在承载标题的块级元素上（见 markHeadings），因为这几样都是块级属性：
       庆余年的标题是 p > span > span，我们打在内层 span 上的兜底字号/粗细有效，
       但缩进和对齐只认外层那个 p。
       ⚠️ 都要 !important：全局 p { text-indent: Nem !important; margin:... }
       与 body p { text-align: ... !important } 是直接命中这个 p 的，类选择器
       带上 !important 才压得住（特异性 .class > 元素名）。
       留白用 em 跟着正文走 —— 用户调大字号时同比放大。具体值用户可调
       （偏好里的 headingGapTop / headingGapBottom，默认上 4em / 下 2em）。 */
    .${HEADING_BLOCK_CLASS} {
      text-indent: 0 !important;
      text-align: left !important;
      margin-top: ${p.headingGapTop}em !important;
      margin-bottom: ${p.headingGapBottom}em !important;
    }
  `
}

/**
 * 「文字加粗 / 适中」要注入的那一条。
 *
 * 三档里有两档需要「动手」：
 * - **700 加粗** —— 直接给 `font-weight: 700`。宋体/楷体没有粗体字面，由浏览器
 *   合成；黑体有真粗体，走真字面。
 * - **500 适中** —— 中文字族没有 500 字面，`font-weight: 500` 会被匹配规则判回
 *   400，等于没变。所以改成「常规字面 + 一层细描边」把笔画加厚，宽度由
 *   `midStrokePx(字体, 字号)` 给出（按字体分表，理由见 prefs 的 MID_STROKE_RATIO）。
 *   笔画加厚是**画在轮廓外**的，不参与字形度量 —— 字宽和断行都不变。
 *   等宽字体有真的 500 字面，此时 `midStrokePx` 返回 0，就只剩干净的 500。
 *
 * 为什么**只在非默认档时才输出**、而不是永远输出 `font-weight: 400 !important`：
 * 常规档若也写一条，等于顺手把书里本来就加粗的**整段/整个单元格**
 * （诗集的题记、表格里的表头行之类，那种是直接命中段落元素自己的 font-weight）
 * 一起压回常规 —— 用户只是想「不要我强加的粗」，不是想把书自己的强调也抹掉。
 * 不输出就等于回到「书说了算」的原状，这才是 400 档该有的语义。
 *
 * 选择器与上面 line-height / font-family 那一组**完全一致**，理由也一致：
 * 继承来的值永远输给直接命中，而 EPUB 里常有「p { font-weight: 400 }」这类规则。
 * 刻意不含 h1~h6 / pre / code：标题本来就粗，再压一层只会把层级抹平；
 * 代码块该保持等宽细体。
 *
 * ⚠️ 不加粗 `<span>` / `<strong>` / `<b>`：它们本来就该粗，且是**行内强调**，
 * 与「整段正文加粗」不是一回事。加粗开启后它们仍保持自己的粗，视觉上不再区分
 * —— 这是「整段都粗」的必然代价，用户自己选。
 */
function boldRules(p: Prefs): string {
  // 只有「适中」档需要描边；加粗档叠了描边就成了那个已被砍掉的「特粗」
  const strokePx = p.fontWeight === 500 ? midStrokePx(p.fontFamily, p.fontSize) : 0
  // currentColor 跟着 shell() 里的 `color: <字色>` 走，深浅主题不用另写一份
  const stroke = strokePx > 0 ? `\n      -webkit-text-stroke: ${strokePx}px currentColor;` : ''
  return `
    body p, body div, body li, body dd, body dt, body blockquote,
    body td, body th, body figcaption, body caption, body section, body article {
      font-weight: ${p.fontWeight} !important;${stroke}
    }
  `
}
