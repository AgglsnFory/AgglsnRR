mod ai;
mod comic;
mod convert;
mod cover;
mod db;
mod dict;
mod extract;
mod instance;
mod markup;
mod mobi;
mod open_files;
mod scanner;
mod search;
mod sync;
mod text;
mod tts;
mod update;
mod window_state;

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
    // 中毒（poisoned）= 某个持锁线程 panic 过，`Mutex` 被永久标了「不可信」。
    //
    // **原写法把中毒说成「忙」，是误导**：中毒后锁永远不会再被正常获取，
    // 于是 `list_books` / `open_book` / `save_progress` / `get_settings`
    // 全部永久失败，而文案让用户以为是并发问题 —— 会去等、去反复重启，
    // 方向全错。（`std::sync::Mutex` 不像 `RwLock` 会自动恢复。）
    //
    // 处理：`PoisonError::into_inner()` 拿回 guard 继续用。SQLite 连接对象
    // 本身通常仍然有效（真正损坏会在 `query` 处报错，那才是该提示用户
    // 「重启应用」的地方），所以这里选择恢复而不是一律失败。
    // 签名仍返回 `Res`：所有调用点都写着 `db_lock(&state)?`，包一层 `Ok`
    // 就能一处不改地继续用（将来真有 Err 路径也不用再动上百个调用点）。
    Ok(state
        .db
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()))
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

// ---------- 书库 ----------

// ⚠️ 命令的 `async` 不是随手加的（2026-11-28 统一了一遍）。
//
// Tauri 的规则：**不标 `async` 的同步命令跑在主线程**，也就是界面线程。
// 这类命令里只要碰一次磁盘或 SQLite，界面就在那段时间里是冻的 —— 用户看到的
// 不是"后台在忙"，而是"点了没反应 / 卡片卡着不出来 / 翻页顿一下"。
//
// 所以这里的约定是：**凡碰 IO 的命令一律 `#[tauri::command(async)]`**
// （非 async fn 加这个标记 = 丢到线程池跑，Mutex 保证 DB 访问仍然串行）。
// 真正需要前沿的 `async fn` 命令（tts_speak / comic_open / ai_chat）本来就没这个问题。
//
// 具体踩过的：lookup_word（划词查询卡住浮层）、get_cover（书库几百本封面
// 同时读盘把主线程占满）、save_progress（翻页后写库）、read_book_bytes
// （打开书要读整个文件）。别把新命令写成默认的同步版。

#[tauri::command(async)]
fn list_books(state: State<'_, AppState>) -> Res<Vec<Book>> {
    let conn = db_lock(&state)?;
    db::list_books(&conn).map_err(err)
}

#[tauri::command(async)]
fn open_book(state: State<'_, AppState>, id: i64) -> Res<Book> {
    let conn = db_lock(&state)?;
    db::touch_book(&conn, id).map_err(err)?;
    db::get_book(&conn, id)
        .map_err(err)?
        .ok_or_else(|| "书不存在".to_string())
}

#[tauri::command(async)]
fn list_scan_dirs(state: State<'_, AppState>) -> Res<Vec<String>> {
    let conn = db_lock(&state)?;
    db::list_scan_dirs(&conn).map_err(err)
}

#[tauri::command(async)]
fn add_scan_dir(state: State<'_, AppState>, path: String) -> Res<ScanSummary> {
    {
        let conn = db_lock(&state)?;
        db::add_scan_dir(&conn, &path).map_err(err)?;
    }
    ingest(&state, &path)
}

#[tauri::command(async)]
fn remove_scan_dir(state: State<'_, AppState>, path: String) -> Res<Vec<Book>> {
    let conn = db_lock(&state)?;
    db::remove_scan_dir(&conn, &path).map_err(err)?;
    db::list_books(&conn).map_err(err)
}

#[tauri::command(async)]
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
#[tauri::command(async)]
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
#[tauri::command(async)]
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

#[tauri::command(async)]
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
#[tauri::command(async)]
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
#[tauri::command(async)]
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

#[tauri::command(async)]
fn read_book_bytes(state: State<'_, AppState>, id: i64) -> Res<tauri::ipc::Response> {
    Ok(tauri::ipc::Response::new(payload(&state, id)?))
}

#[tauri::command(async)]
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
#[tauri::command(async)]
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

