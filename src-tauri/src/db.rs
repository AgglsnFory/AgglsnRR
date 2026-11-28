use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::HashMap;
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

/// v3：标签 / 阅读统计 / 批注。
///
/// 三块进了同一次迁移，因为它们是同一类改动 —— **只加表、不动老数据**
/// （没有 ALTER、没有回填），失败面一样。分三个版本号递增只是多三次机会把用户
/// 卡在「迁到一半」的状态里。
///
/// 两处刻意的设计，都写在表旁边：
const SCHEMA_V3: &str = r#"
CREATE TABLE IF NOT EXISTS tags (
  id         INTEGER PRIMARY KEY,
  -- NOCASE 只对 ASCII 生效（中文本来就没有大小写），加它是为了让
  -- 「SciFi」和「scifi」落成同一个标签。UNIQUE 与所有比较都会跟着走这个排序规则。
  name       TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS book_tags (
  book_id  INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  tag_id   INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, tag_id)
);
-- 「按标签筛书」是主用途，所以索引建在 tag_id 上；
-- 反方向（查一本书的标签）走主键的 book_id 前缀，不用另建。
CREATE INDEX IF NOT EXISTS idx_book_tags_tag ON book_tags(tag_id);

-- 每行是**一次阅读**，不是累计值。存累计值的话「今日 / 本周 / 连续天数」
-- 一个都算不出来 —— 而那正是统计页要的东西。
--
-- 时长由前端给（只有用户真在翻页、动鼠标的那段时间才计入，见 ReaderView 的计时器）。
-- 后端**不**做空闲裁剪：它看不到用户有没有在动，拿不到这个信息就裁不了，
-- 硬设一个「超过 3 小时算无效」的阈值只会在真读了一下午的时候误删数据。
CREATE TABLE IF NOT EXISTS reading_sessions (
  id           INTEGER PRIMARY KEY,
  book_id      INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  started_at   INTEGER NOT NULL,
  seconds      INTEGER NOT NULL,
  from_percent REAL NOT NULL DEFAULT 0,
  to_percent   REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_time ON reading_sessions(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_book ON reading_sessions(book_id, started_at DESC);

-- 一条记录 = 一次标注，**刻意不存 kind 字段**。
-- 有没有高亮看 `color`，有没有想法看 `note`，两列都可空。于是
-- 「只高亮」「只记一笔」「高亮 + 想法」三种形态共用一张表，
-- 列表页按 `color IS NOT NULL` / `note IS NOT NULL` 两个条件筛。
-- 若另立一个 kind 列，它就必须与这两列永远同步 —— 而那种设计迟早会出现
-- kind='note' 却带着 color 的脏数据，然后列表里就会冒出「笔记」标签下
-- 一条其实是高亮的记录。
--
-- locator 是 foliate 的 CFI（range 级），不是页码：EPUB 重排后页码会变，
-- CFI 指向「第几段第几个字」，换字号、换窗口宽度都还指在同一句话上。
CREATE TABLE IF NOT EXISTS annotations (
  id         INTEGER PRIMARY KEY,
  book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  locator    TEXT NOT NULL,
  excerpt    TEXT NOT NULL DEFAULT '',
  note       TEXT,
  color      TEXT,
  chapter    TEXT,
  percent    REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_annotations_book ON annotations(book_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_annotations_time ON annotations(created_at DESC);
"#;

/// v4：多设备同步（见 `sync.rs`）。
///
/// 三处**只加不改**的改动，老数据一行不动：
///
/// ① `books.hash` —— **跨设备的书籍身份**。
///    两台机器上同一本书的绝对路径必然不同（Windows 是 `D:\books\x.epub`，
///    Mac 是 `/Users/x/books/x.epub`），路径当不了身份；书名加作者会撞；
///    文件大小也会撞。**只有内容本身是稳定的**，所以身份取全文 SHA-256。
///    `hash_size` / `hash_mtime` 记的是「算这枚指纹时文件长什么样」——
///    源文件换过了（重新下载、换了个译本）就重算，不必另立状态表。
///
/// ② `bookmarks.uid` / `annotations.uid` —— 同步**条目**的身份。
///    本地主键是 AUTOINCREMENT，两台机器上同一条笔记的 id 必然不同，
///    拿 id 去对方库里找一定找错人。uid 由记录内容推出来（见 `sync::uid_of`），
///    同一条记录在哪台机器上都算出同一个 uid。
///
/// ③ `sync_tombstones` —— **删除也要能同步**。
///    只在本地删掉是不够的：对方那边它还活着，下一次同步又会被搬回来。
///    所以删除得留一块「墓碑」，合并时墓碑和有内容的记录一样是**带时间的**事实。
///    刻意另立一张表、而不是给 bookmarks/annotations 加 `deleted_at`：
///    加软删列意味着现有每一条查询都要补 `WHERE deleted_at IS NULL`，
///    漏掉一处就是「删掉的书签又冒出来了」—— 而同步是后加的功能，
///    不该让书签/批注那几条已经在用的链路替它承担这个风险。
const SCHEMA_V4: &str = r#"
CREATE TABLE IF NOT EXISTS sync_tombstones (
  -- 'bookmark' | 'annotation' | 'booktag'
  kind       TEXT NOT NULL,
  -- 条目的同步身份（booktag 用「书哈希 + 标签名」推）
  uid        TEXT NOT NULL,
  -- 属于哪本书（内容指纹）。用来在提示里说清「删的是哪本书的东西」
  book_hash  TEXT,
  deleted_at INTEGER NOT NULL,
  PRIMARY KEY (kind, uid)
);
CREATE INDEX IF NOT EXISTS idx_tombstones_time ON sync_tombstones(deleted_at);
CREATE INDEX IF NOT EXISTS idx_books_hash ON books(hash);
CREATE INDEX IF NOT EXISTS idx_bookmarks_uid ON bookmarks(uid);
CREATE INDEX IF NOT EXISTS idx_annotations_uid ON annotations(uid);
"#;

/// 给表加一列，**已经有了就跳过**。
///
/// 为什么不直接 `ALTER TABLE ... ADD COLUMN`：那条语句**不幂等**，
/// 重复执行报 `duplicate column name` —— 而整个库会因此打不开。
/// 迁移本来靠 `user_version` 把关，但 v4 之前那两个版本全是
/// `CREATE TABLE IF NOT EXISTS`（天然可重跑），从 v4 起第一次出现 ALTER。
/// 万一迁到一半（进程被杀、磁盘满），版本号没来得及写，下次开库就会
/// 把已经加过的列再加一遍 —— 那不是「重试一下」能过去的错，是整库报废。
/// 所以这里自己查一遍 `table_info`，把幂等性做进每一次调用里。
fn add_column(conn: &Connection, table: &str, column: &str, decl: &str) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut has = false;
    for row in stmt.query_map([], |r| r.get::<_, String>(1))? {
        if row? == column {
            has = true;
            break;
        }
    }
    drop(stmt);
    if !has {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"))?;
    }
    Ok(())
}

/// 建一份和真机内存库同构的库（同一份 schema、同一组触发器）。**只给测试用**。
///
/// 放在模块级而不是各测试模块各抄一份：schema 抄两遍必然漂移，
/// 而「测试用的库和真机的库不同构」等于测试白写 —— 真机能跑、测试里报
/// `no such column`，那种测试只会教人把测试删掉。
#[cfg(test)]
pub fn test_db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    conn.execute_batch(SCHEMA_V1).unwrap();
    conn.execute_batch(SCHEMA_V2).unwrap();
    conn.execute_batch(SCHEMA_V3).unwrap();
    add_column(&conn, "books", "hash", "TEXT").unwrap();
    add_column(&conn, "books", "hash_size", "INTEGER").unwrap();
    add_column(&conn, "books", "hash_mtime", "INTEGER").unwrap();
    add_column(&conn, "bookmarks", "uid", "TEXT").unwrap();
    add_column(&conn, "annotations", "uid", "TEXT").unwrap();
    conn.execute_batch(SCHEMA_V4).unwrap();
    conn.execute(
        "INSERT INTO books (id, path, format, title, author, size, mtime, added_at) \
         VALUES (1, 'a.epub', 'epub', '夜色', '某人', 0, 111, 0)",
        [],
    )
    .unwrap();
    conn
}

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let conn = Connection::open(path)?;
    // `busy_timeout` 是「允许多开」的前提：两个实例同时写书库时（一个存进度、
    // 一个改标签），后到的那个会撞上 SQLITE_BUSY。没有这个等待，它就当场报
    // "database is locked" —— 用户看到的是「保存失败」，而其实只差几毫秒。
    // 5 秒足够任何一次正常写入落地；再久就是真卡住了，那时报错才有意义。
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    )?;
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version < 1 {
        conn.execute_batch(SCHEMA_V1)?;
        conn.execute_batch("PRAGMA user_version = 1")?;
    }
    if version < 2 {
        conn.execute_batch(SCHEMA_V2)?;
        conn.execute_batch("PRAGMA user_version = 2")?;
    }
    if version < 3 {
        conn.execute_batch(SCHEMA_V3)?;
        conn.execute_batch("PRAGMA user_version = 3")?;
    }
    if version < 4 {
        add_column(&conn, "books", "hash", "TEXT")?;
        add_column(&conn, "books", "hash_size", "INTEGER")?;
        add_column(&conn, "books", "hash_mtime", "INTEGER")?;
        add_column(&conn, "bookmarks", "uid", "TEXT")?;
        add_column(&conn, "annotations", "uid", "TEXT")?;
        conn.execute_batch(SCHEMA_V4)?;
        conn.execute_batch("PRAGMA user_version = 4")?;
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
    /// 这本书的标签名（按名字排序）。前端筛选、书卡上显示都用它，
    /// 所以让每本书自带一份 —— 否则书架得在旁边再维护一张 id→标签 的映射表。
    pub tags: Vec<String>,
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
        // 标签是另一张表的事，这里先留空，由 attach_tags 一次填完
        tags: Vec::new(),
    })
}

