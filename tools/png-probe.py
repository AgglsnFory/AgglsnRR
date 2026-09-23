"""
无依赖 PNG 探针 —— 直接量像素，不靠肉眼判断截图。

为什么需要：截图的观感判断在缩放显示下极不可靠。这次就吃过两次亏 ——
一次把「双栏」看成单栏，一次把「被纸盖住的半页文字」看成「排版坏了」。
数字不会骗人。

用法：
    python tools/png-probe.py <图.png> [x0:x1@y0:y1 ...]
      不传范围时，对若干个横向条带各输出一行报告。

    python tools/png-probe.py <图.png> --profile x0:x1[@y0:y1] [--ink 170] [--min-ink 1]
      行剖面：逐行看墨迹，报「首个/最后有墨迹的行」「顶部/底部空白」「最长连续断口」。
      用来判两件事：「天地留白一不一致」（量正文首末行）和
      「中缝线有没有贯穿」（贯穿 = 断口为 0）。

    python tools/png-probe.py <图.png> --dominant x0:x1[@y0:y1] [--top 3]
      众数配色：报出现最多的几种**具体色值**。
      用来回答「用户设定的纸色/字色到底有没有真的画到页面上」——
      均值会被文字拉偏，众数不会。

输出：每条带在 y 范围内、指定 x 区间内的平均亮度 / 最暗像素 / 墨迹占比。
「墨迹」= 亮度低于阈值的像素，用来判断「这里到底有没有字」。
"""

import sys
import zlib


def load_png(path):
    with open(path, "rb") as f:
        data = f.read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "不是 PNG"
    pos = 8
    width = height = depth = ctype = None
    idat = bytearray()
    while pos < len(data):
        (length,) = int.from_bytes(data[pos : pos + 4], "big"),
        ctag = data[pos + 4 : pos + 8]
        body = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctag == b"IHDR":
            width = int.from_bytes(body[0:4], "big")
            height = int.from_bytes(body[4:8], "big")
            depth = body[8]
            ctype = body[9]
            if depth != 8:
                raise SystemExit(f"只支持 8bit，当前 {depth}")
        elif ctag == b"IDAT":
            idat += body
        elif ctag == b"IEND":
            break
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    raw = zlib.decompress(bytes(idat))
    stride = width * channels
    out = bytearray(height * stride)
    prev = bytearray(stride)
    p = 0
    for y in range(height):
        ft = raw[p]
        p += 1
        line = bytearray(raw[p : p + stride])
        p += stride
        if ft == 1:
            for i in range(channels, stride):
                line[i] = (line[i] + line[i - channels]) & 0xFF
        elif ft == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ft == 3:
            for i in range(stride):
                left = line[i - channels] if i >= channels else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ft == 4:
            for i in range(stride):
                a = line[i - channels] if i >= channels else 0
                b = prev[i]
                c = prev[i - channels] if i >= channels else 0
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 0xFF
        out[y * stride : (y + 1) * stride] = line
        prev = line
    return width, height, channels, out


def band_stats(img, x0, x1, y0, y1, ink=170):
    width, height, ch, px = img
    x0, x1 = max(0, x0), min(width, x1)
    y0, y1 = max(0, y0), min(height, y1)
    total = 0
    n = 0
    darkest = 255
    ink_n = 0
    red_n = 0
    for y in range(y0, y1):
        base = y * width * ch
        for x in range(x0, x1):
            i = base + x * ch
            r, g, b = px[i], px[i + 1], px[i + 2]
            lum = (299 * r + 587 * g + 114 * b) // 1000
            total += lum
            n += 1
            if lum < darkest:
                darkest = lum
            if lum < ink:
                ink_n += 1
            if r > 150 and g < 90 and b < 90:
                red_n += 1
    if not n:
        return None
    return {
        "mean": total / n,
        "darkest": darkest,
        "ink": ink_n / n,
        "red": red_n / n,
    }


def row_profile(img, x0, x1, y0, y1, ink=170):
    """逐行统计：每行有多少墨迹像素、最暗值是多少。

    条带统计只能回答「这块区域有没有字」，回答不了「哪一行开始有字」
    和「中间有没有断口」—— 而这两件事恰好就是「天地留白一不一致」和
    「中缝线有没有贯穿」的判据。所以按行切开来看。
    """
    width, height, ch, px = img
    x0, x1 = max(0, x0), min(width, x1)
    y0, y1 = max(0, y0), min(height, y1)
    rows = []
    for y in range(y0, y1):
        base = y * width * ch
        c = 0
        darkest = 255
        for x in range(x0, x1):
            i = base + x * ch
            r, g, b = px[i], px[i + 1], px[i + 2]
            lum = (299 * r + 587 * g + 114 * b) // 1000
            if lum < darkest:
                darkest = lum
            if lum < ink:
                c += 1
        rows.append((y, c, darkest))
    return rows