#[tauri::command(async)]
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
#[tauri::command(async)]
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

#[tauri::command(async)]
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

#[tauri::command(async)]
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
#[tauri::command(async)]
fn clear_index(state: State<'_, AppState>) -> Res<usize> {
    let conn = db_lock(&state)?;
    db::clear_book_text(&conn).map_err(err)
}

/// 全文检索。按书聚合，每本给一段最佳片段。
///
/// 查询串在这里才拼成 FTS5 的 MATCH 表达式（见 search::to_match）——
/// 拼装规则属于后端知识，不该泄漏到前端去。
#[tauri::command(async)]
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

#[tauri::command(async)]
fn list_bookmarks(state: State<'_, AppState>, id: i64) -> Res<Vec<Bookmark>> {
    let conn = db_lock(&state)?;
    db::list_bookmarks(&conn, id).map_err(err)
}

// ---------- 离线词典 ----------

fn dict_lock(state: &AppState) -> Res<MutexGuard<'_, Connection>> {
    // 同 `db_lock`：中毒不等于「忙」，恢复后继续用（见那里的注释）
    Ok(state
        .dict
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()))
}

#[tauri::command(async)]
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

#[tauri::command(async)]
fn remove_dict(state: State<'_, AppState>, book: String) -> Res<usize> {
    let conn = dict_lock(&state)?;
    dict::remove(&conn, &book).map_err(err)
}

/// 查词。查不到返回 null（不是错误）——「这个词词典里没有」是正常结果。
///
/// 为什么标 `async`（2026-11-28）：不标的话它跑在**主线程**上，而划词是
/// 「手一松就要出卡片」的动作 —— 词典库几十 MB、一次前缀匹配要回表读几千条
/// body，主线程被占住的几十到几百毫秒里界面是僵的，卡片就"卡着出不来"。
/// 冷缓存时更明显，这正是用户报的「有时、尤其第一次选词会卡」。
/// 前端在等待期间显示「查询中…」，所以异步不会缺反馈。
#[tauri::command(async)]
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
#[tauri::command(async)]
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

#[tauri::command(async)]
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

#[tauri::command(async)]
fn delete_bookmark(state: State<'_, AppState>, bookmark_id: i64) -> Res<()> {
    let conn = db_lock(&state)?;
    // 先挂牌再删：删完那行就没了，uid 再也推不出来（见 sync::note_bookmark_deleted）
    sync::note_bookmark_deleted(&conn, bookmark_id).map_err(err)?;
    db::delete_bookmark(&conn, bookmark_id).map_err(err)
}

#[tauri::command(async)]
fn get_settings(state: State<'_, AppState>) -> Res<HashMap<String, String>> {
    let conn = db_lock(&state)?;
    Ok(db::list_settings(&conn).map_err(err)?.into_iter().collect())
}

#[tauri::command(async)]
fn set_setting(state: State<'_, AppState>, key: String, value: String) -> Res<()> {
    let conn = db_lock(&state)?;
    db::set_setting(&conn, &key, &value).map_err(err)
}

/// 备份书库（V-43）。
///
/// ⚠️ 必须用 SQLite 的在线备份 API，**不能 copy `library.db` 文件本身**：
/// 这个库开着 WAL，写入还留在 `library.db-wal` 里，裸拷贝拿到的是半截数据
/// （备份能打开，但少最近几条书签/进度 —— 恰恰是用户最想保住的东西）。
/// `Connection::backup` 会把 WAL 里的内容一起并进目标文件。
#[tauri::command(async)]
fn backup_library(app: tauri::AppHandle, state: State<'_, AppState>, path: String) -> Res<String> {
    let src = data_dir(&app).join("library.db");
    if !src.is_file() {
        return Err(format!("找不到书库文件：{}", src.display()));
    }
    let dst = Path::new(&path);
    if dst.is_dir() {
        return Err("备份位置是个文件夹，请选一个文件名".to_string());
    }
    {
        let conn = db_lock(&state)?;
        conn.backup(rusqlite::DatabaseName::Main, dst, None)
            .map_err(|e| format!("备份失败：{e}"))?;
    }
    Ok(dst.to_string_lossy().into_owned())
}

