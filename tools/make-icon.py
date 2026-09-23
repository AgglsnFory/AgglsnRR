"""生成书架 App 的图标源图（1024x1024 PNG）。

纯标准库实现：用圆角矩形的有符号距离场做抗锯齿，避免引入 Pillow。
产物 app-icon.png 交给 `npx tauri icon` 生成各平台尺寸。
"""

import math
import struct
import zlib
from pathlib import Path

SIZE = 1024
OUT = Path(__file__).resolve().parent.parent / "app-icon.png"

BG = (24, 95, 165)
PAGE = (255, 255, 255)
SPINE = (127, 179, 227)
RULE = (198, 205, 214)

COVER = (252, 232, 776, 792, 38)
SPINE_BAR = (252, 232, 318, 792, 38)
RULES = [(372, 322), (372, 394), (372, 466), (372, 538)]


def sd_round_rect(px, py, x0, y0, x1, y1, r):
    """到圆角矩形边界的有符号距离，内部为负。"""
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    dx = abs(px - cx) - ((x1 - x0) / 2 - r)
    dy = abs(py - cy) - ((y1 - y0) / 2 - r)
    outside = math.hypot(max(dx, 0.0), max(dy, 0.0))
    return outside + min(max(dx, dy), 0.0) - r


def coverage(d):
    return min(max(0.5 - d, 0.0), 1.0)


def over(dst, src, alpha):
    """src 以 alpha 叠到 dst（预乘前的直读表示），返回新 (rgb, alpha)。"""
    (dr, dg, db), da = dst
    na = alpha + da * (1 - alpha)
    if na <= 0:
        return ((0.0, 0.0, 0.0), 0.0)
    r = (src[0] * alpha + dr * da * (1 - alpha)) / na
    g = (src[1] * alpha + dg * da * (1 - alpha)) / na
    b = (src[2] * alpha + db * da * (1 - alpha)) / na
    return ((r, g, b), na)


def main():
    raw = bytearray()
    for y in range(SIZE):
        raw.append(0)  # PNG 扫描线过滤器：None
        py = y + 0.5
        for x in range(SIZE):
            px = x + 0.5
            px_rgb, alpha = ((0.0, 0.0, 0.0), 0.0)
            px_rgb, alpha = over((px_rgb, alpha), BG, coverage(sd_round_rect(px, py, 0, 0, SIZE, SIZE, 230)))
            cover_a = coverage(sd_round_rect(px, py, *COVER))
            px_rgb, alpha = over((px_rgb, alpha), PAGE, cover_a)
            spine_a = coverage(sd_round_rect(px, py, *SPINE_BAR)) * cover_a
            px_rgb, alpha = over((px_rgb, alpha), SPINE, spine_a)
            for top in RULES:
                rule_a = coverage(sd_round_rect(px, py, top[0], top[1], 700, top[1] + 22, 11)) * cover_a
                px_rgb, alpha = over((px_rgb, alpha), RULE, rule_a)
            raw += bytes((
                min(255, max(0, round(px_rgb[0]))),
                min(255, max(0, round(px_rgb[1]))),
                min(255, max(0, round(px_rgb[2]))),
                min(255, max(0, round(alpha * 255))),
            ))

    def chunk(tag, data):
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    OUT.write_bytes(png)
    print(f"written {OUT} ({len(png)} bytes)")


if __name__ == "__main__":
    main()
