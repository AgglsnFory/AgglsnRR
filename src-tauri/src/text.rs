/// 纯文本转 UTF-8：先看 BOM，再用 chardetng 猜测（GBK / GB18030 / Big5 是中文老书重灾区）。
pub fn decode(bytes: &[u8]) -> String {
    let text = if let Some((enc, bom_len)) = encoding_rs::Encoding::for_bom(bytes) {
        let (s, _, _) = enc.decode(&bytes[bom_len..]);
        s.into_owned()
    } else {
        let mut detector = chardetng::EncodingDetector::new();
        detector.feed(bytes, true);
        let enc = detector.guess(None, true);
        let (s, _, _) = enc.decode(bytes);
        s.into_owned()
    };
    // 统一换行，避免 Windows 文本里混着 \r 影响分页计算
    if text.contains('\r') {
        text.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        text
    }
}