/// 取走冷启动/文件关联攒下的文件路径（见 `open_files.rs`）。
#[tauri::command(async)]
fn drain_open_files(app: tauri::AppHandle) -> Vec<String> {
    let Some(pending) = app.try_state::<open_files::PendingOpenFiles>() else {
        return Vec::new();
    };
    let mut guard = pending.0.lock().unwrap_or_else(|p| p.into_inner());
    guard.drain(..).collect()
}

/// 设置页「恢复默认窗口大小」（V-41）。
#[tauri::command(async)]
fn reset_window_bounds(
    app: tauri::AppHandle,
    tracker: State<'_, window_state::Tracker>,
) -> Res<String> {
    tracker.reset(&app)
}

/// 检查更新：优先走签名的一键更新，release 没有 latest.json 时回退到安装包下载。
/// 网络失败或仓库私有时返回 Err，前端降级成「打开 releases 页」。
#[tauri::command(async)]
async fn check_update(app: tauri::AppHandle) -> Res<Option<update::UpdateInfo>> {
    // 版本从 Cargo.toml 的 env!("CARGO_PKG_VERSION") 取，和 tauri.conf.json 保持一致
    update::check(&app, env!("CARGO_PKG_VERSION")).await
}

/// 下载、校验并安装更新，完成后重启应用。
#[tauri::command(async)]
async fn install_auto_update(app: tauri::AppHandle) -> Res<()> {
    update::install(&app).await
}

/// 书库数据目录的绝对路径（设置页「数据目录」用）。
#[tauri::command(async)]
fn app_data_dir(app: tauri::AppHandle) -> Res<String> {
    Ok(data_dir(&app).to_string_lossy().into_owned())
}

/// 在系统文件管理器里打开目录（「数据目录」菜单项）。
/// 用资源管理器而不是只给路径：主人要的是「点一下就到那儿」。
#[tauri::command(async)]
fn reveal_path(path: String) -> Res<()> {
    if path.is_empty() {
        return Err("路径为空".to_string());
    }
    // 先 mut 再交给 quiet 加 CREATE_NO_WINDOW，最后 spawn
    #[cfg(target_os = "windows")]
    let mut cmd = std::process::Command::new("explorer");
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(&path);
    convert::quiet(&mut cmd);
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("打不开文件管理器：{e}"))
}

// ---------------------------------------------------------------------------
// 窗口与实例
// ---------------------------------------------------------------------------

/// 本次启动要直接打开哪本书。
///
/// 只有「在新窗口打开」拉起的那份进程才带 `--book <id>`；用户双击图标正常启动时
/// 是 `None`，前端照常停在书库。
#[tauri::command(async)]
fn startup_book() -> Option<i64> {
    instance::book_arg()
}

