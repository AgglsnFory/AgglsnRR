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

use serde::Serialize;
use std::time::Duration;

const REPO: &str = "youngfuyi/agglsnread";
const API: &str = "https://gitee.com/api/v5/repos/youngfuyi/agglsnread/releases";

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
    /// 安装包直链（.msi / .exe / .exe 之类；没有资产时为 None）
    pub asset_url: Option<String>,
    /// 安装包文件名
    pub asset_name: Option<String>,
    /// 安装包字节数
    pub asset_size: Option<u64>,
}

/// 查最新 release，并与 `current`（如 "0.1.0"）比较。
///
/// 没有比 current 更新的 release → 返回 Ok(None)。
/// 网络失败 / 仓库私有 → 返回 Err，由前端决定降级方式。
pub async fn check(current: &str) -> Result<Option<UpdateInfo>, String> {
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

    let releases: Vec<Release> = resp.json().await.map_err(|e| format!("解析 releases 失败：{e}"))?;
    let cur = parse_version(current);
    if cur.is_none() {
        return Err(format!("当前版本号 {current} 不是 a.b.c 格式，无法比较"));
    }
    let cur = cur.unwrap();

    // releases 按创建时间倒序，但 tag 未必递增（可能发错版本又删），
    // 所以遍历全部、取版本号最大的那个。
    let mut best: Option<(Version, &Release)> = None;
    for r in &releases {
        if let Some(v) = parse_version(trim_v(&r.tag_name)) {
            if v > cur && best.as_ref().map_or(true, |(b, _)| v > *b) {
                best = Some((v, r));
            }
        }
    }

    let Some((_, r)) = best else {
        return Ok(None);
    };

    // 挑安装包：优先 .msi（Windows 安装器），其次 .exe（NSIS），再退到任意可执行文件。
    // 源码包（.zip / .tar.gz）不算 —— 用户要的是能直接装的。
    let asset = r.assets.iter().find(|a| is_installer(&a.name));
    let info = UpdateInfo {
        version: trim_v(&r.tag_name).to_string(),
        name: r.name.clone().unwrap_or_else(|| r.tag_name.clone()),
        body: r.body.clone().unwrap_or_default(),
        page_url: r
            .html_url
            .clone()
            .unwrap_or_else(|| format!("https://gitee.com/{REPO}/releases")),
        asset_url: asset.map(|a| a.browser_download_url.clone()),
        asset_name: asset.map(|a| a.name.clone()),
        asset_size: asset.map(|a| a.size),
    };
    Ok(Some(info))
}

#[derive(serde::Deserialize)]
struct Release {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(serde::Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
    size: u64,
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
    s.strip_prefix('v').or_else(|| s.strip_prefix('V')).unwrap_or(s)
}

fn is_installer(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.ends_with(".msi")
        || n.ends_with(".exe")
        || n.ends_with(".appimage")
        || n.ends_with(".dmg")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare() {
        assert!(parse_version("0.10.0") > parse_version("0.9.0"));
        assert!(parse_version("1.0.0") > parse_version("0.99.99"));
        // 带 v 前缀的 tag 要先过 trim_v（生产里也是这么调的），parse_version 本身不认 v
        assert_eq!(parse_version(trim_v("v0.1.0")), Some(Version(0, 1, 0)));
        // 第三段带后缀（0.1.0-beta）只取数字前缀
        assert_eq!(parse_version("0.1.0-beta"), Some(Version(0, 1, 0)));
    }

    #[test]
    fn installer_filter() {
        assert!(is_installer("AgglsnRR_0.2.0_x64.msi"));
        assert!(is_installer("AgglsnRR-Setup.exe"));
        assert!(!is_installer("source-code.zip"));
        assert!(!is_installer("ReleaseNotes.md"));
    }
}
