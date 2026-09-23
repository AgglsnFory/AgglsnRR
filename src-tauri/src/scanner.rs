use std::path::Path;
use walkdir::WalkDir;

/// 会被收进书库的格式。哪些能真正打开由前端按 READABLE_FORMATS 判断，
/// 未接入阅读引擎的会标记为「待支持」而不是静默打不开。
///
/// 分组看前端 api.ts：foliate 引擎（epub/mobi/azw3/azw/prc/fb2/cbz）、
/// pdf.js（pdf）、文本引擎（txt/md/html）、Calibre 转换（doc/docx/rtf/odt/chm/lit）。
/// `cbr` 是 RAR 压缩的漫画，foliate 只吃 zip，暂时仍为待支持。
pub const INDEXED: &[&str] = &[
    "epub", "txt", "pdf", "mobi", "azw3", "azw", "prc", "doc", "docx", "md", "markdown", "html",
    "htm", "fb2", "cbz", "cbr", "rtf", "odt", "chm", "lit", "mp3", "m4b",
];

pub fn is_indexed(ext: &str) -> bool {
    INDEXED.contains(&ext.to_ascii_lowercase().as_str())
}

pub struct ScannedFile {
    pub path: String,
    pub format: String,
    pub title: String,
    pub author: Option<String>,
    pub size: i64,
    pub mtime: i64,
}

/// 从文件名猜元数据。仅覆盖两种最常见的命名习惯，
/// 真正的书名/作者以 EPUB 内嵌 OPF 元数据为准（见 cover.rs）。
///   `书名 - 作者.epub`  /  `[作者] 书名.epub`
pub fn parse_file_name(stem: &str) -> (String, Option<String>) {
    let s = stem.trim();
    if let Some(rest) = s.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            let author = rest[..end].trim();
            let title = rest[end + 1..].trim();
            if !author.is_empty() && !title.is_empty() {
                return (title.to_string(), Some(author.to_string()));
            }
        }
    }
    if let Some((title, author)) = s.split_once(" - ") {
        let (title, author) = (title.trim(), author.trim());
        if !title.is_empty() && !author.is_empty() {
            return (title.to_string(), Some(author.to_string()));
        }
    }
    (s.to_string(), None)
}

fn skip_dir(entry: &walkdir::DirEntry) -> bool {
    if !entry.file_type().is_dir() {
        return false;
    }
    let name = entry.file_name().to_string_lossy();
    matches!(
        name.as_ref(),
        "$RECYCLE.BIN" | "System Volume Information" | ".git" | "node_modules"
    ) || name.starts_with('.')
}

pub fn scan(root: &Path) -> Vec<ScannedFile> {
    let mut out = Vec::new();
    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !skip_dir(e));
    for entry in walker.filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let ext = match path.extension().and_then(|s| s.to_str()) {
            Some(s) => s.to_ascii_lowercase(),
            None => continue,
        };
        if !is_indexed(&ext) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
        let (title, author) = parse_file_name(stem);
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        out.push(ScannedFile {
            path: path.to_string_lossy().to_string(),
            format: ext,
            title,
            author,
            size: meta.len() as i64,
            mtime,
        });
    }
    out
}