/// 再启动一份本程序的进程，并让它直接打开这本书。
///
/// 为什么是**新进程**而不是 Tauri 的多窗口：多窗口虽然共享同一个进程，但每个窗口
/// 是一棵独立的 React 树 —— 书库、进度、批注又都在同一个 SQLite 里，两个窗口同时
/// 写同一行时该信谁，这套单窗口状态机没有答案。直接起进程，读写路径与单开时一字
/// 不差（WAL + busy_timeout 兜住并发），出了问题也只影响一边。
#[tauri::command(async)]
fn open_in_new_window(book_id: Option<i64>) -> Res<()> {
    let exe = std::env::current_exe().map_err(|e| format!("找不到程序自己的位置：{e}"))?;
    let mut cmd = std::process::Command::new(exe);
    if let Some(id) = book_id {
        cmd.arg("--book").arg(id.to_string());
    }
    cmd.spawn()
        .map_err(|e| format!("没法启动新的窗口：{e}"))?;
    Ok(())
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

#[tauri::command(async)]
fn list_tags(state: State<'_, AppState>) -> Res<Vec<db::Tag>> {
    let conn = db_lock(&state)?;
    db::list_tags(&conn).map_err(err)
}

#[tauri::command(async)]
fn create_tag(state: State<'_, AppState>, name: String) -> Res<db::Tag> {
    let name = clean_tag_name(&name)?;
    let conn = db_lock(&state)?;
    db::create_tag(&conn, &name).map_err(err)
}

#[tauri::command(async)]
fn rename_tag(state: State<'_, AppState>, id: i64, name: String) -> Res<Vec<db::Tag>> {
    let name = clean_tag_name(&name)?;
    let conn = db_lock(&state)?;
    if db::tag_name_taken(&conn, &name, id).map_err(err)? {
        return Err(format!("已经有叫「{name}」的标签了"));
    }
    db::rename_tag(&conn, id, &name).map_err(err)?;
    db::list_tags(&conn).map_err(err)
}

#[tauri::command(async)]
fn delete_tag(state: State<'_, AppState>, id: i64) -> Res<Vec<db::Tag>> {
    let conn = db_lock(&state)?;
    // 先挂牌：标签行一删，book_tags 跟着级联没了，那时再想知道
    // 「哪些书曾挂着它」就无从查起（见 sync::note_tag_deleted）
    sync::note_tag_deleted(&conn, id).map_err(err)?;
    db::delete_tag(&conn, id).map_err(err)?;
    db::list_tags(&conn).map_err(err)
}

/// 设置一本书的标签。传进来的名字就是这本书**最终**的标签集合。
#[tauri::command(async)]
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
#[tauri::command(async)]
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

#[tauri::command(async)]
fn reading_stats(state: State<'_, AppState>, days: Option<i64>) -> Res<db::ReadingStats> {
    let conn = db_lock(&state)?;
    db::reading_stats(&conn, days.unwrap_or(14)).map_err(err)
}

// ---------------------------------------------------------------------------
// 批注（高亮 + 笔记）
// ---------------------------------------------------------------------------

#[tauri::command(async)]
fn list_annotations(state: State<'_, AppState>, book_id: Option<i64>) -> Res<Vec<db::Annotation>> {
    let conn = db_lock(&state)?;
    db::list_annotations(&conn, book_id).map_err(err)
}

#[tauri::command(async)]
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

#[tauri::command(async)]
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

#[tauri::command(async)]
fn set_annotation_note(state: State<'_, AppState>, id: i64, note: Option<String>) -> Res<()> {
    // 空字符串等于「没写」—— 统一成 NULL，免得列表里冒出一条空白笔记
    let note = note.filter(|n| !n.trim().is_empty());
    let conn = db_lock(&state)?;
    db::set_annotation_note(&conn, id, note.as_deref()).map_err(err)
}

#[tauri::command(async)]
fn set_annotation_color(state: State<'_, AppState>, id: i64, color: Option<String>) -> Res<()> {
    let conn = db_lock(&state)?;
    db::set_annotation_color(&conn, id, color.as_deref()).map_err(err)
}

#[tauri::command(async)]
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
#[tauri::command(async)]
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
#[tauri::command(async)]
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
#[tauri::command(async)]
fn comic_page(state: State<'_, AppState>, dir: String, name: String) -> Res<tauri::ipc::Response> {
    let bytes = comic::page_bytes(&dir, &name, &state.comic)?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 关书时清掉这本书的解压缓存。
///
/// 一本漫画解出来是几十上百 MB，看完不清的话，看十几本就能把磁盘吃掉几个 G。
/// 删的都是产物 —— 下次再打开这本书，多等几秒重新解一遍就是了。
#[tauri::command(async)]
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
#[tauri::command(async)]
fn sync_status(state: State<'_, AppState>, dir: String) -> Res<sync::SyncReport> {
    let conn = db_lock(&state)?;
    sync::status(&conn, Path::new(&dir))
}

/// 走一遍同步：读所有设备的状态 → 合并 → 回写本机 → 写回自己那份。
#[tauri::command(async)]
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
/// `AgglsnRR.app/Contents/MacOS/` 里面，往那儿写数据有三个问题：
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

/// 见上面那段说明：Windows / Linux **优先**便携。
///
/// ⚠️ 但「优先」不等于「无条件」：MSI/NSIS 默认装到 `C:\Program Files\...`，
/// **普通用户对那里没有写权限**。原来这里是纯 `current_exe().parent()/data`，
/// 于是安装版一启动 `create_dir_all` 就失败 → setup 返回 Err →
/// 紧接着的 `.expect` 让进程直接abort —— 用户看到的是**闪退**，
/// 得不到「数据该放哪」的任何信息（V-30 里写着「从没打过安装版」，所以没被撞上）。
///
/// 现在：先看 exe 旁边**能不能写**（能写就还是便携版，绿色版行为一字不变），
/// 写不动就退到系统应用数据目录。见 `resolve_data_dir`。
#[cfg(not(target_os = "macos"))]
fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    resolve_data_dir(app)
}

/// 数据目录的最终裁决：**便携优先，写不动就退到系统目录**。
///
/// 分三层，按「用户意图」从强到弱：
/// 1. `BOOKSHELF_DATA` 环境变量 —— 调试期显式指到别处，最高优先；
/// 2. **exe 旁边且可写** → 绿色版行为，`<exe目录>/data`（这一条不能动，改了便携版就废了）；
/// 3. 都不行 → 系统应用数据目录（安装版的正常归宿）。
///
/// 为什么不用 Tauri 的 `portability` 开关：查过 `tauri-utils 2.9.3` /
/// `tauri 2.11` 的配置结构，**当前版本没有这个字段**，写了会被 schema 拒绝。
/// 所以自己探测「能不能写」。
fn resolve_data_dir(app: &tauri::AppHandle) -> PathBuf {
    // ① 显式覆盖
    if let Some(custom) = std::env::var_os("BOOKSHELF_DATA") {
        let p = PathBuf::from(custom);
        if !p.as_os_str().is_empty() {
            return p;
        }
    }

    // ② 便携：exe 同级，而且**得真的写得动**
    if let Some(exe_dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))
    {
        let portable = exe_dir.join("data");
        if dir_is_writable(&portable) {
            return portable;
        }
        // 写不动就是安装版（Program Files）。别在这里直接失败 ——
        // 退到系统目录，并且把旧数据搬过去（下面 migrate 那一步做）。
        return app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| exe_dir.join("data"));
    }

    // 连 exe 路径都拿不到：没什么可挑的
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// 这个目录能不能真正写入？
///
/// 判据是**建一个临时文件再删掉**，而不是看目录存不存在 ——
/// `C:\Program Files\AgglsnRR` 是存在的，只是普通用户往里写会报
/// `Access is denied`（UAC 虚拟化也会让「看属性」骗过我们）。
fn dir_is_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".write-probe");
    match std::fs::File::create(&probe) {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// 迁移时要搬的文件名。
///
/// 单列出来是为了能直接测 —— `migrate_legacy_data` 本身要动真实文件系统，
/// 而「搬什么」这件事最容易在以后被人顺手加错（比如把 `*.part` 也搬过去）。
///
/// **不含** `converted/` 与 `comic/`：那是纯缓存，删了只会让下次打开慢一点。
fn legacy_files() -> &'static [&'static str] {
    &["library.db", "library.db-wal", "library.db-shm", "dict.db"]
}

