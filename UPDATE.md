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

- `src-tauri/target/release/latest.json`
- 清单中 `platforms` 用到的所有更新包（例如 `AgglsnRR.app.tar.gz`）
- 可选：普通 `.dmg` / `.exe` / `.msi`，供没有自动更新清单时手动下载

`.sig` 的内容已经写入 `latest.json`，不需要单独上传。**不要只上传 `.app` 或 `.dmg`。** 一键更新依赖 `latest.json` 和签名的更新包。

## 5. 验证

安装旧版本后，打开：

**左下角 AgglsnRR 按钮 → 检查更新 → 立即更新并重启**

应用会显示下载进度，校验签名后自动安装并重启。macOS 上应用需要位于可写目录（通常为「应用程序」）。

已经安装“不支持 Updater”的旧版本用户，需要手动安装首个带一键更新能力的版本；之后的版本才能自动更新。

正式公开分发仍建议配置 Apple Developer ID 签名和公证；Tauri 更新签名与 Apple 签名是两套独立机制。