/// 一次把所有书的标签读出来按 book_id 分派。
///
/// 刻意**不是**在 `list_books` 的 SQL 里 JOIN：那会让一本书带三个标签就返回三行，
/// 要么在 Rust 里再去重合并，要么用 group_concat 拼字符串再把名字切开
/// （名字里只要有一个逗号就散架）。两条简单查询 + 内存里配对最省心，
/// 而且书的数量级是几百，多这一趟查不出耗时。
pub fn all_book_tags(conn: &Connection) -> rusqlite::Result<HashMap<i64, Vec<String>>> {
    let mut stmt = conn.prepare(
        "SELECT bt.book_id, t.name FROM book_tags bt JOIN tags t ON t.id = bt.tag_id \
         ORDER BY t.name COLLATE NOCASE",
    )?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
    let mut out: HashMap<i64, Vec<String>> = HashMap::new();
    for row in rows {
        let (book_id, name) = row?;
        out.entry(book_id).or_default().push(name);
    }
    Ok(out)
}

pub fn list_books(conn: &Connection) -> rusqlite::Result<Vec<Book>> {
    let sql = format!("{BOOK_SELECT} ORDER BY COALESCE(b.last_opened_at, 0) DESC, b.title COLLATE NOCASE");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], row_to_book)?;
    let mut books: Vec<Book> = rows.collect::<rusqlite::Result<_>>()?;
    let mut tags = all_book_tags(conn)?;
    for book in books.iter_mut() {
        if let Some(list) = tags.remove(&book.id) {
            book.tags = list;
        }
    }
    Ok(books)
}