/// 迁移时要搬的目录名（理由同 `legacy_files`）。
fn legacy_dirs() -> &'static [&'static str] {
    &["covers", "dict"]
}

/// 数据目录变更时，把**旧目录里的书库**搬过来。
///
/// 为什么必须搬：安装版第一次启动时，数据目录从「exe 旁边」变成「系统目录」。
/// 如果什么都不做，用户会发现**书库空了**（书还在硬盘上，但进度/书签/批注/词典
/// 都在旧目录）—— 而他根本不知道发生了什么，更不会想到去 Program Files 里找。
fn migrate_legacy_data(from: &Path, to: &Path) -> Result<(), String> {
    if from == to || !from.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(to)
        .map_err(|e| format!("建数据目录失败：{}（{e}）", to.display()))?;

    let mut moved = 0usize;
    for name in legacy_files() {
        let src = from.join(name);
        if !src.is_file() {
            continue;
        }
        let dst = to.join(name);
        // 目标已存在就**不覆盖**：那说明系统目录里已经有一份更新的库，
        // 拿旧的盖上去才是真的丢数据。
        if dst.exists() {
            continue;
        }
        copy_file(&src, &dst)?;
        moved += 1;
    }
    for name in legacy_dirs() {
        let src = from.join(name);
        let dst = to.join(name);
        if !src.is_dir() || dst.exists() {
            continue;
        }
        copy_dir(&src, &dst)?;
        moved += 1;
    }
    if moved > 0 {
        eprintln!("[data] 已从 {} 迁移 {moved} 项到 {}", from.display(), to.display());
    }
    Ok(())
}

