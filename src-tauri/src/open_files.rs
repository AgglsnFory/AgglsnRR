//! 「把文件交给 AgglsnRR」的三条入口统一到这里（V-42）。
//!
//! 1. 拖文件到窗口 —— 走 `WindowEvent::DragDrop`；
//! 2. 系统里双击 .epub 等（文件关联）—— Windows/Linux 是命令行参数，
//!    macOS 是 `RunEvent::Opened`（Apple Event，不走 argv）；
//! 3. 前端从这条队列取走路径，复用 `add_book_files` 入库。
//!
//! 为什么不在前端用 HTML5 的 onDrop：macOS 的 WKWebView 拖放事件传Path 不可靠，
//! 而 Tauri 的 Rust 侧 DragDrop 事件三家平台都给绝对路径 —— 这也是官方示例的做法。
//!
//! 冷启动有个必须处理的时序：文件关联把应用拉起来时，React 还没挂载，
//! 这时 `emit` 出去的事件没人收到。所以路径先攒在 `PendingOpenFiles` 里，
//! 前端挂载后调用 `drain_open_files` 取走；热运行时靠 `open-files` 事件即时通知。

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, RunEvent};

pub struct PendingOpenFiles(pub Mutex<Vec<String>>);

/// 攒起来 + 发事件。重复拖同一个文件不算错（入库会按路径去重），
/// 但同一批里完全相同的路径没必要传两遍。
pub fn queue(app: &AppHandle, paths: Vec<String>) {
    let paths: Vec<String> = {
        let mut seen: Vec<String> = Vec::new();
        for p in paths {
            if !seen.contains(&p) {
                seen.push(p);
            }
        }
        seen
    };
    if paths.is_empty() {
        return;
    }
    if let Some(pending) = app.try_state::<PendingOpenFiles>() {
        if let Ok(mut q) = pending.0.lock() {
            q.extend(paths.iter().cloned());
        }
    }
    let _ = app.emit("open-files", &paths);
}

/// Windows / Linux：OS 把双击的文件当命令行参数传进来。
/// 跳过以 `-` 开头的开关，也跳过 `file://` 之外的 URL（`tauri://` 等）。
#[cfg(any(windows, target_os = "linux"))]
pub fn queue_from_args(app: &AppHandle) {
    use std::path::PathBuf;
    let mut paths = Vec::new();
    for arg in std::env::args_os().skip(1) {
        let s = arg.to_string_lossy().into_owned();
        if s.starts_with('-') {
            continue;
        }
        let path = if let Ok(url) = url_like::FileUrl::parse(&s) {
            url
        } else {
            PathBuf::from(&s)
        };
        if path.is_file() {
            paths.push(path.to_string_lossy().into_owned());
        }
    }
    queue(app, paths);
}

/// 只用标准库把 `file://` URL 解成本地路径，不为此再拉一个 `url` crate。
#[cfg(any(test, windows, target_os = "linux"))]
mod url_like {
    use std::path::PathBuf;

    pub struct FileUrl(PathBuf);
    impl FileUrl {
        pub fn parse(s: &str) -> Result<PathBuf, ()> {
            let rest = s.strip_prefix("file://").ok_or(())?;
            let (host, path) = match rest.find('/') {
                Some(i) => (&rest[..i], &rest[i..]),
                None => (rest, ""),
            };
            if path.is_empty() || !(host.is_empty() || host == "localhost") {
                return Err(());
            }
            let mut out: Vec<u8> = Vec::new();
            let bytes = path.as_bytes();
            let mut i = 0;
            while i < bytes.len() {
                if bytes[i] == b'%' && i + 2 < bytes.len() {
                    if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                        if let Ok(v) = u8::from_str_radix(hex, 16) {
                            out.push(v);
                            i += 3;
                            continue;
                        }
                    }
                }
                out.push(bytes[i]);
                i += 1;
            }
            Ok(PathBuf::from(String::from_utf8_lossy(&out).into_owned()))
        }
    }
}

/// macOS：Launch Services 不传 argv，改成运行期的 Opened 事件。
/// 冷启动时这个事件在 React 挂载之前就到了 —— 靠 `PendingOpenFiles` 兜住。
#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
pub fn on_run_event(app: &AppHandle, event: &RunEvent) {
    if let RunEvent::Opened { urls } = event {
        let paths: Vec<String> = urls
            .iter()
            .filter_map(|u| u.to_file_path().ok())
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        queue(app, paths);
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
pub fn on_run_event(_app: &AppHandle, _event: &RunEvent) {}

#[cfg(test)]
mod tests {
    use super::url_like::FileUrl;

    #[test]
    fn parses_file_url_with_encoded_space() {
        let p = FileUrl::parse("file:///Users/me/My%20Book.epub").unwrap();
        assert_eq!(p.to_string_lossy(), "/Users/me/My Book.epub");
    }

    #[test]
    fn rejects_remote_host_and_non_file() {
        assert!(FileUrl::parse("file://other-host/a.epub").is_err());
        assert!(FileUrl::parse("https://example.com/a.epub").is_err());
    }
}
