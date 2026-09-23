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
    Ok(conn)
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

pub fn delete_book(conn: &Connection, id: i64) -> rusqlite::Result<()> {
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
