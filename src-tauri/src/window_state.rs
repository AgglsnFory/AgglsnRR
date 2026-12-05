//! 记住窗口的大小 / 位置 / 最大化状态（V-41）。
//!
//! 为什么**不**用 tauri-plugin-window-state：那个插件要新增一份依赖，
//! 而且它默认连全屏、各窗口的几何一起记 —— 本应用只有一个主窗口、
//! 全屏是用户当场按 F11 的事，不该重启后还是全屏。
//! 这里只记三样东西，落在一个 JSON 文件里，**不写数据库**：
//! 数据库写入要先问主人（项目铁律），窗口几何显然不该惊动那条规矩。
//!
//! 冷启动的顺序很要紧：窗口在 tauri.conf.json 里是 `visible: false`，
//! 所以 restore 必须在 `win.show()` 之前跑完，否则用户会看见窗口先闪一下
//! 1280×840、再跳到自己习惯的大小。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent,
};

const FILE: &str = "window-state.json";
pub const DEFAULT_WIDTH: u32 = 1280;
pub const DEFAULT_HEIGHT: u32 = 840;
const MIN_WIDTH: u32 = 720;
const MIN_HEIGHT: u32 = 560;
/// 拖动窗口时 resize 事件一秒能来上百次，别每次都写盘
const SAVE_THROTTLE: Duration = Duration::from_millis(500);

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Bounds {
    /// `None` = 让系统居中（首次启动，还没有记忆）
    #[serde(default)]
    x: Option<i32>,
    #[serde(default)]
    y: Option<i32>,
    #[serde(default = "default_width")]
    width: u32,
    #[serde(default = "default_height")]
    height: u32,
    #[serde(default)]
    maximized: bool,
}

fn default_width() -> u32 {
    DEFAULT_WIDTH
}
fn default_height() -> u32 {
    DEFAULT_HEIGHT
}

impl Default for Bounds {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            maximized: false,
        }
    }
}

fn clamp(v: u32, lo: u32, hi: u32) -> u32 {
    v.clamp(lo, hi.max(lo))
}

/**
 * 物理像素 → 逻辑点。
 *
 * ⚠️ tauri.conf.json 里的 `width: 1280` 是**逻辑点**，而 `inner_size()` 返回的
 * 是**物理像素**。在 2x 屏上 1280 逻辑点 = 2560 物理像素 —— 0.1.2 的「恢复默认
 * 大小」就是错把 1280 当物理像素传进 `set_size()`，结果窗口只有半个那么大。
 * 所以这里统一用**逻辑点**存、用 LogicalSize 还回去，跨显示器缩放因子也才对。
 */
fn to_logical(px: u32, scale: f64) -> u32 {
    let s = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    clamp((px as f64 / s).round() as u32, MIN_WIDTH, 8192)
}

