//! DOC / DOCX / RTF / ODT / CHM / LIT 这类 foliate 读不了的格式，
//! 交给 Calibre 的 `ebook-convert` 转成 EPUB 后再打开。
//!
//! ## 两条设计约束
//!
//! 1. **不碰数据库。** 缓存文件名里带上源文件的 mtime：
//!    `data/converted/12-1758600000000.epub`。源文件一改 mtime 就变，
//!    文件名跟着变 —— 天然失效，既不需要状态列，也不需要 schema 迁移。
//! 2. **没装不是错误。** 探测不到 Calibre 时返回 None，由前端给出
//!    「装一下 Calibre」的提示，而不是把这本书标成永久打不开。
//!
//! 转换是**按需**的：第一次打开才转（Calibre 冷启动要几秒），
//! 之后直接吃缓存。

use std::path::{Path, PathBuf};
use std::process::Command;

/// 装 Calibre 的地方。未安装时把它连同提示一起给用户，省得他去搜。
pub const DOWNLOAD: &str = "https://calibre-ebook.com/download";

/// 需要先转换的扩展名。
pub const CONVERTIBLE: &[&str] = &["doc", "docx", "rtf", "odt", "chm", "lit"];

pub fn needs_convert(format: &str) -> bool {
    CONVERTIBLE.contains(&format)
}

fn candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    // 按优先级：全局安装 → 用户级安装（Calibre 默认装 Program Files，
    // 但也允许装到 LOCALAPPDATA 下）
    for key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(key) {
            for dir in ["Calibre2", "Calibre"] {
                out.push(PathBuf::from(&base).join(dir).join("ebook-convert.exe"));
            }
        }
    }
    out.extend(drive_candidates());
    out.push(PathBuf::from("/Applications/calibre.app/Contents/MacOS/ebook-convert"));
    out.push(PathBuf::from("/usr/bin/ebook-convert"));
    out.push(PathBuf::from("/usr/local/bin/ebook-convert"));
    out
}

/// 各盘根目录下的 `Calibre2`。
///
/// 存在的理由很实际：C 盘常年紧张，装 Calibre 时很多人会改到 D/E 盘，
/// 而 `%ProgramFiles%` 这类环境变量只指向 C 盘 —— 不扫盘符就"装了也认不出来"，
/// 用户会以为功能坏了。
///
/// 只看根目录一层，不做全盘遍历（那是分钟级开销）；`is_file()` 对不存在的
/// 盘符会立刻返回 false，所以 26 个字母全试一遍也是毫秒级。
fn drive_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for letter in b'A'..=b'Z' {
        let root = PathBuf::from(format!("{}:\\", letter as char));
        for dir in ["Calibre2", "Calibre"] {
            out.push(root.join(dir).join("ebook-convert.exe"));
        }
    }
    out
}

fn from_path_env() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        for name in ["ebook-convert.exe", "ebook-convert"] {
            let hit = dir.join(name);
            if hit.is_file() {
                return Some(hit);
            }
        }
    }
    None
}

/// 找到 `ebook-convert`。找不到返回 None。
pub fn find() -> Option<PathBuf> {
    // 显式指定优先 —— 用户装在非标准位置时的逃生口
    if let Ok(p) = std::env::var("BOOKSHELF_CALIBRE") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    from_path_env().or_else(|| candidates().into_iter().find(|p| p.is_file()))
}

/// 转换缓存的落点。文件名带上源 mtime，源文件一改就自动不复用。
pub fn cache_file(dir: &Path, id: i64, mtime: i64) -> PathBuf {
    dir.join(format!("{id}-{mtime}.epub"))
}

/// 起子进程时别弹控制台黑框。
///
/// **跨模块共用**：`lib.rs` 的 `open_external` 起 `cmd.exe` 也要用同一个标志 ——
/// 从 GUI 进程起控制台程序，不给 `CREATE_NO_WINDOW` 就会闪一下黑窗。
pub(crate) fn quiet(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 不加这个，转换时会在用户屏幕上闪一个黑色控制台窗口
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// 跑一次转换。
///
/// 先写 `.part` 再改名：中途失败或被强杀时，不会在缓存目录里留下一个
/// 「看起来能用、其实是半个」的文件 —— 那种文件会让用户以后每次都打开失败，
/// 且极难排查。
pub fn convert(exe: &Path, src: &str, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("建转换缓存目录失败：{e}"))?;
    }
    let tmp = dst.with_extension("part");
    let _ = std::fs::remove_file(&tmp);

    let mut cmd = Command::new(exe);
    cmd.arg(src).arg(&tmp);
    quiet(&mut cmd);

    let out = cmd.output().map_err(|e| format!("启动转换器失败：{e}"))?;

    if !out.status.success() || !tmp.is_file() {
        let _ = std::fs::remove_file(&tmp);
        let stderr = String::from_utf8_lossy(&out.stderr);
        // Calibre 会先刷一屏进度日志，真正的原因在最后几行
        let tail: Vec<&str> = stderr.lines().filter(|l| !l.trim().is_empty()).collect();
        let tail = tail[tail.len().saturating_sub(4)..].join(" / ");
        return Err(if tail.trim().is_empty() {
            "转换失败，转换器没有给出原因".to_string()
        } else {
            format!("转换失败：{tail}")
        });
    }

    std::fs::rename(&tmp, dst).map_err(|e| format!("写入转换结果失败：{e}"))?;
    Ok(())
}
