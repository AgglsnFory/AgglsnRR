"""为 design/epubcheck.mjs 导出书库数据。

书里的 OPF 与正文都在 zip 里，Node 侧没有解压库，所以这一步用 Python
（标准库 zipfile）把「包内条目名 / 清单声明 / 各章的资源引用」抽成一个 json，
再由 epubcheck.mjs 用 foliate 同款的解析规则复算。

用法（在 ebook-reader 目录下）：
    python tools/epubcheck_dump.py <library.db 所在目录>
默认读 src-tauri/target/debug/data/library.db（dev 构建的数据目录）。
"""
import io
import json
import os
import re
import sqlite3
import sys
import zipfile

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(here)
data_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    root, "src-tauri", "target", "debug", "data")
out_path = os.path.join(root, "design", "epubcheck.json")

ITEM_RE = re.compile(r"<item\b[^>]*>")
ATTR_RE = {"href": re.compile(r'\bhref="([^"]*)"'),
           "mediaType": re.compile(r'media-type="([^"]*)"')}
IMG_RE = re.compile(r'<(?:img|image)\b[^>]*?(?:src|xlink:href)="([^"]+)"')
LINK_RE = re.compile(r'<link\b[^>]*?href="([^"]+)"')
DOC_EXT = (".xhtml", ".html", ".htm")

con = sqlite3.connect(f"file:{os.path.join(data_dir, 'library.db')}?mode=ro", uri=True)
books = []
for bid, title, path in con.execute(
        "SELECT id, title, path FROM books WHERE format='epub' ORDER BY id"):
    try:
        z = zipfile.ZipFile(path)
        container = z.read("META-INF/container.xml").decode("utf-8", "replace")
        opf_path = re.search(r'full-path="([^"]+)"', container).group(1)
        opf = z.read(opf_path).decode("utf-8", "replace")
    except Exception as e:
        print(f"跳过 #{bid} {title[:20]}：{e}")
        continue

    items = []
    for tag in ITEM_RE.findall(opf):
        items.append({k: (r.search(tag).group(1) if r.search(tag) else None)
                      for k, r in ATTR_RE.items()})

    chapters = []
    for name in z.namelist():
        if not name.lower().endswith(DOC_EXT):
            continue
        try:
            text = z.read(name).decode("utf-8", "replace")
        except Exception:
            continue
        refs = IMG_RE.findall(text)
        links = LINK_RE.findall(text)
        if refs or links:
            chapters.append({"href": name, "refs": refs, "links": links})

    books.append({"id": bid, "title": title[:22], "opfPath": opf_path,
                  "names": z.namelist(), "items": items, "chapters": chapters})

os.makedirs(os.path.dirname(out_path), exist_ok=True)
with io.open(out_path, "w", encoding="utf-8") as fh:
    json.dump(books, fh, ensure_ascii=False)
print(f"导出 {len(books)} 本 → {out_path}")
