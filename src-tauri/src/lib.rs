mod cover;
mod db;
mod scanner;
mod text;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use db::{Book, Bookmark};
use rusqlite::Connection;
use serde::Serialize;
use tauri::{Manager, State};

type Res<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub struct AppState {
    db: Mutex<Connection>,
    covers: PathBuf,
}

fn db_lock(state: &AppState) -> Res<MutexGuard<'_, Connection>> {
    state.db.lock().map_err(|_| "书库数据库忙".to_string())
}

fn book_path(state: &AppState, id: i64) -> Res<String> {
    let conn = db_lock(state)?;
    let book = db::get_book(&conn, id).map_err(err)?;
    Ok(book.ok_or_else(|| "书不存在".to_string())?.path)
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct ScanSummary {
    added: usize,
    updated: usize,
    indexed: usize,
    failed: usize,
}

impl ScanSummary {
    fn merge(&mut self, other: ScanSummary) {
        self.added += other.added;
        self.updated += other.updated;
        self.indexed += other.indexed;
        self.failed += other.failed;
    }
}

/// 扫描目录 → 入库。EPUB 顺带读内嵌元数据与封面；已有封面的书不再重复解包。
fn ingest(state: &AppState, root: &str) -> Res<ScanSummary> {
    let mut summary = ScanSummary {
        indexed: 0,
        ..Default::default()
    };
    for file in scanner::scan(Path::new(root)) {
        summary.indexed += 1;

        let existing = {
            let conn = db_lock(state)?;
            db::find_by_path(&conn, &file.path).map_err(err)?
        };
        let needs_meta = existing.map(|(_, has_cover)| !has_cover).unwrap_or(true);

        let mut title = file.title.clone();
        let mut author = file.author.clone();
        let mut cover: Option<(String, Vec<u8>)> = None;

        if needs_meta && file.format == "epub" {
            match std::fs::read(&file.path) {
                Ok(data) => {
                    if let Some(meta) = cover::read_epub(&data) {
                        if let Some(t) = meta.title.filter(|t| !t.trim().is_empty()) {
                            title = t;
                        }
                        if let Some(a) = meta.author.filter(|a| !a.trim().is_empty()) {
                            author = Some(a);
                        }
                        cover = meta.cover;
                    }
                }
                Err(_) => summary.failed += 1,
            }
        }

        let (id, is_new) = {
            let conn = db_lock(state)?;
            db::upsert_book(
                &conn,
                &file.path,
                &file.format,
                &title,
                author.as_deref(),
                file.size,
                file.mtime,
            )
            .map_err(err)?
        };
        if is_new {
            summary.added += 1;
        } else {
            summary.updated += 1;
        }

        if let Some((ext, bytes)) = cover {
            let name = format!("{id}.{ext}");
            if std::fs::write(state.covers.join(&name), &bytes).is_ok() {
                let conn = db_lock(state)?;
                db::set_cover(&conn, id, Some(&name)).map_err(err)?;
            }
        }
    }
    Ok(summary)
}

#[tauri::command]
fn list_books(state: State<'_, AppState>) -> Res<Vec<Book>> {
    let conn = db_lock(&state)?;
    db::list_books(&conn).map_err(err)
}

#[tauri::command]
fn open_book(state: State<'_, AppState>, id: i64) -> Res<Book> {
    let conn = db_lock(&state)?;
    db::touch_book(&conn, id).map_err(err)?;
    db::get_book(&conn, id)
        .map_err(err)?
        .ok_or_else(|| "书不存在".to_string())
}

#[tauri::command]
fn list_scan_dirs(state: State<'_, AppState>) -> Res<Vec<String>> {
    let conn = db_lock(&state)?;
    db::list_scan_dirs(&conn).map_err(err)
}

#[tauri::command]
fn add_scan_dir(state: State<'_, AppState>, path: String) -> Res<ScanSummary> {
    {
        let conn = db_lock(&state)?;
        db::add_scan_dir(&conn, &path).map_err(err)?;
    }
    ingest(&state, &path)
}

#[tauri::command]
fn remove_scan_dir(state: State<'_, AppState>, path: String) -> Res<Vec<Book>> {
    let conn = db_lock(&state)?;
    db::remove_scan_dir(&conn, &path).map_err(err)?;
    db::list_books(&conn).map_err(err)
}

#[tauri::command]
fn rescan_all(state: State<'_, AppState>) -> Res<ScanSummary> {
    let dirs = {
        let conn = db_lock(&state)?;
        db::list_scan_dirs(&conn).map_err(err)?
    };
    let mut total = ScanSummary::default();
    for dir in dirs {
        total.merge(ingest(&state, &dir)?);
    }
    Ok(total)
}

/// 只从书库移除索引，不动硬盘上的原文件（引用式书库的核心承诺）。
#[tauri::command]
fn remove_book(state: State<'_, AppState>, id: i64) -> Res<Vec<Book>> {
    let conn = db_lock(&state)?;
    db::delete_book(&conn, id).map_err(err)?;
    db::list_books(&conn).map_err(err)
}

#[tauri::command]
fn read_book_bytes(state: State<'_, AppState>, id: i64) -> Res<tauri::ipc::Response> {
    let path = book_path(&state, id)?;
    let bytes = std::fs::read(&path).map_err(|e| format!("读取文件失败：{e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
fn read_book_text(state: State<'_, AppState>, id: i64) -> Res<String> {
    let path = book_path(&state, id)?;
    let bytes = std::fs::read(&path).map_err(|e| format!("读取文件失败：{e}"))?;
    Ok(text::decode(&bytes))
}

/// 无封面时返回空字节流。`Option<Response>` 不满足 Tauri 的 IPC trait 约束，
/// 所以"没有"用零长度表示。
#[tauri::command]
fn get_cover(state: State<'_, AppState>, id: i64) -> Res<tauri::ipc::Response> {
    let name = {
        let conn = db_lock(&state)?;
        db::get_cover_path(&conn, id).map_err(err)?
    };
    let empty = || tauri::ipc::Response::new(Vec::new());
    let Some(name) = name else { return Ok(empty()) };
    match std::fs::read(state.covers.join(name)) {
        Ok(bytes) => Ok(tauri::ipc::Response::new(bytes)),
        Err(_) => Ok(empty()),
    }
}

#[tauri::command]
fn save_progress(
    state: State<'_, AppState>,
    id: i64,
    locator: Option<String>,
    percent: f64,
) -> Res<()> {
    let conn = db_lock(&state)?;
    db::save_progress(&conn, id, locator.as_deref(), percent.clamp(0.0, 1.0)).map_err(err)
}

#[tauri::command]
fn list_bookmarks(state: State<'_, AppState>, id: i64) -> Res<Vec<Bookmark>> {
    let conn = db_lock(&state)?;
    db::list_bookmarks(&conn, id).map_err(err)
}

#[tauri::command]
fn add_bookmark(
    state: State<'_, AppState>,
    id: i64,
    locator: String,
    label: Option<String>,
    percent: f64,
) -> Res<i64> {
    let conn = db_lock(&state)?;
    db::add_bookmark(&conn, id, &locator, label.as_deref(), percent).map_err(err)
}

#[tauri::command]
fn delete_bookmark(state: State<'_, AppState>, bookmark_id: i64) -> Res<()> {
    let conn = db_lock(&state)?;
    db::delete_bookmark(&conn, bookmark_id).map_err(err)
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> Res<HashMap<String, String>> {
    let conn = db_lock(&state)?;
    Ok(db::list_settings(&conn).map_err(err)?.into_iter().collect())
}

#[tauri::command]
fn set_setting(state: State<'_, AppState>, key: String, value: String) -> Res<()> {
    let conn = db_lock(&state)?;
    db::set_setting(&conn, &key, &value).map_err(err)
}

/// 数据目录跟着 exe 走 —— 便携版把文件夹拷到哪，书架和进度就跟到哪。
fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| app.path().app_data_dir().unwrap_or_else(|_| PathBuf::from(".")))
        .join("data")
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = data_dir(app.handle());
            let covers = dir.join("covers");
            std::fs::create_dir_all(&covers)?;
            let conn = db::open(&dir.join("library.db"))?;
            app.manage(AppState {
                db: Mutex::new(conn),
                covers,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_books,
            open_book,
            list_scan_dirs,
            add_scan_dir,
            remove_scan_dir,
            rescan_all,
            remove_book,
            read_book_bytes,
            read_book_text,
            get_cover,
            save_progress,
            list_bookmarks,
            add_bookmark,
            delete_bookmark,
            get_settings,
            set_setting,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
