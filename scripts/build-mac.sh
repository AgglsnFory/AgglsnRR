#!/usr/bin/env bash
#
# 在 macOS 上打出能直接双击的 AgglsnRead.app（顺带一个 .dmg）。
#
#   bash scripts/build-mac.sh
#
# ⚠️ 只能在 macOS 上跑。Tauri **不支持**从 Windows 交叉编译出 macOS 产物：
#    .app 要用 Xcode 的链接器、要过 codesign、dmg 要用 hdiutil —— 这三样都只在
#    macOS 上有。所以在别的平台上这个脚本会**当场退出并说明原因**，
#    而不是让你等到后面报一堆看不懂的链接错误。
#
# 不带参数。唯一可选的环境变量是 APPLE_SIGNING_IDENTITY（见文末）。
set -euo pipefail

say() { printf '\033[1;36m==>\033[0m %s\n' "$1"; }
die() { printf '\033[1;31m!!\033[0m %s\n' "$1" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] ||
  die "只能在 macOS 上跑（当前是 $(uname -s)）。Tauri 无法从别的平台交叉编译 macOS 产物。"

cd "$(dirname "$0")/.."

say "检查前置工具"
command -v node >/dev/null || die "没找到 node。装一个：https://nodejs.org/"
command -v cargo >/dev/null ||
  die "没找到 cargo。装 Rust：curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"
# Xcode 命令行工具给的是链接器和 hdiutil，缺了编不出来
xcode-select -p >/dev/null 2>&1 ||
  die "没装 Xcode 命令行工具。跑：xcode-select --install（装完要点一次同意条款）"
say "node $(node -v) · $(cargo --version)"

[ -d node_modules ] || {
  say "装前端依赖"
  npm ci
}

say "开始打包。Rust 那边要编全文索引和 UnRAR 的 C++，第一次要几分钟"
npm run tauri build

APP="src-tauri/target/release/bundle/macos/AgglsnRead.app"
[ -d "$APP" ] || die "没找到 $APP —— 原因在上面的构建输出里。"

say "打好了"
printf '   应用  %s\n' "$APP"
# dmg 的文件名带版本和架构（AgglsnRead_0.1.0_aarch64.dmg 这样），所以用通配找
find src-tauri/target/release/bundle/dmg -name '*.dmg' -maxdepth 1 2>/dev/null |
  sed 's/^/   镜像  /'

cat <<'NOTE'

几件要知道的事：

· **本机打出来的 .app 双击就能开**，不会被拦 —— 它没经过网络下载，
  系统不会给它打 quarantine 标记。
  但**拷到另一台 Mac 上**再开时，那边会以「来路不明的开发者」为由拦住。
  两条路：右键 → 打开 → 再点「打开」（只需一次）；或者先跑一句
    xattr -dr com.apple.quarantine "AgglsnRead.app"
  想彻底解决就去苹果开发者账号弄个签名证书，然后：
    APPLE_SIGNING_IDENTITY="Developer ID Application: 你的名字 (TEAMID)" \
      bash scripts/build-mac.sh

· **数据不在 .app 里面。** macOS 上落在
    ~/Library/Application Support/com.agglsn.bookshelf
  包内部只读，而且更新应用会把整个 .app 换掉 —— 数据放那儿会跟着一起没。
  （Windows 版相反：数据就在 exe 旁边的 data/，那是刻意的，绿色版靠它。）

· 想验一遍改没改对，看 MACOS.md 的「怎么验」。
NOTE
