#!/usr/bin/env python3
"""StarDict 词典 → TSV（给看书架的「离线词典」用）。

为什么走 TSV 而不是直接生成 db：TSV 是人可读、可用文本工具检查的中间格式，
出问题一眼能看出来；而且用户想换词典时，只要把任何 StarDict 词典喂给这个脚本，
不用碰应用代码。

StarDict 的格式（2.4.2）就三个文件：
  .ifo       纯文本头。要看 `sametypesequence`，常见是 `m`（纯文本释义）
  .idx       词条表，逐条为「word\\0 + 大端 uint32 偏移 + 大端 uint32 长度」，
             按 word 排序（所以能二分）
  .dict.dz   正文。**是合法的 gzip 流**（dictzip 只是给 gzip 加了块索引，
             用来做随机访问），所以整份 gzip 解开就是全部正文，
             按 idx 里的偏移/长度切片即得每条释义

本脚本刻意只用标准库：装 pip 包在这台机器上是负担，而这里真正需要的
只有 gzip / struct / io。

用法：
  python stardict2tsv.py <词典目录> [输出.tsv]

目录里要有同一 basename 的 .ifo/.idx/.dict.dz（或未压缩的 .dict）。
"""

import gzip
import io
import os
import re
import struct
import sys

# 中文 StarDict 词典绝大多数是 GB 系（文件名里的 -gb 就是），
# 少数是 UTF-8。按 UTF-8 试一次，失败再退 GB18030 —— 不靠猜文件名。
ENCODINGS = ("utf-8", "gb18030", "big5")

# 带声调的元音。**有它才是拼音**，这是识别首行拼音的主判据。
TONE = "āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜüńňǹê"
# 拼音行里还会出现的符号：成语注音用全角逗号/顿号，`Qī－Yī` 用全角连字符，
# `yī…bù…` 用省略号，还有间隔号与半角连字符/斜杠。
# `〃`（U+3003）是现代汉语词典的「同上一个音」记号，写作 `gū〃chǎn` ——
# 少了它，那 160 条双音节词会被当成「首行不是拼音」，拼音留在正文里出不来。
PINYIN_PUNCT = "，、…·・'’-－~～.．/〃"

_PINYIN_CHARS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
                    + TONE + PINYIN_PUNCT + " ")
# 词条首行前面的全角/半角括号注（现代汉语词典写繁体或异体，如 `汉` 的 `（漢）`）
_PAREN = re.compile(r"^[（(][^）)]{1,6}[）)]")


def split_pinyin(first_line: str):
    """首行若是拼音，返回 (拼音, 前置括号注 或 None)；不是就返回 None。

    为什么在**转换期**做这件事、而不是让应用运行时判断：
    这里可以「先看整本词典」再决定（见 detect_pinyin），依据充分；
    应用那边只有单独一条释义，判据不足 —— 一条 `bu de` 到底是拼音还是英文，
    脱离上下文谁也说不准。转换期判对了，导出成朗道同款的 `*[拼音]` 前缀，
    读取端一行都不用改。

    两道判据：
      ① 有带声调的元音 —— 最强的信号，英文释义里几乎不会有 `āéǐǜ`。
      ② 退一步：短（≤12 字符）、全小写、最多两段、纯字母。
         现代汉语词典里轻声词就写成 `le`（了）`men`（们）`bu de`（不得），
         这批没有声调符号。②只在本词典已被判定为「拼音词典」时才生效。
    """
    if not first_line or len(first_line) > 48:
        return None
    lead = None
    core = first_line
    m = _PAREN.match(first_line)
    if m:
        lead = m.group(0)
        core = first_line[m.end():].strip()
    if not core or not set(core) <= _PINYIN_CHARS:
        return None
    if any(c in TONE for c in core):
        return core, lead
    flat = core.replace(" ", "")
    if len(core) <= 12 and core.islower() and len(core.split()) <= 2 and flat.isalpha():
        return core, lead
    return None


def detect_pinyin(entries) -> bool:
    """整本词典首行是否普遍是拼音（≥60% 带声调）。"""
    if not entries:
        return False
    sample = entries[:2000]
    hit = sum(1 for _, text in sample if _head_has_tone(text))
    return hit >= len(sample) * 0.6


def _head_has_tone(text: str) -> bool:
    hit = split_pinyin(text.split("\\n")[0])
    return bool(hit and any(c in TONE for c in hit[0]))


