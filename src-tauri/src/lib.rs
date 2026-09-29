mod ai;
mod comic;
mod convert;
mod cover;
mod db;
mod dict;
mod extract;
mod markup;
mod mobi;
mod scanner;
mod search;
mod sync;
mod text;
mod tts;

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
    /// 漫画包（CBZ / CBR）解压出来的图片缓存目录（见 comic.rs）。
    /// 和 `converted` 一样是纯产物 —— 删掉只会让下次打开慢一点
    comic: PathBuf,
    /// 词典库（dict.db）。与书库分开：词典是可替换的参考资料，
    /// 几十万条、几十 MB，不该混进用户自己的数据里
    dict: Mutex<Connection>,
    /// 放词典源文件的目录（`data/dict`）。设置页在这里找现成的 TSV，
    /// 让用户不必自己去翻文件系统
    dict_dir: PathBuf,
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
    ingest_files(state, scanner::scan(Path::new(root)))
}

/// 把一批**已经认出来的文件**收进书库。扫目录与「添加图书」共用这一段。
///
/// 分成两个函数是因为两者的**来源**不同 —— 一个是遍历目录、一个是用户点中的
/// 那几个文件；但「怎么入库」必须完全一致，各写一份迟早会出现「扫目录进来的和
/// 单本添加进来的同一本书，元数据不一样」这种查起来极烦的偏差。
///
/// `failed` 计的是「读不到、因此没解出元数据」的那几个：书照样进库（书名退回
/// 文件名、封面留空），但用户有权知道有几本没解全。
fn ingest_files<I>(state: &AppState, files: I) -> Res<ScanSummary>
where
    I: IntoIterator<Item = scanner::ScannedFile>,
{
    let mut summary = ScanSummary {
        indexed: 0,
        ..Default::default()
    };
    for file in files {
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
        let is_comic = matches!(file.format.as_str(), "cbz" | "cbr");
        if needs_meta && is_comic {
            // 漫画包里没有元数据（书名就是文件名），封面就是第一张图。
            // 单独走一路是因为它要的是**路径**而不是字节 —— RAR 只能从文件流里解，
            // 而且这里只挑一张读，不该把整个包先读进内存。
            cover = comic::cover(Path::new(&file.path));
        } else if needs_meta && embedded {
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

/// 「添加图书」：只把**选中的那几个文件**收进书库，**不扫描它们所在的目录**。
///
/// 与 `add_scan_dir` 是两条路，区别不只是快慢：
/// - `add_scan_dir` 是「把这个文件夹里的书都找出来」，会递归整棵目录树，
///   而且从此那个目录每次重扫都算数 —— 你把其中一本挪走，它就变成「失效图书」；
/// - 这条只认你点的那几个文件，目录与书库之间**不留任何绑定**。
///   想加一本放在「下载」里的书，不必为此把整个下载文件夹索引一遍。
///
/// 去重按**路径**，与扫描完全一致：同一个文件先单本添加、后又被目录扫到，
/// 只会更新那一条，不会变成两本。
#[tauri::command]
fn add_book_files(state: State<'_, AppState>, paths: Vec<String>) -> Res<ScanSummary> {
    let mut files = Vec::new();
    let mut rejected = 0;
    for path in &paths {
        match scanner::one(Path::new(path)) {
            Some(file) => files.push(file),
            // 目录、不支持的格式、读不到 —— 记一笔就好，别静默跳过：
            // 用户选了 5 个只进来 3 个，他得知道另外 2 个是怎么回事
            None => rejected += 1,
        }
    }
    let mut summary = ingest_files(&state, files)?;
    summary.failed += rejected;
    Ok(summary)
}

/// 用系统默认浏览器打开一个外链（划词浮层上的「网上探索」）。
///
/// ## 为什么只放行 http / https
/// 这条命令能做的只有「把一个地址交给系统」，但它同时是前端**能拉起任意东西**
/// 的一个口子。所以只认 http / https：`file:` / `javascript:` / 各家的私有协议
/// 一律拒绝 —— 一个拼错的搜索词不该有机会变成"打开本机某个文件"。
///
/// ## 为什么还要挡字符
/// Windows 那条路必须过 `cmd /c start`，而 cmd 会**重新解析**自己的命令行，
/// `& | ^ "` 在里面不是普通字符。域名加百分号编码的查询串本来用不到它们，
/// 与其去琢磨怎么转义，直接挡掉更省心。
/// ⚠️ 所以搜索地址里**只能有一个查询参数** —— 以后想拼 `&` 加第二个参数，
/// 就得先把这条路改成不经 cmd 的方式（如 `ShellExecuteW`）。
///
/// `quiet()` 是必须的：从 GUI 进程起 `cmd.exe` 不给 `CREATE_NO_WINDOW`
/// 会闪一下黑框。
///
/// 为什么不在前端直接 `window.open`：WebView2 里的新窗口归壳管，
/// 默认既不开系统浏览器、也不开新窗口，只会什么都没发生。
#[tauri::command]
fn open_external(url: String) -> Res<()> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("只允许打开 http / https 链接".to_string());
    }
    if url.chars().any(|c| c.is_control() || matches!(c, '"' | '&')) {
        return Err("链接里有不安全的字符，已拒绝打开".to_string());
    }

    let mut cmd;
    #[cfg(target_os = "windows")]
    {
        // `start` 会把**第一个**带引号的参数当作窗口标题，所以补一个空标题占位；
        // 参数整体作为一个 arg 交给 Rust 转义，不经我们拼字符串
        cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "start", "", &url]);
    }
    #[cfg(target_os = "macos")]
    {
        cmd = std::process::Command::new("open");
        cmd.arg(&url);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        cmd = std::process::Command::new("xdg-open");
        cmd.arg(&url);
    }

    convert::quiet(&mut cmd);
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("打不开浏览器：{e}"))
}

