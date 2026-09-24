//! 全文检索的**中文分词**与查询构造。
//!
//! 为什么自己切词、不用 FTS5 自带的分词器：
//!
//! unicode61 按「字母/数字/其它」切词，汉字属于字母，于是**连续汉字会被当成
//! 一个 token**。「夜色渐深，她合上书」入库后是 `夜色渐深` `她合上书` 这样的
//! 大块 —— 搜「渐深」或「合上」全都搜不到，因为索引里根本没有这两个词。
//! 而这恰恰是中文最常见的检索方式（两字词、词内子串）。
//!
//! 所以入库前先把正文切成**汉字逐字 + 拉丁词整体**：
//!   「夜色渐深 hello world」→ `夜 色 渐 深 hello world`
//! 查询侧同样切一遍：
//!   「渐深」→ `渐 深` → FTS5 里写成 phrase `"渐 深"`
//! phrase 要求相邻，于是「渐深」只匹配原文里连续出现的那两字，
//! 语义上与「子串匹配」等价 —— 这正是我们要的。
//!
//! 代价是索引里插了空格、体积约翻倍（索引是纯副产品，可随时重建，
//! 这个swap是可以接受的）。
//!
//! 拉丁词额外加 `*` 前缀通配（`read*` 能命中 `reading`）：
//! 汉字**不加** —— 单字前缀匹配等于把整库扫一遍，而中文单字查询本来就该更严格
//! （「人」几乎每本书都有，通配没有意义）。

/// 汉字、假名、韩文音节 —— 这些文字**没有词间空格**，必须逐字切。
///
/// 覆盖 BMP 里的常用区与扩展 A/B，够中文书用；更冷僻的扩展 C 以上
/// 少见且多为异体字，落到「其它」分支被当分隔符丢掉，可接受。
///
/// `pub(crate)`：词库那边判断「这段文字是不是音标」也要用它
/// （音标里不会有汉字，有汉字的方括号是【计】这类专业标记）。
pub(crate) fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x3040..=0x30FF        // 日文假名
        | 0x3400..=0x4DBF      // 汉字扩展 A
        | 0x4E00..=0x9FFF      // 汉字基本区
        | 0xAC00..=0xD7AF      // 韩文音节
        | 0xF900..=0xFAFF      // 汉字兼容区
        | 0x20000..=0x2FA1F // 汉字扩展 B 及以后
    )
}

fn push_token(out: &mut String, tok: &str, first: &mut bool) {
    if !*first {
        out.push(' ');
    }
    out.push_str(tok);
    *first = false;
}

/// 正文 → 索引文本。汉字逐字、拉丁词整体（转小写）、其余字符当分隔符丢掉。
pub fn tokenize(text: &str) -> String {
    // 汉字逐字要额外插空格，长度按 2 倍预留比较接近实际
    let mut out = String::with_capacity(text.len() * 2);
    let mut first = true;
    let mut word = String::new();

    for c in text.chars() {
        if is_cjk(c) {
            if !word.is_empty() {
                push_token(&mut out, &word, &mut first);
                word.clear();
            }
            let mut buf = [0u8; 4];
            push_token(&mut out, c.encode_utf8(&mut buf), &mut first);
        } else if c.is_alphanumeric() {
            word.extend(c.to_lowercase());
        } else if !word.is_empty() {
            push_token(&mut out, &word, &mut first);
            word.clear();
        }
    }
    if !word.is_empty() {
        push_token(&mut out, &word, &mut first);
    }
    out
}

/// 用户输入 → FTS5 的 MATCH 表达式。全是空白时返回 None（调用方直接返回空结果）。
pub fn to_match(query: &str) -> Option<String> {
    let seg = tokenize(query);
    let toks: Vec<&str> = seg.split(' ').filter(|t| !t.is_empty()).collect();

    let wild = |t: &str| {
        if t.is_ascii() {
            format!("{t}*")
        } else {
            t.to_string()
        }
    };

    match toks.len() {
        // 一个 token：直接查（配了通配就是前缀匹配）
        1 => Some(wild(toks[0])),
        // 多个：拼成 phrase，要求在原书里彼此相邻，等价于子串匹配
        0 => None,
        _ => Some(format!(
            "\"{}\"",
            toks.iter().map(|t| wild(t)).collect::<Vec<_>>().join(" ")
        )),
    }
}

