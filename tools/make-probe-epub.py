"""生成一本最小的 EPUB，给 design/probe 做真实排版验证用。

不是给人读的书：内容是按句型拼出来的中文，目的是产生「足够多页」的正文，
让 foliate 真的去分栏 —— 一页两栏还是四栏、中缝落在哪，只有真跑才看得出来。

用法：python tools/make-probe-epub.py
输出：design/probe/sample.epub
"""

import os
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "design", "probe", "sample.epub")

SENTENCES = [
    "他推开门的时候，走廊尽头的灯正一盏一盏地暗下去，像是有人沿着长长的通道往前走，顺手把光都收走了。",
    "雨落在铁皮雨棚上，声音密而匀，听久了会以为时间本身也在下坠。",
    "桌上那杯茶早就凉透了，表面结着一层薄薄的膜，映出窗外缓慢移动的云。",
    "她一直觉得，一个人真正的秘密从来不藏在嘴里，而是藏在他收拾东西的顺序里。",
    "城市在夜里会换一副面目，白日里那些体面的轮廓全都软下来，变成一片模糊的光。",
    "旧钟的秒针卡了一下，又继续往前走，好像刚才那一瞬的犹豫从未发生过。",
    "他想起很多年前的那个夏天，蝉声把人声都盖住了，所有人都在大声说话，却谁也没听见谁。",
    "纸页翻过去的声音很轻，但在这样安静的房间里，轻也是一种响动。",
    "她把信折回原来的形状，沿着早已存在的折痕，一次也没有折错。",
    "远处的江面上有船经过，汽笛声绕过楼群才传到这里，已经变得又低又长。",
    "有些东西一旦被命名，就再也没法当作没看见过了。",
    "走廊墙上挂着的照片一年比一年黄，照片里的人却一年比一年年轻。",
]


def paragraph(seed: int, count: int = 4) -> str:
    """按固定步长从句型池里取句子拼成一段，保证每次生成结果一致。"""
    picked = [SENTENCES[(seed * 3 + i * 5) % len(SENTENCES)] for i in range(count)]
    return "".join(picked)


def chapter(title: str, index: int, paragraphs: int = 14) -> str:
    body = "\n".join(
        f"      <p>{paragraph(index * 100 + n)}</p>" for n in range(paragraphs)
    )
    return f"""<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <meta charset="utf-8"/>
    <title>{title}</title>
    <link rel="stylesheet" type="text/css" href="style.css"/>
  </head>
  <body>
    <section>
      <h2>{title}</h2>
{body}
    </section>
  </body>
</html>
"""


CONTAINER = """<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
"""

STYLE = """body { margin: 0; padding: 0; }
h2 { font-size: 1.4em; margin: 0 0 1em; text-align: center; }
p { margin: 0 0 0.5em; }
"""

NAV = """<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
  <head><meta charset="utf-8"/><title>目录</title></head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>目录</h1>
      <ol>
        <li><a href="ch1.xhtml">第一章　灯一盏一盏地暗下去</a></li>
        <li><a href="ch2.xhtml">第二章　折痕</a></li>
        <li><a href="ch3.xhtml">第三章　汽笛绕过楼群</a></li>
      </ol>
    </nav>
  </body>
</html>
"""

TITLES = ["第一章　灯一盏一盏地暗下去", "第二章　折痕", "第三章　汽笛绕过楼群"]

OPF = f"""<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:bookshelf-probe-0001</dc:identifier>
    <dc:title>排版验证样书</dc:title>
    <dc:creator>嘉嘉</dc:creator>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">2026-09-22T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="style.css" media-type="text/css"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="ch3"/>
  </spine>
</package>
"""


def main() -> None:
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with zipfile.ZipFile(OUT, "w") as z:
        # mimetype 必须第一个写入且不压缩，否则不是合法 EPUB
        z.writestr(zipfile.ZipInfo("mimetype"), "application/epub+zip", zipfile.ZIP_STORED)
        z.writestr("META-INF/container.xml", CONTAINER, zipfile.ZIP_DEFLATED)
        z.writestr("OEBPS/content.opf", OPF, zipfile.ZIP_DEFLATED)
        z.writestr("OEBPS/nav.xhtml", NAV, zipfile.ZIP_DEFLATED)
        z.writestr("OEBPS/style.css", STYLE, zipfile.ZIP_DEFLATED)
        for i, title in enumerate(TITLES, start=1):
            z.writestr(f"OEBPS/ch{i}.xhtml", chapter(title, i), zipfile.ZIP_DEFLATED)
    print(f"wrote {OUT} ({os.path.getsize(OUT)} bytes)")


if __name__ == "__main__":
    main()
