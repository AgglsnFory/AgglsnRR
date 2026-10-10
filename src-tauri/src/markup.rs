//! HTML / Markdown → 纯文本。
//!
//! 为什么放在 Rust 而不是前端：这三个引擎（文本 / foliate / pdf）里只有文本引擎
//! 需要它，但**全文检索（Phase 2 后半）也要**。放后端就只有一份实现，
//! 不会出现「阅读时看到的正文」与「搜出来的正文」不一致。
//!
//! 目标不是完整的 DOM 语义，而是「把能读的正文挑出来」：
//! 段落边界保住、标记符号去掉、实体还原。

/// 会强制断行的块级标签。`br`/`hr` 只断一行，其余断两行（成段）。
const BLOCK: &[&str] = &[
    "p", "div", "section", "article", "header", "footer", "aside", "main", "nav", "figure",
    "figcaption", "blockquote", "table", "tr", "ul", "ol", "dl", "dt", "dd", "pre", "h1", "h2",
    "h3", "h4", "h5", "h6", "li",
];

/// 整块丢弃的标签 —— 它们的内容不是正文。
const DROPPED: &[&str] = &["script", "style", "head", "title", "noscript", "svg", "iframe", "template"];

/// 大小写不敏感地找子串。只用于找 `</script>` 这类短针，长度可控。
fn find_ci(hay: &str, needle: &str) -> Option<usize> {
    let h = hay.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    (0..=h.len() - n.len()).find(|&i| h[i..i + n.len()].eq_ignore_ascii_case(n))
}

