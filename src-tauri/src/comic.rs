//! 漫画包（CBZ / CBR）的解包与取页。
//!
//! ## 为什么是「打开时一次解到磁盘」，不是按需取页
//!
//! 1. **RAR 根本没有随机访问。** unrar 自己的文档写得很直白：
//!    "This library does not provide random access into archives. Instead, files
//!    inside the archive can only be processed as a stream, unidirectionally,
//!    front to back"。要取第 40 页就得从头解到第 40 页 —— 翻一页解一遍的话，
//!    整本翻完是 O(n²)，第 40 页会慢到不能忍。
//! 2. ZIP 倒是能随机访问，但让两个格式走两套代码、行为还不一样，不值这个钱。
//! 3. 落盘之后翻页就是 `read` 一个文件，几毫秒，而且**不吃内存** ——
//!    漫画合集动辄几百 MB，全塞进内存迟早出事。
//!
//! 缓存目录按「路径 + 大小 + mtime」做哈希，源文件一改就落到新目录，
//! 不会出现「换了文件还在读旧内容」。关书时删（见 lib.rs 的 `comic_close`），
//! 启动时再扫一遍兜住异常退出的残留。

use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

/// 认得出的图片后缀。漫画包里常混进 `Thumbs.db`、`.DS_Store`、`__MACOSX/`
/// 这类系统垃圾，靠后缀 + `is_junk` 就能挡掉绝大部分。
const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "jpe", "jfif", "png", "webp", "gif", "bmp", "avif",
];

/// 解压体积的安全阀。正常的单话漫画是几十 MB，几百 MB 已经是合集了；
/// 再往上多半是选错了文件（比如把整个电影压缩包当漫画丢进来）。
const MAX_TOTAL: u64 = 3 * 1024 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComicPage {
    /// 相对解压目录的路径，带 `/` 分隔。前端拿它回传给 `comic_page` 取字节
    pub name: String,
    pub bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComicInfo {
    /// 解压落点（`data/comic/<hash>`）。前端取页时要把它一起传回来
    pub dir: String,
    pub pages: Vec<ComicPage>,
}

/// 打开一个漫画包：必要时先解到缓存目录，然后返回排好序的页列表。
pub fn unpack(path: &Path, cache: &Path) -> Result<ComicInfo, String> {
    let meta = fs::metadata(path).map_err(|e| format!("读不到这个文件：{e}"))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let key = digest(&format!("{}|{}|{}", path.display(), meta.len(), mtime));
    let dir = cache.join(&key);

    // 已经解过就直接用。命中时打开是瞬间的 —— 翻回去看第二遍不用再等
    if !dir.is_dir() {
        // 先解到 `.part` 再改名。中途出错（或直接崩了）不会留下一个
        // 「看起来已经解好、其实少一半页」的目录 —— 那会让这本书永远打不开
        let tmp = cache.join(format!("{key}.part"));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).map_err(|e| format!("建缓存目录失败：{e}"))?;
        if let Err(e) = extract(path, &tmp) {
            let _ = fs::remove_dir_all(&tmp);
            return Err(e);
        }
        let _ = fs::remove_dir_all(&dir);
        fs::rename(&tmp, &dir).map_err(|e| format!("整理缓存失败：{e}"))?;
    }

    Ok(ComicInfo {
        dir: dir.to_string_lossy().into_owned(),
        pages: collect_pages(&dir)?,
    })
}

/// 给书库用的封面：取这个包里的第一张图。
///
/// 和 `unpack` 不同，这里**只读一张** —— 扫一遍书架要给几百本书提封面，
/// 每一本都全解一遍是不可接受的。所以自己走一遍流，拿到目标就停。
///
/// 「第一张」按文件名的字典序定：`1.jpg` < `10.jpg` < `2.jpg`，而其中最小的
/// 正是第 1 页，所以这里不需要完整的自然排序。
pub fn cover(path: &Path) -> Option<(String, Vec<u8>)> {
    let mut head = [0u8; 8];
    let n = File::open(path).and_then(|mut f| f.read(&mut head)).ok()?;
    let magic = &head[..n];

    if magic.starts_with(b"PK\x03\x04") {
        return zip_cover(path);
    }
    if magic.starts_with(b"Rar!\x1a\x07") {
        return rar_cover(path);
    }
    match ext_of(path).as_str() {
        "cbz" | "zip" => zip_cover(path),
        "cbr" | "rar" => rar_cover(path),
        _ => None,
    }
}

