//! 检查更新：问 Gitee 仓库的 releases，比版本号，拿安装包的下载直链。
//!
//! ## 为什么查 Gitee 而不是自建服务
//!
//! 仓库就在 Gitee，release 资产自带 CDN 直链，不用自己搭更新服务器。
//! 公开仓库的 releases API **无需 token**；私有仓库会返回 404/403 —— 那种情况
//! 这里如实报错，前端降级成「打开 releases 页让用户自己下」。
//!
//! ## 版本比较
//!
//! tag 约定为 `v0.1.0` / `0.1.0` 这种三段式。按数字段逐位比，不按字符串比 ——
//! 字符串比会把 `0.10.0` 判成小于 `0.9.0`。非三段式的 tag 忽略，不拿它当最新版。
//!
//! ## 安装包选择
//!
//! 同一个 Release 可以同时放 Windows / macOS / Linux、x64 / arm64 的包。先按
//! 操作系统筛扩展名，再按架构挑精确匹配；没有精确匹配时接受 universal 包。
//! 只有兼容包里只剩一个且没写架构时才接受它，避免把别的架构误下给用户。
//!
//! ## 一键更新
//!
//! Release 里同时上传 `latest.json` 时，走 Tauri Updater：校验签名、下载、安装、
//! 重启。Gitee 没有固定的“最新附件”直链，所以先用 releases API 找到最新版对应
//! 的 `latest.json` 地址，再把它作为运行时 updater endpoint。没有清单或清单不可用时
//! 回退到按系统/架构挑安装包，用户仍可手动更新。

use serde::{Deserialize, Deserializer, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

const REPO: &str = "youngfuyi/agglsnread";
const API: &str = "https://gitee.com/api/v5/repos/youngfuyi/agglsnread/releases";
const UPDATE_EVENT: &str = "update-progress";
static INSTALLING: AtomicBool = AtomicBool::new(false);

/// 返回给前端的一次更新检查结果。
/// 前端 api.ts 用 camelCase，这里统一 rename，免得两边字段名对不上。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    /// 最新版本号（去掉 v 前缀），如 "0.2.0"
    pub version: String,
    /// release 标题
    pub name: String,
    /// release 正文（Markdown）
    pub body: String,
    /// release 网页地址（永远有，降级时也能给用户）
    pub page_url: String,
    /// 当前系统与架构对应的安装包直链（.msi / .exe / .dmg / .AppImage）
    pub asset_url: Option<String>,
    /// 安装包文件名
    pub asset_name: Option<String>,
    /// 安装包字节数
    pub asset_size: Option<u64>,
    /// true = 可直接在应用内下载、安装并重启；false = 只能下载安装包手动更新。
    pub auto_update: bool,
}

/// 前端监听的一键更新进度。
#[derive(Clone, Serialize)]
#[serde(
    tag = "event",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum UpdateProgress {
    Started,
    Progress {
        downloaded: u64,
        content_length: Option<u64>,
    },
    DownloadFinished,
    Installing,
    Installed,
}

/// 查最新 release，并与 `current`（如 "0.1.0"）比较。
///
/// 没有比 current 更新的 release → 返回 Ok(None)。
/// 网络失败 / 仓库私有 → 返回 Err，由前端决定降级方式。
pub async fn check(app: &AppHandle, current: &str) -> Result<Option<UpdateInfo>, String> {
    let Some(release) = latest_release(current).await? else {
        return Ok(None);
    };

    // 有 latest.json 就优先走签名更新；清单缺失/不可用时回退到手动安装包。
    if let Some(manifest) = release
        .assets
        .iter()
        .find(|asset| is_update_manifest(&asset.name))
    {
        match check_updater(app, &manifest.browser_download_url).await {
            Ok(Some(update)) => {
                return Ok(Some(UpdateInfo {
                    version: update.version,
                    name: release
                        .name
                        .clone()
                        .unwrap_or_else(|| release.tag_name.clone()),
                    body: update
                        .body
                        .clone()
                        .filter(|body| !body.trim().is_empty())
                        .unwrap_or_else(|| release.body.clone()),
                    page_url: release_page(&release),
                    asset_url: None,
                    asset_name: None,
                    asset_size: None,
                    auto_update: true,
                }));
            }
            Ok(None) => {}
            Err(e) => eprintln!("自动更新检查失败，回退手动安装：{e}"),
        }
    }

    Ok(Some(manual_info(&release)))
}

/// 一键下载、校验、安装并重启。安装期间前端会收到 `update-progress` 事件。
pub async fn install(app: &AppHandle) -> Result<(), String> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("更新已经在进行中".to_string());
    }
    let result = install_inner(app).await;
    INSTALLING.store(false, Ordering::SeqCst);
    result
}