def dominant_colors(img, x0, x1, y0, y1, top=3):
    """出现次数最多的几种颜色（精确 RGB 计数）。

    「均值」会被文字拉偏，回答不了「这张纸到底是什么颜色」；
    而纸色恰恰是「用户改了纸色、到底有没有真的画到页面上」的唯一硬证据 ——
    页面九成以上的像素都是纸，所以众数就是它。

    刻意**不做量化归并**：纸是大片纯色，抗锯齿只会污染文字边缘的少数像素，
    精确计数反而能把纸的真实色值一字不差地报出来。
    """
    width, height, ch, px = img
    x0, x1 = max(0, x0), min(width, x1)
    y0, y1 = max(0, y0), min(height, y1)
    counts = {}
    n = 0
    for y in range(y0, y1):
        base = y * width * ch
        for x in range(x0, x1):
            i = base + x * ch
            key = (px[i], px[i + 1], px[i + 2])
            counts[key] = counts.get(key, 0) + 1
            n += 1
    if not n:
        return None
    ranked = sorted(counts.items(), key=lambda kv: -kv[1])[:top]
    return n, ranked


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    args = sys.argv[1:]
    path = args[0]
    profile = None
    dominant = None
    top = 3
    ink = 170
    min_ink = 1
    rest = []
    i = 1
    while i < len(args):
        a = args[i]
        if a == "--profile":
            profile = args[i + 1]
            i += 2
        elif a == "--dominant":
            dominant = args[i + 1]
            i += 2
        elif a == "--top":
            top = int(args[i + 1])
            i += 2
        elif a == "--ink":
            ink = int(args[i + 1])
            i += 2
        elif a == "--min-ink":
            min_ink = int(args[i + 1])
            i += 2
        else:
            rest.append(a)
            i += 1

    img = load_png(path)
    print(f"{path}  {img[0]}x{img[1]}  channels={img[2]}")

    if dominant is not None:
        xs, ys = dominant.split("@") if "@" in dominant else (dominant, f"0:{img[1]}")
        x0, x1 = (int(v) for v in xs.split(":"))
        y0, y1 = (int(v) for v in ys.split(":"))
        res = dominant_colors(img, x0, x1, y0, y1, top)
        if res is None:
            print(f"  x[{x0},{x1}) y[{y0},{y1})  （空范围）")
            return
        n, ranked = res
        print(f"  众数配色 x[{x0},{x1}) y[{y0},{y1})  共 {n} 像素")
        for (r, g, b), c in ranked:
            print(
                f"    #{r:02x}{g:02x}{b:02x}  rgb({r:3d},{g:3d},{b:3d})"
                f"  {c * 100 / n:5.1f}%  ({c} 像素)"
            )
        return

    if profile is not None:
        xs, ys = profile.split("@") if "@" in profile else (profile, f"0:{img[1]}")
        x0, x1 = (int(v) for v in xs.split(":"))
        y0, y1 = (int(v) for v in ys.split(":"))
        rows = row_profile(img, x0, x1, y0, y1, ink)
        hit = [y for y, c, _ in rows if c >= min_ink]
        print(f"  行剖面 x[{x0},{x1}) y[{y0},{y1})  判墨阈值亮度<{ink}  每行≥{min_ink}像素")
        if not hit:
            print("  ⚠️ 这一段整片空白（没有任何墨迹）")
            return
        first, last = hit[0], hit[-1]
        print(f"  首个有墨迹的行 y={first}   最后一个 y={last}   （共 {len(hit)} 行有墨迹）")
        print(f"  顶部空白 {(first - y0)}px   底部空白 {(y1 - 1 - last)}px")
        # 最长连续断口 —— 中缝线有没有贯穿，看的就是这个数
        gap = best = 0
        gap_at = best_at = 0
        gaps = []
        hitset = set(hit)
        for y in range(y0, y1):
            if y in hitset:
                if gap >= 3:
                    gaps.append((gap_at, gap))
                gap = 0
            else:
                if gap == 0:
                    gap_at = y
                gap += 1
                if gap > best:
                    best, best_at = gap, gap_at
        if gap >= 3:
            gaps.append((gap_at, gap))
        if best:
            print(f"  最长连续断口 {best}px（起于 y={best_at}）   共 {len(gaps)} 段断口")
        else:
            print(f"  ✅ 全程无断口")
        return

    if rest:
        rngs = []
        for spec in rest:
            xs, ys = spec.split("@") if "@" in spec else (spec, "0:0")
            x0, x1 = (int(v) for v in xs.split(":"))
            y0, y1 = (int(v) for v in ys.split(":"))
            rngs.append((x0, x1, y0, y1))
    else:
        # 默认：正文行所在的横向条带（避开顶部标题区与底部进度线）
        rngs = [
            (0, img[0], 60, 640),
        ]
    for x0, x1, y0, y1 in rngs:
        s = band_stats(img, x0, x1, y0, y1, ink)
        if s is None:
            print(f"  x[{x0:>4},{x1:>4}) y[{y0:>4},{y1:>4})  （空范围）")
            continue
        print(
            f"  x[{x0:>4},{x1:>4}) y[{y0:>4},{y1:>4})  "
            f"均值={s['mean']:6.1f}  最暗={s['darkest']:3d}  "
            f"墨迹率={s['ink'] * 100:5.1f}%  红占比={s['red'] * 100:5.1f}%"
        )


if __name__ == "__main__":
    main()
