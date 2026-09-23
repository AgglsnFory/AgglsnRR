"""把 PNG 的指定矩形裁出来并最近邻放大，存成新 PNG —— 用来放大看边缘细节。

为什么单独要有这个：`png-probe.py` 只能给数字（均值/众数/剖面），答不了
「这条边上的像素到底长什么样」。而「色块边缘有杂色」这类问题必须逐像素看：
放大之后才分得清是抗锯齿的正常过渡，还是真的掺进了别的颜色。

纯 Python + zlib，不用 Pillow（与 png-probe.py 同源，PNG 读写各一份）。

用法：
    python tools/png-crop.py in.png out.png x0:x1@y0:y1 [--scale 6]
"""
import struct
import sys
import zlib


def load_png(path):
    d = open(path, "rb").read()
    pos = 8
    w = h = ct = None
    idat = b""
    while pos < len(d):
        ln = struct.unpack(">I", d[pos : pos + 4])[0]
        typ = d[pos + 4 : pos + 8]
        dat = d[pos + 8 : pos + 8 + ln]
        if typ == b"IHDR":
            w, h, _bd, ct = struct.unpack(">IIBB", dat[:10])
        elif typ == b"IDAT":
            idat += dat
        pos += 12 + ln
    raw = zlib.decompress(idat)
    ch = {0: 1, 2: 3, 4: 2, 6: 4}[ct]
    stride = w * ch
    out = bytearray()
    prev = bytearray(stride)
    p = 0
    for _ in range(h):
        f = raw[p]
        p += 1
        line = bytearray(raw[p : p + stride])
        p += stride
        for i in range(stride):
            a = line[i - ch] if i >= ch else 0
            b = prev[i]
            c = prev[i - ch] if i >= ch else 0
            x = line[i]
            if f == 1:
                x = (x + a) & 255
            elif f == 2:
                x = (x + b) & 255
            elif f == 3:
                x = (x + (a + b) // 2) & 255
            elif f == 4:
                pp = a + b - c
                pa, pb, pc = abs(pp - a), abs(pp - b), abs(pp - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                x = (x + pr) & 255
            line[i] = x
        out += line
        prev = line
    return w, h, ch, bytes(out)


def save_png(path, w, h, rgb):
    raw = b"".join(b"\x00" + rgb[y * w * 3 : (y + 1) * w * 3] for y in range(h))

    def chunk(t, d):
        return (
            struct.pack(">I", len(d))
            + t
            + d
            + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
        )

    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )
    open(path, "wb").write(png)


def main():
    args = sys.argv[1:]
    if len(args) < 3:
        print(__doc__)
        return
    src, dst, spec = args[0], args[1], args[2]
    scale = 6
    if "--scale" in args:
        scale = int(args[args.index("--scale") + 1])

    w, h, ch, px = load_png(src)
    xs, ys = spec.split("@") if "@" in spec else (spec, f"0:{h}")
    x0, x1 = (int(v) for v in xs.split(":"))
    y0, y1 = (int(v) for v in ys.split(":"))
    x0, x1 = max(0, x0), min(w, x1)
    y0, y1 = max(0, y0), min(h, y1)

    cw, chh = (x1 - x0) * scale, (y1 - y0) * scale
    buf = bytearray()
    for yy in range(chh):
        sy = y0 + yy // scale
        for xx in range(cw):
            sx = x0 + xx // scale
            i = (sy * w + sx) * ch
            buf += bytes(px[i : i + 3])
    save_png(dst, cw, chh, bytes(buf))
    print(f"{src} x[{x0},{x1}) y[{y0},{y1}) -> {dst} {cw}x{chh} (x{scale})")


if __name__ == "__main__":
    main()