fn zip_cover(path: &Path) -> Option<(String, Vec<u8>)> {
    let mut zip = zip::ZipArchive::new(File::open(path).ok()?).ok()?;
    // 先只找名字，不动数据 —— ZIP 能随机访问，所以挑完再读那一条就够
    let mut best: Option<(String, usize)> = None;
    for i in 0..zip.len() {
        let name = match zip.by_index(i) {
            Ok(f) if !f.is_dir() => f.name().to_string(),
            _ => continue,
        };
        if !wanted_image(&name) {
            continue;
        }
        if best.as_ref().map_or(true, |(b, _)| name < *b) {
            best = Some((name, i));
        }
    }

    let (name, idx) = best?;
    let mut f = zip.by_index(idx).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    Some((ext_of_name(&name), buf))
}

fn rar_cover(path: &Path) -> Option<(String, Vec<u8>)> {
    // RAR 只能顺流走，所以是两遍：
    // 第一遍在 List 模式下列名字（数据全跳过，很快）挑出目标，
    // 第二遍在 Process 模式下走到它再读。反过来「遇到第一张就返回」看着更省事，
    // 但打包顺序不一定等于页序 —— 那样的封面可能是半本书里的某一页。
    let mut target: Option<String> = None;
    for entry in unrar::Archive::new(path).open_for_listing().ok()? {
        let Ok(h) = entry else { break };
        if !h.is_file() {
            continue;
        }
        let name = h.filename.to_string_lossy().to_string();
        if !wanted_image(&name) {
            continue;
        }
        if target.as_ref().map_or(true, |t| name.as_str() < t.as_str()) {
            target = Some(name);
        }
    }
    let target = target?;

    let mut cur = unrar::Archive::new(path).open_for_processing().ok()?;
    loop {
        let head = cur.read_header().ok()??;
        let name = head.entry().filename.to_string_lossy().to_string();
        if name == target {
            let (data, _) = head.read().ok()?;
            return Some((ext_of_name(&target), data));
        }
        cur = head.skip().ok()?;
    }
}

/// 这一条算不算「漫画的一页」：路径安全、是图片、不是打包时带进来的系统垃圾。
fn wanted_image(name: &str) -> bool {
    let p = Path::new(name);
    safe_rel(name).is_some() && is_image(p) && !is_junk(p)
}

fn ext_of_name(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .filter(|e| IMAGE_EXTS.contains(&e.as_str()))
        .unwrap_or_else(|| "jpg".to_string())
}

/// 清掉一本书的解压缓存。
pub fn drop_cache(dir: &str, cache: &Path) -> Result<(), String> {
    let base = Path::new(dir);
    // 只认自己算出来的那一层目录，别的一个都不碰
    if base.parent() != Some(cache) {
        return Err("不合法的缓存路径".to_string());
    }
    match fs::remove_dir_all(base) {
        Ok(()) => Ok(()),
        // 已经没了也算清干净了 —— 关书时清一遍、启动时再扫一遍，
        // 两边都会调到这里，第二次必然找不到
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("清理漫画缓存失败：{e}")),
    }
}

/// 读一页的字节。`dir` / `name` 都由前端从 `comic_open` 的结果里原样带回。
pub fn page_bytes(dir: &str, name: &str, cache: &Path) -> Result<Vec<u8>, String> {
    let base = Path::new(dir);
    if base.parent() != Some(cache) {
        return Err("不合法的缓存路径".to_string());
    }
    let rel = safe_rel(name).ok_or_else(|| "不合法的文件名".to_string())?;
    fs::read(base.join(rel)).map_err(|e| format!("读这一页失败：{e}"))
}