/// 拷一个文件。**先写 `.part` 再改名** —— 与项目里其他「先写临时再 rename」一致，
/// 中途断电/被杀不会留下一个半截的 library.db（那比拷不过去更糟）。
fn copy_file(src: &Path, dst: &Path) -> Result<(), String> {
    let tmp = dst.with_extension("migrating");
    std::fs::copy(src, &tmp).map_err(|e| format!("复制 {} 失败：{e}", src.display()))?;
    std::fs::rename(&tmp, dst).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("改名 {} 失败：{e}", dst.display())
    })
}

fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("建 {} 失败：{e}", dst.display()))?;
    for entry in std::fs::read_dir(src).map_err(|e| format!("读 {} 失败：{e}", src.display()))? {
        let entry = entry.map_err(|e| format!("读目录项失败：{e}"))?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_dir(&from, &to)?;
        } else if from.is_file() && !to.exists() {
            copy_file(&from, &to)?;
        }
    }
    Ok(())
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let dir = data_dir(app.handle());
            let covers = dir.join("covers");
            let converted = dir.join("converted");
            let comic = dir.join("comic");
            std::fs::create_dir_all(&covers).map_err(|e| {
                format!(
                    "建数据目录失败：{}（{e}）。\n\
                     这个目录必须可写 —— 如果应用装在 Program Files 下，\n\
                     请把它移到用户可写的目录，或设 BOOKSHELF_DATA 环境变量指定别处。",
                    covers.display()
                )
            })?;
            std::fs::create_dir_all(&converted)?;
            std::fs::create_dir_all(&comic)?;

            // 便携 → 系统目录的首次切换：把旧书库搬过来，别让用户看到空书架
            if let Some(exe_dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))
            {
                let legacy = exe_dir.join("data");
                if legacy != dir {
                    migrate_legacy_data(&legacy, &dir)?;
                }
            }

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

            // 库打不开时要说清是「哪个文件、什么问题」——原来只有一个裸 `?`，
            // 错误直接冒到 `.expect` 那里被吞成一句没用的英文。
            let conn = db::open(&dir.join("library.db")).map_err(|e| {
                format!(
                    "书库打不开：{}（{e}）。\n\
                     如果它来自旧版本且迁移失败，可以把该文件改名后重开，\n\
                     应用会新建一个空库（旧文件仍留在原处，不会被删）。",
                    dir.join("library.db").display()
                )
            })?;
            let dict_conn = dict::open(&dir.join("dict.db"))
                .map_err(|e| format!("词典库打不开：{}（{e}）", dir.join("dict.db").display()))?;
            let dict_dir = dir.join("dict");
            std::fs::create_dir_all(&dict_dir)?;

            // 「同时开几个界面」的开关。默认**允许**多开 —— 与这个开关存在之前的
            // 行为一致，不给老用户惊喜。
            //
            // 在 `conn` 交给 AppState 之前读：这一步必须在窗口显示之前完成，否则
            // 第二个进程会先闪一下白窗再退出（窗口在配置里已改成 visible:false）。
            let multi_instance = db::list_settings(&conn)
                .ok()
                .and_then(|all| all.into_iter().find(|(k, _)| k == "multiInstance"))
                .map(|(_, v)| v != "false")
                .unwrap_or(true);

            app.manage(AppState {
                db: Mutex::new(conn),
                covers,
                converted,
                comic,
                dict: Mutex::new(dict_conn),
                dict_dir,
            });

            // 窗口几何与「拖进来/双击打开的文件」都是内存里的状态，
            // 不塞进 AppState —— 前者要被 command 拿、后者要被事件闭包持有，
            // 分开 manage 可以避免给数据库那把 Mutex 添无关的竞争。
            let tracker = window_state::Tracker::new(&dir);
            app.manage(tracker.clone());
            app.manage(open_files::PendingOpenFiles(Mutex::new(Vec::new())));

            // 关掉多开之后，第二次启动不该「点了没反应」：把已经开着的那份拎到前台，
            // 自己退出。找不到那份窗口（它正好在关）就照常启动 —— 宁可多开一个，
            // 也别让用户对着一个不出现的程序发愣。
            if !multi_instance && !instance::claim_single() && instance::focus_existing() {
                std::process::exit(0);
            }

            // 窗口在配置里是 visible:false，走到这里才显出来。
            // 为的是上面那条退出路径完全不闪窗：否则「关掉多开」时每次误启动
            // 都会先画一帧白窗口再消失，看着像崩溃。
            // 必须在 show() 之前恢复，否则用户会看见窗口先按 1280×840 画一帧再跳
            tracker.begin(app.handle());

            // Windows/Linux 的文件关联走 argv；macOS 走 run() 里的 RunEvent::Opened
            #[cfg(any(windows, target_os = "linux"))]
            open_files::queue_from_args(app.handle());

            if let Some(win) = app.get_webview_window("main") {
                // 拖放走 Rust 侧事件：WKWebView 的 HTML5 拖放在 macOS 上不可靠
                let app_handle = app.handle().clone();
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop {
                        paths, ..
                    }) = event
                    {
                        let paths: Vec<String> = paths
                            .iter()
                            .map(|p| p.to_string_lossy().into_owned())
                            .collect();
                        open_files::queue(&app_handle, paths);
                    }
                });
                let _ = win.show();
            }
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
            check_update,
            install_auto_update,
            backup_library,
            drain_open_files,
            reset_window_bounds,
            app_data_dir,
            reveal_path,
            startup_book,
            open_in_new_window,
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
        // 用 build + run 而不是一步到位的 run(generate_context!())：
        // macOS 的文件关联事件（RunEvent::Opened）只能在 run 的回调里拿到，
        // 见 open_files.rs。冷启动那一下也要在这里转给前端的待处理队列。
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| startup_failure(&e));

    app.run(|app, event| {
        open_files::on_run_event(app, &event);
    });
}