/// 从窗口当前状态抄一份（尺寸一律存逻辑点）。
fn from_window(win: &WebviewWindow) -> Bounds {
    let size = win.inner_size().unwrap_or_else(|_| PhysicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
    let scale = win.scale_factor().unwrap_or(1.0);
    let pos = win.outer_position().ok();
    Bounds {
        x: pos.map(|p| p.x),
        y: pos.map(|p| p.y),
        width: to_logical(size.width, scale),
        height: to_logical(size.height, scale),
        // 最大化状态由 `WindowEvent` 里的 Resized 顺手清掉：
        // 这里拿 is_maximized() 会把「最大化时的尺寸」当成普通尺寸记住
        maximized: false,
    }
}

/// `Tracker` 要能被 command 拿到（设置页的「恢复默认大小」），
/// 也要能在窗口事件里被 clone 一份长期持有，所以内部结构都是 Arc。
#[derive(Clone)]
pub struct Tracker {
    bounds: Arc<Mutex<Bounds>>,
    dir: PathBuf,
    last_save: Arc<Mutex<Instant>>,
}

impl Tracker {
    pub fn new(dir: &Path) -> Self {
        Self {
            bounds: Arc::new(Mutex::new(Bounds::default())),
            dir: dir.to_path_buf(),
            last_save: Arc::new(Mutex::new(Instant::now() - SAVE_THROTTLE)),
        }
    }

    fn path(&self) -> PathBuf {
        self.dir.join(FILE)
    }

    fn load(&self) -> Option<Bounds> {
        let text = std::fs::read_to_string(self.path()).ok()?;
        serde_json::from_str::<Bounds>(&text).ok()
    }

    fn save(&self) {
        let bounds = {
            match self.bounds.lock() {
                Ok(b) => b.clone(),
                Err(p) => p.into_inner().clone(),
            }
        };
        let text = match serde_json::to_string_pretty(&bounds) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("窗口状态写不进 JSON：{e}");
                return;
            }
        };
        if let Err(e) = std::fs::write(self.path(), text) {
            // 记不住窗口大小是小事，绝不能因此打断用户关窗
            eprintln!("窗口状态写盘失败：{e}");
        }
    }

    fn throttled_save(&self) {
        let now = Instant::now();
        let mut last = self.last_save.lock().unwrap_or_else(|p| p.into_inner());
        if now.duration_since(*last) < SAVE_THROTTLE {
            return;
        }
        *last = now;
        drop(last);
        self.save();
    }

    /// 必须在 `win.show()` 之前调用。
    pub fn begin(&self, app: &AppHandle) {
        let win = match app.get_webview_window("main") {
            Some(w) => w,
            None => return,
        };

        if let Some(saved) = self.load() {
            let mut b = saved;
            // 换显示器 / 拔掉外接屏之后，旧坐标可能落到屏幕外。
            // 与当前显示器求交集，保证窗口至少露出一大半。
            if let Ok(Some(monitor)) = win.current_monitor() {
                let ms = monitor.size();
                let mp = monitor.position();
                let scale = monitor.scale_factor();
                // 显示器尺寸是物理像素，存的是逻辑点，先换算再夹
                b.width = clamp(b.width, MIN_WIDTH, to_logical(ms.width, scale).max(MIN_WIDTH));
                b.height = clamp(b.height, MIN_HEIGHT, to_logical(ms.height, scale).max(MIN_HEIGHT));
                if let (Some(x), Some(y)) = (b.x, b.y) {
                    let right = mp.x + ms.width as i32;
                    let bottom = mp.y + ms.height as i32;
                    b.x = Some(x.clamp(mp.x, (right - 120).max(mp.x)));
                    b.y = Some(y.clamp(mp.y, (bottom - 120).max(mp.y)));
                }
            }
            let _ = win.set_size(LogicalSize::new(b.width, b.height));
            if let (Some(x), Some(y)) = (b.x, b.y) {
                let _ = win.set_position(PhysicalPosition::new(x, y));
            }
            if b.maximized {
                let _ = win.maximize();
            }
        }

        {
            let mut guard = self.bounds.lock().unwrap_or_else(|p| p.into_inner());
            *guard = from_window(&win);
            guard.maximized = false;
        }

        let tracker = self.clone();
        let win_for_events = win.clone();
        win.on_window_event(move |event| match event {
            WindowEvent::Resized(size) => {
                let mut b = tracker.bounds.lock().unwrap_or_else(|p| p.into_inner());
                // 最大化那一瞬也会来一次 Resized：不要把它当成用户调的大小
                if let Ok(true) = win_for_events.is_maximized() {
                    b.maximized = true;
                } else {
                    let scale = win_for_events.scale_factor().unwrap_or(1.0);
                    b.width = to_logical(size.width, scale);
                    b.height = to_logical(size.height, scale);
                    b.maximized = false;
                }
                drop(b);
                tracker.throttled_save();
            }
            WindowEvent::Moved(pos) => {
                let mut b = tracker.bounds.lock().unwrap_or_else(|p| p.into_inner());
                b.x = Some(pos.x);
                b.y = Some(pos.y);
                drop(b);
                tracker.throttled_save();
            }
            // 关窗时无条件写一次：上面那 500ms 节流可能刚好把最后一次拖动吞掉
            WindowEvent::CloseRequested { .. } => tracker.save(),
            _ => {}
        });
    }

    /// 设置页的「恢复默认窗口大小」。删掉记忆 + 当场把窗口摆回去，
    /// 两步都做，否则用户点了之后要重启才生效，看着像没点到。
    pub fn reset(&self, app: &AppHandle) -> Result<String, String> {
        let _ = std::fs::remove_file(self.path());
        let win = app
            .get_webview_window("main")
            .ok_or_else(|| "找不到主窗口".to_string())?;
        let _ = win.unmaximize();
        let _ = win.unminimize();
        let _ = win.set_size(LogicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
        let _ = win.center();

        let mut b = self.bounds.lock().unwrap_or_else(|p| p.into_inner());
        *b = Bounds {
            x: None,
            y: None,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            maximized: false,
        };
        drop(b);
        // center() 之后坐标由系统决定，不把旧的 x/y 写回去
        let mut last = self.last_save.lock().unwrap_or_else(|p| p.into_inner());
        *last = Instant::now();
        Ok(format!("窗口已恢复为默认大小 {DEFAULT_WIDTH} × {DEFAULT_HEIGHT}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_falls_back_to_defaults() {
        let dir = std::env::temp_dir().join("bookshelf-window-state-none");
        let _ = std::fs::remove_dir_all(&dir);
        let t = Tracker::new(&dir);
        assert!(t.load().is_none());
    }

    #[test]
    fn saved_bounds_round_trip() {
        let dir = std::env::temp_dir().join("bookshelf-window-state-roundtrip");
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::remove_file(dir.join(FILE));
        let t = Tracker::new(&dir);
        {
            let mut b = t.bounds.lock().unwrap();
            b.x = Some(120);
            b.y = Some(-30);
            b.width = 1500;
            b.height = 900;
            b.maximized = true;
        }
        t.save();
        let loaded = t.load().expect("刚写的却读不到");
        assert_eq!(loaded.x, Some(120));
        assert_eq!(loaded.y, Some(-30));
        assert_eq!((loaded.width, loaded.height), (1500, 900));
        assert!(loaded.maximized);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_file_is_ignored_not_fatal() {
        let dir = std::env::temp_dir().join("bookshelf-window-state-bad");
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join(FILE), b"{not json").unwrap();
        assert!(Tracker::new(&dir).load().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clamp_keeps_sane_bounds() {
        assert_eq!(clamp(10, MIN_WIDTH, 8192), MIN_WIDTH);
        assert_eq!(clamp(99999, MIN_WIDTH, 8192), 8192);
    }

    /// 回归：0.1.2 把 1280 当物理像素，在 2x 屏上窗口只有半个大。
    #[test]
    fn logical_size_is_scale_independent() {
        assert_eq!(to_logical(2560, 2.0), DEFAULT_WIDTH);
        assert_eq!(to_logical(1280, 1.0), DEFAULT_WIDTH);
        assert_eq!(to_logical(1920, 1.5), 1280);
    }
}
