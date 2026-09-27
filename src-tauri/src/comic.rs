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

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ComicPage {
    /// 相对解压目录的路径，带 `/` 分隔。前端拿它回传给 `comic_page` 取字节
    pub name: String,
    pub bytes: u64,
}

#[derive(Serialize, Debug)]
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

    // ---- 真文件夹具：`tests/fixtures/comic/`，怎么造出来的见那里的 README.md ----
    //
    // 上面那几条验的是**逻辑**（排序表、路径清洗）。逻辑再对，也证明不了
    // unrar 那几十个 C++ 文件真能解开一个 rar —— 所以下面这些是拿真包跑的。

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/comic")
            .join(name)
    }

    /// 每个测试一份自己的缓存目录，互不干扰
    fn cache_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("bookshelf-comic-{tag}"));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// 原图的字节 —— 拿来跟解压结果逐字节比对
    fn raw(name: &str) -> Vec<u8> {
        fs::read(fixture(&format!("raw/{name}"))).unwrap()
    }

    fn names_of(info: &ComicInfo) -> Vec<String> {
        info.pages.iter().map(|p| p.name.clone()).collect()
    }

    /// 1..=12 页的名字，按**自然序**（10 在 9 后面）
    fn twelve() -> Vec<String> {
        (1..=12).map(|n| format!("{n}.png")).collect()
    }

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

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_string()).collect()
    }

    // -----------------------------------------------------------------------
    // 拿真包跑：上面那些验的是**逻辑**，这些验的是 unrar / zip 那两层
    // -----------------------------------------------------------------------

    /// CBZ（最常见）：页数、**页序**、以及解出来的字节和原图逐字节一样
    #[test]
    fn cbz_unpacks_in_natural_order_and_byte_for_byte() {
        let cache = cache_dir("cbz");
        let info = unpack(&fixture("pages12.cbz"), &cache).unwrap();

        assert_eq!(
            names_of(&info),
            twelve(),
            "页序必须是自然序 —— 字典序会把 10.png 排到 2.png 前面，整本书就乱了"
        );
        for (i, want) in twelve().iter().enumerate() {
            let got = page_bytes(&info.dir, &info.pages[i].name, &cache).unwrap();
            assert_eq!(got, raw(want), "第 {} 页的内容和原图对不上", i + 1);
            assert_eq!(info.pages[i].bytes as usize, got.len());
        }
    }

    /// CBR：这条是内嵌 unrar 那几十个 C++ 文件**第一次真的跑起来**
    #[test]
    fn rar_unpacks_the_same_way_as_zip() {
        let cache = cache_dir("rar5");
        let info = unpack(&fixture("pages12-rar5.cbr"), &cache).unwrap();

        assert_eq!(names_of(&info), twelve());
        assert_eq!(
            page_bytes(&info.dir, "1.png", &cache).unwrap(),
            raw("1.png"),
            "RAR 解出来的第一页和原图对不上"
        );
        assert_eq!(
            page_bytes(&info.dir, "12.png", &cache).unwrap(),
            raw("12.png")
        );
    }

    /// 子目录（卷 / 页两级）。RAR 里存的是反斜杠，前端不该看到反斜杠
    #[test]
    fn subdirectories_are_kept_and_normalised() {
        for pack in ["subdirs.cbz", "subdirs-rar5.cbr"] {
            let cache = cache_dir("subdir");
            let info = unpack(&fixture(pack), &cache).unwrap();

            assert_eq!(
                names_of(&info),
                strings(&[
                    "v01/001.png",
                    "v01/002.png",
                    "v01/003.png",
                    "v02/004.png",
                    "v02/005.png"
                ]),
                "{pack} 的页序不对"
            );
            assert!(
                info.pages.iter().all(|p| !p.name.contains('\\')),
                "{pack} 把反斜杠漏给了前端"
            );
            assert_eq!(
                page_bytes(&info.dir, "v01/001.png", &cache).unwrap(),
                raw("v01-001.png")
            );
        }
    }

    /// 打包时混进来的系统垃圾不是页
    #[test]
    fn junk_entries_are_not_pages() {
        let cache = cache_dir("junk");
        let info = unpack(&fixture("junk.cbz"), &cache).unwrap();
        assert_eq!(
            names_of(&info),
            strings(&["1.png", "2.png"]),
            "Thumbs.db / readme.txt / __MACOSX/._1.png 都不该算一页"
        );
    }

    /// Zip Slip：包里的 `../` 不许写到缓存目录外面去
    #[test]
    fn zip_slip_never_lands_outside_the_cache() {
        let cache = cache_dir("slip");
        let info = unpack(&fixture("traversal.cbz"), &cache).unwrap();

        assert_eq!(
            names_of(&info),
            strings(&["1.png"]),
            "带 ../ 的条目不该被当成一页"
        );
        // 重点不是「跳过它」，而是「确定没写出去」
        assert!(
            !cache.join("evil.png").exists(),
            "`../evil.png` 写到缓存目录外面了"
        );
        assert!(
            !cache.parent().unwrap().join("evil.png").exists(),
            "`a/../../evil2.png` 跑到更上层去了"
        );
        let top: Vec<String> = fs::read_dir(&cache)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(top.len(), 1, "缓存目录里只该有解出来的那一层：{top:?}");
    }

    /// 盘符和 NTFS 数据流（`name:stream`）也一律拒
    #[test]
    fn drive_letters_and_alt_streams_are_refused() {
        let cache = cache_dir("drive");
        let info = unpack(&fixture("drivepath.cbz"), &cache).unwrap();
        assert_eq!(names_of(&info), strings(&["1.png"]));
        let top: Vec<String> = fs::read_dir(&cache)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(top.len(), 1, "{top:?}");
    }

    /// 一个图都没有的包要明说，而且不能留下半截缓存
    #[test]
    fn a_pack_without_images_says_so() {
        let cache = cache_dir("noimg");
        let e = unpack(&fixture("notacomic.cbz"), &cache).unwrap_err();
        assert!(e.contains("没有图片"), "报错得说人话，实际是：{e}");
        let left: Vec<_> = fs::read_dir(&cache).unwrap().filter_map(|e| e.ok()).collect();
        assert!(left.is_empty(), "解压失败不该留残留：{left:?}");
    }

    /// 扩展名会说谎：真 RAR 挂 `.cbz`、真 ZIP 挂 `.cbr`，都得靠内容认出来
    #[test]
    fn a_misnamed_archive_is_sniffed_by_content() {
        let cache = cache_dir("sniff-rar");
        let as_cbz = unpack(&fixture("disguised.cbz"), &cache).unwrap();
        assert_eq!(names_of(&as_cbz), twelve(), "真身是 RAR 的那本没解开");
        assert_eq!(
            page_bytes(&as_cbz.dir, "1.png", &cache).unwrap(),
            raw("1.png")
        );

        let cache = cache_dir("sniff-zip");
        let as_cbr = unpack(&fixture("disguised.cbr"), &cache).unwrap();
        assert_eq!(names_of(&as_cbr), twelve(), "真身是 ZIP 的那本没解开");
        assert_eq!(
            page_bytes(&as_cbr.dir, "1.png", &cache).unwrap(),
            raw("1.png")
        );
    }

    /// 加密的 RAR 要直说是加密，而不是甩一句看不懂的「解压失败」
    #[test]
    fn an_encrypted_rar_says_it_is_encrypted() {
        let cache = cache_dir("locked");
        let e = unpack(&fixture("locked.cbr"), &cache).unwrap_err();
        // 原文是「这个 RAR 加了密，读过不去」—— 断言写成 contains("加密") 会漏，
        // 因为中间隔了个「了」。这条是测试自己写错，不是代码错
        assert!(e.contains("加了密"), "要明说加密，而不是含糊的失败。实际是：{e}");
        assert!(
            !e.contains("解压「"),
            "别退化成看不懂的「解压失败」：{e}"
        );
    }

    /// 封面就是第一页，而不是「第一张碰到的图」
    #[test]
    fn cover_is_the_first_page() {
        for pack in ["pages12.cbz", "pages12-rar5.cbr"] {
            let (_, bytes) = cover(&fixture(pack)).unwrap();
            assert_eq!(bytes, raw("1.png"), "{pack} 的封面不是第一页");
        }
        let (_, bytes) = cover(&fixture("subdirs-rar5.cbr")).unwrap();
        assert_eq!(bytes, raw("v01-001.png"), "子目录那本挑错了封面");
    }

    /// 解过一遍就不再解；上次崩在中途留下的 `.part` 绝不能被当成缓存
    #[test]
    fn the_cache_is_reused_and_a_leftover_part_is_cleaned() {
        let cache = cache_dir("cache");
        let first = unpack(&fixture("pages12.cbz"), &cache).unwrap();
        assert_eq!(first.pages.len(), 12);

        // 往解好的目录里塞一张多余的图：第二次若重新解压，这张就没了
        let extra = Path::new(&first.dir).join("999.png");
        fs::write(&extra, raw("1.png")).unwrap();
        let second = unpack(&fixture("pages12.cbz"), &cache).unwrap();
        assert_eq!(second.dir, first.dir);
        assert_eq!(second.pages.len(), 13, "第二次没命中缓存，又解了一遍");

        // 模拟「上次解压到一半被杀」：完整目录没了，只剩一个 `.part`
        fs::remove_dir_all(&first.dir).unwrap();
        let key = Path::new(&first.dir)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let part = cache.join(format!("{key}.part"));
        fs::create_dir_all(&part).unwrap();
        fs::write(part.join("999.png"), raw("1.png")).unwrap();

        let again = unpack(&fixture("pages12.cbz"), &cache).unwrap();
        assert_eq!(again.pages.len(), 12, "`.part` 被当成了缓存，或者残留没清干净");
        assert!(!part.exists(), "解完之后 `.part` 该被收走");
    }

    /// 关书清缓存：只清自己那一层，而且清两遍不报错
    #[test]
    fn drop_cache_only_touches_its_own_folder() {
        let cache = cache_dir("drop");
        let info = unpack(&fixture("pages12.cbz"), &cache).unwrap();
        assert!(Path::new(&info.dir).is_dir());

        drop_cache(&info.dir, &cache).unwrap();
        assert!(!Path::new(&info.dir).exists());
        // 关书时清一次、启动时又扫一次，第二次必然找不到
        drop_cache(&info.dir, &cache).unwrap();

        // 不许顺着路径删别的地方
        assert!(drop_cache(&info.dir, Path::new("C:/")).is_err());
        assert!(page_bytes(&info.dir, "1.png", &cache).is_err());
    }

    /// 取页时也要挡住路径穿透
    #[test]
    fn page_bytes_refuses_to_read_outside_the_cache() {
        let cache = cache_dir("page");
        let info = unpack(&fixture("pages12.cbz"), &cache).unwrap();
        assert!(page_bytes(&info.dir, "../evil.png", &cache).is_err());
        assert!(page_bytes(&info.dir, "1.png", Path::new("C:/")).is_err());
    }
}
