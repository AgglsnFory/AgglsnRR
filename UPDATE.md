# 发布在线更新

应用现在支持两种更新方式：

- Release 中有 `latest.json`：应用内下载、校验签名、安装并重启。
- 没有 `latest.json`：按操作系统和架构下载 `.msi` / `.exe` / `.dmg` / `.AppImage`，手动安装。

## 1. 签名密钥只需生成一次

```bash
npm run tauri -- signer generate -- -w ~/.tauri/agglsnread_updater.key
```

会生成：

- `~/.tauri/agglsnread_updater.key`：私钥，**必须保密并备份，不能提交到仓库**
- `~/.tauri/agglsnread_updater.key.pub`：公钥，已配置在 `src-tauri/tauri.conf.json`

如果生成密钥时设置了密码，构建前还要设置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。丢失私钥或密码后，已经安装旧版本的用户将无法验证后续更新包。

## 2. 升级版本号

例如从 `0.1.0` 升到 `0.1.1`，同步修改：

- `package.json`
- `package-lock.json`
- `src-tauri/Cargo.toml`
- `src-tauri/tauri.conf.json`
- `src/components/AppMenu.tsx` 的 `VERSION`
- `CHANGELOG.md`

Release 标签必须与版本对应，例如 `v0.1.1`。相同版本不会触发更新提示。

## 3. 签名构建并生成清单

macOS / Linux：

```bash
npm run build:update
```

Windows PowerShell：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = "$HOME\.tauri\agglsnread_updater.key"
npm run build:update
```

脚本会：

1. 使用私钥执行 Tauri release 构建；
2. 生成 `.app.tar.gz`、`.msi`、`.exe` 或 `.AppImage` 的签名更新包；
3. 生成 `src-tauri/target/release/latest.json`。

只重新生成清单：

```bash
npm run build:update -- --manifest-only
```

## 4. 上传到 Gitee Release

在 Gitee 创建一个新 Release，标签与版本一致，然后上传：

- `latest.json`：清单
- 清单中 `platforms` 用到的所有更新包（例如 `AgglsnRR.app.tar.gz`）
- 可选：普通 `.dmg` / `.exe` / `.msi`，供没有自动更新清单时手动下载

`.sig` 的内容已经写入 `latest.json`，不需要单独上传。**不要只上传 `.app` 或 `.dmg`。** 一键更新依赖 `latest.json` 和签名的更新包。

⚠️ 合并双平台清单时，`darwin-aarch64` 的签名必须来自**本次 Mac 构建**生成的 `latest.json`，`windows-x86_64` 必须来自**本次 Windows 构建**的清单。抄旧版本的条目会让客户端报 `The signature verification failed` —— 0.1.2 已经踩过一次。

⚠️ 合并是**一个 JSON 对象**里放两个 `platforms` 条目，**不是把两份 `latest.json` 首尾拼在一起**。拼起来会变成两个 JSON 对象，客户端解析报 `Extra data`，检查更新直接失败并降级成「打开 releases 页」在浏览器下载 —— 0.1.4 已经踩过一次。

### 自动上传（推荐）

把两台机器构建出的文件放进同一个目录，例如：

```text
/Volumes/MyFILES/WorkBuddyOthers/AgglsnRR/待上传Gitee/
```

目录里应有 `latest.json`、清单里引用的所有更新包，以及带版本号的 `.dmg` / `.msi` / `.exe`。

Gitee 令牌（需要 `repo` 权限）二选一：

```bash
# ① 环境变量
export GITEE_TOKEN='你的令牌'

# ② 或写进文件（推荐；权限 600，别提交）
umask 077
printf '%s' '你的令牌' > ~/.gitee-token
```

然后：

```bash
# 先只检查：验签、核对版本号、列待上传文件，不碰线上
npm run release:upload -- --dir /Volumes/MyFILES/WorkBuddyOthers/AgglsnRR/待上传Gitee --dry-run

# 确认没问题再真正上传
npm run release:upload -- --dir /Volumes/MyFILES/WorkBuddyOthers/AgglsnRR/待上传Gitee
```

脚本会先用应用内置公钥验证每个平台的签名与对应安装包匹配、并检查签名里的 `version` 与清单版本一致；发现旧签名就整批中止。上传时会**先删同名旧附件再传新的**（否则线上会同时留两份 `latest.json`），最后拉一次线上清单核对。

## 5. 验证

安装旧版本后，打开：

**左下角 AgglsnRR 按钮 → 检查更新 → 立即更新并重启**

应用会显示下载进度，校验签名后自动安装并重启。macOS 上应用需要位于可写目录（通常为「应用程序」）。

已经安装“不支持 Updater”的旧版本用户，需要手动安装首个带一键更新能力的版本；之后的版本才能自动更新。

正式公开分发仍建议配置 Apple Developer ID 签名和公证；Tauri 更新签名与 Apple 签名是两套独立机制。
