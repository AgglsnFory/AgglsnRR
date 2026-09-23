mod convert;
mod cover;
mod db;
mod markup;
mod mobi;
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
    /// Calibre 转换产物的缓存目录（见 convert.rs）
    converted: PathBuf,
}

fn db_lock(state: &AppState) -> Res<MutexGuard<'_, Connection>> {
    state.db.lock().map_err(|_| "书库数据库忙".to_string())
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

/// 扫描目录 → 入库。
///
/// EPUB / MOBI / AZW3 能**就地**解出内嵌元数据与封面；DOC 之类要转完才有
/// —— 那属于「打开时」的事，不放进扫描阶段（否则加一个装满 word 文档的目录
/// 会卡到用户以为程序死了）。已有封面的书不再重复解包。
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

        let embedded = matches!(file.format.as_str(), "epub" | "mobi" | "azw3" | "azw" | "prc");
        if needs_meta && embedded {
            match std::fs::read(&file.path) {
                Ok(data) => {
                    // EPUB 是 zip+OPF，MOBI 家族是 PalmDB+EXTH，两套解析各管一段。
                    // MOBI 那支先按**内容**确认一次：扩展名会骗人，
                    // 一个后缀写 .azw 的文件里完全可能是别的东西。
                    let meta = if file.format == "epub" {
                        cover::read_epub(&data).map(|m| (m.title, m.author, m.cover))
                    } else if mobi::is_mobi(&data) {
                        mobi::read_mobi(&data).map(|m| (m.title, m.author, m.cover))
                    } else {
                        None
                    };
                    if let Some((t, a, c)) = meta {
                        if let Some(t) = t.filter(|t| !t.trim().is_empty()) {
                            title = t;
                        }
                        if let Some(a) = a.filter(|a| !a.trim().is_empty()) {
                            author = Some(a);
                        }
                        cover = c;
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

/// 取一本书的 (原文件路径, 格式, mtime)。
fn source_of(state: &AppState, id: i64) -> Res<(String, String, i64)> {
    let conn = db_lock(state)?;
    db::get_source(&conn, id)
        .map_err(err)?
        .ok_or_else(|| "书不存在".to_string())
}

/// 真正喂给阅读引擎的字节流。
///
/// 需要转换的格式走缓存 —— 这里**不做转换**。转换要好几秒，塞进「读字节」
/// 这个纯粹的动作里，调用方就分不清自己是在读盘还是在等 Calibre，
/// 也没法给出「正在转换…」的界面。转换统一由 `prepare_book` 负责。
fn payload(state: &AppState, id: i64) -> Res<Vec<u8>> {
    let (path, format, mtime) = source_of(state, id)?;
    let target = if convert::needs_convert(&format) {
        let file = convert::cache_file(&state.converted, id, mtime);
        if !file.is_file() {
            return Err("这本书还没有转换完成".to_string());
        }
        file
    } else {
        PathBuf::from(path)
    };
    std::fs::read(&target).map_err(|e| format!("读取文件失败：{e}"))
}

#[tauri::command]
fn read_book_bytes(state: State<'_, AppState>, id: i64) -> Res<tauri::ipc::Response> {
    Ok(tauri::ipc::Response::new(payload(&state, id)?))
}

#[tauri::command]
fn read_book_text(state: State<'_, AppState>, id: i64) -> Res<String> {
    let (path, format, _) = source_of(&state, id)?;
    let bytes = std::fs::read(&path).map_err(|e| format!("读取文件失败：{e}"))?;
    let text = text::decode(&bytes);
    // HTML / Markdown 先剥标记。这一层刻意放在后端：Phase 2 的全文检索要拿
    // 「已经剥好的正文」建索引，两处共用一份实现，才不会出现
    //「搜得到的字、阅读时看不到」这种鬼故事。
    Ok(match format.as_str() {
        "html" | "htm" => markup::html_to_text(&text),
        "md" | "markdown" => markup::md_to_text(&text),
        _ => text,
    })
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PrepareResult {
    /// `native` = 原生就能读；`cached` = 命中已有缓存；`converted` = 这次刚转完
    state: String,
    /// 本次实际用到的转换器路径（供设置页展示「引擎来自哪里」）
    converter: Option<String>,
}

/// 打开前的准备。原生格式直接返回；需要转换的在这里同步转完再返回。
///
/// 标 `async` 是必须的：Calibre 冷启动要几秒，普通命令跑在主线程上，
/// 会把整个界面冻住 —— 用户看到的就是「点了书没反应」。
///
/// ⚠️ 缓存的失效判据是**库里的 mtime**，而这个 mtime 只在扫描时更新。
/// 所以「改了 docx 但没重新扫描」会继续吃到旧产物 —— 这是引用式书库
/// 一贯的语义（书库是快照，改动靠重新扫描拾取），不是这里的疏漏，
/// 设置页有「重新扫描」按钮。刻意不用源文件的实时 mtime：
/// 网盘/备份客户端会常常 touch mtime，那样会变成每次打开都重转一遍。
#[tauri::command(async)]
fn prepare_book(state: State<'_, AppState>, id: i64) -> Res<PrepareResult> {
    let (path, format, mtime) = source_of(&state, id)?;

    if !convert::needs_convert(&format) {
        return Ok(PrepareResult {
            state: "native".to_string(),
            converter: None,
        });
    }

    let cached = convert::cache_file(&state.converted, id, mtime);
    if cached.is_file() {
        return Ok(PrepareResult {
            state: "cached".to_string(),
            converter: None,
        });
    }

    let exe = convert::find().ok_or_else(|| {
        format!(
            "{} 要先转成 EPUB 才能读，但没有检测到 Calibre。\n\
             装上 Calibre 后重开本应用即可（下载：{}）。\n\
             装在非常规位置的话，设环境变量 BOOKSHELF_CALIBRE 指向 ebook-convert 也行。",
            format.to_uppercase(),
            convert::DOWNLOAD
        )
    })?;

    convert::convert(&exe, &path, &cached)?;
    Ok(PrepareResult {
        state: "converted".to_string(),
        converter: Some(exe.to_string_lossy().into_owned()),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConverterStatus {
    available: bool,
    path: Option<String>,
    /// 需要转换才能读的扩展名 —— 设置页直接展示，避免与后端列表漂移
    formats: Vec<String>,
    download: String,
}

#[tauri::command]
fn converter_status() -> ConverterStatus {
    let found = convert::find();
    ConverterStatus {
        available: found.is_some(),
        path: found.map(|p| p.to_string_lossy().into_owned()),
        formats: convert::CONVERTIBLE.iter().map(|s| s.to_string()).collect(),
        download: convert::DOWNLOAD.to_string(),
    }
}

/// 清空转换缓存。纯缓存，删掉只会让下次打开重转一遍。
#[tauri::command]
fn clear_converter_cache(state: State<'_, AppState>) -> Res<usize> {
    let mut removed = 0;
    if let Ok(entries) = std::fs::read_dir(&state.converted) {
        for entry in entries.flatten() {
            if std::fs::remove_file(entry.path()).is_ok() {
                removed += 1;
            }
        }
    }
    Ok(removed)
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
            let converted = dir.join("converted");
            std::fs::create_dir_all(&covers)?;
            std::fs::create_dir_all(&converted)?;

            // 收尾上一次异常退出留下的 `.part`。它们是没转完的半成品，
            // 复用会让用户每次打开都失败（见 convert::convert 的注释）。
            if let Ok(entries) = std::fs::read_dir(&converted) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().map(|e| e == "part").unwrap_or(false) {
                        let _ = std::fs::remove_file(path);
                    }
                }
            }

            let conn = db::open(&dir.join("library.db"))?;
            app.manage(AppState {
                db: Mutex::new(conn),
                covers,
                converted,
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
            prepare_book,
            converter_status,
            clear_converter_cache,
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