/// HTML 实体还原。覆盖命名实体、十进制与十六进制数字实体。
pub fn unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let tail = &rest[amp..];
        // 实体最长 32 字符（&#x1F600; 这类），超出就不是实体。
        // **必须按字符边界切**：直接 `&tail[..34]` 在中文正文上会 panic
        // （`&` 后跟≥34 字节且第 34 字节落进多字节字符中间，如「AT&T 是一家中…」），
        // 而这条路径 HTML/MD/TXT 阅读、扫书库提 EPUB 书名、建全文索引都会走到。
        let want = tail.len().min(34);
        let cut = tail
            .char_indices()
            .take_while(|(i, _)| *i < want)
            .last()
            .map(|(i, ch)| i + ch.len_utf8())
            .unwrap_or(0);
        let window = &tail[..cut];
        let Some(semi) = window.find(';') else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let body = &window[1..semi];
        let decoded = if let Some(num) = body.strip_prefix("#x").or_else(|| body.strip_prefix("#X")) {
            u32::from_str_radix(num, 16).ok().and_then(char::from_u32)
        } else if let Some(num) = body.strip_prefix('#') {
            num.parse::<u32>().ok().and_then(char::from_u32)
        } else {
            NAMED
                .iter()
                .find(|(name, _)| *name == body)
                .and_then(|(_, ch)| ch.parse().ok())
        };
        match decoded {
            Some(ch) => {
                out.push(ch);
                rest = &tail[semi + 1..];
            }
            None => {
                // 认不出来就原样保留，别把用户的「&」吃掉
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// 常见命名实体。刻意不求全 —— 剩下的走数字实体，
/// 而这张表里的都是排版类字符（中文书里频率最高的那几个）。
const NAMED: &[(&str, &str)] = &[
    ("amp", "&"),
    ("lt", "<"),
    ("gt", ">"),
    ("quot", "\""),
    ("apos", "'"),
    ("nbsp", "\u{00A0}"),
    ("ensp", "\u{2002}"),
    ("emsp", "\u{2003}"),
    ("thinsp", "\u{2009}"),
    ("shy", "\u{00AD}"),
    ("ldquo", "\u{201C}"),
    ("rdquo", "\u{201D}"),
    ("lsquo", "\u{2018}"),
    ("rsquo", "\u{2019}"),
    ("laquo", "\u{00AB}"),
    ("raquo", "\u{00BB}"),
    ("mdash", "\u{2014}"),
    ("ndash", "\u{2013}"),
    ("hellip", "\u{2026}"),
    ("middot", "\u{00B7}"),
    ("bull", "\u{2022}"),
    ("times", "\u{00D7}"),
    ("divide", "\u{00F7}"),
    ("plusmn", "\u{00B1}"),
    ("deg", "\u{00B0}"),
    ("copy", "\u{00A9}"),
    ("reg", "\u{00AE}"),
    ("trade", "\u{2122}"),
    ("sect", "\u{00A7}"),
    ("para", "\u{00B6}"),
    ("dagger", "\u{2020}"),
    ("permil", "\u{2030}"),
    ("prime", "\u{2032}"),
    ("larr", "\u{2190}"),
    ("rarr", "\u{2192}"),
    ("harr", "\u{2194}"),
    ("ne", "\u{2260}"),
    ("le", "\u{2264}"),
    ("ge", "\u{2265}"),
];

/// 收尾：去掉行尾空白、折叠 3 个以上连续换行、去掉首尾空行。
fn normalize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut blanks = 0usize;
    for line in s.lines() {
        let line = line.trim_end();
        if line.trim().is_empty() {
            blanks += 1;
            if blanks > 1 {
                continue; // 最多留一个空行
            }
            if out.is_empty() {
                continue; // 开头的空行不要
            }
            out.push('\n');
        } else {
            blanks = 0;
            out.push_str(line);
            out.push('\n');
        }
    }
    while out.ends_with('\n') {
        out.pop();
    }
    out
}

/// HTML → 纯文本。
pub fn html_to_text(src: &str) -> String {
    let mut out = String::with_capacity(src.len() / 2);
    let mut i = 0usize;

    while i < src.len() {
        let Some(rel) = src[i..].find('<') else {
            out.push_str(&src[i..]);
            break;
        };
        let lt = i + rel;
        out.push_str(&src[i..lt]);

        // 注释整块跳过
        if src[lt..].starts_with("<!--") {
            match src[lt + 4..].find("-->") {
                Some(e) => {
                    i = lt + 4 + e + 3;
                    continue;
                }
                None => break,
            }
        }

        let Some(gt_rel) = src[lt..].find('>') else {
            break; // 未闭合的尖括号之后全丢，好过把标签当正文
        };
        let gt = lt + gt_rel;
        let tag = &src[lt + 1..gt];
        let closing = tag.starts_with('/');
        let name = tag
            .trim_start_matches('/')
            .split(|c: char| c.is_whitespace() || c == '/' || c == '>')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();

        // script / style / head 之类连内容一起丢
        if !closing && DROPPED.contains(&name.as_str()) {
            let close = format!("</{name}");
            match find_ci(&src[gt + 1..], &close) {
                Some(e) => {
                    let after = gt + 1 + e + close.len();
                    i = src[after..].find('>').map(|g| after + g + 1).unwrap_or(src.len());
                }
                None => break,
            }
            continue;
        }

        if name == "br" || name == "hr" {
            out.push('\n');
        } else if name == "td" || name == "th" {
            // 表格单元格之间用制表符，列才不会粘成一坨
            out.push('\t');
        } else if BLOCK.contains(&name.as_str()) {
            out.push_str("\n\n");
        }

        i = gt + 1;
    }

    normalize(&unescape(&out))
}

/// 去掉一段行内 Markdown 标记。
fn strip_inline(line: &str) -> String {
    let mut s = line.to_string();

    // 图片整个丢掉（alt 对阅读没意义，url 更没意义）
    while let Some(start) = s.find("![") {
        let Some(rel_end) = s[start..].find("](") else { break };
        let close = start + rel_end + 2;
        match s[close..].find(')') {
            Some(e) => s.replace_range(start..close + e + 1, ""),
            None => break,
        }
    }

    // 链接 [文字](网址) → 文字
    let mut guard = 0;
    while let Some(start) = s.find('[') {
        guard += 1;
        if guard > 512 {
            break;
        }
        let Some(rel_mid) = s[start..].find("](") else { break };
        let mid = start + rel_mid;
        let Some(rel_end) = s[mid..].find(')') else { break };
        let end = mid + rel_end;
        let text = s[start + 1..mid].to_string();
        s.replace_range(start..=end, &text);
    }

    // 行内代码先处理，免得里面的星号被当强调
    let mut guard = 0;
    while let Some(start) = s.find('`') {
        guard += 1;
        if guard > 512 {
            break;
        }
        let Some(rel_end) = s[start + 1..].find('`') else { break };
        let end = start + 1 + rel_end;
        let text = s[start + 1..end].to_string();
        s.replace_range(start..=end, &text);
    }

    for mark in ["**", "__", "~~", "*", "_"] {
        if s.contains(mark) {
            s = s.replace(mark, "");
        }
    }
    // 剩余的行内 HTML 标签
    while let Some(start) = s.find('<') {
        match s[start..].find('>') {
            Some(e) => s.replace_range(start..=start + e, ""),
            None => break,
        }
    }
    s.trim_end().to_string()
}

/// Markdown → 纯文本。代码块原样保留（只去掉围栏）。
pub fn md_to_text(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut in_fence: Option<String> = None;

    for raw in src.lines() {
        let trimmed = raw.trim_start();

        // 围栏代码块：进出都只看 ``` 或 ~~~
        let fence = if trimmed.starts_with("```") {
            Some("```")
        } else if trimmed.starts_with("~~~") {
            Some("~~~")
        } else {
            None
        };
        if let Some(f) = fence {
            match &in_fence {
                Some(open) if open == f => {
                    in_fence = None;
                    out.push('\n'); // 代码块后面补个空行，别跟正文黏住
                }
                None => in_fence = Some(f.to_string()),
                _ => {}
            }
            continue;
        }
        if in_fence.is_some() {
            out.push_str(raw);
            out.push('\n');
            continue;
        }

        let mut line = trimmed.to_string();

        // 分隔线、表格对齐行：丢掉
        let bar = line.trim();
        if bar.len() >= 3 && bar.chars().all(|c| matches!(c, '-' | '*' | '_' | ' ')) {
            out.push('\n');
            continue;
        }
        // 表格分隔行 |---|---|
        if bar.contains('|')
            && bar.chars().all(|c| matches!(c, '|' | '-' | ':' | ' '))
            && bar.contains('-')
        {
            continue;
        }

        // 标题标记
        let hashes = line.chars().take_while(|c| *c == '#').count();
        if (1..=6).contains(&hashes) && line[hashes..].starts_with(' ') {
            line = line[hashes..].trim_start().to_string();
        }

        // 引用标记（可嵌套）
        while let Some(rest) = line.strip_prefix('>') {
            line = rest.trim_start().to_string();
        }

        // 列表标记 → 圆点；有序列表保留编号
        if line.starts_with("- ") || line.starts_with("* ") || line.starts_with("+ ") {
            line = format!("\u{00B7} {}", line[2..].trim_start());
        } else if let Some(pos) = line.find(". ") {
            if pos > 0 && pos <= 3 && line[..pos].chars().all(|c| c.is_ascii_digit()) {
                line = format!("\u{00B7} {}", line[pos + 2..].trim_start());
            }
        }

        out.push_str(&strip_inline(&line));
        out.push('\n');
    }

    normalize(&unescape(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 回归：`unescape` 取实体窗口时按**字节**切，中文正文上必 panic。
    ///
    /// 起因是 `let window = &tail[..tail.len().min(34)]` —— 34 不保证落在
    /// UTF-8 字符边界上。`&` 后只要跟够长的中文，第 34 字节就会落进
    /// 多字节字符中间，`&str` 切片直接 panic：
    /// `end byte index 34 is not a char boundary; it is inside '中' (bytes 33..36)`。
    ///
    /// 这条路径**不需要畸形输入**：HTML/MD/TXT 正文里有 `&`、
    /// EPUB 的 `dc:title` / `dc:author` 里有 `&`，
    /// 于是「打开书」和「扫书库 / 建全文索引」都会撞上。
    #[test]
    fn unescape_amp_before_long_cjk_never_panics() {
        for n in 1..=20 {
            let body = "中".repeat(n);
            let input = format!("AT&T{body}");
            // 关键：只要不 panic 就算过；输出内容另有下面的用例盯着
            let _ = unescape(&input);

            // 顺带盯住「& 后不接分号」这条分支：原样保留，不能把 & 吃掉
            assert_eq!(unescape(&input), input, "n={n}");
        }
    }

    /// 窗口边界上下两侧：让 34 字节正好切在汉字中间，以及整串都是多字节。
    #[test]
    fn unescape_window_edge_is_char_boundary() {
        // '&' + 11 个 ASCII + 中文：第 34 字节正好落在第一个 '中' 里
        let input = "&abcdefghijk中中中中中";
        let _ = unescape(input);

        // '&' 紧跟长中文，一样不能炸
        let input2 = format!("&{}", "中".repeat(50));
        assert_eq!(unescape(&input2), input2);

        // 极短串
        assert_eq!(unescape("&;"), "&;");
        assert_eq!(unescape(""), "");
        assert_eq!(unescape("纯中文没有&号"), "纯中文没有&号");
    }

    /// 正常实体仍要正确还原（别把修复做过头）。
    #[test]
    fn unescape_decodes_normal_entities() {
        assert_eq!(unescape("&amp;"), "&");
        assert_eq!(unescape("&lt;p&gt;"), "<p>");
        assert_eq!(unescape("&#x1F600;"), "\u{1F600}");
        assert_eq!(unescape("&#65;"), "A");
        assert_eq!(unescape("中文&amp;English"), "中文&English");
        assert_eq!(unescape("&thinsp;"), "\u{2009}");
    }

    #[test]
    fn html_to_text_strips_script_and_keeps_cjk() {
        let html = "<p>第一段&amp;第二段</p><script>alert('x')</script><p>中中中中中</p>";
        let out = html_to_text(html);
        assert!(!out.contains("alert"), "script 内容不该进正文");
        assert!(out.contains('&'), "& 应被还原成 &");
        assert!(out.contains("中中中中中"));
    }
}