pub fn get_book(conn: &Connection, id: i64) -> rusqlite::Result<Option<Book>> {
    let sql = format!("{BOOK_SELECT} WHERE b.id = ?1");
    let book: Option<Book> = conn.query_row(&sql, params![id], row_to_book).optional()?;
    match book {
        Some(mut b) => {
            b.tags = book_tags(conn, id)?;
            Ok(Some(b))
        }
        None => Ok(None),
    }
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

/// 同上，但**时间戳由调用方给** —— 同步取回别人的进度时用。
///
/// 这一条不是可有可无的重载。若拿 `now_ms()` 当时间戳，同步会把
/// 「A 取回 B 那条 100 毫秒前的事实」记成「A 刚刚发生的事实」：
/// B 再取回去又变成更新的，两边每次同步都在给同一个值刷新时间戳 ——
/// 状态文件每次都在变（网盘白传），界面上还会永远显示「同步了 1 条改动」。
/// 事实发生的时间必须原样跟着事实走。
pub fn save_progress_at(
    conn: &Connection,
    id: i64,
    locator: Option<&str>,
    percent: f64,
    at: i64,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO progress (book_id, locator, percent, updated_at) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(book_id) DO UPDATE SET locator=?2, percent=?3, updated_at=?4",
        params![id, locator, percent, at],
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

// ---------------------------------------------------------------------------
// 标签
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub id: i64,
    pub name: String,
    /// 挂在这个标签下的书数。界面拿它显示「科幻 12」，
    /// 也让空标签一眼可见（知道哪个标签其实已经没人用了）。
    pub count: i64,
}

pub fn list_tags(conn: &Connection) -> rusqlite::Result<Vec<Tag>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.name, COUNT(bt.book_id) FROM tags t \
         LEFT JOIN book_tags bt ON bt.tag_id = t.id \
         GROUP BY t.id, t.name ORDER BY t.name",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(Tag {
            id: r.get(0)?,
            name: r.get(1)?,
            count: r.get(2)?,
        })
    })?;
    rows.collect()
}

/// 建标签；**已有同名标签时直接返回那一个**（不报错、不建重名）。
///
/// 这是刻意的幂等。书卡上的标签面板里，「勾一个已有的」和「打一个新名字」
/// 是同一个输入框的两条路：用户敲进一个已存在的名字时，想的是「就是它」，
/// 不是「你居然重复了」。报错只会逼他退出去看一遍已有的标签叫什么。
pub fn create_tag(conn: &Connection, name: &str) -> rusqlite::Result<Tag> {
    if let Some(id) = conn
        .query_row("SELECT id FROM tags WHERE name = ?1", params![name], |r| {
            r.get::<_, i64>(0)
        })
        .optional()?
    {
        let count = tag_book_count(conn, id)?;
        return Ok(Tag {
            id,
            name: name.to_string(),
            count,
        });
    }
    conn.execute(
        "INSERT INTO tags (name, created_at) VALUES (?1, ?2)",
        params![name, now_ms()],
    )?;
    Ok(Tag {
        id: conn.last_insert_rowid(),
        name: name.to_string(),
        count: 0,
    })
}

fn tag_book_count(conn: &Connection, id: i64) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT COUNT(*) FROM book_tags WHERE tag_id = ?1",
        params![id],
        |r| r.get(0),
    )
}

/// 名字是否已被**别的**标签占用（改名时要排掉自己）。
/// 单独一个查询而不是靠 UNIQUE 冲突来报错：冲突信息是
/// 「UNIQUE constraint failed: tags.name」，直接透给用户等于丢了一句英文给他。
pub fn tag_name_taken(conn: &Connection, name: &str, except_id: i64) -> rusqlite::Result<bool> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tags WHERE name = ?1 AND id <> ?2",
        params![name, except_id],
        |r| r.get(0),
    )?;
    Ok(n > 0)
}

pub fn rename_tag(conn: &Connection, id: i64, name: &str) -> rusqlite::Result<()> {
    conn.execute("UPDATE tags SET name = ?2 WHERE id = ?1", params![id, name])?;
    Ok(())
}

/// 删标签。`book_tags` 那侧靠外键级联清掉，**不动书本身** ——
/// 删的是分类，不是书；用户随时能重新打上。
pub fn delete_tag(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM tags WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn book_tags(conn: &Connection, book_id: i64) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT t.name FROM book_tags bt JOIN tags t ON t.id = bt.tag_id \
         WHERE bt.book_id = ?1 ORDER BY t.name",
    )?;
    let rows = stmt.query_map(params![book_id], |r| r.get(0))?;
    rows.collect()
}

/// 把一本书的标签**整体替换**成 `names`（名字不存在就顺手建）。
///
/// 为什么是整体替换而不是「加一个 / 去一个」：书卡上的标签面板是一堆勾选框，
/// 用户点完点确定，语义上就是「这本书的标签现在是这些」。拆成 N 次增删的话，
/// 中间任何一次失败都会留下一个用户从没要求过的中间状态。
///
/// 收尾会清掉**没有任何书在用**的标签。这在这里是安全的：标签唯一的诞生途径
/// 就是这个面板，一个零本书的标签只可能是「刚打完勾又取消了」留下的残渣。
/// （若将来加了「在设置里手工建标签」，这条清理必须改成只清本次操作产生的空标签。）
pub fn set_book_tags(
    conn: &Connection,
    book_id: i64,
    names: &[String],
) -> rusqlite::Result<Vec<String>> {
    let tx = conn.unchecked_transaction()?;
    let now = now_ms();
    tx.execute("DELETE FROM book_tags WHERE book_id = ?1", params![book_id])?;
    for name in names {
        tx.execute(
            "INSERT OR IGNORE INTO tags (name, created_at) VALUES (?1, ?2)",
            params![name, now],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO book_tags (book_id, tag_id, added_at) \
             SELECT ?1, id, ?2 FROM tags WHERE name = ?3",
            params![book_id, now, name],
        )?;
    }
    tx.execute(
        "DELETE FROM tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM book_tags)",
        [],
    )?;
    tx.commit()?;
    book_tags(conn, book_id)
}

// ---------------------------------------------------------------------------
// 阅读会话与统计
// ---------------------------------------------------------------------------

