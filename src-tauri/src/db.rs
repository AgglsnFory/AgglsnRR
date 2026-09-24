use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

const SCHEMA_V1: &str = r#"
CREATE TABLE IF NOT EXISTS books (
  id             INTEGER PRIMARY KEY,
  path           TEXT NOT NULL UNIQUE,
  format         TEXT NOT NULL,
  title          TEXT NOT NULL,
  author         TEXT,
  size           INTEGER NOT NULL DEFAULT 0,
  mtime          INTEGER NOT NULL DEFAULT 0,
  cover_path     TEXT,
  added_at       INTEGER NOT NULL,
  last_opened_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_books_recent ON books(last_opened_at DESC);

CREATE TABLE IF NOT EXISTS progress (
  book_id    INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  locator    TEXT,
  percent    REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bookmarks (
  id         INTEGER PRIMARY KEY,
  book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  locator    TEXT NOT NULL,
  label      TEXT,
  percent    REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_book ON bookmarks(book_id, created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scan_dirs (
  path     TEXT PRIMARY KEY,
  added_at INTEGER NOT NULL
);
"#;

/// v2：全文检索。
///
/// 为什么用 FTS5 而不是 `LIKE '%词%'`：书库是几十上百本、单本几十万字，
/// LIKE 要把每本书的正文整段读进内存再逐字节比对，一次搜索几百毫秒起步；
/// FTS5 走倒排表，毫秒级。bundled 的 SQLite 编译时带了 `SQLITE_ENABLE_FTS5`
/// （libsqlite3-sys 的 bundled 分支），不必额外引依赖。
///
/// **中文必须自己预分词**：unicode61 把连续汉字当一个 token，
/// 于是「孤独」只能匹配到「孤独」这个词本身连续出现的位置，
/// 两字词、子串全搜不到 —— 而中文里两字词恰恰是最常见的查询单位。
/// 所以入库前把正文切成「汉字逐字 + 拉丁词整体」，用空格分隔
/// （见 search::tokenize），查询侧同样切一遍再拼成 phrase，
/// 这样「孤 独」在 FTS 里就是「相邻」，等价于子串匹配。
///
/// `seg` 存分词后的文本、`book_text` 存元信息；FTS 走 external content
/// （content='book_text'）不另存一份正文，省一半空间。
/// 触发器按 FTS5 官方推荐写法维护索引 —— books 删除时 book_text 级联删，
/// 再经 `_ad` 把倒排里那份一起清掉。
const SCHEMA_V2: &str = r#"
CREATE TABLE IF NOT EXISTS book_text (
  book_id INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  mtime   INTEGER NOT NULL,
  chars   INTEGER NOT NULL,
  seg     TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS book_fts USING fts5(
  seg,
  content='book_text',
  content_rowid='book_id',
  tokenize="unicode61 remove_diacritics 2"
);

CREATE TRIGGER IF NOT EXISTS book_text_ai AFTER INSERT ON book_text BEGIN
  INSERT INTO book_fts(rowid, seg) VALUES (new.book_id, new.seg);
END;

CREATE TRIGGER IF NOT EXISTS book_text_ad AFTER DELETE ON book_text BEGIN
  INSERT INTO book_fts(book_fts, rowid, seg) VALUES('delete', old.book_id, old.seg);
END;

CREATE TRIGGER IF NOT EXISTS book_text_au AFTER UPDATE ON book_text BEGIN
  INSERT INTO book_fts(book_fts, rowid, seg) VALUES('delete', old.book_id, old.seg);
  INSERT INTO book_fts(rowid, seg) VALUES (new.book_id, new.seg);
END;
"#;

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let conn = Connection::open(path)?;
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version < 1 {
        conn.execute_batch(SCHEMA_V1)?;
        conn.execute_batch("PRAGMA user_version = 1")?;
    }
    if version < 2 {
        conn.execute_batch(SCHEMA_V2)?;
        conn.execute_batch("PRAGMA user_version = 2")?;
    }
    Ok(conn)
}

/// 源文件已经不在的那本书（清理用，字段刻意少 —— 界面上只需要「哪本」）
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MissingBook {
    pub id: i64,
    pub title: String,
    /// 原始路径。列给用户看，让他自己判断是不是「移动硬盘没插」这类情况
    pub path: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub id: i64,
    pub path: String,
    pub format: String,
    pub title: String,
    pub author: Option<String>,
    pub size: i64,
    pub has_cover: bool,
    pub percent: f64,
    pub locator: Option<String>,
    pub added_at: i64,
    pub last_opened_at: Option<i64>,
}

const BOOK_SELECT: &str = r#"
SELECT b.id, b.path, b.format, b.title, b.author, b.size,
       b.cover_path IS NOT NULL, COALESCE(p.percent, 0), p.locator,
       b.added_at, b.last_opened_at
FROM books b
LEFT JOIN progress p ON p.book_id = b.id
"#;

fn row_to_book(row: &rusqlite::Row) -> rusqlite::Result<Book> {
    Ok(Book {
        id: row.get(0)?,
        path: row.get(1)?,
        format: row.get(2)?,
        title: row.get(3)?,
        author: row.get(4)?,
        size: row.get(5)?,
        has_cover: row.get(6)?,
        percent: row.get(7)?,
        locator: row.get(8)?,
        added_at: row.get(9)?,
        last_opened_at: row.get(10)?,
    })
}

pub fn list_books(conn: &Connection) -> rusqlite::Result<Vec<Book>> {
    let sql = format!("{BOOK_SELECT} ORDER BY COALESCE(b.last_opened_at, 0) DESC, b.title COLLATE NOCASE");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], row_to_book)?;
    rows.collect()
}

pub fn get_book(conn: &Connection, id: i64) -> rusqlite::Result<Option<Book>> {
    let sql = format!("{BOOK_SELECT} WHERE b.id = ?1");
    conn.query_row(&sql, params![id], row_to_book).optional()
}

/// 按绝对路径查已入库的书，返回 (id, 是否已有封面)
pub fn find_by_path(conn: &Connection, path: &str) -> rusqlite::Result<Option<(i64, bool)>> {
    conn.query_row(
        "SELECT id, cover_path IS NOT NULL FROM books WHERE path = ?1",
        params![path],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
}

/// 取「打开这本书真正需要的东西」：原文件路径、格式、mtime。
///
/// mtime 是给转换缓存用的 —— 缓存文件名里嵌它，源文件一改就自动不复用，
/// 不需要额外的状态表，也就不需要 schema 迁移。
pub fn get_source(conn: &Connection, id: i64) -> rusqlite::Result<Option<(String, String, i64)>> {
    conn.query_row(
        "SELECT path, format, mtime FROM books WHERE id = ?1",
        params![id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .optional()
}

/// 一本书缓存在磁盘上的封面文件路径（可能没有封面）。
/// 删书时要把它一起收掉，否则封面会在 data/covers/ 里越积越多。
pub fn cover_path_of(conn: &Connection, id: i64) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT cover_path FROM books WHERE id = ?1",
        params![id],
        |r| r.get(0),
    )
    .optional()
    .map(Option::flatten)
}

/// 源文件已经不在了的书。
///
/// ⚠️ 判断依据是**文件系统**，不是数据库 —— 所以这个函数必须在没有写锁、
/// 也不在事务里的时候调用（一次 `exists()` 就是一次系统调用，几百本书也就几毫秒）。
///
/// 只列出来，**不删**。删除是另一个动作（`clean_missing_books`），
/// 中间隔着一次用户确认：源文件可能是被临时挪走的（比如网盘同步到一半、
/// 移动硬盘没插），一句话不问就把记录删掉，用户的书签和进度就一起没了。
pub fn missing_books(conn: &Connection) -> rusqlite::Result<Vec<MissingBook>> {
    let mut stmt = conn.prepare("SELECT id, title, path FROM books ORDER BY title COLLATE NOCASE")?;
    let rows = stmt.query_map([], |r| {
        Ok(MissingBook {
            id: r.get(0)?,
            title: r.get(1)?,
            path: r.get(2)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        let book = row?;
        if !std::path::Path::new(&book.path).exists() {
            out.push(book);
        }
    }
    Ok(out)
}

/// 插入或按路径更新。返回 (book_id, 是否新增)
pub fn upsert_book(
    conn: &Connection,
    path: &str,
    format: &str,
    title: &str,
    author: Option<&str>,
    size: i64,
    mtime: i64,
) -> rusqlite::Result<(i64, bool)> {
    if let Some((id, _)) = find_by_path(conn, path)? {
        conn.execute(
            "UPDATE books SET format=?2, title=?3, author=?4, size=?5, mtime=?6 WHERE id=?1",
            params![id, format, title, author, size, mtime],
        )?;
        return Ok((id, false));
    }
    conn.execute(
        "INSERT INTO books (path, format, title, author, size, mtime, added_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![path, format, title, author, size, mtime, now_ms()],
    )?;
    Ok((conn.last_insert_rowid(), true))
}

pub fn set_cover(conn: &Connection, id: i64, cover_path: Option<&str>) -> rusqlite::Result<()> {
    conn.execute("UPDATE books SET cover_path = ?2 WHERE id = ?1", params![id, cover_path])?;
    Ok(())
}

pub fn get_cover_path(conn: &Connection, id: i64) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT cover_path FROM books WHERE id = ?1", params![id], |r| r.get(0))
        .optional()
        .map(|v| v.flatten())
}

pub fn touch_book(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute("UPDATE books SET last_opened_at = ?2 WHERE id = ?1", params![id, now_ms()])?;
    Ok(())
}

pub fn save_progress(
    conn: &Connection,
    id: i64,
    locator: Option<&str>,
    percent: f64,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO progress (book_id, locator, percent, updated_at) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(book_id) DO UPDATE SET locator=?2, percent=?3, updated_at=?4",
        params![id, locator, percent, now_ms()],
    )?;
    Ok(())
}

/// 删除一本书（只删索引，硬盘上的文件不动）。
///
/// ⚠️ 必须先显式清掉 `book_text`，不能只靠 `ON DELETE CASCADE`：
/// **SQLite 的外键级联删除不会触发触发器**（除非开 `recursive_triggers`），
/// 而倒排索引正是靠 `book_text` 上的 AFTER DELETE 触发器维护的。
/// 只级联删的话，`book_fts` 里会留下一批指向已删书的条目 ——
/// 表现就是「搜得到一本已经不在书库里的书」，而且越删越脏。
pub fn delete_book(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    drop_book_text(conn, id)?;
    conn.execute("DELETE FROM books WHERE id = ?1", params![id])?;
    Ok(())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub id: i64,
    pub book_id: i64,
    pub locator: String,
    pub label: Option<String>,
    pub percent: f64,
    pub created_at: i64,
}

pub fn list_bookmarks(conn: &Connection, book_id: i64) -> rusqlite::Result<Vec<Bookmark>> {
    let mut stmt = conn.prepare(
        "SELECT id, book_id, locator, label, percent, created_at FROM bookmarks \
         WHERE book_id = ?1 ORDER BY created_at DESC",
    )?;
    let rows = stmt.query_map(params![book_id], |r| {
        Ok(Bookmark {
            id: r.get(0)?,
            book_id: r.get(1)?,
            locator: r.get(2)?,
            label: r.get(3)?,
            percent: r.get(4)?,
            created_at: r.get(5)?,
        })
    })?;
    rows.collect()
}

pub fn add_bookmark(
    conn: &Connection,
    book_id: i64,
    locator: &str,
    label: Option<&str>,
    percent: f64,
) -> rusqlite::Result<i64> {
    conn.execute(
        "INSERT INTO bookmarks (book_id, locator, label, percent, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![book_id, locator, label, percent, now_ms()],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn delete_bookmark(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM bookmarks WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn list_settings(conn: &Connection) -> rusqlite::Result<Vec<(String, String)>> {
    let mut stmt = conn.prepare("SELECT key, value FROM settings")?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2) \
         ON CONFLICT(key) DO UPDATE SET value = ?2",
        params![key, value],
    )?;
    Ok(())
}

pub fn list_scan_dirs(conn: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare("SELECT path FROM scan_dirs ORDER BY added_at")?;
    let rows = stmt.query_map([], |r| r.get(0))?;
    rows.collect()
}

pub fn add_scan_dir(conn: &Connection, path: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO scan_dirs (path, added_at) VALUES (?1, ?2)",
        params![path, now_ms()],
    )?;
    Ok(())
}

pub fn remove_scan_dir(conn: &Connection, path: &str) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM scan_dirs WHERE path = ?1", params![path])?;
    Ok(())
}

// ---------- 全文检索 ----------

/// 建索引要遍历的那一份清单：(id, 路径, 格式, 书名, mtime)。
/// 只取这几个字段 —— 建索引可能跑几十秒，不该同时把整个 Book 都攥在手里。
pub fn list_sources(conn: &Connection) -> rusqlite::Result<Vec<(i64, String, String, String, i64)>> {
    let mut stmt = conn.prepare("SELECT id, path, format, title, mtime FROM books ORDER BY id")?;
    let rows = stmt.query_map([], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
    })?;
    rows.collect()
}

