use std::io::{Cursor, Read, Seek};
use zip::ZipArchive;

pub struct EpubMeta {
    pub title: Option<String>,
    pub author: Option<String>,
    /// (扩展名, 图片字节)
    pub cover: Option<(String, Vec<u8>)>,
}

/// 封面 / 书名允许的最大体积。真实的封面图几百 KB 到 2 MB 足够，
/// 超过 8 MB 的「封面」一律当作畸形包处理。
const MAX_ENTRY: u64 = 8 * 1024 * 1024;

fn find_index<R: Read + Seek>(zip: &mut ZipArchive<R>, name: &str) -> Option<usize> {
    for i in 0..zip.len() {
        // 注意用 `continue` 而不是 `?`：**一条坏条目不该让整本书的
        // 封面/书名/作者一起丢**。网上下载的 epub 偶尔夹带加密或截断的条目，
        // 原写法遇到第一个就读不出来的就整体放弃。
        let hit = match zip.by_index(i) {
            Ok(f) => f.name().eq_ignore_ascii_case(name),
            Err(_) => continue,
        };
        if hit {
            return Some(i);
        }
    }
    None
}

fn read_entry<R: Read + Seek>(zip: &mut ZipArchive<R>, name: &str) -> Option<Vec<u8>> {
    let idx = find_index(zip, name)?;
    let f = zip.by_index(idx).ok()?;
    // **不能拿归档声明的体积直接 with_capacity**：`f.size()` 来自中央目录、
    // 未经任何校验。声明 `2^64-1` 时 `as usize` 直接给出 `usize::MAX`
    // → capacity overflow panic；声明 8 GB → 分配失败 → handle_alloc_error → abort。
    // 触发点只是**扫书库**，而且每次扫都会复现（用户看到「扫到某一本应用就退出」）。
    let cap = f.size().min(MAX_ENTRY) as usize;
    let mut buf = Vec::with_capacity(cap);
    // 还要防「声明体积小、实际膨胀大」：读超上限就当这条畸形，不再往下写。
    let read = f.take(MAX_ENTRY + 1).read_to_end(&mut buf).ok()?;
    if read as u64 > MAX_ENTRY {
        return None;
    }
    Some(buf)
}

fn is_tag(chunk: &str, tag: &str) -> bool {
    match chunk.strip_prefix(tag) {
        Some(rest) => matches!(rest.chars().next(), None | Some(' ') | Some('\t') | Some('/') | Some('>')),
        None => false,
    }
}

/// 取 `<tag ... />` 片段里某个属性的值，大小写不敏感地匹配标签名。
fn attr(chunk: &str, name: &str) -> Option<String> {
    let mut from = 0;
    while let Some(pos) = chunk[from..].find(name) {
        let start = from + pos;
        let before_ok = match chunk[..start].chars().next_back() {
            None => true,
            Some(c) => !(c.is_alphanumeric() || c == '-' || c == '_' || c == ':'),
        };
        let after = chunk[start + name.len()..].trim_start();
        if before_ok {
            if let Some(rest) = after.strip_prefix('=') {
                let rest = rest.trim_start();
                let quote = rest.chars().next()?;
                if quote == '"' || quote == '\'' {
                    if let Some(end) = rest[1..].find(quote) {
                        return Some(rest[1..1 + end].to_string());
                    }
                }
            }
        }
        from = start + name.len();
    }
    None
}

/// OPF 里的实体还原。交给 markup 那份完整实现 —— 这里原来只认 5 个实体，
/// 碰到 `&#233;` 这类数字实体会把原样字符串塞进书名里。
fn unescape(s: &str) -> String {
    crate::markup::unescape(s)
}

fn tag_text(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let s = xml.find(&open)?;
    let gt = xml[s..].find('>')? + s;
    let e = xml[gt..].find(&close)? + gt;
    let inner = unescape(xml[gt + 1..e].trim());
    if inner.is_empty() {
        None
    } else {
        Some(inner)
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn resolve(base_dir: &str, href: &str) -> String {
    let href = href.split('#').next().unwrap_or(href);
    let mut parts: Vec<&str> = base_dir.split('/').filter(|s| !s.is_empty()).collect();
    for seg in href.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn cover_href(opf: &str) -> Option<String> {
    let items: Vec<&str> = opf.split('<').collect();

    // EPUB 3：properties="cover-image"
    for item in &items {
        if !is_tag(item, "item") {
            continue;
        }
        let is_cover = attr(item, "properties")
            .map(|p| p.split_whitespace().any(|x| x == "cover-image"))
            .unwrap_or(false);
        if is_cover {
            if let Some(href) = attr(item, "href") {
                return Some(href);
            }
        }
    }

    // EPUB 2：<meta name="cover" content="封面id"/>
    let cover_id = items.iter().find_map(|t| {
        if is_tag(t, "meta") && attr(t, "name").as_deref() == Some("cover") {
            attr(t, "content")
        } else {
            None
        }
    });
    if let Some(id) = cover_id {
        for item in &items {
            if is_tag(item, "item") && attr(item, "id").as_deref() == Some(id.as_str()) {
                if let Some(href) = attr(item, "href") {
                    return Some(href);
                }
            }
        }
    }

    // 兜底：id 或路径里带 cover 的图片
    for item in &items {
        if !is_tag(item, "item") {
            continue;
        }
        let href = attr(item, "href").unwrap_or_default();
        let id = attr(item, "id").unwrap_or_default();
        if href.is_empty() {
            continue;
        }
        let lower = href.to_ascii_lowercase();
        let is_image = [".jpg", ".jpeg", ".png", ".gif", ".webp"]
            .iter()
            .any(|e| lower.ends_with(e));
        if is_image && (lower.contains("cover") || id.to_ascii_lowercase().contains("cover")) {
            return Some(href);
        }
    }
    None
}

/// 读取 EPUB 的标题 / 作者 / 封面。任何一步失败都返回 None 而不是报错，
/// 元数据缺失不该阻断用户读这本书。
pub fn read_epub(data: &[u8]) -> Option<EpubMeta> {
    let mut zip = ZipArchive::new(Cursor::new(data)).ok()?;

    let container = read_entry(&mut zip, "META-INF/container.xml")
        .and_then(|b| String::from_utf8(b).ok())
        .and_then(|c| attr(&c, "full-path"));

    let opf_path = match container {
        Some(p) => p,
        None => {
            let mut found = None;
            for i in 0..zip.len() {
                if let Ok(f) = zip.by_index(i) {
                    if f.name().to_ascii_lowercase().ends_with(".opf") {
                        found = Some(f.name().to_string());
                        break;
                    }
                }
            }
            found?
        }
    };

    let opf = String::from_utf8(read_entry(&mut zip, &opf_path)?).ok()?;
    let base = opf_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");

    let title = tag_text(&opf, "dc:title").or_else(|| tag_text(&opf, "title"));
    let author = tag_text(&opf, "dc:creator").or_else(|| tag_text(&opf, "creator"));

    let cover = cover_href(&opf).and_then(|href| {
        let full = resolve(base, &percent_decode(&href));
        let bytes = read_entry(&mut zip, &full)?;
        let ext = full
            .rsplit_once('.')
            .map(|(_, e)| e.to_ascii_lowercase())
            .unwrap_or_else(|| "jpg".to_string());
        Some((ext, bytes))
    });

    Some(EpubMeta { title, author, cover })
}