def lift_pinyin(text: str) -> str:
    """把首行拼音摘成 `*[拼音]` 前缀，与朗道英汉的格式对齐。

    括号注（`（漢）`）留回正文最前面 —— 它是「繁体/异体」的信息，
    属于注释的一部分，不该跟着音标被摘走。
    """
    lines = text.split("\\n")
    hit = split_pinyin(lines[0])
    if not hit:
        return text
    pinyin, lead = hit
    rest = lines[1:]
    if lead:
        if rest:
            rest[0] = lead + rest[0]
        else:
            rest = [lead]
    tail = "\\n".join(rest)
    return f"*[{pinyin}]" + ("\\n" + tail if tail else "")


def decode(raw: bytes) -> str:
    for enc in ENCODINGS:
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    # 全都不行就用替换字符硬解，宁可个别字变问号，也别整本词典报废
    return raw.decode("gb18030", errors="replace")


def read_ifo(path: str) -> dict:
    meta = {}
    with io.open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if "=" in line:
                key, value = line.split("=", 1)
                meta[key.strip()] = value.strip()
    return meta


def read_idx(path: str):
    """解析 .idx。返回 [(word_bytes, offset, size), ...]"""
    with open(path, "rb") as fh:
        data = fh.read()
    out = []
    at = 0
    total = len(data)
    while at < total:
        end = data.find(b"\x00", at)
        if end < 0 or end + 9 > total:
            break
        word = data[at:end]
        offset, size = struct.unpack(">II", data[end + 1 : end + 9])
        out.append((word, offset, size))
        at = end + 9
    return out


def read_dict(path: str) -> bytes:
    if path.endswith(".dz"):
        with gzip.open(path, "rb") as fh:
            return fh.read()
    with open(path, "rb") as fh:
        return fh.read()


def find_one(folder: str, suffix: str) -> str:
    for name in sorted(os.listdir(folder)):
        if name.endswith(suffix):
            return os.path.join(folder, name)
    raise SystemExit(f"目录里找不到 {suffix}：{folder}")


def clean(body: str) -> str:
    """释义清洗。

    只做三件必要的事，不碰内容本身：
      ① 统一换行（LF）
      ② 把换行转义成字面 `\\n` —— TSV 一行一条，多行释义会撑破行结构
      ③ 去掉制表符（同样是分隔符冲突）
    保留 `\\n` 之外的一切，包括朗道那种 /* ... */ 与 [网络] 之类的小标记：
    它们是词典内容的一部分，前端怎么显示是前端的事。
    """
    body = body.replace("\r\n", "\n").replace("\r", "\n")
    body = body.replace("\t", " ")
    return body.replace("\n", "\\n").strip()


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    folder = sys.argv[1]
    ifo_path = find_one(folder, ".ifo")
    base = ifo_path[: -len(".ifo")]
    idx_path = base + ".idx"
    dz_path = base + ".dict.dz"
    dict_path = dz_path if os.path.exists(dz_path) else base + ".dict"

    meta = read_ifo(ifo_path)
    out_path = sys.argv[2] if len(sys.argv) > 2 else base + ".tsv"

    book = meta.get("bookname", os.path.basename(base))
    wordcount = meta.get("wordcount", "?")
    seq = meta.get("sametypesequence", "m")
    print(f"词典：{book}")
    print(f"  词条数 {wordcount} · 释义类型 {seq} · {os.path.basename(dict_path)}")

    body = read_dict(dict_path)
    print(f"  正文解压后 {len(body) / 1048576:.1f} MB")

    rows = read_idx(idx_path)
    print(f"  索引读出 {len(rows)} 条")

    # 先把全部词条读出来（57 万条量级也就几十 MB），因为「这本书是不是
    # 拼音词典」要看整体分布才能定，边转边写就没这个机会了。
    entries = []
    for word_raw, offset, size in rows:
        text = clean(decode(body[offset : offset + size]))
        word = decode(word_raw).strip()
        if text and word:
            entries.append((word, text))

    pinyin_mode = detect_pinyin(entries)
    if pinyin_mode:
        print("  首行多为拼音 → 摘成 *[拼音] 前缀（与朗道同格式，读取端零改动）")
    else:
        print("  首行不是拼音 → 原样保留")

    written = 0
    with io.open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        # 第一行是元信息，方便应用显示「这是什么词典」。以 # 开头，读取端跳过
        fh.write(f"#book\t{book}\n")
        for word, text in entries:
            if pinyin_mode:
                text = lift_pinyin(text)
            fh.write(f"{word}\t{text}\n")
            written += 1

    size_mb = os.path.getsize(out_path) / 1048576
    print(f"完成 → {out_path}（{written} 条，{size_mb:.1f} MB）")


if __name__ == "__main__":
    main()