async fn install_inner(app: &AppHandle) -> Result<(), String> {
    let current = app.package_info().version.to_string();
    let release = latest_release(&current)
        .await?
        .ok_or_else(|| "当前没有可用的自动更新".to_string())?;
    let manifest = release
        .assets
        .iter()
        .find(|asset| is_update_manifest(&asset.name))
        .ok_or_else(|| "最新 Release 没有 latest.json，请手动下载安装包更新".to_string())?;
    let update = check_updater(app, &manifest.browser_download_url)
        .await?
        .ok_or_else(|| "更新清单中没有可用的新版本".to_string())?;

    let _ = app.emit(UPDATE_EVENT, UpdateProgress::Started);
    let mut downloaded = 0u64;
    let progress_app = app.clone();
    let bytes = update
        .download(
            move |chunk_length, content_length| {
                downloaded += chunk_length as u64;
                let _ = progress_app.emit(
                    UPDATE_EVENT,
                    UpdateProgress::Progress {
                        downloaded,
                        content_length,
                    },
                );
            },
            {
                let app = app.clone();
                move || {
                    let _ = app.emit(UPDATE_EVENT, UpdateProgress::DownloadFinished);
                }
            },
        )
        .await
        .map_err(|e| format!("下载更新失败：{e}"))?;

    let _ = app.emit(UPDATE_EVENT, UpdateProgress::Installing);
    update
        .install(&bytes)
        .map_err(|e| format!("安装更新失败：{e}"))?;
    let _ = app.emit(UPDATE_EVENT, UpdateProgress::Installed);

    // Windows 的 install 会直接退出并启动安装器；macOS / Linux 到这里再重启。
    app.restart();
}

async fn check_updater(
    app: &AppHandle,
    manifest_url: &str,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let endpoint = manifest_url
        .parse()
        .map_err(|e| format!("更新清单地址无效：{e}"))?;
    app.updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())
}

async fn latest_release(current: &str) -> Result<Option<Release>, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("初始化网络失败：{e}"))?;

    // 参数固定，直接拼进 URL —— reqwest 0.13 的 .query() 要额外 feature，不值得为
    // 一个常数参数开。API 我们自己拼的，没有注入风险。
    let resp = client
        .get(format!("{API}?per_page=10"))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "检查更新超时（30 秒）。网络不通或要挂代理。".to_string()
            } else if e.is_connect() {
                format!("连不上 Gitee：{e}")
            } else {
                format!("检查更新失败：{e}")
            }
        })?;

    if !resp.status().is_success() {
        let status = resp.status();
        // 私有仓库两种表现都可能：404（项目不可见）或 403（反爬/权限）
        return Err(format!(
            "Gitee 返回 {status}。仓库若设为私有，公开 API 读不到 releases —— 可把仓库改为公开，或到 releases 页手动看。"
        ));
    }

    // 先取文本再用 serde_json 解析：reqwest 的 .json() 只显示“error decoding
    // response body”，会藏掉“哪个字段类型不对”的关键原因。
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取 releases 响应失败：{e}"))?;
    let releases: Vec<Release> =
        serde_json::from_str(&text).map_err(|e| format!("解析 releases 失败：{e}"))?;
    let cur = parse_version(current)
        .ok_or_else(|| format!("当前版本号 {current} 不是 a.b.c 格式，无法比较"))?;

    // releases 按创建时间倒序，但 tag 未必递增（可能发错版本又删），
    // 所以遍历全部、取版本号最大的那个。
    Ok(releases
        .into_iter()
        .filter_map(|release| parse_version(trim_v(&release.tag_name)).map(|v| (v, release)))
        .filter(|(version, _)| *version > cur)
        .max_by(|(a, _), (b, _)| a.cmp(b))
        .map(|(_, release)| release))
}

fn manual_info(release: &Release) -> UpdateInfo {
    // 同一个 Release 可能同时放了多个系统和架构的包，按当前运行时环境挑。
    let asset = select_installer(
        &release.assets,
        std::env::consts::OS,
        std::env::consts::ARCH,
    );
    UpdateInfo {
        version: trim_v(&release.tag_name).to_string(),
        name: release
            .name
            .clone()
            .unwrap_or_else(|| release.tag_name.clone()),
        body: release.body.clone(),
        page_url: release_page(release),
        asset_url: asset.map(|a| a.browser_download_url.clone()),
        asset_name: asset.map(|a| a.name.clone()),
        asset_size: asset.map(|a| a.size),
        auto_update: false,
    }
}

fn release_page(release: &Release) -> String {
    release
        .html_url
        .clone()
        .unwrap_or_else(|| format!("https://gitee.com/{REPO}/releases"))
}

fn is_update_manifest(name: &str) -> bool {
    name.eq_ignore_ascii_case("latest.json")
}