/// 记一次阅读。时长由前端给 —— 它知道用户是不是刚动过鼠标（见 ReaderView）。
pub fn add_session(
    conn: &Connection,
    book_id: i64,
    started_at: i64,
    seconds: i64,
    from_percent: f64,
    to_percent: f64,
) -> rusqlite::Result<i64> {
    conn.execute(
        "INSERT INTO reading_sessions (book_id, started_at, seconds, from_percent, to_percent) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![book_id, started_at, seconds, from_percent, to_percent],
    )?;
    Ok(conn.last_insert_rowid())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DayStat {
    /// 本地日期，`YYYY-MM-DD`
    pub day: String,
    pub seconds: i64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BookStat {
    pub id: i64,
    pub title: String,
    pub format: String,
    pub seconds: i64,
    pub percent: f64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FormatStat {
    pub format: String,
    pub count: i64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReadingStats {
    pub total_seconds: i64,
    pub today_seconds: i64,
    /// 近 7 天（含今天）
    pub week_seconds: i64,
    /// 本自然月
    pub month_seconds: i64,
    /// 连续阅读天数
    pub streak_days: i64,
    /// 近 `days` 天逐日时长，**含没有记录的日子（补 0）** ——
    /// 不补的话柱状图会把「那天没读」画成跟「那天读了一小时」一样宽。
    pub daily: Vec<DayStat>,
    pub top_books: Vec<BookStat>,
    pub total_books: i64,
    pub reading_books: i64,
    pub finished_books: i64,
    pub indexed_books: i64,
    pub indexed_chars: i64,
    pub formats: Vec<FormatStat>,
    pub annotation_count: i64,
}

/// 时间口径**全部交给 SQLite 的 `localtime`**，Rust 侧一个日期都不算。
/// 自己在 Rust 里算「本地今天」要么引 chrono 再处理时区，要么手写日历
/// —— 而 SQLite 本来就是按系统时区算的，两套口径必然有一天对不上。
pub fn reading_stats(conn: &Connection, days: i64) -> rusqlite::Result<ReadingStats> {
    let days = days.clamp(1, 366);

    let (total_seconds, today_seconds, week_seconds, month_seconds): (i64, i64, i64, i64) = conn
        .query_row(
            "SELECT \
               COALESCE(SUM(seconds), 0), \
               COALESCE(SUM(CASE WHEN date(started_at / 1000, 'unixepoch', 'localtime') \
                                  = date('now', 'localtime') \
                             THEN seconds ELSE 0 END), 0), \
               COALESCE(SUM(CASE WHEN date(started_at / 1000, 'unixepoch', 'localtime') \
                                  >= date('now', 'localtime', '-6 days') \
                             THEN seconds ELSE 0 END), 0), \
               COALESCE(SUM(CASE WHEN strftime('%Y-%m', started_at / 1000, 'unixepoch', 'localtime') \
                                  = strftime('%Y-%m', 'now', 'localtime') \
                             THEN seconds ELSE 0 END), 0) \
             FROM reading_sessions",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;

    // 用递归 CTE 生成连续日期再左连接，缺的日子自然是 0。
    let start = format!("-{} days", days - 1);
    let mut stmt = conn.prepare(
        "WITH RECURSIVE d(day) AS ( \
           SELECT date('now', 'localtime', ?1) \
           UNION ALL \
           SELECT date(day, '+1 day') FROM d WHERE day < date('now', 'localtime') \
         ) \
         SELECT d.day, COALESCE(SUM(s.seconds), 0) FROM d \
         LEFT JOIN reading_sessions s \
           ON date(s.started_at / 1000, 'unixepoch', 'localtime') = d.day \
         GROUP BY d.day ORDER BY d.day",
    )?;
    let daily: Vec<DayStat> = stmt
        .query_map(params![start], |r| {
            Ok(DayStat {
                day: r.get(0)?,
                seconds: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    // 连续天数。今天还没翻开**不算断** —— 否则每天凌晨一起床，
    // 昨天刚攒的连续记录就先归零，等读完一本才跳回来。
    let mut stmt = conn.prepare(
        "SELECT CAST(julianday(day) AS INTEGER) FROM ( \
           SELECT DISTINCT date(started_at / 1000, 'unixepoch', 'localtime') AS day \
           FROM reading_sessions \
         ) ORDER BY day DESC",
    )?;
    let seen: Vec<i64> = stmt
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let today_jd: i64 = conn.query_row(
        "SELECT CAST(julianday(date('now', 'localtime')) AS INTEGER)",
        [],
        |r| r.get(0),
    )?;
    let mut streak_days = 0i64;
    if let Some(&first) = seen.first() {
        if first == today_jd || first == today_jd - 1 {
            streak_days = 1;
            let mut prev = first;
            for &jd in &seen[1..] {
                if jd != prev - 1 {
                    break;
                }
                streak_days += 1;
                prev = jd;
            }
        }
    }

    let mut stmt = conn.prepare(
        "SELECT s.book_id, b.title, b.format, SUM(s.seconds), COALESCE(p.percent, 0) \
         FROM reading_sessions s JOIN books b ON b.id = s.book_id \
         LEFT JOIN progress p ON p.book_id = s.book_id \
         GROUP BY s.book_id ORDER BY SUM(s.seconds) DESC LIMIT 8",
    )?;
    let top_books: Vec<BookStat> = stmt
        .query_map([], |r| {
            Ok(BookStat {
                id: r.get(0)?,
                title: r.get(1)?,
                format: r.get(2)?,
                seconds: r.get(3)?,
                percent: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    // 「读完」的阈值取 0.99。它不是精确判定，也不必是 ——
    // foliate 的 fraction 停在 0.98 上下很常见（最后一页不必翻过去），
    // 这个数只用来在统计页分个类，不参与任何逻辑。
    let (total_books, reading_books, finished_books): (i64, i64, i64) = conn.query_row(
        "SELECT COUNT(*), \
           COALESCE(SUM(CASE WHEN COALESCE(p.percent, 0) > 0.005 \
                              AND COALESCE(p.percent, 0) < 0.99 THEN 1 ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN COALESCE(p.percent, 0) >= 0.99 THEN 1 ELSE 0 END), 0) \
         FROM books b LEFT JOIN progress p ON p.book_id = b.id",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;

    let (indexed_books, indexed_chars): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(chars), 0) FROM book_text",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    let mut stmt =
        conn.prepare("SELECT format, COUNT(*) FROM books GROUP BY format ORDER BY COUNT(*) DESC")?;
    let formats: Vec<FormatStat> = stmt
        .query_map([], |r| {
            Ok(FormatStat {
                format: r.get(0)?,
                count: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    let annotation_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM annotations", [], |r| r.get(0))?;

    Ok(ReadingStats {
        total_seconds,
        today_seconds,
        week_seconds,
        month_seconds,
        streak_days,
        daily,
        top_books,
        total_books,
        reading_books,
        finished_books,
        indexed_books,
        indexed_chars,
        formats,
        annotation_count,
    })
}

// ---------------------------------------------------------------------------
// 批注（高亮 + 笔记）
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Annotation {
    pub id: i64,
    pub book_id: i64,
    /// 书名与格式跟着出来：列表页要显示「这条出自哪本书」，
    /// 让每条记录自包含，列表页就不必再持有一份书库快照。
    pub book_title: String,
    pub book_format: String,
    /// foliate 的 range CFI。指向「第几段第几个字」而不是页码，
    /// 所以换字号、改窗口宽度以后仍然落回同一句话。
    pub locator: String,
    pub excerpt: String,
    pub note: Option<String>,
    pub color: Option<String>,
    pub chapter: Option<String>,
    pub percent: f64,
    pub created_at: i64,
    pub updated_at: i64,
}

const ANNOTATION_SELECT: &str = r#"
SELECT a.id, a.book_id, COALESCE(b.title, ''), COALESCE(b.format, ''),
       a.locator, a.excerpt, a.note, a.color, a.chapter, a.percent,
       a.created_at, a.updated_at
FROM annotations a LEFT JOIN books b ON b.id = a.book_id
"#;

fn row_to_annotation(row: &rusqlite::Row) -> rusqlite::Result<Annotation> {
    Ok(Annotation {
        id: row.get(0)?,
        book_id: row.get(1)?,
        book_title: row.get(2)?,
        book_format: row.get(3)?,
        locator: row.get(4)?,
        excerpt: row.get(5)?,
        note: row.get(6)?,
        color: row.get(7)?,
        chapter: row.get(8)?,
        percent: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

/// 全部批注，或某一本书的。列表页与阅读器里的批注抽屉共用它。
pub fn list_annotations(
    conn: &Connection,
    book_id: Option<i64>,
) -> rusqlite::Result<Vec<Annotation>> {
    // 两个分支各自把结果收进变量再交出去：直接把它写成 match 的尾表达式的话，
    // `stmt` 会在 match 结束时就析构，而 MappedRows 还借着它 —— 借用检查器不放行。
    match book_id {
        Some(id) => {
            let sql =
                format!("{ANNOTATION_SELECT} WHERE a.book_id = ?1 ORDER BY a.created_at DESC");
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params![id], row_to_annotation)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        }
        None => {
            let sql = format!("{ANNOTATION_SELECT} ORDER BY a.created_at DESC");
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map([], row_to_annotation)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        }
    }
}

/// 新建一条批注要的东西。字段多，用结构体而不是七个位置参数 ——
/// 调用点全是 `Option<&str>` 和 `f64` 混在一起，靠位置传早晚会串。
pub struct NewAnnotation<'a> {
    pub book_id: i64,
    pub locator: &'a str,
    pub excerpt: &'a str,
    pub note: Option<&'a str>,
    pub color: Option<&'a str>,
    pub chapter: Option<&'a str>,
    pub percent: f64,
}

pub fn add_annotation(conn: &Connection, a: &NewAnnotation) -> rusqlite::Result<i64> {
    let now = now_ms();
    conn.execute(
        "INSERT INTO annotations \
           (book_id, locator, excerpt, note, color, chapter, percent, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
        params![
            a.book_id, a.locator, a.excerpt, a.note, a.color, a.chapter, a.percent, now
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// 只改想法，不动高亮（反之亦然）。分成两个函数而不是一个「全量提交」：
/// 用户点「换个颜色」时，前端手里未必抱着最新的 note —— 让它顺带提交 note
/// 就等于给了它一次把别人的修改覆盖回去的机会。
pub fn set_annotation_note(conn: &Connection, id: i64, note: Option<&str>) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE annotations SET note = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, note, now_ms()],
    )?;
    Ok(())
}

pub fn set_annotation_color(conn: &Connection, id: i64, color: Option<&str>) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE annotations SET color = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, color, now_ms()],
    )?;
    Ok(())
}

pub fn delete_annotation(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM annotations WHERE id = ?1", params![id])?;
    Ok(())
}

/// 侧栏角标用的三个数。
///
/// ⚠️ `highlights + notes` **不等于** `total`：一条「划了高亮又写了想法」的
/// 记录两边都算。这是刻意的 —— 角标要回答的是「有多少条高亮」「有多少条笔记」，
/// 让两边相加等于总数才是在撒谎。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationCounts {
    pub total: i64,
    pub highlights: i64,
    pub notes: i64,
    pub books: i64,
}

pub fn annotation_counts(conn: &Connection) -> rusqlite::Result<AnnotationCounts> {
    conn.query_row(
        "SELECT COUNT(*), \
           COALESCE(SUM(CASE WHEN color IS NOT NULL THEN 1 ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN note IS NOT NULL AND TRIM(note) <> '' THEN 1 ELSE 0 END), 0), \
           COUNT(DISTINCT book_id) \
         FROM annotations",
        [],
        |r| {
            Ok(AnnotationCounts {
                total: r.get(0)?,
                highlights: r.get(1)?,
                notes: r.get(2)?,
                books: r.get(3)?,
            })
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 建一份和真机同构的内存库（同一份 schema、同一组触发器）。
    /// **不碰**用户的 bookshelf.db —— 这是刻意的：验证机制不该有副作用。
    fn scratch() -> Connection {
        test_db()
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

    // ------------------------- 标签 -------------------------

    /// 同名标签复用而不是建重复的，且大小写不敏感。
    #[test]
    fn tag_creation_is_idempotent_and_case_insensitive() {
        let conn = scratch();
        let a = create_tag(&conn, "科幻").unwrap();
        let b = create_tag(&conn, "科幻").unwrap();
        assert_eq!(a.id, b.id, "同一个名字不该建出第二个标签");

        let c = create_tag(&conn, "SciFi").unwrap();
        let d = create_tag(&conn, "scifi").unwrap();
        assert_eq!(c.id, d.id, "NOCASE 下大小写不同的同名标签应落成同一个");
        assert_eq!(list_tags(&conn).unwrap().len(), 2);
    }

    /// 整体替换：给第二次的列表就是这本书最终的标签，中间那些要消失。
    #[test]
    fn set_book_tags_replaces_the_whole_set() {
        let conn = scratch();
        set_book_tags(&conn, 1, &["科幻".into(), "待读".into()]).unwrap();
        let after = set_book_tags(&conn, 1, &["已读".into()]).unwrap();
        assert_eq!(after, vec!["已读".to_string()]);
        assert_eq!(book_tags(&conn, 1).unwrap(), vec!["已读".to_string()]);

        // 「科幻」「待读」已经没有书在用了，顺手清掉 —— 它们是勾选后取消留下的残渣
        let names: Vec<String> = list_tags(&conn).unwrap().into_iter().map(|t| t.name).collect();
        assert_eq!(names, vec!["已读".to_string()], "空标签应被清掉：{names:?}");
    }

    /// 标签计数（界面上的「科幻 12」）要数对。
    #[test]
    fn tag_counts_books() {
        let conn = scratch();
        conn.execute(
            "INSERT INTO books (id, path, format, title, added_at) \
             VALUES (2, 'b.epub', 'epub', '第二本', 0)",
            [],
        )
        .unwrap();
        set_book_tags(&conn, 1, &["科幻".into()]).unwrap();
        set_book_tags(&conn, 2, &["科幻".into(), "短篇".into()]).unwrap();

        let tags = list_tags(&conn).unwrap();
        let scifi = tags.iter().find(|t| t.name == "科幻").unwrap();
        let short = tags.iter().find(|t| t.name == "短篇").unwrap();
        assert_eq!(scifi.count, 2);
        assert_eq!(short.count, 1);
    }

    /// 改名要能排掉自己（改成原名不算冲突），删标签不能动书。
    #[test]
    fn rename_and_delete_tag() {
        let conn = scratch();
        let tag = create_tag(&conn, "科幻").unwrap();
        set_book_tags(&conn, 1, &["科幻".into()]).unwrap();

        assert!(!tag_name_taken(&conn, "科幻", tag.id).unwrap(), "改名时不该把自己算成冲突");
        create_tag(&conn, "奇幻").unwrap();
        assert!(tag_name_taken(&conn, "奇幻", tag.id).unwrap(), "另一个标签占了这个名字");

        rename_tag(&conn, tag.id, "科幻小说").unwrap();
        assert_eq!(book_tags(&conn, 1).unwrap(), vec!["科幻小说".to_string()]);

        delete_tag(&conn, tag.id).unwrap();
        assert!(book_tags(&conn, 1).unwrap().is_empty(), "删标签只该摘掉分类");
        assert_eq!(list_books(&conn).unwrap().len(), 1, "书本身必须还在");
    }

    /// `list_books` 要把标签带上 —— 书架靠它筛选，前端不该再自己去配一次。
    #[test]
    fn list_books_carries_tags() {
        let conn = scratch();
        set_book_tags(&conn, 1, &["乙".into(), "甲".into()]).unwrap();
        let books = list_books(&conn).unwrap();
        assert_eq!(books[0].tags, vec!["乙".to_string(), "甲".to_string()]);
    }

    /// 删书要连标签关系一起清掉（外键级联），但不能把别人的标签带走。
    #[test]
    fn deleting_a_book_drops_its_tag_links() {
        let conn = scratch();
        conn.execute(
            "INSERT INTO books (id, path, format, title, added_at) \
             VALUES (2, 'b.epub', 'epub', '第二本', 0)",
            [],
        )
        .unwrap();
        set_book_tags(&conn, 1, &["共享".into()]).unwrap();
        set_book_tags(&conn, 2, &["共享".into()]).unwrap();

        delete_book(&conn, 1).unwrap();
        assert!(book_tags(&conn, 1).unwrap().is_empty(), "被删书的标签关系该没了");
        assert_eq!(book_tags(&conn, 2).unwrap(), vec!["共享".to_string()], "另一本不受影响");
    }

    // ------------------------- 阅读统计 -------------------------

    /// 三个时间口径（今天 / 近 7 天 / 累计）要各算各的。
    #[test]
    fn sessions_roll_up_into_stats() {
        let conn = scratch();
        let now = now_ms();
        let day = 86_400_000i64;
        // 今天 600 秒、昨天 300 秒、40 天前 1000 秒
        add_session(&conn, 1, now, 600, 0.1, 0.2).unwrap();
        add_session(&conn, 1, now - day, 300, 0.2, 0.3).unwrap();
        add_session(&conn, 1, now - 40 * day, 1000, 0.0, 0.1).unwrap();

        let s = reading_stats(&conn, 14).unwrap();
        assert_eq!(s.total_seconds, 1900);
        assert_eq!(s.today_seconds, 600);
        assert_eq!(s.week_seconds, 900, "近 7 天 = 今天 + 昨天");
        assert_eq!(s.streak_days, 2, "今天和昨天连着");
    }

    /// 连续天数：中间断一天就归零；今天还没读不该把昨天攒的清掉。
    #[test]
    fn streak_handles_gaps_and_today_not_read_yet() {
        let conn = scratch();
        let day = 86_400_000i64;
        let now = now_ms();

        // 昨天 + 前天连着读，今天还没翻开 → 仍算 2 天
        add_session(&conn, 1, now - day, 100, 0.0, 0.1).unwrap();
        add_session(&conn, 1, now - 2 * day, 100, 0.1, 0.2).unwrap();
        assert_eq!(reading_stats(&conn, 7).unwrap().streak_days, 2);

        // 再往前跳一天（前天读了、大前天没读、再往前读了）→ 不该继续数下去
        add_session(&conn, 1, now - 4 * day, 100, 0.2, 0.3).unwrap();
        assert_eq!(reading_stats(&conn, 7).unwrap().streak_days, 2, "断档处必须停");
    }

    /// 逐日序列要**补零**且以今天结尾 —— 柱状图靠它对齐。
    #[test]
    fn daily_series_is_padded_and_ends_today() {
        let conn = scratch();
        add_session(&conn, 1, now_ms(), 120, 0.0, 0.1).unwrap();

        let s = reading_stats(&conn, 14).unwrap();
        assert_eq!(s.daily.len(), 14, "要补齐 14 天");
        assert_eq!(s.daily.last().unwrap().seconds, 120, "最后一格是今天");
        assert_eq!(s.daily[0].seconds, 0, "没读的日子是 0，不是缺格");
        let days: Vec<&str> = s.daily.iter().map(|d| d.day.as_str()).collect();
        let mut sorted = days.clone();
        sorted.sort_unstable();
        assert_eq!(days, sorted, "必须按日期升序");
    }

    /// 书库概览：总数、在读、读完、格式分布、已索引字数。
    #[test]
    fn stats_summarise_the_library() {
        let conn = scratch();
        conn.execute(
            "INSERT INTO books (id, path, format, title, added_at) VALUES \
             (2, 'b.epub', 'epub', '读完的', 0), \
             (3, 'c.txt',  'txt',  '在读的', 0), \
             (4, 'd.txt',  'txt',  '没打开的', 0)",
            [],
        )
        .unwrap();
        save_progress(&conn, 2, None, 1.0).unwrap();
        save_progress(&conn, 3, None, 0.4).unwrap();
        index(&conn, "夜色渐深，她合上书。");

        let s = reading_stats(&conn, 14).unwrap();
        assert_eq!(s.total_books, 4);
        assert_eq!(s.finished_books, 1);
        assert_eq!(s.reading_books, 1);
        assert_eq!(s.indexed_books, 1);
        // char_count 数的是**非空白字符**，标点也算 —— 它是「索引里收了多少字」，
        // 与正文长度同口径（不是「有多少个汉字」）
        assert_eq!(s.indexed_chars, 10);
        let txt = s.formats.iter().find(|f| f.format == "txt").unwrap();
        assert_eq!(txt.count, 2);
    }

    /// 一本都没读过时不能炸，也不能给出 NaN 之类的数。
    #[test]
    fn stats_on_empty_library_are_zeroed() {
        let conn = scratch();
        let s = reading_stats(&conn, 14).unwrap();
        assert_eq!(s.total_seconds, 0);
        assert_eq!(s.streak_days, 0);
        assert_eq!(s.daily.len(), 14);
        assert!(s.daily.iter().all(|d| d.seconds == 0));
        assert!(s.top_books.is_empty());
    }

    // ------------------------- 批注 -------------------------

    fn sample_annotation<'a>(locator: &'a str, excerpt: &'a str) -> NewAnnotation<'a> {
        NewAnnotation {
            book_id: 1,
            locator,
            excerpt,
            note: None,
            color: Some("#e0b34a"),
            chapter: Some("第一章"),
            percent: 0.2,
        }
    }

    /// 增删改查走一遍：高亮能改色、能挂想法、能删。
    #[test]
    fn annotation_lifecycle() {
        let conn = scratch();
        let id = add_annotation(&conn, &sample_annotation("epubcfi(/6/4!/4/2,/1:0,/1:12)", "夜色渐深")).unwrap();

        let list = list_annotations(&conn, Some(1)).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].excerpt, "夜色渐深");
        assert_eq!(list[0].color.as_deref(), Some("#e0b34a"));
        assert_eq!(list[0].note, None);
        assert_eq!(list[0].book_title, "夜色", "书名要跟着出来，列表页才能显示出处");

        set_annotation_note(&conn, id, Some("这句好")).unwrap();
        // 改想法不该动高亮色
        let one = &list_annotations(&conn, Some(1)).unwrap()[0];
        assert_eq!(one.note.as_deref(), Some("这句好"));
        assert_eq!(one.color.as_deref(), Some("#e0b34a"));

        set_annotation_color(&conn, id, Some("#7aa2f7")).unwrap();
        let one = &list_annotations(&conn, Some(1)).unwrap()[0];
        assert_eq!(one.color.as_deref(), Some("#7aa2f7"));
        assert_eq!(one.note.as_deref(), Some("这句好"), "换色不该把想法抹掉");

        // 摘掉高亮、只留想法 —— 记录还在，只是不再是「高亮」
        set_annotation_color(&conn, id, None).unwrap();
        let one = &list_annotations(&conn, Some(1)).unwrap()[0];
        assert!(one.color.is_none());
        assert_eq!(one.note.as_deref(), Some("这句好"));

        delete_annotation(&conn, id).unwrap();
        assert!(list_annotations(&conn, None).unwrap().is_empty());
    }

    /// 列表可以只取一本书的；跨书时不串。
    #[test]
    fn annotations_can_be_scoped_to_one_book() {
        let conn = scratch();
        conn.execute(
            "INSERT INTO books (id, path, format, title, added_at) \
             VALUES (2, 'b.epub', 'epub', '第二本', 0)",
            [],
        )
        .unwrap();
        add_annotation(&conn, &sample_annotation("cfi-a", "第一本")).unwrap();
        let mut other = sample_annotation("cfi-b", "第二本");
        other.book_id = 2;
        add_annotation(&conn, &other).unwrap();

        assert_eq!(list_annotations(&conn, None).unwrap().len(), 2);
        let second = list_annotations(&conn, Some(2)).unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].excerpt, "第二本");
    }

    /// 角标三个数：一条「高亮 + 想法」在 highlights 和 notes 里**都算**，
    /// 所以 total 不等于两者之和 —— 这是刻意的，测试把它钉住。
    #[test]
    fn annotation_counts_do_not_pretend_to_add_up() {
        let conn = scratch();
        // ① 只高亮
        add_annotation(&conn, &sample_annotation("cfi-1", "只要高亮")).unwrap();
        // ② 高亮 + 想法
        let mut both = sample_annotation("cfi-2", "高亮加想法");
        both.note = Some("有想法");
        add_annotation(&conn, &both).unwrap();
        // ③ 只有想法（没高亮）
        let mut note_only = sample_annotation("cfi-3", "");
        note_only.note = Some("随手记一笔");
        note_only.color = None;
        add_annotation(&conn, &note_only).unwrap();
        // ④ 空白想法不该被算成一条笔记
        let mut blank = sample_annotation("cfi-4", "空笔记");
        blank.note = Some("   ");
        add_annotation(&conn, &blank).unwrap();

        let c = annotation_counts(&conn).unwrap();
        assert_eq!(c.total, 4);
        assert_eq!(c.highlights, 3);
        assert_eq!(c.notes, 2, "只算真写了字的");
        assert_eq!(c.books, 1);
    }

    /// 删书要把批注一起带走 —— 书都不在书库了，留着一条点不开的笔记没有意义。
    #[test]
    fn deleting_a_book_drops_its_annotations() {
        let conn = scratch();
        add_annotation(&conn, &sample_annotation("cfi-x", "会被带走")).unwrap();
        delete_book(&conn, 1).unwrap();
        assert!(list_annotations(&conn, None).unwrap().is_empty());
        assert_eq!(annotation_counts(&conn).unwrap().total, 0);
    }

    /// 会话也要跟着书走：统计页里的「读得最久的书」不能出现已删除的书。
    #[test]
    fn deleting_a_book_drops_its_sessions() {
        let conn = scratch();
        add_session(&conn, 1, now_ms(), 300, 0.0, 0.1).unwrap();
        delete_book(&conn, 1).unwrap();
        let s = reading_stats(&conn, 7).unwrap();
        assert_eq!(s.total_seconds, 0);
        assert!(s.top_books.is_empty());
    }

    // -----------------------------------------------------------------------
    // 版本迁移
    //
    // 这是用户**更新应用之后第一次开库**必经的一步，而在此之前一次都没测过 ——
    // 内存库是自己从头建表的，走不到 upgrade 那条分支里。
    // v4 又是这个项目第一次用 ALTER TABLE，风险全在这儿。
    // -----------------------------------------------------------------------

    /// 一个真的库文件（不是内存库）：`user_version` 与 ALTER 都是落到磁盘上的行为
    fn temp_db(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("bookshelf-db-{tag}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("bookshelf.db")
    }

    /// 按某个版本建一个**真**库文件，并塞上那个年代会有的数据
    fn old_db(path: &Path, version: i64) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();
        if version >= 2 {
            conn.execute_batch(SCHEMA_V2).unwrap();
        }
        if version >= 3 {
            conn.execute_batch(SCHEMA_V3).unwrap();
        }
        conn.execute_batch(&format!("PRAGMA user_version = {version}"))
            .unwrap();

        conn.execute(
            "INSERT INTO books (id, path, format, title, author, size, mtime, added_at) \
             VALUES (1, 'a.epub', 'epub', '夜色', '某人', 12345, 999, 100)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO progress (book_id, locator, percent, updated_at) \
             VALUES (1, 'cfi-a', 0.42, 500)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO bookmarks (id, book_id, locator, label, percent, created_at) \
             VALUES (1, 1, 'cfi-b', '这里', 0.5, 600)",
            [],
        )
        .unwrap();
        if version >= 3 {
            conn.execute("INSERT INTO tags (id, name, created_at) VALUES (1, '科幻', 700)", [])
                .unwrap();
            conn.execute(
                "INSERT INTO book_tags (book_id, tag_id, added_at) VALUES (1, 1, 700)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO annotations \
                   (id, book_id, locator, excerpt, note, created_at, updated_at) \
                 VALUES (1, 1, 'cfi-c', '摘一句', '想法', 800, 800)",
                [],
            )
            .unwrap();
        }
        conn.execute("INSERT INTO settings (key, value) VALUES ('theme', 'sepia')", [])
            .unwrap();
    }

    /// v3 的老库用真正那扇门打开：升到 v4、老数据一条不少、新加的东西真能用
    #[test]
    fn opening_an_old_v3_database_upgrades_it_without_losing_anything() {
        let path = temp_db("upgrade-v3");
        old_db(&path, 3);

        let conn = open(&path).unwrap();

        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, 4, "v3 的库没升到 v4");

        let one = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
        assert_eq!(one("SELECT COUNT(*) FROM books WHERE id = 1"), 1);
        assert_eq!(one("SELECT COUNT(*) FROM progress WHERE book_id = 1"), 1);
        assert_eq!(one("SELECT COUNT(*) FROM bookmarks WHERE book_id = 1"), 1);
        assert_eq!(one("SELECT COUNT(*) FROM book_tags WHERE book_id = 1"), 1);
        assert_eq!(one("SELECT COUNT(*) FROM annotations WHERE book_id = 1"), 1);
        let title: String = conn
            .query_row("SELECT title FROM books WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(title, "夜色");
        let pct: f64 = conn
            .query_row("SELECT percent FROM progress WHERE book_id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pct, 0.42, "阅读进度在迁移里被动了");
        let theme: String = conn
            .query_row("SELECT value FROM settings WHERE key = 'theme'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(theme, "sepia", "设置项在迁移里丢了");

        // 新加的东西真能用 —— 不是「列建了但写不进去」
        conn.execute(
            "UPDATE books SET hash = 'h1', hash_size = 12345, hash_mtime = 999 WHERE id = 1",
            [],
        )
        .unwrap();
        conn.execute("UPDATE bookmarks SET uid = 'u1' WHERE id = 1", []).unwrap();
        conn.execute("UPDATE annotations SET uid = 'u2' WHERE id = 1", []).unwrap();
        conn.execute(
            "INSERT INTO sync_tombstones (kind, uid, deleted_at) VALUES ('bookmark', 'u9', 1)",
            [],
        )
        .unwrap();
    }

    /// 升到一半被杀：列加上了、版本号还没写。下次开库要能接着做完，
    /// 而不是报 `duplicate column name` 把整库报废
    #[test]
    fn a_half_finished_migration_can_be_resumed() {
        let path = temp_db("half-done");
        old_db(&path, 3);
        // 手工摆出那次中断现场：v4 的列加了一部分，user_version 还停在 3
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("ALTER TABLE books ADD COLUMN hash TEXT").unwrap();
            conn.execute_batch("ALTER TABLE bookmarks ADD COLUMN uid TEXT").unwrap();
        }

        let conn = open(&path).unwrap();
        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, 4, "半途中断的迁移没有接着做完");
        let cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(books)").unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(1)).unwrap();
            rows.filter_map(|r| r.ok()).collect()
        };
        assert_eq!(
            cols.iter().filter(|c| c.as_str() == "hash").count(),
            1,
            "books.hash 被加了两次 —— 真机上这就是「库打不开」"
        );
        for want in ["hash_size", "hash_mtime"] {
            assert!(cols.iter().any(|c| c == want), "缺列：{want}");
        }
        let title: String = conn
            .query_row("SELECT title FROM books WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(title, "夜色");
    }

    /// v1 的老库也要能一路跳到 v4（跨版本，不是只升一级）
    #[test]
    fn opening_a_v1_database_walks_all_the_way_up() {
        let path = temp_db("upgrade-v1");
        old_db(&path, 1);
        let conn = open(&path).unwrap();

        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, 4);
        for table in ["book_fts", "tags", "reading_sessions", "annotations", "sync_tombstones"] {
            let n: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE name = ?1",
                    [table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "v1 升上来之后缺表：{table}");
        }
        let title: String = conn
            .query_row("SELECT title FROM books WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(title, "夜色");
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM bookmarks", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    /// 再开一次不能再跑一遍升级（跑过了就跳过），数据也不该动
    #[test]
    fn opening_the_same_database_twice_changes_nothing() {
        let path = temp_db("twice");
        old_db(&path, 3);
        drop(open(&path).unwrap());

        let conn = open(&path).unwrap();
        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, 4);
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM bookmarks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
    }
}