/// 启动失败必须**弹窗**告诉用户。
///
/// 配合 `main.rs` 的 `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`
/// —— release 版没有控制台，panic 信息谁也看不见，
/// 用户只看到「双击了、窗口闪一下就没了」，连发生了什么都不知道。
/// 尤其是数据目录建不出来这种「书库该放哪」的问题。
fn startup_failure<E: std::fmt::Display>(e: E) -> ! {
    let msg = format!("AgglsnRR 启动失败：\n\n{e}");
    eprintln!("{msg}");
    show_startup_error(&msg);
    std::process::exit(1);
}

/// 启动失败时把原因告诉用户。
///
/// release 版没有控制台（见上面 `main.rs` 的 `windows_subsystem`），
/// 只 `eprintln!` 等于对着空气说话。Windows 上用原生 MessageBox ——
/// 不用额外依赖：`tauri-plugin-dialog` 的 Rust 侧消息框 API 在 v2
/// 需要额外的 feature，而这里只需要「把一行字显示出来」。
#[cfg(target_os = "windows")]
fn show_startup_error(msg: &str) {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut std::ffi::c_void,
            text: *const u16,
            caption: *const u16,
            kind: u32,
        ) -> i32;
    }
    let wide: Vec<u16> = msg.encode_utf16().chain(std::iter::once(0)).collect();
    let caption: Vec<u16> = "AgglsnRR 启动失败"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    const MB_OK: u32 = 0x0;
    const MB_ICONERROR: u32 = 0x10;
    // SAFETY：`wide` 与 `caption` 都是以 NUL 结尾的 u16 数组，
    // 生命周期覆盖整个调用；hwnd 传 null 表示「没有父窗口」。
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide.as_ptr(),
            caption.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

