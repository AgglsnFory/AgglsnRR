# 漫画引擎的测试夹具

`src/comic.rs` 里那些「真包」测试的输入。都是小文件（合计约 12 KB），
提交进仓库，测试随时能重跑 —— 不是一次性的临时产物。

## 每个文件是什么

| 文件 | 是什么 | 用来验 |
|---|---|---|
| `pages12.cbz` | 12 张图，`1.png` … `12.png` | 页序必须是**自然序**（10 排在 9 后面，而不是排到 1 后面） |
| `pages12-rar5.cbr` | 同上内容，RAR5 格式 | 内嵌的 unrar 解码器真能解开一个 rar |
| `subdirs.cbz` / `subdirs-rar5.cbr` | `v01/001.png` … `v02/005.png` | 子目录保留；RAR 里存的反斜杠要换成 `/` 再给前端 |
| `junk.cbz` | 两张图 + `Thumbs.db` + `readme.txt` + `__MACOSX/._1.png` | 打包混进来的系统垃圾不算页 |
| `traversal.cbz` | `1.png` + `../evil.png` + `a/../../evil2.png` | Zip Slip：不许写到缓存目录外面 |
| `drivepath.cbz` | `1.png` + `C:/evil.png` + `1.png:ads` | 盘符 / NTFS 数据流一律拒 |
| `notacomic.cbz` | 只有 `readme.txt` | 报错要说「没有图片」，且不留半截缓存 |
| `disguised.cbz` | 内容是 RAR，后缀却写 `.cbz` | 按**内容**嗅探，不信扩展名 |
| `disguised.cbr` | 内容是 ZIP，后缀却写 `.cbr` | 同上，反方向 |
| `locked.cbr` | RAR5 + 密码 `123` | 明说「加了密」，而不是含糊的「解压失败」 |
| `raw/` | 上面各个包的原始图片 | 跟解压结果**逐字节**比对 |

## 怎么造出来的

图片是手写的最小 PNG（8×8，每页颜色不同 → 字节就不同，才能逐字节对回来），
没用 PIL —— 环境里不一定有。打包分两条路：

```bash
# ZIP 那批：Python 的 zipfile。恶意条目用 ZipInfo 直接写名字，
# 不走 write()（那条路会把 .. 规范化掉，造不出想验的东西）

# RAR 那批：WinRAR 的命令行
"/c/Program Files/WinRAR/rar.exe" a -ep1 -y -ma5 out.cbr 1.png 2.png ...
#   -ep1  不把当前目录打进包里（包里就是 1.png，而不是 pages/1.png）
#   -ma5  RAR5 格式
#   -r    子目录那个要递归；加密那个再加 -p123（只加密数据，不加密文件名）
```

## 为什么没有 RAR4 的夹具

本机装的是 **WinRAR 7.00，`-ma4` 已经从「创建」里移除了**（报「未知选项: ma4」），
只能解、不能造。所以老 RAR4 包这条只能拿真机上的一本老漫画来验 ——
记在 `BUG_LIST.md` 的 V-20 里。

好消息是代码侧不用分别对待：RAR4 与 RAR5 的前六个字节都是 `Rar!\x1a\x07`，
都进 `extract_rar` 走的同一套 unrar API，格式差异由 unrar 库自己处理。