/// 一本书的全文。`seg` 是分词后的正文（见 search::tokenize）。
///
/// `INSERT ... ON CONFLICT DO UPDATE` 会走 `_au` 触发器，于是倒排索引里
/// 旧的那份被 delete、新的被插进去 —— 不需要手动维护两处。
pub fn save_book_text(
    conn: &Connection,
    book_id: i64,
    mtime: i64,
    chars: i64,
    seg: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO book_text (book_id, mtime, chars, seg) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(book_id) DO UPDATE SET mtime=?2, chars=?3, seg=?4",
        params![book_id, mtime, chars, seg],
    )?;
    Ok(())
}

pub fn drop_book_text(conn: &Connection, book_id: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM book_text WHERE book_id = ?1", params![book_id])?;
    Ok(())
}

pub fn clear_book_text(conn: &Connection) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM book_text", [])
}

/// 已建索引的书及其当时源文件的 mtime。索引任务靠它判断「要不要重抽」——
/// 源文件没动过就不重抽，省掉整库重来。
pub fn indexed_mtimes(conn: &Connection) -> rusqlite::Result<Vec<(i64, i64)>> {
    let mut stmt = conn.prepare("SELECT book_id, mtime FROM book_text")?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

/// (书总数, 已索引本数, 索引总字数)
pub fn index_stats(conn: &Connection) -> rusqlite::Result<(i64, i64, i64)> {
    conn.query_row(
        "SELECT (SELECT COUNT(*) FROM books), \
                (SELECT COUNT(*) FROM book_text), \
                (SELECT COALESCE(SUM(chars), 0) FROM book_text)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub book_id: i64,
    pub title: String,
    pub author: Option<String>,
    pub format: String,
    pub chars: i64,
    /// 最匹配的那一段（含高亮标记），由 search::untokenize 还原成人读的样子
    pub fragment: String,
}

/// 全文检索。`match_query` 是已经拼好的 FTS5 MATCH 表达式（见 search::to_match）。
///
/// `snippet()` 的 -1 参数表示自动挑选最佳片段；这里每本书只给一段 ——
/// 一本书命中几十处、每处都列出来会淹掉其它书，先按书聚合更实用。
pub fn search_books(
    conn: &Connection,
    match_query: &str,
    limit: i64,
) -> rusqlite::Result<Vec<SearchHit>> {
    let mut stmt = conn.prepare(
        "SELECT b.id, b.title, b.author, b.format, bt.chars, \
                snippet(book_fts, 0, char(1), char(2), '…', 14) \
         FROM book_fts \
         JOIN book_text bt ON bt.book_id = book_fts.rowid \
         JOIN books b ON b.id = book_fts.rowid \
         WHERE book_fts MATCH ?1 \
         ORDER BY bm25(book_fts, 1.0), b.title COLLATE NOCASE \
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![match_query, limit], |r| {
        Ok(SearchHit {
            book_id: r.get(0)?,
            title: r.get(1)?,
            author: r.get(2)?,
            format: r.get(3)?,
            chars: r.get(4)?,
            fragment: r.get(5)?,
        })
    })?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 建一份和真机同构的内存库（同一份 schema、同一组触发器）。
    /// **不碰**用户的 bookshelf.db —— 这是刻意的：验证机制不该有副作用。
    fn scratch() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();
        conn.execute_batch(SCHEMA_V2).unwrap();
        conn.execute(
            "INSERT INTO books (id, path, format, title, author, size, mtime, added_at) \
             VALUES (1, 'a.epub', 'epub', '夜色', '某人', 0, 111, 0)",
            [],
        )
        .unwrap();
        conn
    }

    fn index(conn: &Connection, text: &str) {
        save_book_text(
            conn,
            1,
            111,
            crate::search::char_count(text),
            &crate::search::tokenize(text),
        )
        .unwrap();
    }

    fn find(conn: &Connection, query: &str) -> Vec<SearchHit> {
        let m = crate::search::to_match(query).expect("查询不该为空");
        search_books(conn, &m, 10).unwrap()
    }

    /// 「清理失效图书」的判据是**文件存不存在**，所以这个测试必须在真实
    /// 临时目录里放一个真文件 —— 不能靠内存库糊过去。
    #[test]
    fn missing_books_lists_only_vanished_files() {
        let dir = std::env::temp_dir().join("bookshelf-missing-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let here = dir.join("here.epub");
        std::fs::write(&here, b"x").unwrap();
        let gone = dir.join("gone.epub"); // 刻意不创建：它代表「被删掉了」

        let conn = scratch();
        conn.execute(
            "INSERT INTO books (id, path, format, title, author, size, mtime, added_at) \
             VALUES (2, ?1, 'epub', '还在的', NULL, 0, 0, 0), \
                    (3, ?2, 'epub', '被删的', NULL, 0, 0, 0)",
            params![here.to_string_lossy(), gone.to_string_lossy()],
        )
        .unwrap();

        let gone_list = missing_books(&conn).unwrap();
        // scratch() 里那本 id=1 的 path 是假的相对路径 'a.epub'，所以它也会被报出来 ——
        // 这顺带证明了判据是「文件在不在」，而不是「路径像不像真的」
        let ids: Vec<i64> = gone_list.iter().map(|b| b.id).collect();
        assert_eq!(ids, vec![1, 3], "只该报出文件确实不在的那些：{gone_list:?}");
        let gone3 = gone_list.iter().find(|b| b.id == 3).unwrap();
        assert_eq!(gone3.title, "被删的");
        // 路径要原样带出去：用户得能看到「它原来在哪」才能判断是不是移动硬盘没插
        assert!(gone3.path.ends_with("gone.epub"));
        assert!(
            !ids.contains(&2),
            "文件还在的那本不该出现（这正是「网盘同步到一半」时最容易误删的）"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cover_path_returns_none_when_absent() {
        let conn = scratch();
        // scratch 里的那本没有封面
        assert_eq!(cover_path_of(&conn, 1).unwrap(), None);
        conn.execute("UPDATE books SET cover_path = 'c/1.jpg' WHERE id = 1", [])
            .unwrap();
        assert_eq!(cover_path_of(&conn, 1).unwrap().as_deref(), Some("c/1.jpg"));
        // 不存在的书也别炸
        assert_eq!(cover_path_of(&conn, 999).unwrap(), None);
    }

    /// 核心假设：**词内子串能搜到**。
    /// 这正是不能用 FTS5 自带分词器的原因（它会把整句汉字当一个 token）。
    #[test]
    fn finds_han_substring_mid_sentence() {
        let conn = scratch();
        index(&conn, "夜色渐深，她合上书，把信按原来的折痕折好。");
        assert_eq!(find(&conn, "渐深").len(), 1, "「渐深」应命中");
        assert_eq!(find(&conn, "合上").len(), 1, "「合上」应命中");
        assert_eq!(find(&conn, "折痕").len(), 1, "跨标点邻接的「折痕」应命中");
        assert!(find(&conn, "渐浅").is_empty(), "没出现过的词不该命中");
    }

    /// 片段要带高亮标记，且位置正确 —— 前端全靠这两个标记切段画 <mark>。
    #[test]
    fn fragment_marks_the_hit() {
        let conn = scratch();
        index(&conn, "夜色渐深，她合上书。");
        let hits = find(&conn, "渐深");
        let frag = &hits[0].fragment;
        assert!(frag.contains('\u{1}') && frag.contains('\u{2}'), "缺高亮标记");
        // 标记之间夹着命中的字
        let inner = frag
            .split('\u{1}')
            .nth(1)
            .and_then(|s| s.split('\u{2}').next())
            .unwrap_or("");
        assert_eq!(inner.replace(' ', ""), "渐深");
    }

    /// 字数统计进的是 chars 列（标签统计会用到）
    #[test]
    fn records_char_count() {
        let conn = scratch();
        index(&conn, "夜色 渐深");
        let (books, indexed, chars) = index_stats(&conn).unwrap();
        assert_eq!((books, indexed), (1, 1));
        assert_eq!(chars, 4);
    }

    /// 删书之前必须先摘掉索引，否则倒排里会留下搜得到的幽灵书。
    /// 这条是回归测试：级联删除不触发触发器，曾经真会漏。
    #[test]
    fn delete_book_leaves_no_ghost_in_index() {
        let conn = scratch();
        index(&conn, "夜色渐深，她合上书。");
        assert_eq!(find(&conn, "渐深").len(), 1);

        delete_book(&conn, 1).unwrap();
        assert!(find(&conn, "渐深").is_empty(), "删书后倒排里不该还有它");
        assert!(list_sources(&conn).unwrap().is_empty());
    }

    /// 重抽同一本书：索引要被替换而不是叠加
    #[test]
    fn reindex_replaces_instead_of_appending() {
        let conn = scratch();
        index(&conn, "夜色渐深。");
        index(&conn, "换个内容。");
        assert!(find(&conn, "渐深").is_empty(), "旧内容不该还搜得到");
        assert_eq!(find(&conn, "换个").len(), 1);
        assert_eq!(search_books(&conn, &crate::search::to_match("换").unwrap(), 10).unwrap().len(), 1);
    }
}
