//! MOBI / AZW3（KF8）/ PRC 的元数据与内嵌封面解析。
//!
//! 这三种是同一套容器：**Palm Database**。
//!
//! ```text
//! [78 字节 PalmDB 头]
//! [numRecords × 8 字节记录索引表]   ← 每条 = 4 字节起始偏移 + 4 字节属性/UID
//! [记录 0：PalmDOC 头(16) + MOBI 头 + EXTH 块]
//! [记录 1…n：正文 / 图片 / 索引]
//! ```
//!
//! 书名不只在 EXTH 里，MOBI 头自己就有一个「完整文件名」字段（偏移 84/88），
//! 且它是**相对记录 0 起点**算的。封面则要绕一道：EXTH 只给一个「相对首张图片
//! 记录的偏移」，真正取字节还得回到记录索引表。
//!
//! 一条重要的实战经验：**中文 MOBI 大量存在「声明 windows-1252、实际 GBK」**，
//! 所以非 UTF-8 声明一律交给 chardetng 猜，比照声明硬解可靠得多。

pub struct MobiMeta {
    pub title: Option<String>,
    pub author: Option<String>,
    /// (扩展名, 图片字节)
    pub cover: Option<(String, Vec<u8>)>,
}

const NO_INDEX: u32 = 0xFFFF_FFFF;

fn be16(b: &[u8], o: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*b.get(o)?, *b.get(o + 1)?]))
}

fn be32(b: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_be_bytes([
        *b.get(o)?,
        *b.get(o + 1)?,
        *b.get(o + 2)?,
        *b.get(o + 3)?,
    ]))
}

/// 内容嗅探：这个字节流是不是 MOBI 家族的。
/// PalmDOC（纯文本型）也会被 foliate 接住，所以一并认。
pub fn is_mobi(data: &[u8]) -> bool {
    matches!(data.get(60..68), Some(b"BOOKMOBI")) || matches!(data.get(60..64), Some(b"TEXtREAd"))
}

fn record_offsets(data: &[u8]) -> Option<Vec<usize>> {
    let count = be16(data, 76)? as usize;
    // 畸形头不该让我们按一个天文数字去分配内存
    if count == 0 || count > 1_000_000 {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        out.push(be32(data, 78 + i * 8)? as usize);
    }
    Some(out)
}

/// 取第 i 条记录的字节切片 —— 从它的起始偏移到**下一条记录的起始偏移**。
fn record<'a>(data: &'a [u8], offs: &[usize], i: usize) -> Option<&'a [u8]> {
    let start = *offs.get(i)?;
    if start >= data.len() {
        return None;
    }
    let end = offs.get(i + 1).copied().unwrap_or(data.len()).min(data.len());
    if end <= start {
        return None;
    }
    Some(&data[start..end])
}

fn decode(bytes: &[u8], encoding: u32) -> String {
    let trimmed: &[u8] = {
        let mut end = bytes.len();
        while end > 0 && (bytes[end - 1] == 0 || bytes[end - 1].is_ascii_whitespace()) {
            end -= 1;
        }
        &bytes[..end]
    };
    if trimmed.is_empty() {
        return String::new();
    }
    if encoding == 65001 {
        return String::from_utf8_lossy(trimmed).trim().to_string();
    }
    // 见文件头那段注释：声明 1252 而实际 GBK 的中文书太多了，猜比信声明准
    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(trimmed, true);
    let enc = detector.guess(None, true);
    let (s, _, _) = enc.decode(trimmed);
    s.trim().to_string()
}

/// 一条 EXTH 记录 (类型, 数据)。类型 100=作者、503=更新后的书名、201=封面偏移。
type ExthRecord<'a> = (u32, &'a [u8]);

fn parse_exth(rec0: &[u8], start: usize) -> Option<Vec<ExthRecord<'_>>> {
    let block = rec0.get(start..)?;
    if block.len() < 12 || &block[0..4] != b"EXTH" {
        return None;
    }
    let total = be32(block, 4)? as usize;
    let count = be32(block, 8)? as usize;
    let end = total.min(block.len());
    let mut out = Vec::new();
    let mut at = 12usize;
    for _ in 0..count {
        if at + 8 > end {
            break;
        }
        let kind = be32(block, at)?;
        let len = be32(block, at + 4)? as usize;
        // len 含这 8 字节头；小于 8 或越过块尾都是坏数据，直接收工
        if len < 8 || at + len > end {
            break;
        }
        out.push((kind, &block[at + 8..at + len]));
        at += len;
    }
    Some(out)
}

fn image_ext(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpg");
    }
    if b.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Some("png");
    }
    if b.starts_with(b"GIF8") {
        return Some("gif");
    }
    if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        return Some("webp");
    }
    None
}