/// 按内容挑解压器。
///
/// **扩展名会说谎**：网上流传的 `.cbr` 有相当一部分其实是 ZIP
/// （打包的人图省事直接改了后缀），反过来也一样。所以先看头几个字节，
/// 认不出来才退回扩展名赌一把 —— 赌错时下面会给出明确的原因，不会静默失败。
fn extract(path: &Path, dest: &Path) -> Result<(), String> {
    let mut head = [0u8; 8];
    let n = File::open(path)
        .and_then(|mut f| f.read(&mut head))
        .map_err(|e| format!("读不到这个文件：{e}"))?;
    let magic = &head[..n];

    if magic.starts_with(b"PK\x03\x04") {
        return extract_zip(path, dest);
    }
    // RAR4 是 `Rar!\x1A\x07\x00`，RAR5 是 `Rar!\x1A\x07\x01\x00` —— 前六个字节一样
    if magic.starts_with(b"Rar!\x1a\x07") {
        return extract_rar(path, dest);
    }

    match ext_of(path).as_str() {
        "cbz" | "zip" => extract_zip(path, dest),
        "cbr" | "rar" => extract_rar(path, dest),
        _ => Err("这个文件既不是 ZIP 也不是 RAR，读不了".to_string()),
    }
}

fn extract_zip(path: &Path, dest: &Path) -> Result<(), String> {
    let file = File::open(path).map_err(|e| format!("打不开这个文件：{e}"))?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("不是能读的 ZIP：{e}"))?;

    let mut total = 0u64;
    let mut wrote = 0usize;
    for i in 0..zip.len() {
        // 单条坏掉就跳过 —— 一个坏条目不该毁掉整本
        let mut entry = match zip.by_index(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_string();
        let Some(rel) = safe_rel(&name) else { continue };
        if !is_image(&rel) || is_junk(&rel) {
            continue;
        }
        total = total.saturating_add(entry.size());
        check_total(total)?;

        let out = dest.join(&rel);
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("建目录失败：{e}"))?;
        }
        let mut f = File::create(&out).map_err(|e| format!("写缓存失败：{e}"))?;
        io::copy(&mut entry, &mut f).map_err(|e| format!("解压「{name}」失败：{e}"))?;
        wrote += 1;
    }

    if wrote == 0 {
        return Err("这个包里没有图片".to_string());
    }
    Ok(())
}

fn extract_rar(path: &Path, dest: &Path) -> Result<(), String> {
    let mut cur = unrar::Archive::new(path)
        .open_for_processing()
        .map_err(|e| format!("打不开这个 RAR：{e}"))?;

    let mut total = 0u64;
    let mut wrote = 0usize;
    loop {
        let Some(head) = cur
            .read_header()
            .map_err(|e| format!("读 RAR 目录失败：{e}"))?
        else {
            break;
        };

        // 要用的信息先一次性取出来：下面 `read()` 会把 `head` 移走，
        // 那时候就不能再借着 `entry()` 了
        let (name, size, encrypted, is_file) = {
            let e = head.entry();
            (
                e.filename.to_string_lossy().to_string(),
                e.unpacked_size,
                e.is_encrypted(),
                e.is_file(),
            )
        };

        let rel = safe_rel(&name);
        let want = is_file && rel.as_ref().is_some_and(|r| is_image(r) && !is_junk(r));
        if !want {
            cur = head.skip().map_err(|e| format!("跳过「{name}」失败：{e}"))?;
            continue;
        }
        if encrypted {
            // 直说，别退化成一个看不懂的「解压失败」
            return Err("这个 RAR 加了密，读过不去 —— 解开再放进来".to_string());
        }

        total = total.saturating_add(size);
        check_total(total)?;

        let (data, next) = head
            .read()
            .map_err(|e| format!("解压「{name}」失败：{e}"))?;
        cur = next;

        let rel = rel.unwrap_or_default();
        let out = dest.join(&rel);
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("建目录失败：{e}"))?;
        }
        fs::write(&out, &data).map_err(|e| format!("写缓存失败：{e}"))?;
        wrote += 1;
    }

    if wrote == 0 {
        return Err("这个包里没有图片".to_string());
    }
    Ok(())
}

