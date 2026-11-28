//! 「同时开几个界面」这件小事的落地实现。
//!
//! 应用默认**允许多开**：书架上右键一本书选「在新窗口打开」，会再启动一个
//! 本程序的进程，并让它直接翻到那本书 —— 两本对着读时这是唯一说得通的做法
//! （同一个窗口里换标签，看不到另一本）。
//!
//! 设置里的开关只负责**收紧**：关掉多开之后，再启动第二份就不该「点了没反应」，
//! 而是把已经开着的那份拎到前台。
//!
//! 为什么不用 `tauri-plugin-single-instance`：那个插件是**编译期**决定 ——
//! 装上它，第二个实例永远起不来，运行时就再也放不开了。这里要的是一个能来回
//! 拨的开关，所以自己拿命名互斥体判定。

/// 命名互斥体的名字。
///
/// `Local\` 前缀 = 只在当前登录会话里生效。换成 `Global\` 会让**另一个 Windows
/// 用户**开着的那份把我们挡在门外 —— 那是别人的桌面，不是我们的。
const MUTEX_NAME: &str = "Local\\AgglsnRR-single-instance";

/// 窗口标题（`tauri.conf.json` 里那个 `title`）。单实例模式下靠它找回已经
/// 开着的那份，所以要跟着配置走，别改一边。
const WINDOW_TITLE: &str = "AgglsnRR";

/// 抢「单实例」名额。
///
/// - `true`：本进程是第一个，照常启动；
/// - `false`：已经有一份在跑，调用方应该聚焦它然后退出。
///
/// 抢不到互斥体（API 失败）时**放行**：宁可能多开一个，也不要因为一个系统调用
/// 失败就让用户「点了打不开」。
#[cfg(windows)]
pub fn claim_single() -> bool {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;

    /// 互斥体句柄。**故意永不 CloseHandle**：一旦关掉，别的实例立刻就能进来，
    /// 单实例就形同虚设。进程退出时系统会替我们收。
    ///
    /// 存 `usize` 而不是 `HANDLE`，是因为 `HANDLE` 不是 `Sync`，进不了 `OnceLock`。
    static MUTEX: std::sync::OnceLock<usize> = std::sync::OnceLock::new();

    // 名字这里必须用 `HSTRING` 而不是 `w!` 宏：那个宏只认字面量，
    // 传常量进去编译期就报 "no rules expected"。
    let name = HSTRING::from(MUTEX_NAME);
    // SAFETY: CreateMutexW 只碰传入的两个参数，失败返回 Err，不产生悬垂引用。
    let Ok(handle) = (unsafe { CreateMutexW(None, true, &name) }) else {
        return true;
    };
    let _ = MUTEX.set(handle.0 as usize);

    // CreateMutexW 成功只说明「拿到了」，名字已经被占时它照样成功，并把
    // GetLastError 置成 ERROR_ALREADY_EXISTS —— 单实例的判定全靠这一句。
    // SAFETY: GetLastError 无参数、无副作用。
    unsafe { GetLastError() != ERROR_ALREADY_EXISTS }
}

#[cfg(not(windows))]
pub fn claim_single() -> bool {
    true
}

/// 把已经开着的那份窗口拎到前台。
///
/// 只做「尽力而为」：`SetForegroundWindow` 会被系统的前台锁定拒绝（另一个程序
/// 刚抢过焦点），那时窗口至少已经从最小化恢复出来了，用户看得见。
/// 返回是否找到了窗口 —— 调用方据此决定「退出」还是「照常启动」。
#[cfg(windows)]
pub fn focus_existing() -> bool {
    use windows::core::HSTRING;
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    let title = HSTRING::from(WINDOW_TITLE);
    // SAFETY: 三个调用都只操作系统窗口句柄；FindWindowW 找不到时返回 Err。
    unsafe {
        let Ok(hwnd) = FindWindowW(None, &title) else {
            return false;
        };
        let _ = ShowWindow(hwnd, SW_RESTORE);
        let _ = SetForegroundWindow(hwnd);
        true
    }
}

#[cfg(not(windows))]
pub fn focus_existing() -> bool {
    false
}

/// 这一次启动要不要直接打开某本书（`--book <id>`）。
///
/// 由「在新窗口打开」在拉起新进程时传进来；第一个实例（用户双击图标启动）
/// 没有这个参数，返回 `None`。
pub fn book_arg() -> Option<i64> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--book" {
            return args.next().and_then(|v| v.parse().ok());
        }
        // 也认 `--book=42` 这种写法：记事本里拼命令行的人两种都可能敲
        if let Some(rest) = arg.strip_prefix("--book=") {
            return rest.parse().ok();
        }
    }
    None
}