/// 读 MOBI / AZW3 / PRC 的书名、作者与封面。
///
/// 任何一步失败都只让那一项为 None，不整体失败 —— 元数据缺失不该阻断阅读。
pub fn read_mobi(data: &[u8]) -> Option<MobiMeta> {
    let offs = record_offsets(data)?;
    let rec0 = record(data, &offs, 0)?;
    if rec0.get(16..20)? != b"MOBI" {
        return None;
    }

    let header_len = be32(rec0, 20)? as usize;
    let encoding = be32(rec0, 28).unwrap_or(65001);
    let exth_flags = be32(rec0, 128).unwrap_or(0);
    let first_image = be32(rec0, 108).unwrap_or(NO_INDEX);

    // 书名：MOBI 头的「完整文件名」，偏移相对记录 0 起点
    let title = (|| {
        let off = be32(rec0, 84)? as usize;
        let len = be32(rec0, 88)? as usize;
        if len == 0 {
            return None;
        }
        let s = decode(rec0.get(off..off.checked_add(len)?)?, encoding);
        (!s.is_empty()).then_some(s)
    })();

    let mut author = None;
    let mut exth_title = None;
    let mut cover_offset = None;
    let mut thumb_offset = None;

    // bit 6（0x40）置位才表示存在 EXTH 块
    if exth_flags & 0x40 != 0 {
        if let Some(recs) = parse_exth(rec0, 16 + header_len) {
            for (kind, value) in recs {
                match kind {
                    100 => author = Some(decode(value, encoding)).filter(|s| !s.is_empty()),
                    // 503 = Updated Title，比「完整文件名」更贴近书店里的正式书名
                    503 => exth_title = Some(decode(value, encoding)).filter(|s| !s.is_empty()),
                    201 => cover_offset = be32(value, 0),
                    202 => thumb_offset = be32(value, 0),
                    _ => {}
                }
            }
        }
    }

    let cover = [cover_offset, thumb_offset]
        .into_iter()
        .flatten()
        .find_map(|rel| {
            if first_image == NO_INDEX || rel == NO_INDEX {
                return None;
            }
            let bytes = record(data, &offs, first_image as usize + rel as usize)?;
            let ext = image_ext(bytes)?;
            Some((ext.to_string(), bytes.to_vec()))
        });

    Some(MobiMeta {
        title: exth_title.or(title),
        author,
        cover,
    })
}

/// PalmDOC 压缩（MOBI 里最常见的 compression=2）。
///
/// 它是一个 LZ77 变体，按「首字节」分四档：
///   0x00          → 字面量 0（NUL）
///   0x01..=0x08   → 接下来 c 个字节原样照抄
///   0x09..=0x7F   → 就是这一个字节本身
///   0x80..=0xBF   → 两字节组成 back-reference：d = 11 位距离、l = 3 位长度+3
///   0xC0..=0xFF   → 空格 + (c ^ 0x80)，专为英文书的空格做的便宜编码
///
/// 逐条按规范写，没有走捷径：这条链上错一位，整本书就是乱码，
/// 而且**不会报错**——乱码照样能建索引，只是搜谁都搜不到。
fn unpalmdoc(src: &[u8]) -> Option<Vec<u8>> {
    let mut out: Vec<u8> = Vec::with_capacity(src.len() * 2);
    let mut i = 0usize;
    while i < src.len() {
        let c = src[i];
        i += 1;
        match c {
            0x00 => out.push(0),
            0x01..=0x08 => {
                let n = c as usize;
                let end = i.checked_add(n)?.min(src.len());
                out.extend_from_slice(&src[i..end]);
                i = end;
            }
            0x09..=0x7F => out.push(c),
            0x80..=0xBF => {
                let lo = *src.get(i)?;
                i += 1;
                let pair = ((c as u32) << 8) | lo as u32;
                let distance = ((pair >> 3) & 0x07FF) as usize;
                let length = ((pair & 0x07) as usize) + 3;
                // 距离为 0 或越过已解出的内容都是坏数据，认怂退出
                if distance == 0 || distance > out.len() {
                    return None;
                }
                let mut at = out.len() - distance;
                for _ in 0..length {
                    let b = *out.get(at)?;
                    out.push(b);
                    at += 1;
                }
            }
            _ => {
                out.push(0x20);
                out.push(c ^ 0x80);
            }
        }
    }
    Some(out)
}

/// 抽出 MOBI / AZW3 / PRC 的**正文**（给全文检索建索引用）。
///
/// 与 `read_mobi` 的分工：那个只读元数据与封面（翻开书就要用，必须快），
/// 这个要把几兆的解压+剥标记跑完，慢得多，只在建索引时调。
///
/// 抽不到就返回 None —— 调用方把它记进「这本书没建成索引」，不影响别的书。
/// 已知不支持：`compression=17480`（HUFF/CDIC，字典压缩，解压表本身也是
/// 一套专有格式）与带 DRM 的书。
pub fn read_mobi_text(data: &[u8]) -> Option<String> {
    let offs = record_offsets(data)?;
    let rec0 = record(data, &offs, 0)?;

    // PalmDOC 头（记录 0 的前 16 字节）里才是正文的长度与记录数
    let compression = be16(rec0, 0)?;
    let text_len = be32(rec0, 4)? as usize;
    let text_records = be16(rec0, 8)? as usize;
    let encryption = be16(rec0, 12).unwrap_or(0);
    if encryption != 0 {
        return None;
    }
    if text_records == 0 || text_records > 65_535 {
        return None;
    }

    // 编码只写在 MOBI 头里（偏移 28 = MOBI 头的 text Encoding）；
    // 纯 PalmDOC（TEXtREAd）没有这个头，给 0 让 decode 交给 chardetng 猜
    let has_mobi_header = rec0.get(16..20) == Some(b"MOBI");
    let encoding = if has_mobi_header { be32(rec0, 28).unwrap_or(65001) } else { 0 };

    let mut raw: Vec<u8> = Vec::with_capacity(text_len.min(64 << 20));
    for i in 1..=text_records {
        let rec = record(data, &offs, i)?;
        match compression {
            // 1 = 不压缩。老 PRC 有这种，直接拼
            1 => raw.extend_from_slice(rec),
            2 => raw.extend_from_slice(&unpalmdoc(rec)?),
            // 17480 = HUFF/CDIC，需要 HUFF 解压表，暂不支持
            _ => return None,
        }
        // 已经够 text_len 就别再解后面的（尾记录通常是索引/图片）
        if raw.len() >= text_len {
            break;
        }
    }
    raw.truncate(text_len.min(raw.len()));

    let text = decode(&raw, encoding);
    if text.is_empty() {
        return None;
    }
    Some(crate::markup::html_to_text(&text))
}
