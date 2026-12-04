//! 从各格式的文件里抽出**正文**，供全文检索建索引。
//!
//! 与 `text.rs` 的分工：那个是「喂给文本引擎读的字节 → 字符串」，
//! 这个要跨容器（ZIP、PalmDB、XML）把正文挑出来并剥掉标记。
//!
//! 一律**先嗅内容、再看扩展名**。理由：本项目的格式表把 doc/docx/rtf 这类
//! 交给 Calibre 转成 EPUB 再读，于是「扩展名是 doc、磁盘上是 EPUB」是常态。
//! 只看扩展名就会把一份 EPUB 当成 doc 去处理，然后失败。
//!
//! 抽不到就返回 Err，由调用方把这本书记进「没建成索引」的名单。
//! 检索是增值功能，不该因为一本书抽不出来就整体失败。

use std::io::Read;
use std::path::Path;

use crate::markup;
use crate::mobi;
use crate::text;

/// ZIP 的本地文件头签名。EPUB / FB2.zip / CBZ 都是 ZIP。
const ZIP_MAGIC: &[u8] = b"PK\x03\x04";

pub fn from_file(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取文件失败：{e}"))?;
    let format = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    from_bytes(&bytes, &format)
}

pub fn from_bytes(bytes: &[u8], format: &str) -> Result<String, String> {
    // ① 内容嗅探：能认出来的就不看扩展名
    if mobi::is_mobi(bytes) {
        return mobi::read_mobi_text(bytes).ok_or_else(|| "MOBI 正文解压失败（可能是加密或 HUFF 压缩）".to_string());
    }
    if bytes.starts_with(ZIP_MAGIC) {
        // ZIP 里没有可读文档（CBZ 是纯图片）时，落到下面的扩展名分支也好不了，
        // 这里直接把 zip 的结果返回
        return zip_text(bytes);
    }

    // ② 扩展名兜底
    match format {
        "txt" => Ok(text::decode(bytes)),
        "md" | "markdown" => Ok(markup::md_to_text(&text::decode(bytes))),
        // FB2 是 XML；xhtml/htm 与 html 同一套处理
        "html" | "htm" | "xhtml" | "fb2" | "xml" => Ok(markup::html_to_text(&text::decode(bytes))),
        // PDF 的正文在压缩流 + 字体子集（ToUnicode CMap）里，自己解不划算，
        // 交给 pdf-extract。扫描版没有文字层 → 空串，如实说清，不算「失败」。
        "pdf" => {
            let text = pdf_extract::extract_text_from_mem(bytes)
                .map_err(|e| format!("PDF 正文提取失败：{e}"))?;
            if text.trim().is_empty() {
                Err("这本 PDF 没有文字层（扫描版），没法建索引".to_string())
            } else {
                Ok(text)
            }
        }
        "" => Err("认不出这个格式".to_string()),
        other => Err(format!("{} 格式还不能建索引", other.to_ascii_uppercase())),
    }
}

/// ZIP 容器（EPUB / FB2.zip / CBZ）：把所有 HTML 文档按顺序拼起来。
///
/// 刻意**不**去解析 OPF 的 spine 顺序：检索只关心「这段字在不在这本书里」，
/// 不关心它排第几章（片段是就地截取的，也不依赖全书的顺序）。
/// 解析 spine 要多写几十行、还要处理各种畸形的 manifest，
/// 换来的只是「跨文件相邻的词能搜到」这种极端场景 —— 不值。
fn zip_text(bytes: &[u8]) -> Result<String, String> {
    let mut zip =
        zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| format!("解压失败：{e}"))?;

    let mut parts: Vec<String> = Vec::new();
    for i in 0..zip.len() {
        let mut entry = match zip.by_index(i) {
            Ok(e) => e,
            // 单条读不了就跳过，别让一本书里一个坏条目毁掉整本
            Err(_) => continue,
        };
        let name = entry.name().to_ascii_lowercase();
        if !(name.ends_with(".xhtml") || name.ends_with(".html") || name.ends_with(".htm")) {
            continue;
        }
        // 目录页不是正文：搜「目录」时不应该命中的是导航文件本身
        let base = name.rsplit('/').next().unwrap_or(&name);
        if base.contains("nav") || base.contains("toc") {
            continue;
        }
        let mut buf = Vec::new();
        if entry.read_to_end(&mut buf).is_err() {
            continue;
        }
        let part = markup::html_to_text(&text::decode(&buf));
        if !part.trim().is_empty() {
            parts.push(part);
        }
    }

    if parts.is_empty() {
        return Err("这个文件里没有可读的正文（纯图片的漫画包？）".to_string());
    }
    Ok(parts.join("\n\n"))
}