fn check_total(total: u64) -> Result<(), String> {
    if total > MAX_TOTAL {
        return Err(format!(
            "这个包解出来超过 {} GB，大到不像漫画了",
            MAX_TOTAL / (1024 * 1024 * 1024)
        ));
    }
    Ok(())
}

/// 把解压出来的图片收成一份有序的页列表。
fn collect_pages(dir: &Path) -> Result<Vec<ComicPage>, String> {
    let mut files: Vec<(String, u64)> = Vec::new();
    for entry in walkdir::WalkDir::new(dir).into_iter().filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(dir) else {
            continue;
        };
        // 统一成 `/`：前端拿这个名字回传，不该看到一个反斜杠
        let rel = rel.to_string_lossy().replace('\\', "/");
        if !is_image(Path::new(&rel)) || is_junk(Path::new(&rel)) {
            continue;
        }
        files.push((rel, entry.metadata().map(|m| m.len()).unwrap_or(0)));
    }

    if files.is_empty() {
        return Err("这个包里没有图片".to_string());
    }

    // **必须自然排序**：字典序会把 `10.jpg` 排到 `1.jpg` 后面、`2.jpg` 前面，
    // 整本书的页序就乱了 —— 这是漫画阅读器最容易踩、又最难看出来的一个坑
    files.sort_by(|a, b| natural_cmp(&a.0, &b.0));

    Ok(files
        .into_iter()
        .map(|(name, bytes)| ComicPage { name, bytes })
        .collect())
}

fn is_image(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| IMAGE_EXTS.contains(&e.to_ascii_lowercase().as_str()))
}

/// 打包时顺手带进来的系统垃圾，不是漫画的页。
fn is_junk(path: &Path) -> bool {
    path.components().any(|c| {
        let s = c.as_os_str().to_string_lossy();
        s == "__MACOSX" || s == "Thumbs.db" || s.starts_with("._")
    })
}

