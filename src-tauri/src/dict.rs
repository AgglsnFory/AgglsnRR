//! 离线词典：导入 StarDict 转出的 TSV，查词只读本地。
//!
//! 为什么单独一个库（`dict.db`）而不是塞进 `library.db`：
//! 词典是**可替换的参考资料**（几十万条、几十 MB），书库是用户自己的数据。
//! 分开之后，清索引、重建书库都不会碰到词典；用户想换一部词典，
//! 删掉 dict.db 重导即可，也不会让书库文件膨胀到几十 MB。
//!
//! 为什么不用「读 TSV 进内存 HashMap」：朗道英汉一部就 43 万条，
//! 两部加起来上百万条，装进 HashMap 要上百 MB 内存 —— 而阅读器可能整天挂着。
//! 落成 SQLite 表 + word 索引之后，内存几乎不涨，查询是毫秒级。
//!
//! TSV 由 `tools/stardict2tsv.py` 从 StarDict 词典转换而来（那个脚本只用
//! Python 标准库，用户可以拿任何 StarDict 词典自己转）。

use std::io::{BufRead, BufReader};
use std::path::Path;

use rusqlite::{params, Connection};
use serde::Serialize;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS dict (
  word TEXT NOT NULL,
  raw  TEXT NOT NULL,
  body TEXT NOT NULL,
  book TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dict_word ON dict(word);
CREATE INDEX IF NOT EXISTS idx_dict_book ON dict(book);
"#;

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    // 多开时词典库同样是共享的：另一个窗口可能正在导入词典（写大事务），
    // 这边正好点开一个词。撞上写锁就等一等，别当场报 database is locked
    conn.execute_batch("PRAGMA busy_timeout=5000;")?;
    conn.execute_batch(SCHEMA)?;
    Ok(conn)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictBook {
    pub name: String,
    pub entries: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictStatus {
    pub books: Vec<DictBook>,
    pub entries: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictReport {
    pub book: String,
    pub entries: i64,
    /// 同一部词典重复导入时，被替换掉的旧条目数
    pub replaced: i64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LookupEntry {
    /// 这部词典自己的名字（卡片上按词典分块显示）
    pub book: String,
    /// 词典里真正命中的词条。查 running 命中 run 时，这里就是 `run`
    pub entry: String,
    /// 音标/拼音。朗道写作 `*['ʃædәu]`，现代汉语词典是 `xuéxí`
    pub phonetic: Option<String>,
    pub body: String,
    /// true = 这次命中的是「原词的变体或前缀」（查 running 命中 run 这类）
    pub approximated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lookup {
    /// 用户划出来的原词
    pub word: String,
    /// 每部词典各一条。**全部列出**，不是只挑一条：
    /// 装了多部词典时（英汉 + 汉英 + 现代汉语词典），只给一条就等于
    /// 让 SQLite 的返回顺序替用户决定看哪部词典 —— 那是随机数。
    pub entries: Vec<LookupEntry>,
}

pub fn status(conn: &Connection) -> rusqlite::Result<DictStatus> {
    let mut stmt = conn.prepare(
        "SELECT book, COUNT(*) FROM dict GROUP BY book ORDER BY book COLLATE NOCASE",
    )?;
    let books: Vec<DictBook> = stmt
        .query_map([], |r| {
            Ok(DictBook {
                name: r.get(0)?,
                entries: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let entries = books.iter().map(|b| b.entries).sum();
    Ok(DictStatus { books, entries })
}

/// 拆出释义开头的音标。返回 (音标, 去掉音标后的正文)。
///
/// 朗道把音标写成 `*[buk]`，`*` 是它的标记符。只在**开头**找，不从中间抓：
/// 正文里 `【计】` 这类专业标记在原文里也带方括号（朗道写作 `*[计]`），
/// 认错了会把专业标记当音标显示。判据是「方括号里不能有汉字」——
/// 音标用的是拉丁/国际音标字符。
fn split_phonetic(body: &str) -> (Option<String>, String) {
    let original = || {
        // 不是音标就打回原样：宁可正文里多一行 `*[计]`，也不能把释义截断
        (None, body.to_string())
    };
    let Some(rest) = body.strip_prefix('*') else {
        return original();
    };
    let Some(inner) = rest.strip_prefix('[') else {
        return original();
    };
    let Some(end) = inner.find(']') else {
        return original();
    };
    let value = inner[..end].trim();
    if value.is_empty() || value.chars().any(crate::search::is_cjk) {
        return original();
    }
    // 摘掉音标这一段，正文从 `]` 之后开始 —— 音标已经单独给前端了，
    // 再留在正文开头就是重复显示
    (Some(value.to_string()), inner[end + 1..].trim_start().to_string())
}

/// 只给测试用的一层薄包装（生产代码要的是 (音标, 正文) 两样，
/// 单要音标的地方还没有）。加 cfg(test) 是为了不留 dead_code 警告。
#[cfg(test)]
fn phonetic_of(body: &str) -> Option<String> {
    split_phonetic(body).0
}

/// 查一个词。
///
/// 逐级回落，直到**有词典**给出命中：
///   ① 原样（词典里的词条已经统一小写存好了，这里也小写）
///   ② 去常见词尾（s / es / ed / d / ing / ly / 's）后再查
///   ③ 前缀匹配（划词时用户常只选到半截词）
///
/// 每一级都会向**所有已装词典**问一遍，同级的结果全部返回（每部一条）。
/// 这一点很重要：装了三部词典时，如果每级只取一条，那么「看哪部词典的解释」
/// 就变成了 SQLite 返回顺序决定的随机数 —— 划「学习」可能只看到朗道汉英的
/// 英文对译，看不到现代汉语词典的拼音与中文注释。
///
/// 为什么不上完整的词形还原（lemmatizer）：中文书里划出来的词要么是英文原形
/// （作者写的就是原形），要么是常见变形，上面这几条规则覆盖绝大多数；
/// 真做完整还原要引词干库与不规则表，代价不成比例。
/// 重要的是**回落链是可见的** —— 命中变体时结果里带 `approximated`，
/// 界面上会说明「这是 run 的解释（你选的是 running）」，而不是假装本来就匹配。
pub fn lookup(conn: &Connection, word: &str) -> rusqlite::Result<Option<Lookup>> {
    let query = word.trim().trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '\'');
    if query.is_empty() {
        return Ok(None);
    }
    let lower = query.to_lowercase();

    let mut entries = exact(conn, &lower, false)?;
    if entries.is_empty() {
        for stem in stems(&lower) {
            entries = exact(conn, &stem, true)?;
            if !entries.is_empty() {
                break;
            }
        }
    }
    if entries.is_empty() {
        entries = prefix(conn, &lower)?;
    }
    if entries.is_empty() {
        return Ok(None);
    }
    order(&mut entries);
    Ok(Some(Lookup {
        word: query.to_string(),
        entries,
    }))
}

/// 卡片从上到下的顺序。
///
/// 判据是「释义里有没有汉字」—— 有汉字的是**中文释义**（现代汉语词典这种），
/// 划中文词时它该在最上面；纯英文释义的（朗道汉英那种）排后面。
/// 划英文词时这个判据同样成立：英汉词典的释义里本来就有汉字（`n. 书`），
/// 会自然排到前面。
///
/// 特意用正文而不是词典名或导入顺序来判断：那两者都要求用户按我们设想的
/// 方式装词典，而正文是「这一刻的事实」。判错也无妨 —— 所有词典的结果都在，
/// 只是先后问题。
fn order(entries: &mut [LookupEntry]) {
    entries.sort_by(|a, b| {
        let zh = |e: &LookupEntry| !e.body.chars().any(crate::search::is_cjk);
        zh(a)
            .cmp(&zh(b))
            .then_with(|| a.book.cmp(&b.book))
    });
}

fn row_to_entry(row: &rusqlite::Row<'_>, approximated: bool) -> rusqlite::Result<(String, LookupEntry)> {
    let raw_body: String = row.get(1)?;
    let (phonetic, body) = split_phonetic(&raw_body);
    let book: String = row.get(2)?;
    Ok((
        book.clone(),
        LookupEntry {
            book,
            entry: row.get(0)?,
            phonetic,
            body,
            approximated,
        },
    ))
}

/// 精确查词，**一部词典返回一条**。
///
/// 同一部词典里同名词条不止一条时（现代汉语词典里多音字会拆成好几条），
/// 取正文最长的那条 —— 它承载的信息最多。SQL 里按 LENGTH(body) 倒序，
/// 再用 `seen` 压掉后续同名的，就不必写聚合函数。
fn exact(conn: &Connection, word: &str, approximated: bool) -> rusqlite::Result<Vec<LookupEntry>> {
    let mut stmt = conn.prepare(
        "SELECT raw, body, book FROM dict WHERE word = ?1 ORDER BY LENGTH(body) DESC",
    )?;
    let rows = stmt.query_map(params![word], |r| row_to_entry(r, approximated))?;
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for row in rows {
        let (book, entry) = row?;
        if seen.insert(book) {
            out.push(entry);
        }
    }
    Ok(out)
}

/// 前缀匹配，同样一部词典一条。
///
/// LIKE 'x%' 在 BINARY 排序的索引列上能用索引（SQLite 的 LIKE 优化），
/// 所以这一步不比精确查慢多少 —— **前提是别在 SQL 里对它排序**。
///
/// ⚠️ 原先写的是 `ORDER BY LENGTH(word), LENGTH(body) DESC` 然后循环里取够 6 条
/// 就 break。看着「只取 6 条」，实际是**假象**：SQLite 必须把命中的行**全部**取出来
/// 算 length 排完序，才吐得出第一行。划一个常见前缀（「学习」「一」开头）能命中几千条，
/// 每条都要回表读整段 body —— 几十到几百毫秒，冷缓存更久。这段跑在主线程上，
/// 用户看到的就是「选完词卡片卡着不出来」（2026-11-28 报的就是这个）。
///
/// 现在改成两步：SQL 只按**索引顺序**取前 N 条候选（`ORDER BY word` 免费，
/// 因为 idx_dict_word 本身就是这个序），再在内存里按「词短优先、同长取解释长的」
/// 排一遍。前缀匹配集合里短词必然是长词的前缀、字典序上一定排在前，
/// 所以先截 N 条不会把该有的短词截掉。
fn prefix(conn: &Connection, word: &str) -> rusqlite::Result<Vec<LookupEntry>> {
    // 太短的词不前缀匹配：英文「a」「ab」会命中几万条，挑出来的多半不是用户要的。
    // 汉字不同 —— 两个汉字就已经是一个完整的词（「学习」），英文两个字母远不是。
    let len = word.chars().count();
    let all_cjk = word.chars().all(crate::search::is_cjk);
    if len < 2 || (len < 3 && !all_cjk) {
        return Ok(Vec::new());
    }
    // 候选上限。要的只是「每部词典一条」，120 条足够覆盖几部词典的头部，
    // 又把回表读 body 的行数钉死在一个常数上。
    const CANDIDATES: i64 = 120;

    let pattern = format!("{}%", escape_like(word));
    let mut stmt = conn.prepare(
        "SELECT raw, body, book, LENGTH(word) FROM dict \
         WHERE word LIKE ?1 ESCAPE '\\' ORDER BY word LIMIT ?2",
    )?;
    let mut rows = stmt.query(params![pattern, CANDIDATES])?;
    let mut cand: Vec<(i64, usize, LookupEntry)> = Vec::new();
    while let Some(row) = rows.next()? {
        let word_len: i64 = row.get(3)?;
        // row_to_entry 读的是第 0/1/2 列（raw / body / book），LENGTH 放在最后不打扰它
        let (_, entry) = row_to_entry(row, true)?;
        let body_len = entry.body.chars().count();
        cand.push((word_len, body_len, entry));
    }

    cand.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for (_, _, entry) in cand {
        // 前缀召回可能很宽（「学习」能召回「学习机」「学习者」…），
        // 每部词典只留最靠前的一条，免得卡片被灌满
        if out.len() >= 6 {
            break;
        }
        if seen.insert(entry.book.clone()) {
            out.push(entry);
        }
    }
    Ok(out)
}

/// 把 LIKE 的通配符转义掉。
///
/// 划出来的词带 `%` 或 `_` 的概率不高，但真带上时原来那句 `?1 || '%'`
/// 会把它当通配符 —— 「5%」变成「以 5 开头的任意词」。顺手在这一层堵掉。
fn escape_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    for c in s.chars() {
        if c == '%' || c == '_' || c == '\\' {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// 常见词尾 → 词干候选。顺序有讲究：先试最可能的。
fn stems(word: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |s: String| {
        if s.chars().count() >= 2 && !out.contains(&s) {
            out.push(s);
        }
    };
    if let Some(s) = word.strip_suffix("'s") {
        push(s.to_string());
    }
    if let Some(s) = word.strip_suffix("es") {
        push(s.to_string());
    }
    if let Some(s) = word.strip_suffix('s') {
        push(s.to_string());
    }
    if let Some(s) = word.strip_suffix("ing") {
        push(s.to_string());
        // running → run（去掉重复的尾字母）
        if let Some(c) = s.chars().last() {
            if s.len() > 2 && s.ends_with(c) {
                push(s[..s.len() - c.len_utf8()].to_string());
            }
        }
        push(format!("{s}e")); // making → make
    }
    if let Some(s) = word.strip_suffix("ed") {
        push(s.to_string());
        push(format!("{s}e")); // loved → love
        if let Some(c) = s.chars().last() {
            if s.len() > 2 && s.ends_with(c) {
                push(s[..s.len() - c.len_utf8()].to_string()); // stopped → stop
            }
        }
    }
    if let Some(s) = word.strip_suffix("ly") {
        push(s.to_string());
        push(format!("{s}e"));
    }
    out
}

/// 导入一部 TSV 词典。同名词典会被整部替换。
///
/// 用**一个事务**包住十万级插入：不开事务时 SQLite 每条要刷一次日志，
/// 43 万条要几分钟；开了之后是秒级。
pub fn import(conn: &mut Connection, path: &Path) -> Result<DictReport, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("打不开文件：{e}"))?;
    let reader = BufReader::with_capacity(1 << 20, file);

    // 书名优先取 TSV 首行的 `#book` 元信息，没有就用文件名
    let fallback = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("未命名词典")
        .to_string();

    let mut book: Option<String> = None;
    let mut rows: Vec<(String, String, String)> = Vec::new();

    for line in reader.lines() {
        let line = line.map_err(|e| format!("读取失败：{e}"))?;
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#book\t") {
            book = Some(rest.trim().to_string());
            continue;
        }
        let Some((raw, body)) = line.split_once('\t') else {
            continue; // 没有制表符的行不是词条（比如空行、说明行）
        };
        let raw = raw.trim();
        if raw.is_empty() || body.trim().is_empty() {
            continue;
        }
        // TSV 里换行被转义成字面 `\n`（见 tools/stardict2tsv.py），这里还原
        let body = body.replace("\\n", "\n");
        rows.push((raw.to_lowercase(), raw.to_string(), body));
    }

    if rows.is_empty() {
        return Err("这个文件里没有解析出词条（是 stardict2tsv.py 生成的 TSV 吗？）".to_string());
    }
    let name = book.unwrap_or(fallback);

    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let replaced: i64 = tx
        .execute("DELETE FROM dict WHERE book = ?1", params![name])
        .map_err(|e| e.to_string())? as i64;
    {
        let mut stmt = tx
            .prepare("INSERT INTO dict (word, raw, body, book) VALUES (?1, ?2, ?3, ?4)")
            .map_err(|e| e.to_string())?;
        for (word, raw, body) in &rows {
            stmt.execute(params![word, raw, body, name]).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;

    Ok(DictReport {
        book: name,
        entries: rows.len() as i64,
        replaced,
    })
}

/// 卸载一部词典。返回删掉的条目数。
pub fn remove(conn: &Connection, book: &str) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM dict WHERE book = ?1", params![book])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        // 这里的 \n 是**真换行**（import 会把 TSV 里的字面 \n 还原成这样），
        // 与真实词典落在库里的形态一致
        conn.execute_batch(
            "INSERT INTO dict (word, raw, body, book) VALUES
               ('book',  'book',  '*[buk]\nn. 书, 书籍', '测试英汉'),
               ('read',  'read',  '*[ri:d]\nvt. 读, 阅读', '测试英汉'),
               ('run',   'run',   '*[rʌn]\nvi. 跑', '测试英汉'),
               ('reading','reading','n. 阅读', '测试英汉'),
               ('夜色',  '夜色',  'night; darkness', '测试汉英'),
               ('学习',  '学习',  '*[xuéxí]\n①从阅读、听讲中获得知识或技能。', '测试汉语'),
               ('学',    '学',    '*[xué]\n①从阅读、听讲、研究、实践中获得知识或技能。', '测试汉语'),
               ('学',    '学',    '*[xué]\n见上。', '测试汉语'),
               ('阅读器','阅读器','①用来阅读的仪器。', '测试汉语');",
        )
        .unwrap();
        conn
    }

    /// 命中里的第一部（卡片上排最上面的那条）
    fn top(l: &Lookup) -> &LookupEntry {
        l.entries.first().expect("至少该有一条命中")
    }

    #[test]
    fn exact_lookup() {
        let conn = scratch();
        let l = lookup(&conn, "book").unwrap().unwrap();
        assert_eq!(l.word, "book");
        let hit = top(&l);
        assert_eq!(hit.book, "测试英汉");
        assert_eq!(hit.phonetic.as_deref(), Some("buk"));
        assert!(!hit.approximated);
        // 音标已经单独给了，正文里不该再留一份 `*[buk]`
        assert!(!hit.body.contains("buk"), "正文里不该重复出现音标：{}", hit.body);
        assert!(hit.body.starts_with("n. 书"));
    }

    #[test]
    fn lookup_ignores_case_and_punctuation() {
        let conn = scratch();
        let l = lookup(&conn, "Book,").unwrap().unwrap();
        // 两头的标点要去掉，但**大小写原样留着** —— 卡片头上要显示用户划的那个词，
        // 把它小写化再显示给用户是没必要的篡改
        assert_eq!(l.word, "Book");
        assert_eq!(top(&l).entry, "book");
    }

    #[test]
    fn lookup_falls_back_to_stem() {
        let conn = scratch();
        let l = lookup(&conn, "running").unwrap().unwrap();
        assert_eq!(top(&l).entry, "run", "running 应回落到 run");
        assert!(top(&l).approximated, "回落命中的要标出来，界面才能如实说明");
    }

    #[test]
    fn lookup_falls_back_to_prefix() {
        let conn = scratch();
        // 划词常只选到半截词：rea → read（前缀里最短的那个）
        let l = lookup(&conn, "rea").unwrap().unwrap();
        assert_eq!(top(&l).entry, "read");
        assert!(top(&l).approximated);
    }

    #[test]
    fn lookup_han_word() {
        let conn = scratch();
        let l = lookup(&conn, "夜色").unwrap().unwrap();
        assert_eq!(top(&l).book, "测试汉英");
        assert!(top(&l).phonetic.is_none(), "汉英词典没有音标");
    }

    /// 两个汉字也要走前缀匹配（划词常只选到词的一半：阅读 → 阅读器）。
    /// 英文两个字母不行（那是几十万条里的随机几万条），汉字两个字是完整的词。
    #[test]
    fn han_prefix_works_at_two_chars() {
        let conn = scratch();
        let l = lookup(&conn, "阅读").unwrap().unwrap();
        assert_eq!(top(&l).entry, "阅读器", "两字汉词该前缀命中");
        assert!(top(&l).approximated);
        // 对照：两字母英文词不前缀匹配
        assert!(lookup(&conn, "re").unwrap().is_none(), "两字母英文不该前缀命中");
    }

    /// 多部词典命中同一个词时，**每部都要出现**，中文释义排前面。
    #[test]
    fn all_books_reported_and_chinese_first() {
        let conn = scratch();
        conn.execute(
            "INSERT INTO dict (word, raw, body, book) VALUES ('学习','学习','study; learn','测试汉英')",
            [],
        )
        .unwrap();
        let l = lookup(&conn, "学习").unwrap().unwrap();
        assert_eq!(l.entries.len(), 2, "两部词典都该给结果：{:?}", l.entries);
        assert_eq!(
            top(&l).book, "测试汉语",
            "有中文释义的排最上面，划中文词时才看得到拼音与注释"
        );
        assert_eq!(top(&l).phonetic.as_deref(), Some("xuéxí"));
        assert!(l.entries[1].body.starts_with("study"));
    }

    /// 同一部词典里同名词条多条时只留一条：正文最长的（信息最多）那条。
    /// 多音字最常撞上这种情况（`了` 在词典里拆成 le / liǎo 两条）。
    #[test]
    fn same_book_keeps_richest_entry() {
        let conn = scratch();
        let l = lookup(&conn, "学").unwrap().unwrap();
        let zh: Vec<&LookupEntry> = l.entries.iter().filter(|e| e.book == "测试汉语").collect();
        assert_eq!(zh.len(), 1, "同一部词典只出一条");
        assert!(
            zh[0].body.contains("研究"),
            "留下的该是正文更长的那条：{}",
            zh[0].body
        );
    }

    #[test]
    fn lookup_missing_returns_none() {
        let conn = scratch();
        assert!(lookup(&conn, "zzzzzz").unwrap().is_none());
        // 太短的英文词不做前缀匹配，免得把「zz」变成一次全表扫描
        assert!(lookup(&conn, "zz").unwrap().is_none());
    }

    #[test]
    fn phonetic_ignores_bracket_tags() {
        // 【计】这类标记也带方括号，不该被当成音标
        assert_eq!(phonetic_of("n. 书"), None);
        assert_eq!(phonetic_of("*[buk]\nn. 书"), Some("buk".to_string()));
        assert_eq!(phonetic_of("*[见上]"), None);
    }

    #[test]
    fn import_replaces_same_book() {
        let dir = std::env::temp_dir().join("bookshelf-dict-test");
        std::fs::create_dir_all(&dir).unwrap();
        let tsv = dir.join("t.tsv");
        // `\n` 在文件里是**两个字符**（stardict2tsv.py 的转义），要还原成真换行
        std::fs::write(&tsv, "#book\t测试词典\nalpha\t第一\\n个\nbeta\t第二个\n").unwrap();

        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        let first = import(&mut conn, &tsv).unwrap();
        assert_eq!((first.book.as_str(), first.entries, first.replaced), ("测试词典", 2, 0));

        // 同一部词典再导一次：应该替换而不是叠加
        let again = import(&mut conn, &tsv).unwrap();
        assert_eq!(again.replaced, 2);
        let st = status(&conn).unwrap();
        assert_eq!(st.entries, 2, "重复导入不该翻倍");
        assert_eq!(st.books.len(), 1);

        // 转义的换行要还原成真换行（多行释义靠它保留结构）
        assert_eq!(top(&lookup(&conn, "alpha").unwrap().unwrap()).body, "第一\n个");

        assert_eq!(remove(&conn, "测试词典").unwrap(), 2);
        assert_eq!(status(&conn).unwrap().entries, 0);
        let _ = std::fs::remove_file(&tsv);
    }
}