/// 只从书库移除索引，不动硬盘上的原文件（引用式书库的核心承诺）。
/// 删一本书，并顺手收掉它留在磁盘上的两份缓存：封面图与转换产物。
///
/// 为什么要把「删记录」和「清缓存」绑在一起：以前只删数据库那一行，
/// 封面就一直躺在 data/covers/ 里没人认领 —— 删十本书就多十个孤儿文件。
/// 「清理失效图书」这种一次删几十本的操作，会把这些孤儿一次性放大。
///
/// 缓存文件删不掉不算失败（可能正被别的进程占用）：那只是留个垃圾文件，
/// 而记录该删还得删。所以这里对 remove_file 的返回值故意不处理。
fn purge_one(state: &AppState, conn: &Connection, id: i64) -> Res<()> {
    let cover = db::cover_path_of(conn, id).map_err(err)?;
    let source = db::get_source(conn, id).map_err(err)?;
    db::delete_book(conn, id).map_err(err)?;
    if let Some(path) = cover {
        let _ = std::fs::remove_file(path);
    }
    if let Some((_, format, mtime)) = source {
        if convert::needs_convert(&format) {
            let _ = std::fs::remove_file(convert::cache_file(&state.converted, id, mtime));
        }
    }
    Ok(())
}

#[tauri::command]
fn remove_book(state: State<'_, AppState>, id: i64) -> Res<Vec<Book>> {
    let conn = db_lock(&state)?;
    purge_one(&state, &conn, id)?;
    db::list_books(&conn).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CleanupReport {
    /// 清掉了几本
    removed: usize,
    /// 被清掉的都是哪些（标题，供提示语里报数用）
    titles: Vec<String>,
}

/// 列出源文件已经不在的书。纯查询，不改任何东西。
#[tauri::command]
fn missing_books(state: State<'_, AppState>) -> Res<Vec<db::MissingBook>> {
    let conn = db_lock(&state)?;
    db::missing_books(&conn).map_err(err)
}

/// 清掉源文件已经不在的书。
///
/// 刻意**不做成「扫描时自动清理」**：扫描是为了「发现新书」，
/// 顺手删东西是两件事混在一起 —— 网盘同步到一半、移动硬盘没插的时候，
/// 一次自动扫描就能把整柜书的记录（含书签与阅读进度）清空。
/// 所以它必须是一个用户主动按的按钮，且中间隔着一次确认。
#[tauri::command]
fn clean_missing_books(state: State<'_, AppState>) -> Res<CleanupReport> {
    let conn = db_lock(&state)?;
    let gone = db::missing_books(&conn).map_err(err)?;
    // 先把 id 收全再动手：purge_one 会写库，边查边删会把上面那个查询的游标搅乱
    let mut titles = Vec::with_capacity(gone.len());
    for book in gone {
        purge_one(&state, &conn, book.id)?;
        titles.push(book.title);
    }
    Ok(CleanupReport {
        removed: titles.len(),
        titles,
    })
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

// ---------- 全文检索 ----------

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct IndexReport {
    indexed: usize,
    /// 源文件没变过、沿用已有索引
    skipped: usize,
    failed: usize,
    /// 没建成的书与原因（前端列给用户看，否则「失败 3 本」等于没说）
    problems: Vec<IndexProblem>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IndexProblem {
    title: String,
    reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IndexStatus {
    books: i64,
    indexed: i64,
    chars: i64,
}

/// 建立 / 增量更新全文索引。
///
/// `force = true` 忽略已有索引全部重抽（抽文本的规则改过之后需要它）。
///
/// 标 `async`：一本几百页的书要解压、剥标记、逐字切词，全库几十本可能跑上
/// 半分钟。普通命令跑在主线程会把界面冻住 —— 那正是「点了没反应」的成因。
/// 前端这边 await 期间显示进度文案即可；这里刻意不做进度事件：
/// 建索引是低频动作，为它加一套事件通道不划算。
#[tauri::command(async)]
fn build_index(state: State<'_, AppState>, force: bool) -> Res<IndexReport> {
    let (sources, known) = {
        let conn = db_lock(&state)?;
        let sources = db::list_sources(&conn).map_err(err)?;
        let known: HashMap<i64, i64> = db::indexed_mtimes(&conn).map_err(err)?.into_iter().collect();
        (sources, known)
    };

    let mut report = IndexReport::default();
    for (id, path, format, title, mtime) in sources {
        if !force && known.get(&id) == Some(&mtime) {
            report.skipped += 1;
            continue;
        }

        // 需要转换的格式：吃的是 Calibre 的产物，而不是原文件。
        // 没转过就跳过并说明 —— 这里**不**顺手触发转换：
        // 那会把「建索引」变成「逐本等 Calibre」，几十本书要等很久，
        // 而且用户完全不知道慢在哪。
        let target = if convert::needs_convert(&format) {
            let cached = convert::cache_file(&state.converted, id, mtime);
            if cached.is_file() {
                cached
            } else {
                report.failed += 1;
                report.problems.push(IndexProblem {
                    title,
                    reason: "还没转换过：先打开一次这本书，再回来建索引".to_string(),
                });
                continue;
            }
        } else {
            PathBuf::from(&path)
        };

        match extract::from_file(&target) {
            Ok(text) => {
                let seg = search::tokenize(&text);
                let chars = search::char_count(&text);
                let conn = db_lock(&state)?;
                db::save_book_text(&conn, id, mtime, chars, &seg).map_err(err)?;
                report.indexed += 1;
            }
            Err(reason) => {
                report.failed += 1;
                report.problems.push(IndexProblem { title, reason });
            }
        }
    }
    Ok(report)
}

#[tauri::command]
fn index_status(state: State<'_, AppState>) -> Res<IndexStatus> {
    let conn = db_lock(&state)?;
    let (books, indexed, chars) = db::index_stats(&conn).map_err(err)?;
    Ok(IndexStatus {
        books,
        indexed,
        chars,
    })
}

/// 清空索引。纯产物：删掉只是下次要重建，书和阅读进度都不动。
#[tauri::command]
fn clear_index(state: State<'_, AppState>) -> Res<usize> {
    let conn = db_lock(&state)?;
    db::clear_book_text(&conn).map_err(err)
}

/// 全文检索。按书聚合，每本给一段最佳片段。
///
/// 查询串在这里才拼成 FTS5 的 MATCH 表达式（见 search::to_match）——
/// 拼装规则属于后端知识，不该泄漏到前端去。
#[tauri::command]
fn search_library(
    state: State<'_, AppState>,
    query: String,
    limit: Option<u32>,
) -> Res<Vec<db::SearchHit>> {
    let Some(match_query) = search::to_match(&query) else {
        return Ok(Vec::new());
    };
    let conn = db_lock(&state)?;
    let mut hits = db::search_books(&conn, &match_query, limit.unwrap_or(80) as i64).map_err(err)?;
    // snippet 吐出来的是索引文本（汉语之间插了空格），还原成人读的样子。
    // 高亮标记原样留着，前端按标记切段渲染。
    for h in &mut hits {
        h.fragment = search::untokenize(&h.fragment);
    }
    Ok(hits)
}

#[tauri::command]
fn list_bookmarks(state: State<'_, AppState>, id: i64) -> Res<Vec<Bookmark>> {
    let conn = db_lock(&state)?;
    db::list_bookmarks(&conn, id).map_err(err)
}

// ---------- 离线词典 ----------

fn dict_lock(state: &AppState) -> Res<MutexGuard<'_, Connection>> {
    state.dict.lock().map_err(|_| "词典库忙".to_string())
}

#[tauri::command]
fn dict_status(state: State<'_, AppState>) -> Res<dict::DictStatus> {
    let conn = dict_lock(&state)?;
    dict::status(&conn).map_err(err)
}

/// 导入一部词典（stardict2tsv.py 转出来的 TSV）。
///
/// 标 `async`：几十万条要逐行解析 + 入库，几百毫秒到几秒 ——
/// 跑在主线程上界面会僵住。前端 await 期间显示「正在导入…」。
#[tauri::command(async)]
fn import_dict(state: State<'_, AppState>, path: String) -> Res<dict::DictReport> {
    let mut conn = dict_lock(&state)?;
    dict::import(&mut conn, Path::new(&path))
}

#[tauri::command]
fn remove_dict(state: State<'_, AppState>, book: String) -> Res<usize> {
    let conn = dict_lock(&state)?;
    dict::remove(&conn, &book).map_err(err)
}

/// 查词。查不到返回 null（不是错误）——「这个词词典里没有」是正常结果。
#[tauri::command]
fn lookup_word(state: State<'_, AppState>, word: String) -> Res<Option<dict::Lookup>> {
    let conn = dict_lock(&state)?;
    dict::lookup(&conn, &word).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DictFile {
    name: String,
    path: String,
    bytes: i64,
}

/// 扫 `data/dict` 下现成的词典源文件。
///
/// 有这一层是因为「让用户自己去文件管理器里翻出一个 tsv」是个很差的体验：
/// 词典文件是应用自己的一次性数据，放在应用的数据目录里、直接列出来点一下就能用，
/// 才是它该有的样子。
#[tauri::command]
fn list_dict_files(state: State<'_, AppState>) -> Res<Vec<DictFile>> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(&state.dict_dir) {
        Ok(e) => e,
        Err(_) => return Ok(out),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().map(|e| e.eq_ignore_ascii_case("tsv")) != Some(true) {
            continue;
        }
        let bytes = entry.metadata().map(|m| m.len() as i64).unwrap_or(0);
        out.push(DictFile {
            name: path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("词典")
                .to_string(),
            path: path.to_string_lossy().into_owned(),
            bytes,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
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
    // 先挂牌再删：删完那行就没了，uid 再也推不出来（见 sync::note_bookmark_deleted）
    sync::note_bookmark_deleted(&conn, bookmark_id).map_err(err)?;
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

// ---------------------------------------------------------------------------
// 标签
// ---------------------------------------------------------------------------

/// 标签名统一在这里收口：前后空白剔掉、空名字挡回去。
///
/// 只管首尾空白，**不动中间的** —— 「科幻 小说」里那个空格是用户敲的，
/// 换个字符他下次就找不到了。大小写也不用管：表上带了 COLLATE NOCASE。
fn clean_tag_name(name: &str) -> Res<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("标签名不能是空的".into());
    }
    if trimmed.chars().count() > 24 {
        return Err("标签名最多 24 个字".into());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
fn list_tags(state: State<'_, AppState>) -> Res<Vec<db::Tag>> {
    let conn = db_lock(&state)?;
    db::list_tags(&conn).map_err(err)
}

#[tauri::command]
fn create_tag(state: State<'_, AppState>, name: String) -> Res<db::Tag> {
    let name = clean_tag_name(&name)?;
    let conn = db_lock(&state)?;
    db::create_tag(&conn, &name).map_err(err)
}

#[tauri::command]
fn rename_tag(state: State<'_, AppState>, id: i64, name: String) -> Res<Vec<db::Tag>> {
    let name = clean_tag_name(&name)?;
    let conn = db_lock(&state)?;
    if db::tag_name_taken(&conn, &name, id).map_err(err)? {
        return Err(format!("已经有叫「{name}」的标签了"));
    }
    db::rename_tag(&conn, id, &name).map_err(err)?;
    db::list_tags(&conn).map_err(err)
}

#[tauri::command]
fn delete_tag(state: State<'_, AppState>, id: i64) -> Res<Vec<db::Tag>> {
    let conn = db_lock(&state)?;
    // 先挂牌：标签行一删，book_tags 跟着级联没了，那时再想知道
    // 「哪些书曾挂着它」就无从查起（见 sync::note_tag_deleted）
    sync::note_tag_deleted(&conn, id).map_err(err)?;
    db::delete_tag(&conn, id).map_err(err)?;
    db::list_tags(&conn).map_err(err)
}

/// 设置一本书的标签。传进来的名字就是这本书**最终**的标签集合。
#[tauri::command]
fn set_book_tags(state: State<'_, AppState>, book_id: i64, tags: Vec<String>) -> Res<Vec<db::Tag>> {
    let mut cleaned = Vec::with_capacity(tags.len());
    for raw in &tags {
        cleaned.push(clean_tag_name(raw)?);
    }
    let conn = db_lock(&state)?;
    // 同步要知道「哪个标签被去掉了」，而整体替换本身看不出差集 —— 先记下来
    sync::note_booktags_replaced(&conn, book_id, &cleaned).map_err(err)?;
    db::set_book_tags(&conn, book_id, &cleaned).map_err(err)?;
    db::list_tags(&conn).map_err(err)
}

// ---------------------------------------------------------------------------
// 阅读统计
// ---------------------------------------------------------------------------

/// 记一次阅读。时长是**前端**算出来的有效时长（用户真在翻页/动鼠标的那段），
/// 后端只负责存 —— 它看不到用户有没有在动，裁不了空闲。
#[tauri::command]
fn add_reading_session(
    state: State<'_, AppState>,
    book_id: i64,
    started_at: i64,
    seconds: i64,
    from_percent: f64,
    to_percent: f64,
) -> Res<()> {
    // 秒数下限挡在命令层：几秒的「误触」记进去只会让统计页多出一堆噪点
    if seconds < 5 {
        return Ok(());
    }
    let conn = db_lock(&state)?;
    db::add_session(&conn, book_id, started_at, seconds, from_percent, to_percent).map_err(err)?;
    Ok(())
}

#[tauri::command]
fn reading_stats(state: State<'_, AppState>, days: Option<i64>) -> Res<db::ReadingStats> {
    let conn = db_lock(&state)?;
    db::reading_stats(&conn, days.unwrap_or(14)).map_err(err)
}

// ---------------------------------------------------------------------------
// 批注（高亮 + 笔记）
// ---------------------------------------------------------------------------

#[tauri::command]
fn list_annotations(state: State<'_, AppState>, book_id: Option<i64>) -> Res<Vec<db::Annotation>> {
    let conn = db_lock(&state)?;
    db::list_annotations(&conn, book_id).map_err(err)
}

#[tauri::command]
fn annotation_counts(state: State<'_, AppState>) -> Res<db::AnnotationCounts> {
    let conn = db_lock(&state)?;
    db::annotation_counts(&conn).map_err(err)
}

/// 新建批注。
///
/// 参数刻意收成「一条记录该有的样子」，而不是拆成六个可选参数摆在命令签名里 ——
/// 六个 `Option<String>` 排在一起，前端漏传一个（或顺序传错）编译器一声不吭，
/// 症状是「笔记记到别人头上」，那种 bug 得靠肉眼翻数据才发现。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewAnnotationArgs {
    book_id: i64,
    locator: String,
    excerpt: String,
    note: Option<String>,
    color: Option<String>,
    chapter: Option<String>,
    percent: f64,
}

#[tauri::command]
fn add_annotation(state: State<'_, AppState>, item: NewAnnotationArgs) -> Res<db::Annotation> {
    if item.locator.trim().is_empty() {
        return Err("这条批注没有定位信息，存不了".into());
    }
    let has_text = item.color.is_some() || item.note.as_deref().is_some_and(|n| !n.trim().is_empty());
    if !has_text {
        return Err("既没有高亮也没有笔记内容".into());
    }

    let conn = db_lock(&state)?;
    let id = db::add_annotation(
        &conn,
        &db::NewAnnotation {
            book_id: item.book_id,
            locator: item.locator.trim(),
            excerpt: &item.excerpt,
            note: item.note.as_deref(),
            color: item.color.as_deref(),
            chapter: item.chapter.as_deref(),
            percent: item.percent,
        },
    )
    .map_err(err)?;

    // 回传完整记录（带书名），前端拿到就能直接画进列表，不必再拉一次全量
    db::list_annotations(&conn, Some(item.book_id))
        .map_err(err)?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "批注写入后读不回来".to_string())
}

#[tauri::command]
fn set_annotation_note(state: State<'_, AppState>, id: i64, note: Option<String>) -> Res<()> {
    // 空字符串等于「没写」—— 统一成 NULL，免得列表里冒出一条空白笔记
    let note = note.filter(|n| !n.trim().is_empty());
    let conn = db_lock(&state)?;
    db::set_annotation_note(&conn, id, note.as_deref()).map_err(err)
}

#[tauri::command]
fn set_annotation_color(state: State<'_, AppState>, id: i64, color: Option<String>) -> Res<()> {
    let conn = db_lock(&state)?;
    db::set_annotation_color(&conn, id, color.as_deref()).map_err(err)
}

#[tauri::command]
fn delete_annotation(state: State<'_, AppState>, id: i64) -> Res<()> {
    let conn = db_lock(&state)?;
    // 先挂牌再删：删完那行就没了，uid 再也推不出来（见 sync::note_annotation_deleted）
    sync::note_annotation_deleted(&conn, id).map_err(err)?;
    db::delete_annotation(&conn, id).map_err(err)
}

/// 把一段文本写到用户选定的路径（导出批注用）。
///
/// 路径来自前端弹的系统「另存为」对话框，这里**不自己拼任何目录** ——
/// 导出到哪儿是用户的权利，写死一个「导出目录」反而要人自己去翻它。
/// 返回写进去的字节数，前端拿它显示大小；失败时把操作系统的原话抛回去，
/// 比笼统的「导出失败」有用得多（十有八九是目录不存在或没有写权限）。
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Res<u64> {
    let path = Path::new(&path);
    if let Some(dir) = path.parent() {
        // 只挡「目录不存在」这一种最常见的手误。空 parent 说明是相对路径，
        // 那就不猜了，交给操作系统去报错。
        if !dir.as_os_str().is_empty() && !dir.is_dir() {
            return Err(format!("目录不存在：{}", dir.display()));
        }
    }
    std::fs::write(path, contents.as_bytes()).map_err(err)?;
    Ok(contents.len() as u64)
}

/// 系统语音库里有哪些声音（朗读用）。
///
/// 为什么绕开浏览器的 `speechSynthesis`：见 `tts.rs` 的文件头。
/// 一句话 —— WebView2 把语音服务裁掉了，`getVoices()` 永远是空的。
///
/// 返回空数组和返回 Err 是**两件不同的事**，界面得分开说：
/// 空数组 = 这台机器真的没装语音（可以去系统设置装）；
/// Err    = 连系统语音库都问不到（多半是引擎本身的问题）。
#[tauri::command]
fn tts_voices() -> Result<Vec<tts::Voice>, String> {
    tts::list_voices()
}

/// 把一段正文合成成 WAV 字节。
///
/// 返回的是**裸二进制**（`ipc::Response`）而不是 JSON —— 一段音频几百 KB 到几 MB，
/// 走 JSON 会变成一串数字的数组，光序列化就够界面卡一下；走这条路前端拿到的
/// 直接是 `ArrayBuffer`，一个字节都不用多翻。
///
/// 合成是阻塞的（要等 WinRT 那个异步操作真的完成），所以丢到 blocking 线程上跑，
/// 不能占着异步线程 —— 那会让别的命令跟着一起等。
#[tauri::command]
async fn tts_speak(
    text: String,
    voice_id: Option<String>,
    rate: f64,
) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        tts::synthesize(&text, voice_id.as_deref(), rate)
    })
    .await
    .map_err(|e| format!("朗读任务没能跑起来：{e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 打开一个漫画包（CBZ / CBR）：必要时先解压到缓存目录，再返回排好序的页列表。
///
/// **这一下会阻塞好几秒**（要把整包解开），所以丢到 blocking 线程上跑。
/// 不这么做的话，命令在异步线程上同步解压，整个 IPC 通道会跟着一起卡住 ——
/// 界面上连转圈都转不动。
///
/// 用 `AppHandle` 拿状态而不是 `State`：`State` 里的 `NonNull` 不是 `Send`，
/// 跨 `await` 是个坑；在 await 之前把要的东西 `clone` 出来最省心。
#[tauri::command]
async fn comic_open(app: tauri::AppHandle, path: String) -> Res<comic::ComicInfo> {
    let cache = app.state::<AppState>().comic.clone();
    tauri::async_runtime::spawn_blocking(move || comic::unpack(Path::new(&path), &cache))
        .await
        .map_err(|e| format!("漫画任务没能跑起来：{e}"))?
}

/// 取一页的图片字节。
///
/// 和朗读那条一样走**裸二进制**（`ipc::Response`）：一页几百 KB 到几 MB，
/// 走 JSON 会变成一串数字的数组，光序列化就够界面卡一下。
#[tauri::command]
fn comic_page(state: State<'_, AppState>, dir: String, name: String) -> Res<tauri::ipc::Response> {
    let bytes = comic::page_bytes(&dir, &name, &state.comic)?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 关书时清掉这本书的解压缓存。
///
/// 一本漫画解出来是几十上百 MB，看完不清的话，看十几本就能把磁盘吃掉几个 G。
/// 删的都是产物 —— 下次再打开这本书，多等几秒重新解一遍就是了。
#[tauri::command]
fn comic_close(state: State<'_, AppState>, dir: String) -> Res<()> {
    comic::drop_cache(&dir, &state.comic)
}

/// 划词问 AI。参数（地址 / Key / 模型）由前端从设置里读出来传进来 ——
/// 后端不存任何凭据，也就没有「凭据放哪儿」的问题。
///
/// 写成 async：reqwest 的异步客户端直接 await，不占线程。**不能**在这里
/// 持着 `State` 里的 `MutexGuard` 跨 await（那会让 future 不是 Send，编译不过），
/// 所以这个命令压根不碰数据库。
#[tauri::command]
async fn ai_chat(args: ai::AiChatArgs) -> Res<String> {
    ai::chat(args).await
}

// ---------------------------------------------------------------------------
// 多设备同步
// ---------------------------------------------------------------------------

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct FingerprintReport {
    /// 这一趟算好了几本
    done: usize,
    /// 还剩几本没指纹（这趟跑完仍未算的，含读失败的）
    left: usize,
    /// 没能算的书与原因
    problems: Vec<IndexProblem>,
}

/// 给还没指纹的书算内容指纹。
///
/// 为什么和「同步」分成两步：这一步要**读全文**，一本几百 MB 的漫画合集
/// 就是好几秒。而「同步」用户是按一下指望它立刻出结果的 —— 混在一起，
/// 按一下等十秒，谁也说不清是慢还是卡死了。分开之后点同步永远快，
/// 慢的这一趟单独有进度和结果。
///
/// ⚠️ **不持书库锁去读文件**：读一本几百 MB 的漫画要好几秒，持着锁会让
/// 整个界面（书库刷新、保存阅读进度）一起卡住。所以先列名单、放开锁、
/// 一本一本地算，算完再短暂上锁写回 —— 和 `build_index` 是同一套写法。
#[tauri::command(async)]
fn sync_fingerprint(state: State<'_, AppState>) -> Res<FingerprintReport> {
    let todo = {
        let conn = db_lock(&state)?;
        sync::books_without_hash(&conn).map_err(err)?
    };

    let mut report = FingerprintReport::default();
    for (id, path, size, mtime) in todo {
        match sync::fingerprint(Path::new(&path)) {
            Ok(hash) => {
                // 记的是**库里那份** size/mtime，不是刚 stat 到的实际值。
                // 必须同一套口径，否则「要不要重算」永远判为真 ——
                // 每次同步重读全库，且永远算不完（见 `sync::books_without_hash`）
                let conn = db_lock(&state)?;
                sync::set_book_hash(&conn, id, &hash, size, mtime).map_err(err)?;
                report.done += 1;
            }
            Err(reason) => {
                let title = {
                    let conn = db_lock(&state)?;
                    db::get_book(&conn, id).ok().flatten().map(|b| b.title)
                }
                .unwrap_or_else(|| path.clone());
                report.problems.push(IndexProblem { title, reason });
            }
        }
    }

    let conn = db_lock(&state)?;
    report.left = sync::books_without_hash(&conn).map_err(err)?.len();
    Ok(report)
}

/// 只看不写地读一遍同步目录：有哪些设备、本机缺哪几本书。
///
/// 「不写」指的是**不往同步目录里写任何东西** —— 设置页一打开就跑它，
/// 那时候用户只是在看，不该让他的网盘里凭空多出一个文件。
/// （库内部该做的补写照做，比如给老记录补 uid，那是幂等的本地记账。）
#[tauri::command]
fn sync_status(state: State<'_, AppState>, dir: String) -> Res<sync::SyncReport> {
    let conn = db_lock(&state)?;
    sync::status(&conn, Path::new(&dir))
}

/// 走一遍同步：读所有设备的状态 → 合并 → 回写本机 → 写回自己那份。
#[tauri::command]
fn sync_run(state: State<'_, AppState>, dir: String) -> Res<sync::SyncReport> {
    let conn = db_lock(&state)?;
    sync::run(&conn, Path::new(&dir))
}

/// 数据目录。**两个平台两套规矩**，这里不能只写一套。
///
/// Windows / Linux：跟着 exe 走 —— 便携版把文件夹拷到哪，书架和进度就跟到哪。
/// 绿色版就是靠这条成立的，不能动。
///
/// macOS：**不能**用 exe 同级。`.app` 是个包，可执行文件在
/// `AgglsnRead.app/Contents/MacOS/` 里面，往那儿写数据有三个问题：
/// ① 包内目录对普通用户只读，应用一旦签名更是必然失败；
/// ② 应用一更新，整个 `.app` 被替换掉，数据跟着一起没 —— 且用户不会想到要备份包内部；
/// ③ 迁移助理 / Time Machine 只认 Application Support，包内的东西不会被带走。
/// 所以 macOS 走系统指定的位置：`~/Library/Application Support/com.agglsn.bookshelf`。
/// 代价是失去便携性 —— 但 macOS 上本来就没有「绿色版」这个用法，不亏。
#[cfg(target_os = "macos")]
fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    // 系统自己给的目录已经是「本应用专属」，不必再套一层 `data`
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// 见上面那段说明：Windows / Linux 保持便携。
#[cfg(not(target_os = "macos"))]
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
            let comic = dir.join("comic");
            std::fs::create_dir_all(&covers)?;
            std::fs::create_dir_all(&converted)?;
            std::fs::create_dir_all(&comic)?;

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

            // 漫画那边同理，只不过 `.part` 是个**目录**：里面是没解完的图片。
            // 留着它下次打开会命中「缓存已存在」，然后发现页数少了一大截 ——
            // 这本书就再也翻不到后面了。
            if let Ok(entries) = std::fs::read_dir(&comic) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().map(|e| e == "part").unwrap_or(false) {
                        let _ = std::fs::remove_dir_all(path);
                    }
                }
            }

            let conn = db::open(&dir.join("library.db"))?;
            let dict_conn = dict::open(&dir.join("dict.db"))?;
            let dict_dir = dir.join("dict");
            std::fs::create_dir_all(&dict_dir)?;
            app.manage(AppState {
                db: Mutex::new(conn),
                covers,
                converted,
                comic,
                dict: Mutex::new(dict_conn),
                dict_dir,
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
            add_book_files,
            open_external,
            remove_book,
            missing_books,
            clean_missing_books,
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
            build_index,
            index_status,
            clear_index,
            search_library,
            dict_status,
            import_dict,
            remove_dict,
            lookup_word,
            list_dict_files,
            list_tags,
            create_tag,
            rename_tag,
            delete_tag,
            set_book_tags,
            add_reading_session,
            reading_stats,
            list_annotations,
            annotation_counts,
            add_annotation,
            set_annotation_note,
            set_annotation_color,
            delete_annotation,
            write_text_file,
            tts_voices,
            tts_speak,
            comic_open,
            comic_page,
            comic_close,
            ai_chat,
            sync_fingerprint,
            sync_status,
            sync_run,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