/// 非 Windows 平台没有弹窗，只能靠 stderr（开发时看得到）。
#[cfg(not(target_os = "windows"))]
fn show_startup_error(msg: &str) {
    eprintln!("{msg}");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 迁移清单里**必须有** WAL 与 SHM。
    ///
    /// 这两个是 SQLite 的增量与共享内存索引：只搬 `library.db` 而漏掉它们，
    /// 看起来「书库搬过去了」，实际会丢掉最近几小时的进度/批注
    /// （WAL 里有还没 checkpoint 的页，SHM 是索引）。
    #[test]
    fn legacy_list_includes_wal_and_shm() {
        let files = legacy_files();
        for must in ["library.db", "library.db-wal", "library.db-shm", "dict.db"] {
            assert!(files.contains(&must), "迁移清单漏了 {must}");
        }
        // 缓存目录不该出现
        assert!(!files.contains(&"library.db-journal"));
        assert!(legacy_dirs().contains(&"covers"));
        assert!(legacy_dirs().contains(&"dict"));
    }

    /// 真实迁移：书库、封面、词典都要落到新目录，且**内容一致**。
    #[test]
    fn migrate_moves_library_covers_and_dict() {
        let root = std::env::temp_dir().join("bookshelf-migrate-test");
        let _ = std::fs::remove_dir_all(&root);
        let from = root.join("exe-side").join("data");
        let to = root.join("appdata");
        std::fs::create_dir_all(&from).unwrap();

        std::fs::write(from.join("library.db"), b"SQLITE-FORMAT-3\0fake").unwrap();
        std::fs::write(from.join("library.db-wal"), b"WALDATA").unwrap();
        std::fs::write(from.join("dict.db"), vec![7u8; 1024]).unwrap();
        std::fs::create_dir_all(from.join("covers")).unwrap();
        std::fs::write(from.join("covers").join("1.jpg"), b"JPEGDATA").unwrap();
        std::fs::create_dir_all(from.join("dict")).unwrap();
        std::fs::write(from.join("dict").join("a.tsv"), b"word\tbody").unwrap();
        // 缓存目录：不该搬
        std::fs::create_dir_all(from.join("converted")).unwrap();
        std::fs::write(from.join("converted").join("x.epub"), b"EPUB").unwrap();

        migrate_legacy_data(&from, &to).unwrap();

        assert_eq!(std::fs::read(to.join("library.db")).unwrap(), b"SQLITE-FORMAT-3\0fake");
        assert_eq!(std::fs::read(to.join("library.db-wal")).unwrap(), b"WALDATA");
        assert_eq!(std::fs::read(to.join("dict.db")).unwrap(), vec![7u8; 1024]);
        assert_eq!(std::fs::read(to.join("covers").join("1.jpg")).unwrap(), b"JPEGDATA");
        assert_eq!(std::fs::read(to.join("dict").join("a.tsv")).unwrap(), b"word\tbody");
        // 缓存不搬
        assert!(!to.join("converted").exists(), "converted 是纯缓存，不该搬");
        // 也不该留下 .migrating 半成品
        let leftovers: Vec<String> = std::fs::read_dir(&to)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".migrating"))
            .collect();
        assert!(leftovers.is_empty(), "留下了半成品：{leftovers:?}");

        let _ = std::fs::remove_dir_all(&root);
    }

    /// **绝不覆盖**已存在的目标文件 —— 那是丢数据的写法。
    #[test]
    fn migrate_never_overwrites_existing_library() {
        let root = std::env::temp_dir().join("bookshelf-migrate-keep");
        let _ = std::fs::remove_dir_all(&root);
        let from = root.join("old");
        let to = root.join("new");
        std::fs::create_dir_all(&from).unwrap();
        std::fs::create_dir_all(&to).unwrap();
        std::fs::write(from.join("library.db"), b"OLD-LIBRARY").unwrap();
        std::fs::write(to.join("library.db"), b"NEWER-LIBRARY").unwrap();

        migrate_legacy_data(&from, &to).unwrap();

        assert_eq!(
            std::fs::read(to.join("library.db")).unwrap(),
            b"NEWER-LIBRARY",
            "旧库盖掉了新库 —— 用户丢的就是这一条"
        );
        // 旧的那份仍然留着，用户还能自己捞回来
        assert_eq!(std::fs::read(from.join("library.db")).unwrap(), b"OLD-LIBRARY");

        let _ = std::fs::remove_dir_all(&root);
    }

    /// 旧目录不存在（首次安装）时不该报错。
    #[test]
    fn migrate_is_a_noop_when_there_is_no_old_data() {
        let root = std::env::temp_dir().join("bookshelf-migrate-none");
        let _ = std::fs::remove_dir_all(&root);
        let to = root.join("new");
        migrate_legacy_data(&root.join("does-not-exist"), &to).unwrap();
        assert!(!to.exists() || to.is_dir());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 同目录时直接跳过（不能自己搬自己）。
    #[test]
    fn migrate_same_dir_is_noop() {
        let root = std::env::temp_dir().join("bookshelf-migrate-same");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("library.db"), b"KEEP").unwrap();
        migrate_legacy_data(&root, &root).unwrap();
        assert_eq!(std::fs::read(root.join("library.db")).unwrap(), b"KEEP");
        let _ = std::fs::remove_dir_all(&root);
    }
}
