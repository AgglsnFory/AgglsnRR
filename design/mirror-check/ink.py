"""统计 PNG 指定矩形内的「墨迹率」（暗像素占比）。

用途：翻页复印件（PageMirror）的**像素**验证。
几何能证明「位置对」，但证明不了「画出来了」—— 复印件被 overflow 裁掉、
或被合成层剔除时，rect 照样是对的（本项目在 `backface-visibility` 上栽过一次，
当时是量红像素占比 0.0% 才发现的）。只有像素能戳穿。

纯标准库，无需 Pillow。
用法：python ink.py <png> <x> <y> <w> <h> [<x2 y2 w2 h2> ...]
"""

import struct
import sys
import zlib

LUM_THRESHOLD = 200  # 低于此亮度算「墨」


def decode(path):
    d = open(path, "rb").read()
    if d[:8] != b"\x89PNG\r\n\x1a\n":
        raise SystemExit(f"{path}: 不是 PNG")
    pos, idat, hdr = 8, [], None
    while pos < len(d):
        ln = struct.unpack(">I", d[pos : pos + 4])[0]
        typ = d[pos + 4 : pos + 8]
        if typ == b"IHDR":
            hdr = struct.unpack(">IIBB", d[pos + 8 : pos + 18])
        elif typ == b"IDAT":
            idat.append(d[pos + 8 : pos + 8 + ln])
        elif typ == b"IEND":
            break
        pos += 12 + ln
    w, h, bd, ct = hdr
    if bd != 8:
        raise SystemExit(f"{path}: 仅支持 8bit（实际 {bd}）")
    ch = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ct]
    bpp = ch
    stride = w * bpp
    raw = zlib.decompress(b"".join(idat))
    rows, prev, p = [], bytearray(stride), 0
    for _ in range(h):
        f = raw[p]
        p += 1
        line = bytearray(raw[p : p + stride])
        p += stride
        if f == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 255
        elif f == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 255
        elif f == 3:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 255
        elif f == 4:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                q = a + b - c
                pa, pb, pc = abs(q - a), abs(q - b), abs(q - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 255
        rows.append(bytes(line))
        prev = line
    return w, h, bpp, rows


def ink(rows, bpp, x0, y0, w0, h0):
    dark = tot = 0
    for y in range(max(0, y0), min(len(rows), y0 + h0)):
        row = rows[y]
        for x in range(max(0, x0), x0 + w0):
            i = x * bpp
            if i + 2 >= len(row):
                break
            lum = 0.299 * row[i] + 0.587 * row[i + 1] + 0.114 * row[i + 2]
            tot += 1
            if lum < LUM_THRESHOLD:
                dark += 1
    return dark, tot


if __name__ == "__main__":
    if len(sys.argv) < 6:
        raise SystemExit(__doc__)
    path = sys.argv[1]
    w, h, bpp, rows = decode(path)
    print(f"{path}  {w}x{h} bpp={bpp}")
    a = sys.argv[2:]
    for k in range(0, len(a), 4):
        x0, y0, w0, h0 = (int(v) for v in a[k : k + 4])
        dark, tot = ink(rows, bpp, x0, y0, w0, h0)
        pct = (dark / tot * 100) if tot else 0.0
        print(f"  区域 (x{x0} y{y0} {w0}x{h0})  墨迹 {dark}/{tot} = {pct:.3f}%")