/// 把 snippet() 吐出来的索引文本还原成人读的样子。
///
/// 索引里为了分词插了空格，还原时**只删汉字之间的那些空格**：
///   `他 说 hello world` → `他说 hello world`
/// 拉丁词之间的空格是原文本来就有的，碰不得。
///
/// 高亮标记（`\u{1}` / `\u{2}`，见 db::search_books）原样保留 ——
/// 由前端按标记切段渲染成 <mark>，不走 innerHTML，片段里的 `<` 就伤不到页面。
pub fn untokenize(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    let mut prev: Option<char> = None;
    for c in seg.chars() {
        if c == ' ' {
            // 先攒着，等看到下一个字符再决定这个空格留不留
            prev = Some(' ');
            continue;
        }
        if let Some(p) = prev {
            if p == ' ' && !(prev_is_cjk(&out) && is_cjk(c)) {
                out.push(' ');
            }
        }
        out.push(c);
        prev = None;
    }
    out
}

/// out 里最后一个非标记字符是不是汉字（标记字符不算，否则 `渐\u{2}深` 会被误判成不相邻）
fn prev_is_cjk(out: &str) -> bool {
    out.chars()
        .rev()
        .find(|c| *c != '\u{1}' && *c != '\u{2}')
        .map(is_cjk)
        .unwrap_or(false)
}

/// 字数：排除掉空白（空格/换行/制表）后的字符数。
///
/// 用「字符数」而不是「词数」：中文没有词边界，而用户心里的「多少字」
/// 就是数出来的字。索引里插的空格是派生物，不能算进去。
pub fn char_count(text: &str) -> i64 {
    text.chars().filter(|c| !c.is_whitespace()).count() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenize_splits_han_per_char() {
        assert_eq!(tokenize("夜色渐深"), "夜 色 渐 深");
    }

    #[test]
    fn tokenize_keeps_latin_words_whole_and_lowercases() {
        assert_eq!(tokenize("Hello World"), "hello world");
    }

    #[test]
    fn tokenize_drops_punctuation() {
        assert_eq!(tokenize("夜色渐深，她合上书。"), "夜 色 渐 深 她 合 上 书");
    }

    #[test]
    fn tokenize_mixes_scripts() {
        assert_eq!(tokenize("读 read 书"), "读 read 书");
    }

    #[test]
    fn match_single_han_is_bare() {
        assert_eq!(to_match("书").as_deref(), Some("书"));
    }

    #[test]
    fn match_multi_han_becomes_phrase() {
        assert_eq!(to_match("渐深").as_deref(), Some("\"渐 深\""));
    }

    #[test]
    fn match_latin_gets_prefix_wildcard() {
        assert_eq!(to_match("read").as_deref(), Some("read*"));
    }

    #[test]
    fn match_blank_is_none() {
        assert_eq!(to_match("   ，。 "), None);
    }

    #[test]
    fn untokenize_joins_han_only() {
        assert_eq!(untokenize("他 说 hello world"), "他说 hello world");
        assert_eq!(untokenize("夜 色 渐 深"), "夜色渐深");
    }

    #[test]
    fn untokenize_keeps_marks_adjacent() {
        // snippet 的高亮标记会把两个字隔开，仍要认得出「相邻」
        assert_eq!(untokenize("渐\u{1}深\u{2}"), "渐\u{1}深\u{2}");
    }

    #[test]
    fn char_count_ignores_whitespace() {
        assert_eq!(char_count("夜色 渐深\n\n她合上书"), 8);
    }
}
