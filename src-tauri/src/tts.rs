//! 朗读的声音从哪儿来 —— **Windows 自己的语音合成**。
//!
//! ## 为什么不是浏览器那套 Web Speech API
//!
//! 最早用的是 `window.speechSynthesis` —— 那是标准做法，前端代码也最少。
//! 但它在这个应用里**一条语音都拿不到**：`getVoices()` 恒返回空数组。
//!
//! 根因不在我们这边，在 WebView2。微软在 WebView2Feedback#2660 里的答复原文：
//!
//! > I've confirmed this is a service that was disabled in WebView2 due to cost.
//! > We don't have plans to re-enable all of these voice services.
//!
//! （Issue 已 closed as completed。）同一条 issue 里 2022 年的实测**还留着本地语音**，
//! 而这个 runtime（153.0.4234.48）连本地语音也不给了 —— 所以那句
//! 「去 Windows 设置装个中文语音包」是**错的引导**：这台机器本来就有 4 条中文语音
//! （SAPI5 的 Huihui Desktop + OneCore 的 Huihui / Kangkang / Yaoyao），
//! 装了也没用，因为 WebView2 根本不问系统要。
//!
//! ## 于是绕开浏览器，直接问 Windows 要
//!
//! 用 `Windows.Media.SpeechSynthesis`（OneCore 那套，正好就是机器上那 3 条中文语音），
//! 把一段话**合成成 WAV 字节**交回前端，前端拿 `<audio>` 播。
//!
//! 为什么是「给字节」而不是「在这儿直接播」：
//!
//! - 播放、暂停、跳段、进度、跟读高亮 —— 这套调度前端已经写好且能自测，给字节就
//!   **一行都不用改**；在这儿直接播，就得再养一个 COM 对象、一条线程、一套完成事件，
//!   等于把同一件事做两遍，而且那套东西的错更难查；
//! - `<audio>` 的暂停是**真暂停**。Web Speech 那个 `pause()` 在长句上会静默失败
//!   （前端当初为此整段整段地念、绕开 `pause()`），换成 `<audio>` 之后这个坑自己没了。
//!
//! ## 最容易踩的坑：WinRT 得先初始化
//!
//! Tauri 的命令跑在 tokio 的工作线程上，那些线程**没调过 `CoInitializeEx`**。
//! 不初始化就直接 new，拿到的是 `CO_E_NOTINITIALIZED` —— 报错还看不出跟初始化有关。
//! 所以每次进命令先 `RoInitialize`。它幂等：已经初始化过只会返回 `S_FALSE`
//! （在 HRESULT 里算成功，`windows` crate 照样给 `Ok`）；线程若已用别的套间模式
//! 初始化过，返回 `RPC_E_CHANGED_MODE`，那种情况下 WinRT 也是可用的。
//! 两种情况都不该当失败处理，所以错误直接忽略。

use serde::Serialize;

/// 系统语音库里的一条声音。字段名走 camelCase —— 前端拿到的直接是 JS 对象。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Voice {
    /// 系统给的 token。存进偏好设置的就是它 —— 换台机器找不到就退回「自动挑」
    pub id: String,
    /// 给人看的名字，如 `Microsoft Huihui`
    pub name: String,
    /// BCP47，如 `zh-CN`。挑语音靠它，别拿名字猜
    pub lang: String,
    /// `男声` / `女声`；系统没给就是空串
    pub gender: String,
    /// 是不是系统默认的那一条
    pub default: bool,
}

#[cfg(windows)]
mod imp {
    use super::Voice;
    use windows::core::HSTRING;
    use windows::Media::SpeechSynthesis::{SpeechSynthesizer, VoiceGender};
    use windows::Storage::Streams::{DataReader, InputStreamOptions};
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

    /// 一段 WAV 的上限。
    ///
    /// 正常一段正文合成出来是几十 KB ~ 一两 MB。撞到这个数，说明**切段**那边出了问题
    /// （多半是整章被当成了「一段」）：与其把几十 MB 塞进 IPC 让界面卡住几秒，
    /// 不如直接说清楚是哪一类问题。
    const MAX_WAV: usize = 32 * 1024 * 1024;

    /// 一次朝流里要多少字节。
    ///
    /// 分块读，而不是 `LoadAsync(总长)` 一把梭：后者要先开一块和整段音频一样大的缓冲区，
    /// 而我们本来就是往 `Vec` 里追加，没必要两份。
    const READ_CHUNK: u32 = 256 * 1024;

    fn err(what: &str, e: windows::core::Error) -> String {
        format!("{what}：{e}")
    }

    /// 见文件头「最容易踩的坑」。没有参数、没有返回值可丢，唯一要做的就是调用它。
    fn init_winrt() {
        // SAFETY: RoInitialize 只动当前线程的套间状态，不碰任何指针
        unsafe {
            let _ = RoInitialize(RO_INIT_MULTITHREADED);
        }
    }