/// 把归档里的路径变成一个**只可能落在目标目录内**的相对路径。
///
/// 压缩包是可以带 `../../` 的（Zip Slip），也可以带盘符和 ADS 的冒号。
/// 解压时一律拒绝，不给它任何写到缓存目录外面的机会。
fn safe_rel(name: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for part in name.split(['/', '\\']) {
        let p = part.trim();
        if p.is_empty() || p == "." {
            continue;
        }
        if p == ".." || p.contains(':') {
            return None;
        }
        // Windows 上这些字符进不了文件名，出现就说明这个包不干净
        if p.chars().any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*')) {
            return None;
        }
        out.push(p);
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

fn ext_of(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// FNV-1a 64 位。只为给缓存目录取个稳定的名字，不当密码学哈希用 ——
/// 所以不值得为它拉一个 sha2 进来。
fn digest(s: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

#[derive(PartialEq, Eq)]
enum Seg {
    Num(u64),
    Text(String),
}

/// 把一串名字切成「数字段 / 非数字段」交替的序列。
fn segments(s: &str) -> Vec<Seg> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut digits: Option<bool> = None;
    for c in s.chars() {
        let d = c.is_ascii_digit();
        if digits.is_some_and(|prev| prev != d) && !buf.is_empty() {
            out.push(finish(&buf, digits == Some(true)));
            buf.clear();
        }
        digits = Some(d);
        buf.push(c);
    }
    if !buf.is_empty() {
        out.push(finish(&buf, digits == Some(true)));
    }
    out
}

fn finish(buf: &str, digits: bool) -> Seg {
    if digits {
        // 超长数字串（理论上不可能出现在页号里）解析失败就退到 u64::MAX，
        // 至少不会 panic，也不会把两个不同的超长数字算成一样
        Seg::Num(buf.parse().unwrap_or(u64::MAX))
    } else {
        // 大小写不敏感：`Cover.jpg` 和 `cover.jpg` 该挨在一起
        Seg::Text(buf.to_lowercase())
    }
}

fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (sa, sb) = (segments(a), segments(b));
    for (x, y) in sa.iter().zip(sb.iter()) {
        let o = match (x, y) {
            (Seg::Num(m), Seg::Num(n)) => m.cmp(n),
            (Seg::Text(m), Seg::Text(n)) => m.cmp(n),
            (Seg::Num(_), Seg::Text(_)) => Ordering::Less,
            (Seg::Text(_), Seg::Num(_)) => Ordering::Greater,
        };
        if o != Ordering::Equal {
            return o;
        }
    }
    sa.len().cmp(&sb.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sorted(names: &[&str]) -> Vec<String> {
        let mut v: Vec<String> = names.iter().map(|s| (*s).to_string()).collect();
        v.sort_by(|a, b| natural_cmp(a, b));
        v
    }

    /// 这条是整套排序存在的理由：字典序下 10 会跑到 2 前面，页序就乱了
    #[test]
    fn ten_comes_after_two() {
        assert_eq!(
            sorted(&["1.jpg", "10.jpg", "2.jpg", "20.jpg", "3.jpg"]),
            ["1.jpg", "2.jpg", "3.jpg", "10.jpg", "20.jpg"]
        );
    }

    #[test]
    fn leading_zeros_do_not_change_order() {
        assert_eq!(
            sorted(&["007.jpg", "8.jpg", "09.jpg"]),
            ["007.jpg", "8.jpg", "09.jpg"]
        );
    }

    /// 漫画常见的「卷/话 + 页」两级命名
    #[test]
    fn volume_and_page_both_sort() {
        assert_eq!(
            sorted(&["v2/10.jpg", "v1/9.jpg", "v10/1.jpg", "v2/2.jpg"]),
            ["v1/9.jpg", "v2/2.jpg", "v2/10.jpg", "v10/1.jpg"]
        );
    }

    #[test]
    fn case_is_ignored() {
        assert_eq!(sorted(&["b.jpg", "A.jpg"]), ["A.jpg", "b.jpg"]);
    }

    #[test]
    fn junk_and_non_images_are_rejected() {
        assert!(is_image(Path::new("a/B.JPEG")));
        assert!(!is_image(Path::new("a/readme.txt")));
        assert!(!is_image(Path::new("a/noext")));
        assert!(is_junk(Path::new("__MACOSX/_.jpg")));
        assert!(is_junk(Path::new("a/._001.jpg")));
        assert!(!is_junk(Path::new("a/001.jpg")));
    }

    /// Zip Slip：压缩包带着 `../` 想把文件写到缓存目录外面去
    #[test]
    fn path_traversal_is_refused() {
        assert!(safe_rel("../evil.jpg").is_none());
        assert!(safe_rel("a/../../evil.jpg").is_none());
        assert!(safe_rel("C:/Windows/system32/x.jpg").is_none());
        assert!(safe_rel("a/x.jpg:stream").is_none());
        assert!(safe_rel("   ").is_none());
        assert_eq!(
            safe_rel("a//b/./c.jpg").unwrap(),
            PathBuf::from("a").join("b").join("c.jpg")
        );
        // 反斜杠（RAR 里就是这么存的）也要能切开
        assert_eq!(
            safe_rel("卷01\\001.jpg").unwrap(),
            PathBuf::from("卷01").join("001.jpg")
        );
    }

    #[test]
    fn digest_is_stable() {
        assert_eq!(digest("abc"), digest("abc"));
        assert_ne!(digest("abc"), digest("abd"));
        assert_eq!(digest("abc").len(), 16);
    }
}