#[derive(Clone, Deserialize)]
struct Release {
    tag_name: String,
    name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_release_body")]
    body: String,
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Clone, Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
    // Gitee 自动生成的 Source code (zip/tar.gz) 没有 size；安装包有。
    #[serde(default)]
    size: u64,
}

fn deserialize_release_body<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(PartialEq, Eq, PartialOrd, Ord, Clone, Copy, Debug)]
struct Version(u64, u64, u64);

fn parse_version(s: &str) -> Option<Version> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let a = parts[0].parse().ok()?;
    let b = parts[1].parse().ok()?;
    // 第三段可能带后缀（0.1.0-beta），只取数字前缀
    let c = parts[2].split('-').next()?.parse().ok()?;
    Some(Version(a, b, c))
}

fn trim_v(s: &str) -> &str {
    s.strip_prefix('v')
        .or_else(|| s.strip_prefix('V'))
        .unwrap_or(s)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Arch {
    X86_64,
    X86,
    Aarch64,
    Arm,
    Universal,
}

/// 返回安装包类型优先级；数字越小越优先。Windows 同架构下优先 MSI，其次 EXE。
fn installer_rank(name: &str, os: &str) -> Option<u8> {
    let n = name.to_ascii_lowercase();
    match os {
        "windows" if n.ends_with(".msi") => Some(0),
        "windows" if n.ends_with(".exe") => Some(1),
        "macos" if n.ends_with(".dmg") => Some(2),
        "linux" if n.ends_with(".appimage") => Some(3),
        _ => None,
    }
}

/// 文件名里的架构标记。先认 64 位，避免把 `x86_64` 误认成 32 位 x86。
fn asset_arch(name: &str) -> Option<Arch> {
    let n = name.to_ascii_lowercase();
    if has_any_marker(&n, &["universal", "universal2"]) {
        return Some(Arch::Universal);
    }
    if has_any_marker(&n, &["aarch64", "arm64"]) {
        return Some(Arch::Aarch64);
    }
    if has_any_marker(&n, &["x86_64", "x64", "amd64"]) {
        return Some(Arch::X86_64);
    }
    if has_any_marker(&n, &["i386", "i486", "i586", "i686", "x86"]) {
        return Some(Arch::X86);
    }
    if has_any_marker(&n, &["armv7l", "armv7", "armhf", "armv6", "arm"]) {
        return Some(Arch::Arm);
    }
    None
}

fn has_any_marker(name: &str, markers: &[&str]) -> bool {
    markers.iter().any(|marker| has_marker(name, marker))
}

/// 按完整词匹配架构标记：`x64` 能命中 `AgglsnRR_x64.dmg`，但不会命中 `notx64`。
fn has_marker(name: &str, marker: &str) -> bool {
    name.match_indices(marker).any(|(start, _)| {
        let end = start + marker.len();
        let left_ok = start == 0
            || !name[..start]
                .chars()
                .next_back()
                .unwrap()
                .is_ascii_alphanumeric();
        let right_ok =
            end == name.len() || !name[end..].chars().next().unwrap().is_ascii_alphanumeric();
        left_ok && right_ok
    })
}

fn current_arch(arch: &str) -> Option<Arch> {
    match arch {
        "x86_64" => Some(Arch::X86_64),
        "x86" => Some(Arch::X86),
        "aarch64" => Some(Arch::Aarch64),
        "arm" => Some(Arch::Arm),
        _ => None,
    }
}

fn select_installer<'a>(assets: &'a [Asset], os: &str, arch: &str) -> Option<&'a Asset> {
    let compatible: Vec<(&Asset, u8)> = assets
        .iter()
        .filter_map(|asset| installer_rank(&asset.name, os).map(|rank| (asset, rank)))
        .collect();

    let wanted = current_arch(arch);
    let exact = wanted.and_then(|wanted| {
        compatible
            .iter()
            .copied()
            .filter(|(asset, _)| asset_arch(&asset.name) == Some(wanted))
            .min_by_key(|(_, rank)| *rank)
            .map(|(asset, _)| asset)
    });
    if exact.is_some() {
        return exact;
    }

    let universal = compatible
        .iter()
        .copied()
        .filter(|(asset, _)| asset_arch(&asset.name) == Some(Arch::Universal))
        .min_by_key(|(_, rank)| *rank)
        .map(|(asset, _)| asset);
    if universal.is_some() {
        return universal;
    }

    // 兼容包只有一个且没标架构时，兼容老式命名；已知架构不匹配时不能误下。
    if compatible.len() == 1 {
        let (asset, _) = compatible[0];
        if asset_arch(&asset.name).is_none() {
            return Some(asset);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(name: &str) -> Asset {
        Asset {
            name: name.to_string(),
            browser_download_url: format!("https://example.com/{name}"),
            size: 1,
        }
    }

    fn selected<'a>(assets: &'a [Asset], os: &str, arch: &str) -> Option<&'a str> {
        select_installer(assets, os, arch).map(|asset| asset.name.as_str())
    }

    #[test]
    fn version_compare() {
        assert!(parse_version("0.10.0") > parse_version("0.9.0"));
        assert!(parse_version("1.0.0") > parse_version("0.99.99"));
        // 带 v 前缀的 tag 要先过 trim_v（生产里也是这么调的），parse_version 本身不认 v
        assert_eq!(parse_version(trim_v("v0.1.0")), Some(Version(0, 1, 0)));
        // 第三段可能带后缀（0.1.0-beta），只取数字前缀
        assert_eq!(parse_version(trim_v("0.1.0-beta")), Some(Version(0, 1, 0)));
    }

    #[test]
    fn installer_filter_still_ignores_source_archives() {
        let assets = [asset("source-code.zip"), asset("ReleaseNotes.md")];
        assert_eq!(selected(&assets, "macos", "aarch64"), None);
    }

    #[test]
    fn update_manifest_name_is_case_insensitive() {
        assert!(is_update_manifest("latest.json"));
        assert!(is_update_manifest("Latest.JSON"));
        assert!(!is_update_manifest("latest.json.sig"));
    }

    #[test]
    fn parses_gitee_source_assets_without_size() {
        let release: Release = serde_json::from_value(serde_json::json!({
            "tag_name": "v0.1.0",
            "name": null,
            "body": null,
            "html_url": null,
            "assets": [
                {
                    "name": "v0.1.0.zip",
                    "browser_download_url": "https://gitee.com/example/v0.1.0.zip"
                }
            ]
        }))
        .unwrap();
        assert_eq!(release.body, "");
        assert_eq!(release.assets[0].size, 0);
    }

    #[test]
    fn macos_prefers_exact_arch_over_universal() {
        let assets = [
            asset("AgglsnRR_0.2.0_x64.dmg"),
            asset("AgglsnRR_0.2.0_universal.dmg"),
            asset("AgglsnRR_0.2.0_aarch64.dmg"),
        ];
        assert_eq!(
            selected(&assets, "macos", "aarch64"),
            Some("AgglsnRR_0.2.0_aarch64.dmg")
        );
        assert_eq!(
            selected(&assets, "macos", "x86_64"),
            Some("AgglsnRR_0.2.0_x64.dmg")
        );
    }

    #[test]
    fn macos_falls_back_to_universal() {
        let assets = [
            asset("AgglsnRR_0.2.0_x64.dmg"),
            asset("AgglsnRR_0.2.0_universal.dmg"),
        ];
        assert_eq!(
            selected(&assets, "macos", "aarch64"),
            Some("AgglsnRR_0.2.0_universal.dmg")
        );
    }

    #[test]
    fn windows_filters_os_and_prefers_msi_for_same_arch() {
        let assets = [
            asset("AgglsnRR_0.2.0_aarch64.dmg"),
            asset("AgglsnRR_0.2.0_x64-setup.exe"),
            asset("AgglsnRR_0.2.0_arm64.msi"),
            asset("AgglsnRR_0.2.0_x64.msi"),
        ];
        assert_eq!(
            selected(&assets, "windows", "x86_64"),
            Some("AgglsnRR_0.2.0_x64.msi")
        );
    }

    #[test]
    fn windows_arch_match_beats_installer_priority() {
        let assets = [
            asset("AgglsnRR_0.2.0_x64.msi"),
            asset("AgglsnRR_0.2.0_x86-setup.exe"),
        ];
        assert_eq!(
            selected(&assets, "windows", "x86"),
            Some("AgglsnRR_0.2.0_x86-setup.exe")
        );
    }

    #[test]
    fn linux_accepts_amd64_appimage() {
        let assets = [
            asset("AgglsnRR_0.2.0_amd64.AppImage"),
            asset("AgglsnRR_0.2.0_aarch64.AppImage"),
            asset("AgglsnRR_0.2.0_x64.dmg"),
        ];
        assert_eq!(
            selected(&assets, "linux", "x86_64"),
            Some("AgglsnRR_0.2.0_amd64.AppImage")
        );
    }

    #[test]
    fn refuses_to_download_the_wrong_architecture() {
        let assets = [asset("AgglsnRR_0.2.0_x64.dmg")];
        assert_eq!(selected(&assets, "macos", "aarch64"), None);
    }

    #[test]
    fn accepts_one_legacy_installer_without_arch_marker() {
        let assets = [asset("AgglsnRR.dmg")];
        assert_eq!(selected(&assets, "macos", "aarch64"), Some("AgglsnRR.dmg"));
    }

    #[test]
    fn does_not_guess_between_multiple_unknown_archives() {
        let assets = [asset("AgglsnRR.dmg"), asset("AgglsnRR-latest.dmg")];
        assert_eq!(selected(&assets, "macos", "aarch64"), None);
    }
}
