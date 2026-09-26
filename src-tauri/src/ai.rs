//! 划词「问 AI」。
//!
//! 只认 **OpenAI 兼容** 的 `/chat/completions` —— 商汤 SenseNova、DeepSeek、
//! 通义、月之暗面、本地 Ollama 全都提供这个形状的接口，所以换服务商
//! 只改设置里那三行（地址 / Key / 模型名），这段代码一个字都不用动。
//!
//! 为什么发请求这件事放在 Rust 而不是前端 `fetch`：WebView2 的页面来源是
//! `http://tauri.localhost`，对第三方 API 属于跨域，而多数模型服务不给
//! CORS 头 —— 前端直接发必然被浏览器挡下，且报错信息是含糊的
//! 「Failed to fetch」，用户根本分不清是网络、key 还是模型名的问题。
//! 从 Rust 发没有跨域这回事，错误也能原样带回来。

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// 一轮对话。与 OpenAI 的 message 结构一致，直接 `serde` 出去。
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatArgs {
    /// 服务地址。填到 `/v1` 为止即可，`/chat/completions` 由这里补上
    pub base: String,
    /// API Key。**允许为空** —— 本地 Ollama 之类不需要鉴权
    pub key: String,
    pub model: String,
    pub messages: Vec<ChatMessage>,
}

/// 把用户填的地址补成完整的 `chat/completions` 端点。
///
/// 三种写法都得能用，因为各家文档给的「Base URL」不一样长：
///   `https://api.deepseek.com/v1`                  → `…/v1/chat/completions`
///   `https://api.deepseek.com/v1/`                 → 同上（尾斜杠不算数）
///   `https://api.deepseek.com/v1/chat/completions` → 原样（已经填全了）
///
/// 不猜 `/v1`：有的服务地址里根本没有它（如 Ollama 的
/// `http://localhost:11434/v1` 反而有），猜错了会得到一个 404，
/// 而 404 的报错看起来像「服务坏了」。宁可要求用户填全，也不擅自改写。
fn endpoint(base: &str) -> Result<String, String> {
    let b = base.trim().trim_end_matches('/');
    if b.is_empty() {
        return Err("还没填服务地址。去设置 → AI 随手问 里填上，或者从上面的预设里挑一个。".into());
    }
    if !b.starts_with("http://") && !b.starts_with("https://") {
        return Err(format!("服务地址要以 http:// 或 https:// 开头，现在是「{b}」。"));
    }
    if b.ends_with("/chat/completions") {
        Ok(b.to_string())
    } else {
        Ok(format!("{b}/chat/completions"))
    }
}

/// 按**字符**截断（不是字节）—— 中文按字节切会切出半个字，报错信息变乱码。
fn clip(s: &str, max: usize) -> String {
    let t = s.trim();
    let mut out: String = t.chars().take(max).collect();
    if t.chars().count() > max {
        out.push('…');
    }
    out
}

/// 从返回体里取出回答文本。
///
/// 除了标准的 `choices[0].message.content`，还要认 `reasoning_content`：
/// 推理模型（deepseek-reasoner 一类）在「想」的阶段只填这一项，
/// content 先是空的。不认它，用户会看到一片空白却没有任何报错。
fn pick_content(v: &Value) -> Option<String> {
    let msg = &v["choices"][0]["message"];
    let main = msg["content"].as_str().unwrap_or("").trim();
    if !main.is_empty() {
        return Some(main.to_string());
    }
    msg["reasoning_content"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

pub async fn chat(args: AiChatArgs) -> Result<String, String> {
    let url = endpoint(&args.base)?;
    if args.model.trim().is_empty() {
        return Err("还没填模型名（比如 deepseek-chat、gpt-4o-mini）。去设置 → AI 随手问 里看看预设。".into());
    }
    if args.messages.is_empty() {
        return Err("没有要问的内容。".into());
    }

    let body = json!({
        "model": args.model.trim(),
        "messages": args.messages,
        // 解释类的回答要稳、别发散；这个值不给用户调，调了只会让答案忽好忽坏
        "temperature": 0.3,
        "stream": false,
    });

    // 超时给得比一般的 HTTP 宽：推理模型想十几秒很正常，
    // 这里要是掐了，用户看到的是「连不上」，而其实服务正在算。
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| format!("初始化网络失败：{e}"))?;

    let mut req = client
        .post(&url)
        .header("Content-Type", "application/json")
        .json(&body);
    // 空 Key 不发这个头 —— 本地 Ollama 不需要，发了反而可能被拒
    let key = args.key.trim();
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {key}"));
    }

    let resp = req.send().await.map_err(|e| {
        // 这一层最容易含混过去，所以把常见的几种情况分开说
        if e.is_timeout() {
            format!("等太久了（超过 3 分钟）。{url} 没在时间内回答。")
        } else if e.is_connect() {
            format!("连不上 {url}：{e}。地址对不对？这台机器需不需要走代理？")
        } else {
            format!("请求失败：{e}")
        }
    })?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();

    if !status.is_success() {
        // **服务端把原因写在 body 里**（key 无效、余额不足、模型名写错、地址不对），
        // 它的原话比我们编的「请求失败」有用得多，所以原样带回去。
        return Err(format!(
            "服务返回 {}（{}）：{}",
            status.as_u16(),
            status.canonical_reason().unwrap_or(""),
            clip(&text, 600)
        ));
    }

    let v: Value = serde_json::from_str(&text)
        .map_err(|_| format!("返回的不是 JSON —— 地址可能指向了网页而不是接口：{}", clip(&text, 300)))?;

    pick_content(&v).ok_or_else(|| format!("返回里没有回答内容：{}", clip(&text, 300)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_appends_path() {
        assert_eq!(
            endpoint("https://api.deepseek.com/v1").unwrap(),
            "https://api.deepseek.com/v1/chat/completions"
        );
        // 尾斜杠不该变成双斜杠
        assert_eq!(
            endpoint("https://api.deepseek.com/v1/").unwrap(),
            "https://api.deepseek.com/v1/chat/completions"
        );
    }

    #[test]
    fn endpoint_keeps_full_url() {
        let full = "http://localhost:11434/v1/chat/completions";
        assert_eq!(endpoint(full).unwrap(), full);
    }

    #[test]
    fn endpoint_rejects_junk() {
        assert!(endpoint("").is_err());
        assert!(endpoint("  ").is_err());
        // 少了协议头也要拦，否则 reqwest 报的是看不懂的 builder error
        assert!(endpoint("api.deepseek.com/v1").is_err());
    }

    #[test]
    fn clip_is_char_safe() {
        // 全是中文，按字节切会 panic 或出乱码
        let s = "一二三四五六七八九十";
        assert_eq!(clip(s, 3), "一二三…");
        assert_eq!(clip(s, 10), s);
    }

    #[test]
    fn pick_content_falls_back_to_reasoning() {
        let v = json!({"choices":[{"message":{"content":"","reasoning_content":"想好了"}}]});
        assert_eq!(pick_content(&v).unwrap(), "想好了");
        let v2 = json!({"choices":[{"message":{"content":"答案"}}]});
        assert_eq!(pick_content(&v2).unwrap(), "答案");
        let v3 = json!({"choices":[]});
        assert!(pick_content(&v3).is_none());
    }
}