    /// 开一个合成器，给了音色就换成那一条。
    ///
    /// 指定的音色找不到（换了台机器、系统里把它删了）**不报错，用默认那条接着念** ——
    /// 用户想听的是书，不是「你上次选的那条语音不在了」。
    fn synth(voice_id: Option<&str>) -> Result<SpeechSynthesizer, String> {
        init_winrt();
        let s = SpeechSynthesizer::new().map_err(|e| err("系统语音引擎起不来", e))?;

        let Some(want) = voice_id.filter(|s| !s.is_empty()) else {
            return Ok(s);
        };
        let all = SpeechSynthesizer::AllVoices().map_err(|e| err("读不到系统语音库", e))?;
        let n = all.Size().map_err(|e| err("读不到系统语音库", e))?;
        for i in 0..n {
            let Ok(v) = all.GetAt(i) else { continue };
            if v.Id().map(|h| h.to_string()).unwrap_or_default() == want {
                // 也可能失败（那条语音这时正好被卸载）—— 失败就当没指定，别拦着念
                let _ = s.SetVoice(&v);
                break;
            }
        }
        Ok(s)
    }

    pub fn list_voices() -> Result<Vec<Voice>, String> {
        init_winrt();
        let all = SpeechSynthesizer::AllVoices().map_err(|e| err("读不到系统语音库", e))?;
        let n = all.Size().map_err(|e| err("读不到系统语音库", e))?;
        let default_id = SpeechSynthesizer::DefaultVoice()
            .ok()
            .and_then(|v| v.Id().ok())
            .map(|h| h.to_string())
            .unwrap_or_default();

        let mut out = Vec::with_capacity(n as usize);
        for i in 0..n {
            let Ok(v) = all.GetAt(i) else { continue };
            // 取不到 Id 的条目直接跳过：前端拿它当 key、存偏好，空 id 没有意义
            let id = v.Id().map(|h| h.to_string()).unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            out.push(Voice {
                default: id == default_id,
                id,
                name: v.DisplayName().map(|h| h.to_string()).unwrap_or_default(),
                lang: v.Language().map(|h| h.to_string()).unwrap_or_default(),
                gender: match v.Gender() {
                    Ok(VoiceGender::Female) => "女声".into(),
                    Ok(VoiceGender::Male) => "男声".into(),
                    _ => String::new(),
                },
            });
        }
        Ok(out)
    }

    pub fn synthesize(text: &str, voice_id: Option<&str>, rate: f64) -> Result<Vec<u8>, String> {
        if text.trim().is_empty() {
            return Err("这一段没有可念的文字".into());
        }
        let s = synth(voice_id)?;

        // 语速是**合成的时候**揉进音频里的，不是播放器倍速 ——
        // 倍速会把声音拉得又薄又怪，而合成器调的语速是自然的。
        // 设不上就算了（超出允许范围会返回 E_INVALIDARG），
        // 宁可这一段用默认语速，也不要因为它整段念不出来。
        if let Ok(opts) = s.Options() {
            let _ = opts.SetSpeakingRate(rate.clamp(0.5, 2.0));
        }

        let stream = s
            .SynthesizeTextToStreamAsync(&HSTRING::from(text))
            .map_err(|e| err("合成失败", e))?
            // get() 阻塞等合成完。外层命令是丢在 spawn_blocking 线程上跑的，堵得起；
            // 换成异步等待反而会把同一个合成器让给下一段，两段互相打架
            .get()
            .map_err(|e| err("合成失败", e))?;

        let reader = DataReader::CreateDataReader(&stream).map_err(|e| err("读不出合成结果", e))?;
        let mut out: Vec<u8> = Vec::new();
        loop {
            let got = reader
                .LoadAsync(READ_CHUNK)
                .map_err(|e| err("读不出合成结果", e))?
                .get()
                .map_err(|e| err("读不出合成结果", e))?;
            if got == 0 {
                break;
            }
            let mut buf = vec![0u8; got as usize];
            reader
                .ReadBytes(&mut buf)
                .map_err(|e| err("读不出合成结果", e))?;
            out.extend_from_slice(&buf);
            if out.len() > MAX_WAV {
                return Err(format!(
                    "这一段太长，合成出来的音频超过 {} MB —— 多半是这本书的段落没被切开",
                    MAX_WAV / 1024 / 1024
                ));
            }
        }

        if out.is_empty() {
            return Err("合成出来是空的".into());
        }
        Ok(out)
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Voice;

    /// 别的平台上还没有声音。
    ///
    /// 这里**明说做不到**，而不是回一个空列表 —— 空列表会被界面说成
    /// 「这台机器没装语音」，那是答错了方向：用户照着一辈子也修不好。
    /// 跟划词、搜索、CBR 那几处的处理保持一致。
    const NOT_HERE: &str = "朗读的声音目前只接了 Windows 的系统语音（WebView2 把浏览器的语音服务裁掉了，见 BUG_LIST 的 BUG-4）";

    pub fn list_voices() -> Result<Vec<Voice>, String> {
        Err(NOT_HERE.into())
    }

    pub fn synthesize(_text: &str, _voice_id: Option<&str>, _rate: f64) -> Result<Vec<u8>, String> {
        Err(NOT_HERE.into())
    }
}

pub use imp::{list_voices, synthesize};
