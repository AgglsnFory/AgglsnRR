//! 多设备同步 —— **一台设备一个状态文件，各写各的**。
//!
//! ## 为什么不是「一个共享文件」
//!
//! 最直接的做法是往同步目录里放一个 `state.json`，谁改了谁写。但那样只要两台
//! 机器在同一个网盘上遇到「一边在读、一边在批注」，后写的那份就把先写的整段覆盖掉
//! —— 而网盘的合并策略是它说了算，我们连发生没发生都不知道。
//!
//! 改成**每台设备只写自己那一个文件**（`device-<id>.json`），问题就没了：
//! 永远没有两个进程写同一个文件，也就没有覆盖。别人的文件**只读不写**。
//! 每台机器读完所有文件、合并出自己该是什么样，再把自己的文件重写一遍。
//! 代价是同一个事实在每台机器的文件里都存一份（几十 KB 的东西，无所谓），
//! 换来的是一条不用想的性质：**任何一台设备断开都不影响别人**。
//!
//! ## 书籍身份：内容指纹
//!
//! 跨设备指同一本书，不能用路径（Windows 是 `D:\books\x.epub`、
//! Mac 是 `/Users/x/books/x.epub`）、不能用大小（会撞）、不能用书名（会重名）。
//! **只有文件内容本身是稳定的**，所以身份 = 全文 SHA-256（见 `fingerprint`），
//! 懒算、算完存进 `books.hash`。
//!
//! ## 合并规则：字段级「谁的时间新谁说话」
//!
//! 每条记录（进度 / 书签 / 批注 / 一本书上的一个标签）都带自己发生的时间 `at`，
//! 合并时逐条比大小，不整份文件比 —— 整份比会出现「B 的手机新，于是 A 的批注
//! 全被 B 那份旧批注覆盖」。删除同样是**带时间的事实**（`del`），不是「没有」：
//! 否则对方那边它还活着，下次同步又搬回来。
//!
//! 时间完全相同时按 **deviceId 字典序**决胜。这一条看着无关紧要，实则是
//! 收敛的前提：没有确定的决胜规则，两台机器各自合并出的结果可能不同，
//! 于是每次同步都在给对方「新」值，永远停不下来。
//!
//! ## 这里为什么自己写 SQL
//!
//! 项目里 SQL 一向收在 `db.rs`。同步这几条查询是例外 —— 它们全都**带着
//! `books.hash` 和 `uid` 一起查**（按指纹找书、按 uid 配对、顺带补写 uid），
//! 离开同步这个语境就没有意义，摆进 `db.rs` 只会让那个文件多出一堆
//! 「只被 sync 调用一次」的函数。schema 与迁移仍然归 `db.rs`。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::db;

/// 状态文件的格式版本。将来结构变了，老文件要能被**认出来并拒绝**，
/// 而不是解析出半个还以为是对的。
pub const FORMAT_VERSION: u32 = 1;

const FILE_PREFIX: &str = "device-";
const FILE_SUFFIX: &str = ".json";

/// 墓碑留多久。留得久是为了兜住「一台设备半年没开机」这种情况 ——
/// 那台设备一旦开机，它文件里的旧记录还带着半年前的时间戳，
/// 墓碑还在就能把它们压住。清掉超过这个年纪的墓碑是可以的：
/// 比它更老的事实不可能再被搬回来（它们的时间戳更小，而这期间
/// 每台设备的文件都已经被重写过，里面不会再带着这些记录）。
const TOMBSTONE_TTL_MS: i64 = 180 * 24 * 3600 * 1000;

const KIND_BOOKMARK: &str = "bookmark";
const KIND_ANNOTATION: &str = "annotation";
const KIND_BOOKTAG: &str = "booktag";

// ---------------------------------------------------------------------------
// 传输用的结构
// ---------------------------------------------------------------------------

/// 阅读进度。整条是**一个不可拆的事实**（位置和百分比必须一起动），
/// 所以不像书签那样按 uid 配对，就一个值。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub locator: Option<String>,
    pub percent: f64,
    /// 这个位置是**什么时候**读到的
    pub at: i64,
    /// 这条进度来自哪台设备。**只用于合并时的决胜**，不参与业务判断。
    ///
    /// 为什么需要它：时间戳是有可能撞的（同一毫秒、或某台机器时钟不准）。
    /// 一旦撞上，原来靠「后遍历到的赢」决定，而遍历顺序依赖文件系统的
    /// 枚举顺序 —— 两台机器枚举得不一样就会合并出不同结果，同步永不收敛。
    /// 把 deviceId 一起拿来比，结果就只取决于内容。
    ///
    /// 刻意 `skip_serializing_if`：老设备写出的文件没有这个字段，
    /// 读出来是空串，空串在字典序里最小，等于「本机这份优先」——
    /// 与旧行为一致，不会因为升级就让别人的记录突然压过自己的。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub device_id: String,
}

/// 一条可同步的记录 —— 书签与批注共用。
///
/// 两者字段不同，但**合并规则一模一样**（都是「谁的时间新谁说话，
/// 墓碑也算事实」），所以共用一套字段来合并，用不上的留空。
/// 拆成两个类型就要把同一套合并逻辑再抄一遍，而抄出来的那份
/// 迟早会和原件不一致 —— 到时候「书签合并对了、批注没合对」这种 bug
/// 找起来极贵，因为两边代码看着都是对的。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub locator: String,
    pub percent: f64,
    /// 这条事实发生（或被删）的时间
    pub at: i64,
    /// 墓碑：非 `None` 表示「在此时刻被删掉了」。见模块头那段说明
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub del: Option<i64>,

    // —— 书签用 ——
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,

    // —— 批注用 ——
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub excerpt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter: Option<String>,

    /// 来自哪台设备，**只用于合并决胜**。理由同 `Progress::device_id`
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub device_id: String,
}

/// 一本书上的一个标签。标签的身份就是**名字**（库里也是 `COLLATE NOCASE UNIQUE`），
/// 所以不另立一套 uid，直接用名字当 key。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TagEntry {
    /// 标签名，保留用户敲的那个写法。key 用的小写形式（两台机器要认得出
    /// 同一个标签），落库和显示则用这个名字 —— 「SciFi」和「scifi」
    /// 在库里本来就是同一个标签，没必要因为谁先同步就改掉用户看到的写法
    pub name: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub del: Option<i64>,
    /// 来自哪台设备，**只用于合并决胜**。理由同 `Progress::device_id`
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub device_id: String,
}

/// 一台设备上某本书的同步状态。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct BookState {
    /// 书名 / 作者 / 格式 / 大小 —— **只给人看，不参与合并**。
    /// 对方没有这本书时，界面能说清「你还缺《夜色》（epub，2.1 MB）」，
    /// 而不是甩一串哈希过去让人猜。刻意不用它覆盖对端的元数据：
    /// 书名是各设备自己从文件里读出来的，那边改过的中文书名不该被这边的覆盖。
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub format: String,
    pub size: i64,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<Progress>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub bookmarks: BTreeMap<String, Entry>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub annotations: BTreeMap<String, Entry>,
    /// key 是**小写**的标签名 —— 两台机器得认得出同一个标签，
    /// 而库里本来就是 `COLLATE NOCASE`。用户敲的那个写法在 `TagEntry.name` 里
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tags: BTreeMap<String, TagEntry>,
}

/// 一台设备的完整状态 —— 也就是它的那个文件的内容。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeviceState {
    pub v: u32,
    pub device_id: String,
    /// 给人看的名字（机器名）。同 id 不同名时不参与任何判断
    pub device_name: String,
    pub updated_at: i64,
    pub books: BTreeMap<String, BookState>,
}

// ---------------------------------------------------------------------------
// 给界面看的结果
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub updated_at: i64,
    /// 这台设备上有多少本书参与同步
    pub books: usize,
    pub is_self: bool,
}

/// 「别人有、你这里没有」的一本书。列出来是为了能照单去把文件拷过来 ——
/// 光说「有 3 本书对不上」等于什么都没说。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MissingBook {
    pub hash: String,
    pub title: String,
    pub author: Option<String>,
    pub format: String,
    pub size: i64,
    /// 哪几台设备上有它
    pub devices: Vec<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    /// 本次参与了同步的书（有指纹的）
    pub books: usize,
    /// 还没算指纹、这次被跳过的书
    pub pending: usize,
    /// 真正从别人那里取回来的改动条数（本地值和它不同才算）
    pub pulled: usize,
    /// 本机文件里一共有多少条记录（规模感：几十条还是几千条）
    pub pushed: usize,
    pub devices: Vec<DeviceInfo>,
    pub missing: Vec<MissingBook>,
    /// 同步目录里认不出来的文件（坏了 / 版本不认识）。**不静默跳过** ——
    /// 静默跳过会让人以为「都同步好了」，而其实是那个文件一直没被读进来
    pub problems: Vec<String>,
    pub at: i64,
}

// ---------------------------------------------------------------------------
// 指纹与 uid
// ---------------------------------------------------------------------------

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// 把若干段文本拼起来取哈希。
///
/// 每段之间插一个 `\0`（而**不是**直接接上）：「ab」+「c」和「a」+「bc」
/// 拼出来是同一串，那样两条不同的记录会算出同一个 uid，
/// 而 uid 相同就意味着合并时一条把另一条吃掉。
fn digest(parts: &[&str]) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p.as_bytes());
        h.update([0u8]);
    }
    hex(&h.finalize()[..16])
}

/// 书签的同步身份。用的是**创建时间**：它在记录的一生里不变，
/// 而书签目前没有「编辑」这条路（只有增和删）。
pub fn bookmark_uid(book_hash: &str, locator: &str, label: Option<&str>, created_at: i64) -> String {
    digest(&[
        "bm",
        book_hash,
        locator,
        label.unwrap_or(""),
        &created_at.to_string(),
    ])
}

/// 批注的同步身份。用**创建时间**而不是 `updated_at` ——
/// 后者改一次想法就变，uid 跟着变等于两条记录，每次编辑都会在对方那里
/// 多出一条孤儿的旧版本。
pub fn annotation_uid(book_hash: &str, locator: &str, excerpt: &str, created_at: i64) -> String {
    digest(&["an", book_hash, locator, excerpt, &created_at.to_string()])
}

/// 「某本书上有某个标签」这条关系的身份。标签名不区分大小写（与库一致）。
///
/// ⚠️ 格式是 `书指纹:小写标签名`，**刻意可逆** —— 和上面两个 uid 不一样。
/// 原因：一条记录被删掉之后，本地什么都不剩，只有墓碑表里那个 uid。
/// 而标签要靠**名字**才删得掉（对方库里没有 uid 这个概念）。如果 uid 是
/// 一段哈希，墓碑落地时就想不起来该删哪个标签了。
/// 书指纹是十六进制、不含 `:`，所以 `split_once(':')` 切得干净。
pub fn booktag_uid(book_hash: &str, tag: &str) -> String {
    format!("{book_hash}:{}", tag.to_lowercase())
}

/// 从标签墓碑的 uid 里把（书指纹, 小写标签名）还原出来。
/// 认不出来就 `None` —— 宁可少删一次，也不能按一段乱码去删。
pub fn split_booktag_uid(uid: &str) -> Option<(&str, &str)> {
    uid.split_once(':')
}

/// 一本书的内容指纹 = 全文 SHA-256。
///
/// 为什么读全文而不是「大小 + 头尾各 1 MB」那种快指纹：省下的那点时间
/// 换不来任何东西 —— 指纹**每本书只算一次**，算完就存进库，之后只有源文件
/// 换过才重算（由 `hash_size` / `hash_mtime` 判断）。而快指纹会撞：
/// 同一套书里的两个版本（一个有插图一个没有）很可能头尾都一样。
/// 撞了的后果是两台设备的阅读进度互相覆盖，且完全无声。
pub fn fingerprint(path: &Path) -> Result<String, String> {
    let mut f = fs::File::open(path).map_err(|e| format!("打不开文件：{e}"))?;

    let mut h = Sha256::new();
    // 1 MB 一块。几个 GB 的漫画合集也就几秒，而且这是一次性的
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读到一半失败了：{e}"))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex(&h.finalize()))
}

/// 设备 id：一次性生成，之后一直存在 settings 表里。
///
/// 不引 `rand`：`std` 里的 `RandomState` 每次实例化都带一份随机种子
/// （哈希表防碰撞用的那套），拿它当熵源足够了。再拌进时间戳与进程号，
/// 免得同一毫秒里两次调用拿到同一个值。
fn new_device_id() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    let mut out = String::new();
    let mut salt = 0u64;
    while out.len() < 24 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(db::now_ms() as u64);
        h.write_u64(std::process::id() as u64);
        h.write_u64(salt);
        out.push_str(&format!("{:016x}", h.finish()));
        salt = salt.wrapping_add(0x9E37_79B9_7F4A_7C15);
    }
    out.truncate(24);
    out
}

/// 取本机的设备 id，没有就生成一个存下来。
pub fn device_id(conn: &Connection) -> rusqlite::Result<String> {
    if let Some(id) = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'syncDeviceId'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        if !id.is_empty() {
            return Ok(id);
        }
    }
    let id = new_device_id();
    db::set_setting(conn, "syncDeviceId", &id)?;
    Ok(id)
}

/// 本机叫什么。取不到机器名就退回系统名，**不回空串** ——
/// 界面上「设备」一栏空着会让人以为读坏了。
pub fn device_name() -> String {
    for key in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(v) = std::env::var(key) {
            let v = v.trim().to_string();
            if !v.is_empty() {
                return v;
            }
        }
    }
    format!("{} 设备", std::env::consts::OS)
}

// ---------------------------------------------------------------------------
// 导出本机状态
// ---------------------------------------------------------------------------

/// 还没算指纹的书：(id, 路径, 大小, mtime)。
///
/// ⚠️ 这里的「有没有指纹」判的是 `hash_size/hash_mtime` 与 `books.size/mtime`
/// **是否一致**，所以两个值必须是**同一套口径**（都取库里那份），
/// 否则会永远判为不一致 → 每次同步都把全库重读一遍，而且永远算不完。
/// 这与全文索引的做法是一致的（见 `db::indexed_mtimes`）：
/// 「源文件换过没有」这件事由**扫描**负责更新 `books.mtime`，
/// 这里只负责比对。用户换了文件没重新扫描，我们察觉不到 —— 那也是对的，
/// 扫描正是干这个的。
pub fn books_without_hash(conn: &Connection) -> rusqlite::Result<Vec<(i64, String, i64, i64)>> {
    let mut stmt = conn.prepare(
        "SELECT id, path, size, mtime FROM books \
         WHERE hash IS NULL OR hash_size IS NULL OR hash_mtime IS NULL \
            OR hash_size <> size OR hash_mtime <> mtime \
         ORDER BY id",
    )?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
    rows.collect()
}

pub fn set_book_hash(
    conn: &Connection,
    id: i64,
    hash: &str,
    size: i64,
    mtime: i64,
) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE books SET hash = ?2, hash_size = ?3, hash_mtime = ?4 WHERE id = ?1",
        params![id, hash, size, mtime],
    )?;
    Ok(())
}

/// 有指纹的书：(id, hash, title, author, format, size)。
pub fn hashed_books(
    conn: &Connection,
) -> rusqlite::Result<Vec<(i64, String, String, Option<String>, String, i64)>> {
    let mut stmt = conn.prepare(
        "SELECT id, hash, title, author, format, size FROM books \
         WHERE hash IS NOT NULL ORDER BY id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get(0)?,
            r.get(1)?,
            r.get(2)?,
            r.get(3)?,
            r.get(4)?,
            r.get(5)?,
        ))
    })?;
    rows.collect()
}

/// 按内容指纹找本地这本书。同一枚指纹撞上两本（同一份文件在书库里被扫进了两次）
/// 时取**最近打开过的那本** —— 用户认的「那本书」通常就是他一直在读的那份。
pub fn find_by_hash(conn: &Connection, hash: &str) -> rusqlite::Result<Option<i64>> {
    conn.query_row(
        "SELECT id FROM books WHERE hash = ?1 \
         ORDER BY COALESCE(last_opened_at, 0) DESC, id LIMIT 1",
        params![hash],
        |r| r.get(0),
    )
    .optional()
}

pub fn add_tombstone(
    conn: &Connection,
    kind: &str,
    uid: &str,
    book_hash: Option<&str>,
    at: i64,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO sync_tombstones (kind, uid, book_hash, deleted_at) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(kind, uid) DO UPDATE SET deleted_at = \
           CASE WHEN excluded.deleted_at > deleted_at THEN excluded.deleted_at ELSE deleted_at END",
        params![kind, uid, book_hash, at],
    )?;
    Ok(())
}

/// 本机所有墓碑：(kind, uid, book_hash, deleted_at)
fn all_tombstones(conn: &Connection) -> rusqlite::Result<Vec<(String, String, Option<String>, i64)>> {
    let mut stmt =
        conn.prepare("SELECT kind, uid, book_hash, deleted_at FROM sync_tombstones")?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
    rows.collect()
}

fn prune_tombstones(conn: &Connection, before: i64) -> rusqlite::Result<usize> {
    conn.execute(
        "DELETE FROM sync_tombstones WHERE deleted_at < ?1",
        params![before],
    )
}

/// 把本机状态整理成一份 `DeviceState`。
pub fn export(conn: &Connection, device_id: &str, device_name: &str) -> Result<DeviceState, String> {
    let books = hashed_books(conn).map_err(|e| e.to_string())?;
    let tombstones = all_tombstones(conn).map_err(|e| e.to_string())?;

    // 墓碑按**所属的书**归拢：(书指纹 -> {(kind, uid): 删除时间})。
    // 主键是 (kind, uid) 且写入时取最大，所以同一对不会有两行，不必再比大小。
    let mut dead: BTreeMap<String, BTreeMap<(String, String), i64>> = BTreeMap::new();
    for (kind, uid, hash, at) in &tombstones {
        if let Some(h) = hash {
            dead.entry(h.clone())
                .or_default()
                .insert((kind.clone(), uid.clone()), *at);
        }
    }

    let mut out: BTreeMap<String, BookState> = BTreeMap::new();

    for (id, hash, title, author, format, size) in books {
        let mut bs = BookState {
            title,
            author,
            format,
            size,
            ..Default::default()
        };

        // 这本书的墓碑表。找「某个 uid 是不是被删了」全靠它
        let dead_here: BTreeMap<(String, String), i64> =
            dead.get(&hash).cloned().unwrap_or_default();
        let dead_at = |kind: &str, uid: &str| -> Option<i64> {
            dead_here
                .get(&(kind.to_string(), uid.to_string()))
                .copied()
        };

        // 进度
        let p: Option<(Option<String>, f64, i64)> = conn
            .query_row(
                "SELECT locator, percent, updated_at FROM progress WHERE book_id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((locator, percent, at)) = p {
            bs.progress = Some(Progress {
                locator,
                percent,
                at,
                // 写进文件是为了让**别的设备**能在时间戳撞上时
                // 拿 deviceId 决胜（见 Progress::device_id 的说明）
                device_id: device_id.to_string(),
            });
        }

        // 书签。uid 可能是空的（v4 之前建的记录）——**就地补上**，
        // 补的是「按内容算出来的那个 uid」，所以补多少次都是同一个值。
        // 不同步这一步的话，老书签永远进不了同步：没有身份就没法和对方配对。
        let mut stmt = conn
            .prepare(
                "SELECT id, uid, locator, label, percent, created_at FROM bookmarks \
                 WHERE book_id = ?1 ORDER BY id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, f64>(4)?,
                    r.get::<_, i64>(5)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut bookmarks: Vec<(i64, String, Option<String>, String, Option<String>, f64, i64)> =
            Vec::new();
        for row in rows {
            let (bid, uid, locator, label, percent, created_at) = row.map_err(|e| e.to_string())?;
            let uid = uid.unwrap_or_else(|| {
                bookmark_uid(&hash, &locator, label.as_deref(), created_at)
            });
            bookmarks.push((bid, uid, label, locator, None, percent, created_at));
        }
        drop(stmt);

        for (bid, uid, label, locator, _, percent, created_at) in bookmarks {
            // 先把算出来的 uid 写回本地（只补空的那种，已有的一律不动）
            conn.execute(
                "UPDATE bookmarks SET uid = ?2 WHERE id = ?1 AND (uid IS NULL OR uid = '')",
                params![bid, uid],
            )
            .map_err(|e| e.to_string())?;
            match dead_at(KIND_BOOKMARK, &uid) {
                Some(at) => {
                    bs.bookmarks.insert(
                        uid,
                        Entry {
                            at,
                            del: Some(at),
                            ..Default::default()
                        },
                    );
                }
                None => {
                    bs.bookmarks.insert(
                        uid,
                        Entry {
                            locator,
                            percent,
                            at: created_at,
                            label,
                            ..Default::default()
                        },
                    );
                }
            }
        }

        // 批注
        let mut stmt = conn
            .prepare(
                "SELECT id, uid, locator, excerpt, note, color, chapter, percent, \
                        created_at, updated_at FROM annotations WHERE book_id = ?1 ORDER BY id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, f64>(7)?,
                    r.get::<_, i64>(8)?,
                    r.get::<_, i64>(9)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut anns: Vec<(i64, String, String, String, Option<String>, Option<String>, Option<String>, f64, i64, i64)> =
            Vec::new();
        for row in rows {
            let (aid, uid, locator, excerpt, note, color, chapter, percent, created_at, updated_at) =
                row.map_err(|e| e.to_string())?;
            let uid = uid.unwrap_or_else(|| annotation_uid(&hash, &locator, &excerpt, created_at));
            anns.push((
                aid, uid, locator, excerpt, note, color, chapter, percent, created_at, updated_at,
            ));
        }
        drop(stmt);

        for (aid, uid, locator, excerpt, note, color, chapter, percent, _created, updated_at) in anns
        {
            conn.execute(
                "UPDATE annotations SET uid = ?2 WHERE id = ?1 AND (uid IS NULL OR uid = '')",
                params![aid, uid],
            )
            .map_err(|e| e.to_string())?;
            match dead_at(KIND_ANNOTATION, &uid) {
                Some(at) => {
                    bs.annotations.insert(
                        uid,
                        Entry {
                            at,
                            del: Some(at),
                            ..Default::default()
                        },
                    );
                }
                None => {
                    bs.annotations.insert(
                        uid,
                        Entry {
                            locator,
                            excerpt,
                            note,
                            color,
                            chapter,
                            percent,
                            device_id: device_id.to_string(),
                            at: updated_at,
                            label: None,
                            del: None,
                        },
                    );
                }
            }
        }

        // 标签
        let mut stmt = conn
            .prepare(
                "SELECT t.name, bt.added_at FROM book_tags bt JOIN tags t ON t.id = bt.tag_id \
                 WHERE bt.book_id = ?1 ORDER BY t.name",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .map_err(|e| e.to_string())?;
        for row in rows {
            let (name, added_at) = row.map_err(|e| e.to_string())?;
            let key = name.to_lowercase();
            match dead_at(KIND_BOOKTAG, &booktag_uid(&hash, &name)) {
                // 墓碑比「加回来」新，就还是删掉的
                Some(at) if at >= added_at => {
                    bs.tags.insert(
                        key,
                        TagEntry {
                            name,
                            at,
                            del: Some(at),
                            device_id: device_id.to_string(),
                        },
                    );
                }
                _ => {
                    bs.tags.insert(
                        key,
                        TagEntry {
                            name,
                            at: added_at,
                            del: None,
                            device_id: device_id.to_string(),
                        },
                    );
                }
            }
        }
        drop(stmt);

        // ---- 只有墓碑、本地已经没有那条记录的，也得吐出去 ----
        //
        // 这一趟不能省。上面三轮都是「遍历活记录、顺手查它有没有墓碑」，
        // 而**删掉的记录根本没有活行** —— 只在本地留着墓碑。少了这一段，
        // 删除就只在本地生效：对方每次同步都把它又搬回来。
        // （单测 `deletion_propagates_to_the_other_side` 就是为这个写的。）
        for ((kind, uid), at) in &dead_here {
            match kind.as_str() {
                KIND_BOOKMARK if !bs.bookmarks.contains_key(uid) => {
                    bs.bookmarks.insert(
                        uid.clone(),
                        Entry {
                            at: *at,
                            del: Some(*at),
                            ..Default::default()
                        },
                    );
                }
                KIND_ANNOTATION if !bs.annotations.contains_key(uid) => {
                    bs.annotations.insert(
                        uid.clone(),
                        Entry {
                            at: *at,
                            del: Some(*at),
                            ..Default::default()
                        },
                    );
                }
                KIND_BOOKTAG => {
                    // 标签墓碑的 uid 是可逆的（见 `booktag_uid`）：本地已经不剩
                    // 这条记录，名字只能从 uid 里还原 —— 这正是它可逆的理由
                    if let Some((h, name)) = split_booktag_uid(uid) {
                        if h == hash && !bs.tags.contains_key(name) {
                            bs.tags.insert(
                                name.to_string(),
                                TagEntry {
                                    name: name.to_string(),
                                    at: *at,
                                    del: Some(*at),
                                    device_id: device_id.to_string(),
                                },
                            );
                        }
                    }
                }
                _ => {}
            }
        }

        out.insert(hash, bs);
    }

    Ok(DeviceState {
        v: FORMAT_VERSION,
        device_id: device_id.to_string(),
        device_name: device_name.to_string(),
        updated_at: db::now_ms(),
        books: out,
    })
}

// ---------------------------------------------------------------------------
// 合并
// ---------------------------------------------------------------------------

/// 合并多份设备状态。
///
/// 输入顺序**不影响结果**（这一点有测试钉住）：内部先按 deviceId 排序，
/// 于是「时间相同」时的决胜总是同一个方向。少了这一步，两台机器
/// 各自合并出的结果可能不同，同步就永远收敛不了。
pub fn merge(states: &[DeviceState]) -> DeviceState {
    let mut sorted: Vec<&DeviceState> = states.iter().collect();
    sorted.sort_by(|a, b| a.device_id.cmp(&b.device_id));

    let mut out = DeviceState {
        v: FORMAT_VERSION,
        device_id: String::new(),
        device_name: String::new(),
        updated_at: db::now_ms(),
        books: BTreeMap::new(),
    };

    for st in sorted {
        for (hash, bs) in &st.books {
            let slot = out.books.entry(hash.clone()).or_default();

            // 元信息：谁先到用谁（只是为了能显示，不参与判断）。
            // 用空的判断而不是时间戳 —— 它压根没有时间戳
            if slot.title.is_empty() {
                slot.title = bs.title.clone();
                slot.author = bs.author.clone();
                slot.format = bs.format.clone();
                slot.size = bs.size;
            }

            if let Some(p) = &bs.progress {
                // 时间相同按 **deviceId 字典序**决胜（大的赢）。
                //
                // ⚠️ 这里原来写的是 `p.at >= cur.at` —— `>=` 意味着「同时间时
                // 后遍历到的赢」，胜负取决于遍历顺序。而遍历顺序来自上面的
                // `sort_by`，`sort_by` 是**稳定**排序：deviceId 相同时会退回
                // 输入顺序 = 文件系统枚举顺序，两台机器可能枚举得不一样 →
                // 各自合并出不同结果 → 同步不收敛（这是本模块最强调的不变量）。
                // 把 deviceId 写进比较，结果就与遍历顺序无关了。
                let take = match &slot.progress {
                    Some(cur) => {
                        (p.at, st.device_id.as_str()) >= (cur.at, cur.device_id.as_str())
                    }
                    None => true,
                };
                if take {
                    let mut p2 = p.clone();
                    p2.device_id = st.device_id.clone();
                    slot.progress = Some(p2);
                }
            }

            for (uid, e) in &bs.bookmarks {
                upsert_entry(&mut slot.bookmarks, uid, e, &st.device_id);
            }
            for (uid, e) in &bs.annotations {
                upsert_entry(&mut slot.annotations, uid, e, &st.device_id);
            }
            for (name, t) in &bs.tags {
                let take = match slot.tags.get(name) {
                    Some(cur) => (t.at, st.device_id.as_str()) >= (cur.at, cur.device_id.as_str()),
                    None => true,
                };
                if take {
                    let mut t2 = t.clone();
                    t2.device_id = st.device_id.clone();
                    slot.tags.insert(name.clone(), t2);
                }
            }
        }
    }

    out
}

/// 同一个 uid 的条目二选一。规则：**时间新的赢；时间相同按 deviceId 字典序决胜**。
///
/// 墓碑（`del`）用什么时间和活记录比，是个容易写错的地方：一条记录的
/// 「活」时间是 `at`，被删时墓碑换成 `del` 的时间，而**墓碑必须和 `at`
/// 在同一个尺度上**才能比大小。所以导出时把墓碑也写成 `at = del`，
/// 这里直接比 `at` 就够了 —— 不需要 `if 是墓碑就特殊处理`。
/// （真写成两套比较，删掉的东西迟早会被「复活」。）
///
/// `from_device` 是这条记录来自哪台设备：时间完全相同时用它决胜，
/// 这样合并结果**只取决于内容**、不取决于文件系统的枚举顺序
/// （否则两台机器可能合并出不同结果，同步就永远收敛不了）。
fn upsert_entry(
    map: &mut BTreeMap<String, Entry>,
    uid: &str,
    e: &Entry,
    from_device: &str,
) {
    match map.get(uid) {
        // 已有且对方更弱（时间更早，或同时间但 deviceId 更小）→ 跳过
        Some(cur) if (cur.at, cur.device_id.as_str()) > (e.at, from_device) => {}
        _ => {
            let mut e = e.clone();
            e.device_id = from_device.to_string();
            map.insert(uid.to_string(), e);
        }
    }
}

// ---------------------------------------------------------------------------
// 落盘 / 读盘
// ---------------------------------------------------------------------------

fn state_file(dir: &Path, device_id: &str) -> PathBuf {
    dir.join(format!("{FILE_PREFIX}{device_id}{FILE_SUFFIX}"))
}

/// 写自己那个文件。**先写 `.part` 再改名** —— 直接往目标文件写的话，
/// 写到一半网盘客户端正好来抓，抓走的就是半个 JSON；
/// 对端读到它会报「文件坏了」，而那个文件其实只是还没写完。
/// 改名是原子操作，网盘只会看到「旧的完整文件」和「新的完整文件」。
///
/// `.part` 这个后缀也有用：读的时候按 `device-*.json` 匹配，
/// `device-x.json.part` 不匹配，不会把半成品读进来。
fn write_state(dir: &Path, st: &DeviceState) -> Result<PathBuf, String> {
    let target = state_file(dir, &st.device_id);
    let tmp = target.with_extension("json.part");

    // 缩进着写：这个文件在用户的同步盘里，出问题时他要能打开看。
    // 而 BTreeMap 的遍历顺序是确定的，所以同一份状态每次写出来逐字节相同，
    // 不会因为「顺序变了」让网盘以为文件改了而白白上传一遍
    let text = serde_json::to_string_pretty(st).map_err(|e| format!("整理状态失败：{e}"))?;
    {
        use std::io::Write;
        let mut f = fs::File::create(&tmp).map_err(|e| format!("写不进同步目录：{e}"))?;
        f.write_all(text.as_bytes())
            .map_err(|e| format!("写不进同步目录：{e}"))?;
        // ⚠️ 必须 sync_all 再 rename。
        //
        // 只 write + rename 的话，**掉电/崩溃时 rename 已经生效、内容还在盘上缓存里** ——
        // 下次开机读到的就是一个 0 字节或半截的文件，serde 直接解析失败，
        // 而那一轮本机的全部改动就此**静默丢失**（只在 problems 里留一句）。
        // 同步目录常是网盘（还会自己搞文件锁），这条不能省。
        f.sync_all().map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("落盘失败（同步盘可能不支持）：{e}")
        })?;
    }
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("改名失败（同步目录可能只读或被占用）：{e}")
    })?;
    Ok(target)
}

/// 读同步目录里所有设备的状态文件（含自己那份）。
pub fn read_states(dir: &Path) -> Result<(Vec<DeviceState>, Vec<String>), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("打不开同步目录：{e}"))?;
    let mut out = Vec::new();
    let mut problems = Vec::new();

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(FILE_PREFIX) || !name.ends_with(FILE_SUFFIX) {
            continue;
        }
        let path = entry.path();
        // 空文件 = 上次写盘中途掉电/被网盘锁坏的残骸。直接丢给 serde 只会
        // 得到一句「内容不是有效状态」，把真正的原因（0 字节）藏起来了。
        let meta = entry.metadata();
        if matches!(meta, Ok(m) if m.len() == 0) {
            problems.push(format!("{name}：文件是空的（上次写入可能被打断），已跳过"));
            continue;
        }
        let text = match fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) => {
                problems.push(format!("{name}：读不了（{e}）"));
                continue;
            }
        };
        match serde_json::from_str::<DeviceState>(&text) {
            Ok(st) => {
                if st.v > FORMAT_VERSION {
                    // 版本比我们新：那个文件可能带我们看不懂的字段。
                    // 硬读进来会**丢掉**它的一部分而不自知，所以宁可不读
                    problems.push(format!(
                        "{name}：格式版本 {} 比本机（{FORMAT_VERSION}）新，请先升级这台设备上的应用",
                        st.v
                    ));
                    continue;
                }
                out.push(st);
            }
            Err(e) => problems.push(format!("{name}：内容不是有效状态（{e}）")),
        }
    }

    Ok((out, problems))
}

// ---------------------------------------------------------------------------
// 回写本地库
// ---------------------------------------------------------------------------

/// 把合并结果落到本地库。返回（真正取回来的改动条数, 本机没有的书）。
fn apply(conn: &Connection, merged: &DeviceState) -> Result<(usize, Vec<MissingBook>), String> {
    let mut pulled = 0usize;
    let mut missing: Vec<MissingBook> = Vec::new();

    for (hash, bs) in &merged.books {
        let Some(book_id) = find_by_hash(conn, hash).map_err(|e| e.to_string())? else {
            // 本机没有这本书。列出来让用户照着去拷文件 ——
            // 刻意**不**建一条空记录：书库里多出一本打不开的幽灵书，
            // 比「这本书暂时没同步上」难受得多
            missing.push(MissingBook {
                hash: hash.clone(),
                title: bs.title.clone(),
                author: bs.author.clone(),
                format: bs.format.clone(),
                size: bs.size,
                devices: Vec::new(),
            });
            continue;
        };

        // ---- 进度 ----
        if let Some(p) = &bs.progress {
            let cur: Option<(Option<String>, f64, i64)> = conn
                .query_row(
                    "SELECT locator, percent, updated_at FROM progress WHERE book_id = ?1",
                    params![book_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            // 两条「不用写」的理由，缺一不可：
            // ① 本地这条更新 —— 那本地才是在前头的那一方；
            // ② 值本来就一样 —— 写下去只会把 updated_at 刷成别人的时间戳，
            //    于是每次同步都「取回 1 条」，界面永远在报有改动，
            //    状态文件也每次都在变（网盘白传）。
            //    浮点直接用 == 比：这两个值本来就是同一个数被原样搬来搬去，
            //    中间没有算过（算过就得换成带容差的比法）。
            let newer = match &cur {
                Some((_, _, t)) => p.at > *t,
                None => true,
            };
            let same = matches!(&cur, Some((loc, pct, _)) if *loc == p.locator && *pct == p.percent);
            if newer && !same {
                db::save_progress_at(conn, book_id, p.locator.as_deref(), p.percent, p.at)
                    .map_err(|e| e.to_string())?;
                pulled += 1;
            }
        }

        // ---- 书签 ----
        pulled += apply_bookmarks(conn, book_id, hash, &bs.bookmarks)?;

        // ---- 批注 ----
        pulled += apply_annotations(conn, book_id, hash, &bs.annotations)?;

        // ---- 标签 ----
        pulled += apply_tags(conn, book_id, hash, &bs.tags)?;
    }

    Ok((pulled, missing))
}

/// 一条外来记录该做什么。
///
/// **合并的判断只写在这一处。** 书签和批注的落地 SQL 天生不同（列都不一样，
/// 硬凑成一个函数就会出「把整数列当字符串读」这类错），但「什么时候该写」
/// 必须只有一套规则 —— 两套规则迟早会分叉，而「书签合并对了、批注没合对」
/// 这种 bug 找起来极贵，因为两边代码看着都是对的。
#[derive(Clone, Copy, PartialEq, Debug)]
enum Action {
    /// 什么都不用做
    Skip,
    /// 删掉本地这条
    Remove,
    /// 用外来的替换本地这条
    Replace,
    /// 本地没有，插一条
    Insert,
}

fn decide(e: &Entry, local_at: Option<i64>) -> Action {
    if e.del.is_some() {
        return if local_at.is_some() {
            Action::Remove
        } else {
            Action::Skip
        };
    }
    match local_at {
        None => Action::Insert,
        Some(t) if e.at > t => Action::Replace,
        _ => Action::Skip,
    }
}

/// 书签落地。返回真正取回来的条数。
fn apply_bookmarks(
    conn: &Connection,
    book_id: i64,
    book_hash: &str,
    incoming: &BTreeMap<String, Entry>,
) -> Result<usize, String> {
    // 本地现有的，按 uid 归拢。uid 为空的**先按内容补出来** ——
    // v4 之前建的记录没有身份，而没有身份就没法和对方配对
    let mut local: BTreeMap<String, (i64, i64)> = BTreeMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, uid, locator, label, created_at FROM bookmarks WHERE book_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![book_id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (id, uid, locator, label, at) = row.map_err(|e| e.to_string())?;
            let uid = match uid {
                Some(u) if !u.is_empty() => u,
                _ => {
                    let computed = bookmark_uid(book_hash, &locator, label.as_deref(), at);
                    conn.execute(
                        "UPDATE bookmarks SET uid = ?2 WHERE id = ?1",
                        params![id, computed],
                    )
                    .map_err(|e| e.to_string())?;
                    computed
                }
            };
            local.insert(uid, (id, at));
        }
    }

    let mut pulled = 0usize;
    for (uid, e) in incoming {
        let local_at = local.get(uid).map(|l| l.1);
        if let Some(at) = e.del {
            // 墓碑**一律**落到本地，不管这里有没有这条记录。
            // 只在「本地有」时才记的话，这台机器下次导出就带不出这块墓碑，
            // 而另一台还没同步过的设备手里那条旧记录会在墓碑过期后复活。
            add_tombstone(conn, KIND_BOOKMARK, uid, Some(book_hash), at)
                .map_err(|err| err.to_string())?;
        }
        match decide(e, local_at) {
            Action::Skip => {}
            Action::Remove => {
                let id = local[uid].0;
                conn.execute("DELETE FROM bookmarks WHERE id = ?1", params![id])
                    .map_err(|err| err.to_string())?;
                pulled += 1;
            }
            Action::Replace => {
                let id = local[uid].0;
                conn.execute(
                    "UPDATE bookmarks SET locator = ?2, label = ?3, percent = ?4, \
                     created_at = ?5 WHERE id = ?1",
                    params![id, e.locator, e.label, e.percent, e.at],
                )
                .map_err(|err| err.to_string())?;
                pulled += 1;
            }
            Action::Insert => {
                conn.execute(
                    "INSERT INTO bookmarks (book_id, uid, locator, label, percent, created_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![book_id, uid, e.locator, e.label, e.percent, e.at],
                )
                .map_err(|err| err.to_string())?;
                pulled += 1;
            }
        }
    }

    Ok(pulled)
}

/// 批注落地。规则与 `apply_bookmarks` 相同，只是列多几个。
fn apply_annotations(
    conn: &Connection,
    book_id: i64,
    book_hash: &str,
    incoming: &BTreeMap<String, Entry>,
) -> Result<usize, String> {
    let mut local: BTreeMap<String, (i64, i64)> = BTreeMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, uid, locator, excerpt, created_at, updated_at FROM annotations \
                 WHERE book_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![book_id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (id, uid, locator, excerpt, created_at, updated_at) = row.map_err(|e| e.to_string())?;
            let uid = match uid {
                Some(u) if !u.is_empty() => u,
                _ => {
                    // 用**创建时间**推 uid（见 `annotation_uid` 的注释）：
                    // 用 updated_at 的话，改一次想法 uid 就变了
                    let computed = annotation_uid(book_hash, &locator, &excerpt, created_at);
                    conn.execute(
                        "UPDATE annotations SET uid = ?2 WHERE id = ?1",
                        params![id, computed],
                    )
                    .map_err(|e| e.to_string())?;
                    computed
                }
            };
            local.insert(uid, (id, updated_at));
        }
    }

    let mut pulled = 0usize;
    for (uid, e) in incoming {
        let local_at = local.get(uid).map(|l| l.1);
        if let Some(at) = e.del {
            add_tombstone(conn, KIND_ANNOTATION, uid, Some(book_hash), at)
                .map_err(|err| err.to_string())?;
        }
        match decide(e, local_at) {
            Action::Skip => {}
            Action::Remove => {
                let id = local[uid].0;
                conn.execute("DELETE FROM annotations WHERE id = ?1", params![id])
                    .map_err(|err| err.to_string())?;
                pulled += 1;
            }
            Action::Replace => {
                let id = local[uid].0;
                conn.execute(
                    "UPDATE annotations SET locator = ?2, excerpt = ?3, note = ?4, color = ?5, \
                     chapter = ?6, percent = ?7, updated_at = ?8 WHERE id = ?1",
                    params![
                        id, e.locator, e.excerpt, e.note, e.color, e.chapter, e.percent, e.at
                    ],
                )
                .map_err(|err| err.to_string())?;
                pulled += 1;
            }
            Action::Insert => {
                conn.execute(
                    "INSERT INTO annotations \
                       (book_id, uid, locator, excerpt, note, color, chapter, percent, \
                        created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
                    params![
                        book_id, uid, e.locator, e.excerpt, e.note, e.color, e.chapter,
                        e.percent, e.at
                    ],
                )
                .map_err(|err| err.to_string())?;
                pulled += 1;
            }
        }
    }

    Ok(pulled)
}

fn apply_tags(
    conn: &Connection,
    book_id: i64,
    book_hash: &str,
    incoming: &BTreeMap<String, TagEntry>,
) -> Result<usize, String> {
    // 本地现有的。key 也转小写 —— 两边要认得出同一个标签，
    // 而库里本来就是 COLLATE NOCASE（「SciFi」和「scifi」是同一个）
    let mut local: BTreeMap<String, i64> = BTreeMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT t.name, bt.added_at FROM book_tags bt JOIN tags t ON t.id = bt.tag_id \
                 WHERE bt.book_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![book_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (name, at) = row.map_err(|e| e.to_string())?;
            local.insert(name.to_lowercase(), at);
        }
    }

    let mut pulled = 0usize;
    for (key, t) in incoming {
        let here = local.get(key).copied();
        if let Some(at) = t.del {
            // 墓碑一律落本地，理由同 `apply_bookmarks`
            add_tombstone(
                conn,
                KIND_BOOKTAG,
                &booktag_uid(book_hash, key),
                Some(book_hash),
                at,
            )
            .map_err(|e| e.to_string())?;
        }
        match (t.del, here) {
            (Some(_), Some(_)) => {
                // 按小写名找 —— 本地的写法可能和对方不一样
                conn.execute(
                    "DELETE FROM book_tags WHERE book_id = ?1 AND tag_id = \
                       (SELECT id FROM tags WHERE lower(name) = ?2)",
                    params![book_id, key],
                )
                .map_err(|e| e.to_string())?;
                pulled += 1;
            }
            (Some(_), None) => {}
            (None, Some(_)) => {}
            (None, None) => {
                // 用 `t.name`（对方那边的写法）而不是 key：本地没有这个标签时，
                // 保留对方那个大小写比我们自己造一个更贴近用户的原意。
                // 本地已经有同名的（大小写不同）时，NOCASE 的 UNIQUE 会让这句
                // INSERT 变成无事发生 —— 那正是我们要的：不覆盖本地写法
                conn.execute(
                    "INSERT OR IGNORE INTO tags (name, created_at) VALUES (?1, ?2)",
                    params![t.name, t.at],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT OR IGNORE INTO book_tags (book_id, tag_id, added_at) \
                     SELECT ?1, id, ?2 FROM tags WHERE lower(name) = ?3",
                    params![book_id, t.at, key],
                )
                .map_err(|e| e.to_string())?;
                pulled += 1;
            }
        }
    }

    // 和 `set_book_tags` 一样收尾清掉空标签：同步走完，一个谁都没挂的标签
    // 就是「这边取消了、那边也取消了」留下的壳子
    conn.execute(
        "DELETE FROM tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM book_tags)",
        [],
    )
    .map_err(|e| e.to_string())?;

    Ok(pulled)
}

// ---------------------------------------------------------------------------
// 删除命令用：动手删之前先把「删了」这件事记下来
// ---------------------------------------------------------------------------
//
// 这几条**必须在删除之前调用**。原因是同一个：删完那行就没了，
// 内容推不出 uid，也就没法告诉对方「你说的那条我删了」——
// 于是对方每次同步都把它搬回来，看起来像同步不生效。
//
// 书还没算指纹（`hash` 为空）时直接返回：那本书本来就不参与同步，
// 记了墓碑也没人看。

/// 书签被删了。
pub fn note_bookmark_deleted(conn: &Connection, bookmark_id: i64) -> rusqlite::Result<()> {
    let row: Option<(Option<String>, Option<String>, String, Option<String>, i64)> = conn
        .query_row(
            "SELECT b.hash, bm.uid, bm.locator, bm.label, bm.created_at \
             FROM bookmarks bm JOIN books b ON b.id = bm.book_id WHERE bm.id = ?1",
            params![bookmark_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((hash, uid, locator, label, at)) = row else {
        return Ok(());
    };
    let Some(hash) = hash.filter(|h| !h.is_empty()) else {
        return Ok(());
    };
    let uid = uid
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| bookmark_uid(&hash, &locator, label.as_deref(), at));
    add_tombstone(conn, KIND_BOOKMARK, &uid, Some(&hash), db::now_ms())
}

/// 批注被删了。
pub fn note_annotation_deleted(conn: &Connection, annotation_id: i64) -> rusqlite::Result<()> {
    let row: Option<(Option<String>, Option<String>, String, String, i64)> = conn
        .query_row(
            "SELECT b.hash, a.uid, a.locator, a.excerpt, a.created_at \
             FROM annotations a JOIN books b ON b.id = a.book_id WHERE a.id = ?1",
            params![annotation_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((hash, uid, locator, excerpt, created_at)) = row else {
        return Ok(());
    };
    let Some(hash) = hash.filter(|h| !h.is_empty()) else {
        return Ok(());
    };
    let uid = uid
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| annotation_uid(&hash, &locator, &excerpt, created_at));
    add_tombstone(conn, KIND_ANNOTATION, &uid, Some(&hash), db::now_ms())
}

/// 一本书的标签要被整体替换成 `keep` 了 —— 给**去掉的**那些挂牌。
///
/// 「替换」这个语义让这里必须显式算出差集：`set_book_tags` 是先把这本书的
/// 标签全删再按新的建，所以它自己看不出哪个是「去掉的」。
/// 调用方在替换**之前**调这个，拿当时的现状和新名单比对。
pub fn note_booktags_replaced(
    conn: &Connection,
    book_id: i64,
    keep: &[String],
) -> rusqlite::Result<()> {
    let Some(hash) = book_hash(conn, book_id)? else {
        return Ok(());
    };
    let keep_lower: BTreeSet<String> = keep.iter().map(|k| k.to_lowercase()).collect();

    let mut stmt = conn.prepare(
        "SELECT t.name FROM book_tags bt JOIN tags t ON t.id = bt.tag_id WHERE bt.book_id = ?1",
    )?;
    let names: Vec<String> = stmt
        .query_map(params![book_id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let now = db::now_ms();
    for name in names {
        if keep_lower.contains(&name.to_lowercase()) {
            continue;
        }
        add_tombstone(
            conn,
            KIND_BOOKTAG,
            &booktag_uid(&hash, &name),
            Some(&hash),
            now,
        )?;
    }
    Ok(())
}

/// 整个标签被删了（连带所有书上的这个标签）。
pub fn note_tag_deleted(conn: &Connection, tag_id: i64) -> rusqlite::Result<()> {
    let name: Option<String> = conn
        .query_row("SELECT name FROM tags WHERE id = ?1", params![tag_id], |r| {
            r.get(0)
        })
        .optional()?;
    let Some(name) = name else { return Ok(()) };

    let mut stmt = conn.prepare(
        "SELECT b.hash FROM book_tags bt JOIN books b ON b.id = bt.book_id \
         WHERE bt.tag_id = ?1 AND b.hash IS NOT NULL",
    )?;
    let hashes: Vec<String> = stmt
        .query_map(params![tag_id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let now = db::now_ms();
    for hash in hashes {
        add_tombstone(
            conn,
            KIND_BOOKTAG,
            &booktag_uid(&hash, &name),
            Some(&hash),
            now,
        )?;
    }
    Ok(())
}

/// 某本书的内容指纹（没有就是 `None`）。删除命令和同步都用它判断
/// 「这本书参不参与同步」。
pub fn book_hash(conn: &Connection, book_id: i64) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT hash FROM books WHERE id = ?1",
        params![book_id],
        |r| r.get::<_, Option<String>>(0),
    )
    .optional()
    .map(|v| v.flatten())
}

// ---------------------------------------------------------------------------
// 总入口
// ---------------------------------------------------------------------------

/// 走一遍同步：读所有设备 → 合并 → 回写本地 → 写自己那份 → 清老墓碑。
pub fn run(conn: &Connection, dir: &Path) -> Result<SyncReport, String> {
    if !dir.is_dir() {
        return Err(format!(
            "同步目录不存在：{}。可以选一个网盘客户端已经同步着的文件夹。",
            dir.display()
        ));
    }

    let id = device_id(conn).map_err(|e| e.to_string())?;
    let name = device_name();

    let (others, mut problems) = read_states(dir)?;
    let mine = export(conn, &id, &name)?;

    // 报告里只列**别人**。自己那份文件照样要参与合并（万一上次写完文件、
    // 回写本地却失败了，文件里那份就是唯一凭据），但它不是「另一台设备」——
    // 不排掉的话，设置页里这台机器会出现两次，其中一次还标着「别的设备」。
    let peers: Vec<&DeviceState> = others.iter().filter(|s| s.device_id != id).collect();

    // 把自己那份也一起合进去（理由见上）
    let mut all = others.clone();
    all.push(mine.clone());

    let merged = merge(&all);
    let (pulled, mut missing) = apply(conn, &merged)?;

    // 写自己那份之前先带上本机的身份（merge 出来的 device_id 是空的）
    let mut out = merged;
    out.device_id = id.clone();
    out.device_name = name.clone();
    out.updated_at = db::now_ms();

    let mut report = SyncReport {
        books: out.books.len(),
        pending: books_without_hash(conn).map_err(|e| e.to_string())?.len(),
        pulled,
        pushed: out
            .books
            .values()
            .map(|b| b.bookmarks.len() + b.annotations.len() + b.tags.len())
            .sum(),
        devices: Vec::new(),
        missing: Vec::new(),
        problems: Vec::new(),
        at: out.updated_at,
    };

    // 「别人有、我没有」的书要在写盘**前**算：写盘之后自己那份也带上了
    // 这些书，从自己文件里看就变成「我有」了
    let mine_hashes: BTreeSet<&String> = mine.books.keys().collect();
    let mut owner: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for st in &peers {
        for hash in st.books.keys() {
            if mine_hashes.contains(hash) {
                continue;
            }
            owner
                .entry(hash.clone())
                .or_default()
                .push(if st.device_name.is_empty() {
                    st.device_id.clone()
                } else {
                    st.device_name.clone()
                });
        }
    }
    for mb in missing.iter_mut() {
        if let Some(list) = owner.get(&mb.hash) {
            mb.devices = list.clone();
        }
    }
    // 只留真的有人在用的那些
    missing.retain(|m| !m.devices.is_empty());
    report.missing = missing;

    let mut infos: Vec<DeviceInfo> = Vec::new();
    infos.push(DeviceInfo {
        id: id.clone(),
        name: name.clone(),
        updated_at: out.updated_at,
        books: out.books.len(),
        is_self: true,
    });
    for st in &peers {
        infos.push(DeviceInfo {
            id: st.device_id.clone(),
            name: st.device_name.clone(),
            updated_at: st.updated_at,
            books: st.books.len(),
            is_self: false,
        });
    }
    report.devices = infos;

    write_state(dir, &out)?;

    prune_tombstones(conn, db::now_ms() - TOMBSTONE_TTL_MS).map_err(|e| e.to_string())?;

    problems.extend(report.problems.clone());
    report.problems = problems;

    Ok(report)
}

/// 只看不写：读一遍同步目录，报出有哪些设备、本机缺哪些书。
/// 设置页打开时调它 —— 那时候不该往外写任何东西。
pub fn status(conn: &Connection, dir: &Path) -> Result<SyncReport, String> {
    let id = device_id(conn).map_err(|e| e.to_string())?;
    let mine = export(conn, &id, &device_name())?;

    if !dir.is_dir() {
        let mut r = SyncReport {
            books: mine.books.len(),
            pending: books_without_hash(conn).map_err(|e| e.to_string())?.len(),
            ..Default::default()
        };
        r.devices.push(DeviceInfo {
            id,
            name: device_name(),
            updated_at: db::now_ms(),
            books: mine.books.len(),
            is_self: true,
        });
        return Ok(r);
    }

    let (others, problems) = read_states(dir)?;
    // 同上：自己那份文件是「我的现状」，不是另一个设备 —— 算「别人有什么」
    // 和列设备清单时都得排掉，否则这台机器会以「别的设备」的身份出现一次
    let peers: Vec<&DeviceState> = others.iter().filter(|s| s.device_id != id).collect();
    let mine_hashes: BTreeSet<&String> = mine.books.keys().collect();

    let mut owner: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for st in &peers {
        for (hash, bs) in &st.books {
            if mine_hashes.contains(hash) {
                continue;
            }
            owner
                .entry(hash.clone())
                .or_default()
                .push(if st.device_name.is_empty() {
                    st.device_id.clone()
                } else {
                    st.device_name.clone()
                });
            let _ = bs;
        }
    }

    let mut missing: Vec<MissingBook> = Vec::new();
    for (hash, devices) in owner {
        // 从「有它的那台」的文件里取元信息来显示
        let info = peers
            .iter()
            .find_map(|st| st.books.get(&hash).map(|bs| (bs, st)))
            .map(|(bs, _)| (bs.title.clone(), bs.author.clone(), bs.format.clone(), bs.size));
        let (title, author, format, size) = info.unwrap_or_default();
        missing.push(MissingBook {
            hash,
            title,
            author,
            format,
            size,
            devices,
        });
    }

    let mut devices: Vec<DeviceInfo> = vec![DeviceInfo {
        id: id.clone(),
        name: device_name(),
        updated_at: db::now_ms(),
        books: mine.books.len(),
        is_self: true,
    }];
    for st in &peers {
        devices.push(DeviceInfo {
            id: st.device_id.clone(),
            name: st.device_name.clone(),
            updated_at: st.updated_at,
            books: st.books.len(),
            is_self: false,
        });
    }

    Ok(SyncReport {
        books: mine.books.len(),
        pending: books_without_hash(conn).map_err(|e| e.to_string())?.len(),
        pulled: 0,
        pushed: mine
            .books
            .values()
            .map(|b| b.bookmarks.len() + b.annotations.len() + b.tags.len())
            .sum(),
        devices,
        missing,
        problems,
        at: db::now_ms(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_db;

    /// 造一本书的同步状态。`title` 只是给人看的元信息，不参与合并
    fn book(title: &str) -> BookState {
        BookState {
            title: title.into(),
            format: "epub".into(),
            size: 1000,
            ..Default::default()
        }
    }

    fn state(id: &str, books: BTreeMap<String, BookState>) -> DeviceState {
        DeviceState {
            v: FORMAT_VERSION,
            device_id: id.into(),
            device_name: id.into(),
            updated_at: 0,
            books,
        }
    }

    /// 造一个标签条目。key 是小写名、`name` 是原写法，这里两者一样
    fn tag(name: &str, at: i64) -> TagEntry {
        TagEntry {
            name: name.into(),
            at,
            del: None,
            device_id: String::new(),
        }
    }

    fn entry(locator: &str, at: i64) -> Entry {
        Entry {
            locator: locator.into(),
            percent: 0.5,
            at,
            ..Default::default()
        }
    }

    fn dead(at: i64) -> Entry {
        Entry {
            at,
            del: Some(at),
            ..Default::default()
        }
    }

    /// 同一段内容永远算出同一个 uid；不同内容不会撞。
    #[test]
    fn uids_are_stable_and_distinct() {
        assert_eq!(bookmark_uid("h", "cfi", Some("章"), 1), bookmark_uid("h", "cfi", Some("章"), 1));
        // 分隔符那一处的坑：这几段直接拼起来会得到同一串
        assert_ne!(digest(&["ab", "c"]), digest(&["a", "bc"]));
        // 内容不同必须不同 uid —— 相同就意味着两条记录会互相吃掉
        assert_ne!(bookmark_uid("h", "cfi-a", None, 1), bookmark_uid("h", "cfi-b", None, 1));
        assert_ne!(bookmark_uid("h1", "cfi", None, 1), bookmark_uid("h2", "cfi", None, 1));
        // 标签名不区分大小写，和库里的 COLLATE NOCASE 保持一致
        assert_eq!(booktag_uid("h", "SciFi"), booktag_uid("h", "scifi"));
    }

    /// 进度：取时间新的那份。
    #[test]
    fn merge_takes_the_newer_progress() {
        let mut a = BTreeMap::new();
        let mut b1 = book("夜色");
        b1.progress = Some(Progress {
            locator: Some("old".into()),
            percent: 0.2,
            at: 100,
            device_id: String::new(),
        });
        a.insert("h1".into(), b1);

        let mut b = BTreeMap::new();
        let mut b2 = book("夜色");
        b2.progress = Some(Progress {
            locator: Some("new".into()),
            percent: 0.8,
            at: 200,
            device_id: String::new(),
        });
        b.insert("h1".into(), b2);

        let m = merge(&[state("A", a), state("B", b)]);
        assert_eq!(m.books["h1"].progress.as_ref().unwrap().percent, 0.8);
        assert_eq!(m.books["h1"].progress.as_ref().unwrap().locator.as_deref(), Some("new"));
    }

    /// 输入顺序不能影响结果 —— 没有这一条，两台机器各自合并出的东西可能不同，
    /// 同步就永远收敛不了。
    #[test]
    fn merge_is_order_independent() {
        let mut a = BTreeMap::new();
        let mut x = book("夜色");
        x.progress = Some(Progress {
            locator: Some("a".into()),
            percent: 0.1,
            at: 500,
            device_id: String::new(),
        });
        x.bookmarks.insert("u1".into(), entry("loc-a", 300));
        x.tags.insert("科幻".into(), tag("科幻", 10));
        a.insert("h1".into(), x);

        let mut b = BTreeMap::new();
        let mut y = book("夜色");
        y.bookmarks.insert("u1".into(), entry("loc-b", 400));
        y.tags.insert("待读".into(), tag("待读", 20));
        b.insert("h1".into(), y);

        let mut c = BTreeMap::new();
        let mut z = book("夜色");
        z.bookmarks.insert("u1".into(), dead(900));
        c.insert("h1".into(), z);

        let s1 = state("A", a);
        let s2 = state("B", b);
        let s3 = state("C", c);

        let one = merge(&[s1.clone(), s2.clone(), s3.clone()]);
        let two = merge(&[s3.clone(), s1.clone(), s2.clone()]);
        let three = merge(&[s2.clone(), s3.clone(), s1.clone()]);

        let dump = |m: &DeviceState| serde_json::to_string(&m.books).unwrap();
        assert_eq!(dump(&one), dump(&two), "换个顺序结果就变了");
        assert_eq!(dump(&one), dump(&three), "换个顺序结果就变了");

        // 时间相同的那一组也要有确定结果（这里用 deviceId 决胜）
        let mut p1 = BTreeMap::new();
        let mut q = book("夜色");
        q.tags.insert("同".into(), tag("同", 42));
        p1.insert("h1".into(), q);
        let mut p2 = BTreeMap::new();
        let mut r = book("夜色");
        r.tags.insert(
            "同".into(),
            TagEntry {
                name: "同".into(),
                at: 42,
                del: Some(42),
                device_id: String::new(),
            },
        );
        p2.insert("h1".into(), r);
        let tie_ab = merge(&[state("AAA", p1.clone()), state("BBB", p2.clone())]);
        let tie_ba = merge(&[state("BBB", p2), state("AAA", p1)]);
        assert_eq!(
            tie_ab.books["h1"].tags["同"].del,
            tie_ba.books["h1"].tags["同"].del,
            "同一时刻的冲突必须按固定规则决胜"
        );
    }

    /// 回归：**同时间戳**时，进度与书签也必须按 deviceId 决胜，且与输入顺序无关。
    ///
    /// 原实现的比较是 `p.at >= cur.at` / `cur.at > e.at`：
    /// `>=` 意味着「时间相同时，后遍历到的赢」，胜负取决于遍历顺序；
    /// 而遍历顺序来自 `sort_by` —— 它是**稳定**排序，deviceId 相同时
    /// 会退回输入顺序（= 文件系统枚举顺序）。两台机器枚举得不一样，
    /// 就会合并出不同结果，同步永远收敛不了。
    ///
    /// 这条测试就是钉住「时间撞上时也不依赖顺序」这个不变量。
    #[test]
    fn ties_are_broken_by_device_id_not_by_input_order() {
        let mk = |id: &str, locator: &str| {
            let mut m = BTreeMap::new();
            let mut b = book("夜色");
            b.progress = Some(Progress {
                locator: Some(locator.into()),
                percent: 0.5,
                at: 700, // 三台设备**完全相同**的时间戳
                device_id: String::new(),
            });
            b.bookmarks.insert(
                "u1".into(),
                Entry {
                    locator: locator.into(),
                    percent: 0.5,
                    at: 700,
                    device_id: String::new(),
                    ..Default::default()
                },
            );
            m.insert("h1".into(), b);
            state(id, m)
        };
        let a = mk("AAA", "from-aaa");
        let b = mk("BBB", "from-bbb");
        let c = mk("CCC", "from-ccc");

        let dump = |m: &DeviceState| serde_json::to_string(&m.books).unwrap();
        let base = dump(&merge(&[a.clone(), b.clone(), c.clone()]));

        // 全部 6 种排列都必须得到同一结果
        for perm in [
            vec![a.clone(), c.clone(), b.clone()],
            vec![b.clone(), a.clone(), c.clone()],
            vec![b.clone(), c.clone(), a.clone()],
            vec![c.clone(), a.clone(), b.clone()],
            vec![c.clone(), b.clone(), a.clone()],
        ] {
            assert_eq!(dump(&merge(&perm)), base, "换个顺序结果就变了 → 同步不收敛");
        }

        // 决胜结果应当是 deviceId 最大的那台（CCC），而不是碰巧先遍历到的那台
        let m = merge(&[a, b, c]);
        assert_eq!(
            m.books["h1"].progress.as_ref().unwrap().locator.as_deref(),
            Some("from-ccc"),
            "同时间时应由 deviceId 字典序最大的设备胜出"
        );
        assert_eq!(m.books["h1"].bookmarks["u1"].locator, "from-ccc");
    }

    /// 墓碑要压得住比它老的活记录，但压不住后来重新加回来的。
    #[test]
    fn tombstone_beats_older_record_but_not_a_newer_one() {
        let mut a = BTreeMap::new();
        let mut x = book("夜色");
        x.bookmarks.insert("u1".into(), entry("loc", 100));
        a.insert("h1".into(), x);

        let mut b = BTreeMap::new();
        let mut y = book("夜色");
        y.bookmarks.insert("u1".into(), dead(200));
        b.insert("h1".into(), y);

        // 删得比建立晚 → 删赢
        let m = merge(&[state("A", a.clone()), state("B", b.clone())]);
        assert_eq!(m.books["h1"].bookmarks["u1"].del, Some(200));

        // 反方向：A 在 300 重新加了一条同样的 → 加赢，不该被 200 那块墓碑吃掉
        let mut a2 = BTreeMap::new();
        let mut x2 = book("夜色");
        x2.bookmarks.insert("u1".into(), entry("loc", 300));
        a2.insert("h1".into(), x2);
        let m2 = merge(&[state("A", a2), state("B", b)]);
        assert_eq!(m2.books["h1"].bookmarks["u1"].del, None, "重新加回来的不该被旧墓碑压住");
        assert_eq!(m2.books["h1"].bookmarks["u1"].locator, "loc");
    }

    /// 两台机器各挂各的标签，合并后两边都在。
    #[test]
    fn merge_unions_tags_from_both_sides() {
        let mut a = BTreeMap::new();
        let mut x = book("夜色");
        x.tags.insert("科幻".into(), tag("科幻", 10));
        a.insert("h1".into(), x);

        let mut b = BTreeMap::new();
        let mut y = book("夜色");
        y.tags.insert("待读".into(), tag("待读", 20));
        b.insert("h1".into(), y);

        let m = merge(&[state("A", a), state("B", b)]);
        assert_eq!(m.books["h1"].tags.len(), 2);
        assert!(m.books["h1"].tags.contains_key("科幻"));
        assert!(m.books["h1"].tags.contains_key("待读"));
    }

    /// 指纹：内容一样值一样，内容变一个字节就变。
    #[test]
    fn fingerprint_tracks_content_not_metadata() {
        let dir = std::env::temp_dir().join("bookshelf-sync-fp");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let f = dir.join("a.bin");
        std::fs::write(&f, b"same bytes").unwrap();
        let h1 = fingerprint(&f).unwrap();
        assert_eq!(h1, fingerprint(&f).unwrap(), "同一份内容必须得到同一个指纹");

        // 同名、同样大小、只差一个字节
        std::fs::write(&f, b"same bytas").unwrap();
        let h2 = fingerprint(&f).unwrap();
        assert_ne!(h1, h2, "内容变了指纹却没变 —— 两台机器会以为这是同一本书");

        // 另一个路径上的同样内容 → 同一个指纹（这才是跨设备认书的关键）
        let g = dir.join("somewhere-else.bin");
        std::fs::write(&g, b"same bytas").unwrap();
        assert_eq!(fingerprint(&g).unwrap(), h2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 照着命令层的样子跑一遍算指纹，返回（算好几本, 失败原因）。
    /// 命令层那个循环因为要**放开锁去读文件**而写在 `lib.rs` 里，
    /// 这里把同样的三步串起来，好把「跑一遍就收敛」这件事钉住。
    fn fingerprint_all(conn: &Connection) -> (usize, Vec<String>) {
        let todo = books_without_hash(conn).unwrap();
        let mut done = 0;
        let mut problems = Vec::new();
        for (id, path, size, mtime) in todo {
            match fingerprint(Path::new(&path)) {
                Ok(hash) => {
                    set_book_hash(conn, id, &hash, size, mtime).unwrap();
                    done += 1;
                }
                Err(e) => problems.push(format!("{path}: {e}")),
            }
        }
        (done, problems)
    }

    /// **算完必须收敛。**
    ///
    /// 这条测试是为一个真踩过的坑写的：`hash_size` 一开始存的是「刚 stat 到的
    /// 实际大小」，而 `books.size` 是扫描时记的，两者不等时
    /// `hash_size <> size` 永远为真 —— 于是每次同步都把全库重读一遍，
    /// 而且**永远算不完**（`left` 一直是全库的本书）。这个 bug 不会报错、
    /// 不会崩，只会让「点一次同步」越来越慢。所以它必须被一条测试按住。
    #[test]
    fn fingerprinting_settles_after_one_pass() {
        let dir = std::env::temp_dir().join("bookshelf-sync-settle");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("book.epub");
        std::fs::write(&f, b"pretend this is a book").unwrap();

        let conn = test_db();
        // 特意让库里记的 size/mtime 与真实文件**不一致** —— 扫描之后文件
        // 被换过就是这个样子，正是当年那个 bug 的触发条件
        conn.execute(
            "UPDATE books SET path = ?1, size = 999999, mtime = 12345 WHERE id = 1",
            params![f.to_string_lossy()],
        )
        .unwrap();

        let (done, problems) = fingerprint_all(&conn);
        assert_eq!(done, 1, "{problems:?}");
        assert!(
            books_without_hash(&conn).unwrap().is_empty(),
            "算完之后不该还有「待算」的书 —— 有就意味着每次同步都要重读一遍全文"
        );

        // 第二遍必须是「零本要做」
        let (done2, _) = fingerprint_all(&conn);
        assert_eq!(done2, 0, "第二遍还在重算，说明判断条件永不满足");

        // 源文件换过（扫描更新了 mtime）→ 该重算，且仍然只算这一次
        conn.execute("UPDATE books SET mtime = 67890 WHERE id = 1", [])
            .unwrap();
        assert_eq!(books_without_hash(&conn).unwrap().len(), 1);
        assert_eq!(fingerprint_all(&conn).0, 1);
        assert_eq!(fingerprint_all(&conn).0, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 标签的删除同样要传过去。这条走的是**另一套机制**：
    /// 书签/批注的 uid 是哈希，而标签要靠名字才删得掉 ——
    /// 所以标签墓碑的 uid 是可逆的 `书指纹:名字`（见 `booktag_uid`）。
    #[test]
    fn tag_removal_propagates_to_the_other_side() {
        let a = test_db();
        a.execute("UPDATE books SET hash = 'H' WHERE id = 1", []).unwrap();
        db::set_book_tags(&a, 1, &["科幻".into(), "待读".into()]).unwrap();
        let first = export(&a, "devA", "A").unwrap();
        assert_eq!(first.books["H"].tags.len(), 2);

        // B 收下两个标签
        let b = test_db();
        b.execute("UPDATE books SET hash = 'H' WHERE id = 1", []).unwrap();
        apply(&b, &merge(&[first.clone()])).unwrap();
        assert_eq!(db::book_tags(&b, 1).unwrap().len(), 2);

        // A 去掉「待读」（命令层先挂牌再整体替换，这里照着做）
        sync_note_tags(&a, &["科幻".into()]);
        let after = export(&a, "devA", "A").unwrap();
        assert_eq!(after.books["H"].tags.len(), 2, "墓碑也要出现在状态里");
        assert!(after.books["H"].tags["待读"].del.is_some(), "去掉的那个该是墓碑");
        assert!(after.books["H"].tags["科幻"].del.is_none(), "留下的那个还是活的");

        // B 合并后「待读」必须消失、「科幻」还在
        let b_state = export(&b, "devB", "B").unwrap();
        apply(&b, &merge(&[after, b_state])).unwrap();
        assert_eq!(
            db::book_tags(&b, 1).unwrap(),
            vec!["科幻".to_string()],
            "去掉的标签没同步过去"
        );
    }

    /// 照着命令层的顺序来：先 `note_booktags_replaced` 再替换。
    fn sync_note_tags(conn: &Connection, keep: &[String]) {
        note_booktags_replaced(conn, 1, keep).unwrap();
        db::set_book_tags(conn, 1, keep).unwrap();
    }

    /// 标签墓碑的 uid 必须能还原出标签名 —— 删的时候本地已经不剩那条记录了，
    /// 名字只能从 uid 里读出来。还原不出来就删不掉（这条是那个设计的守卫）。
    #[test]
    fn booktag_uid_is_reversible() {
        let uid = booktag_uid("abc123", "待读");
        let (hash, name) = split_booktag_uid(&uid).expect("必须切得开");
        assert_eq!(hash, "abc123");
        assert_eq!(name, "待读", "名字要小写化后原样还原");
        // 大小写归一：两台机器写「SciFi」和「scifi」要落到同一个 key
        assert_eq!(booktag_uid("h", "SciFi"), booktag_uid("h", "scifi"));
    }

    /// 真正跑一遍：A 上有进度、书签、批注、标签 → 导出 → B 合并落库 → B 上全都有。
    /// 这是整个同步唯一必须成立的链路。
    #[test]
    fn two_databases_round_trip() {
        let a = test_db();
        a.execute(
            "UPDATE books SET hash = 'hash-夜色' WHERE id = 1",
            [],
        )
        .unwrap();
        db::save_progress_at(&a, 1, Some("cfi/4"), 0.42, 1000).unwrap();
        let bm = db::add_bookmark(&a, 1, "cfi/4", Some("这里"), 0.42).unwrap();
        let an = db::add_annotation(
            &a,
            &db::NewAnnotation {
                book_id: 1,
                locator: "cfi/4",
                excerpt: "夜色渐深",
                note: Some("这句好"),
                color: Some("#e0b34a"),
                chapter: Some("第一章"),
                percent: 0.42,
            },
        )
        .unwrap();
        db::set_book_tags(&a, 1, &["科幻".into()]).unwrap();

        let exported = export(&a, "devA", "A 机器").unwrap();
        assert_eq!(exported.books.len(), 1);
        let bs = &exported.books["hash-夜色"];
        assert_eq!(bs.bookmarks.len(), 1, "书签没导出");
        assert_eq!(bs.annotations.len(), 1, "批注没导出");
        assert_eq!(bs.tags.len(), 1, "标签没导出");
        assert_eq!(bs.progress.as_ref().unwrap().percent, 0.42);
        // 导出时顺手把 uid 补上了（老记录的 uid 本来是空的）
        let uid: String = a
            .query_row(
                "SELECT uid FROM bookmarks WHERE id = ?1",
                params![bm],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!uid.is_empty(), "导出应当把空的 uid 补出来");

        // B 那边什么都没有，但**有同一本书**（指纹一样、路径不同）
        let b = test_db();
        b.execute(
            "UPDATE books SET id = 7, path = '/Users/x/夜色.epub', hash = 'hash-夜色' WHERE id = 1",
            [],
        )
        .unwrap();
        let mut mine_b = export(&b, "devB", "B 机器").unwrap();
        mine_b.books.clear(); // B 上还没有任何同步内容

        let merged = merge(&[exported.clone(), mine_b]);
        let (pulled, missing) = apply(&b, &merged).unwrap();
        assert!(missing.is_empty(), "B 上有同一本书，不该报缺: {missing:?}");
        assert!(pulled >= 4, "至少进度 + 书签 + 批注 + 标签各一条：{pulled}");

        let (loc, pct, at): (Option<String>, f64, i64) = b
            .query_row("SELECT locator, percent, updated_at FROM progress WHERE book_id = 7", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .unwrap();
        assert_eq!(loc.as_deref(), Some("cfi/4"));
        assert_eq!(pct, 0.42);
        assert_eq!(at, 1000, "事实发生的时间必须原样跟着走，不能变成「刚刚」");

        let anns = db::list_annotations(&b, Some(7)).unwrap();
        assert_eq!(anns.len(), 1);
        assert_eq!(anns[0].excerpt, "夜色渐深");
        assert_eq!(anns[0].note.as_deref(), Some("这句好"));
        assert_eq!(db::book_tags(&b, 7).unwrap(), vec!["科幻".to_string()]);
        assert_eq!(db::list_bookmarks(&b, 7).unwrap().len(), 1);

        // 再走一遍必须**没有任何改动**（原来的实现每次都会刷新时间戳，
        // 于是永远在报「取回 1 条」，状态文件也每次都在变）
        let b_state = export(&b, "devB", "B 机器").unwrap();
        let again = merge(&[exported, b_state]);
        let (pulled2, _) = apply(&b, &again).unwrap();
        assert_eq!(pulled2, 0, "第二遍不该再取回任何东西");

        let _ = (an, bm);
    }

    /// 删除要能同步过去：A 删了书签 → B 那边也得没。
    #[test]
    fn deletion_propagates_to_the_other_side() {
        let a = test_db();
        a.execute("UPDATE books SET hash = 'H' WHERE id = 1", []).unwrap();
        let bm = db::add_bookmark(&a, 1, "cfi/9", None, 0.9).unwrap();
        let first = export(&a, "devA", "A").unwrap();
        let uid: String = a
            .query_row("SELECT uid FROM bookmarks WHERE id = ?1", params![bm], |r| r.get(0))
            .unwrap();

        // B 收下了这条
        let b = test_db();
        b.execute("UPDATE books SET hash = 'H' WHERE id = 1", []).unwrap();
        let (pulled, _) = apply(&b, &merge(&[first.clone()])).unwrap();
        assert_eq!(pulled, 1);
        assert_eq!(db::list_bookmarks(&b, 1).unwrap().len(), 1);

        // A 删掉它（命令层会顺手记墓碑，这里直接照着做）。
        // 删除时间取「创建之后一点」而不是一个写死的数 —— 写死的小数
        // （比如 5000）会比真实的创建时间（`now_ms`，约 1.75e12）还旧，
        // 于是按「谁新谁说话」墓碑反而被活记录顶掉，测出来的是假 bug
        let created: i64 = a
            .query_row(
                "SELECT created_at FROM bookmarks WHERE id = ?1",
                params![bm],
                |r| r.get(0),
            )
            .unwrap();
        let del_at = created + 1;
        db::delete_bookmark(&a, bm).unwrap();
        add_tombstone(&a, KIND_BOOKMARK, &uid, Some("H"), del_at).unwrap();
        let after = export(&a, "devA", "A").unwrap();
        assert_eq!(after.books["H"].bookmarks[&uid].del, Some(del_at));

        // B 合并后必须没有它
        let b_state = export(&b, "devB", "B").unwrap();
        let merged = merge(&[after, b_state]);
        apply(&b, &merged).unwrap();
        assert!(db::list_bookmarks(&b, 1).unwrap().is_empty(), "删掉的书签又被搬回来了");

        // 而且 B 也留下了墓碑 —— 不留的话，A 那份墓碑过期后这条会复活
        let n: i64 = b
            .query_row(
                "SELECT COUNT(*) FROM sync_tombstones WHERE kind = 'bookmark'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1, "对方删掉的东西，本地也要记一块墓碑");
    }

    /// 书被删了/本机没有这本：不该凭空建一条幽灵书，要能报出「缺哪本」。
    #[test]
    fn books_we_do_not_have_are_reported_not_invented() {
        let a = test_db();
        a.execute("UPDATE books SET hash = 'H1' WHERE id = 1", []).unwrap();
        let other = export(&a, "devA", "A").unwrap();

        let b = test_db();
        b.execute("DELETE FROM books", []).unwrap(); // B 一本都没有
        let (pulled, missing) = apply(&b, &merge(&[other])).unwrap();
        assert_eq!(pulled, 0);
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].title, "夜色");
        assert_eq!(missing[0].format, "epub");
        let n: i64 = b.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "不该凭空建一本书出来");
    }

    /// 状态文件写读往返：写出来能原样读回来，且 `.part` 不会被当成状态读进去。
    #[test]
    fn state_file_round_trip() {
        let dir = std::env::temp_dir().join("bookshelf-sync-file");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let mut books = BTreeMap::new();
        let mut b = book("夜色");
        b.annotations.insert("u1".into(), entry("cfi", 5));
        books.insert("h1".into(), b);
        let st = state("devA", books);

        let path = write_state(&dir, &st).unwrap();
        assert!(path.file_name().unwrap().to_string_lossy().starts_with("device-"));
        assert!(!path.with_extension("json.part").exists(), "临时文件必须已改名");

        // 半成品不该被读进来
        std::fs::write(dir.join("device-broken.json.part"), b"{").unwrap();
        // 坏文件要被**报出来**而不是静默跳过
        std::fs::write(dir.join("device-bad.json"), b"{ not json").unwrap();
        // 版本比我们新 → 不读，并说明
        std::fs::write(
            dir.join("device-future.json"),
            br#"{"v":99,"deviceId":"x","deviceName":"x","updatedAt":0,"books":{}}"#,
        )
        .unwrap();

        let (states, problems) = read_states(&dir).unwrap();
        assert_eq!(states.len(), 1, "只该读到那一个正常文件");
        assert_eq!(states[0].device_id, "devA");
        assert_eq!(states[0].books["h1"].annotations["u1"].locator, "cfi");
        assert_eq!(problems.len(), 2, "坏文件和版本过新都要报出来：{problems:?}");
        assert!(problems.iter().any(|p| p.contains("99")), "版本过新要说明：{problems:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 端到端：真的走 `run()`（落盘 → 读盘 → 合并 → 回写本地 → 清墓碑），
    /// 两台机器共用一个目录。前面那些测试各管一段，这条是把整条链串起来 ——
    /// 它才能发现「路径拼错了」「报告里的数不对」这类只有接起来才暴露的问题。
    #[test]
    fn run_round_trip_through_a_real_directory() {
        let dir = std::env::temp_dir().join("bookshelf-sync-run");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // A：有进度 + 一条书签 + 一条批注 + 一个标签
        let a = test_db();
        a.execute("UPDATE books SET hash = 'H' WHERE id = 1", []).unwrap();
        db::save_progress_at(&a, 1, Some("cfi/7"), 0.7, 7000).unwrap();
        db::add_bookmark(&a, 1, "cfi/7", Some("标记"), 0.7).unwrap();
        db::add_annotation(
            &a,
            &db::NewAnnotation {
                book_id: 1,
                locator: "cfi/7",
                excerpt: "一句话",
                note: None,
                color: Some("#eee"),
                chapter: None,
                percent: 0.7,
            },
        )
        .unwrap();
        db::set_book_tags(&a, 1, &["科幻".into()]).unwrap();

        // 第一遍：目录里只有自己，没什么可取的
        let first = run(&a, &dir).unwrap();
        assert_eq!(first.pulled, 0);
        assert_eq!(first.devices.len(), 1, "此时只该看到自己");
        assert!(first.devices[0].is_self);
        assert!(first.problems.is_empty(), "{:?}", first.problems);
        let a_file = dir.join(format!("device-{}.json", first.devices[0].id));
        assert!(a_file.is_file(), "自己的状态文件没写出来");

        // B：同一本书，但路径完全不同（模拟 Mac）、且**还没有**任何进度
        let b = test_db();
        b.execute(
            "UPDATE books SET id = 7, path = '/Users/x/夜色.epub', hash = 'H' WHERE id = 1",
            [],
        )
        .unwrap();

        let second = run(&b, &dir).unwrap();
        assert!(second.pulled > 0, "什么都没取回来");
        assert_eq!(second.devices.len(), 2, "该看到两台设备");
        assert!(second.devices.iter().any(|d| d.is_self));

        // B 上真的落地了
        let (loc, pct, at): (Option<String>, f64, i64) = b
            .query_row(
                "SELECT locator, percent, updated_at FROM progress WHERE book_id = 7",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(loc.as_deref(), Some("cfi/7"));
        assert_eq!(pct, 0.7);
        assert_eq!(at, 7000, "事实的时间必须原样跟过来");
        assert_eq!(db::book_tags(&b, 7).unwrap(), vec!["科幻".to_string()]);
        assert_eq!(db::list_bookmarks(&b, 7).unwrap().len(), 1);
        assert_eq!(db::list_annotations(&b, Some(7)).unwrap().len(), 1);

        // 再跑一遍：两边都已经是最新的 → 零改动。
        // （这条是防止「每次同步都取回 1 条、状态文件每次都在变」那个退化）
        assert_eq!(run(&b, &dir).unwrap().pulled, 0, "第二遍不该还有改动");
        assert_eq!(run(&a, &dir).unwrap().pulled, 0, "A 这边也没有新东西");
        // A 再跑之后该看到两台设备 —— 而且**不能把自己列两次**。
        // 这是真踩到的 bug：自己那份文件也参与了合并（应该的），
        // 但一开始把它也算进了「别的设备」，于是设置页里这台机器
        // 出现两次，其中一次还标着「别的设备」。
        let seen_by_a = run(&a, &dir).unwrap();
        assert_eq!(seen_by_a.devices.len(), 2, "设备清单：{:?}", seen_by_a.devices);
        assert_eq!(
            seen_by_a.devices.iter().filter(|d| d.is_self).count(),
            1,
            "自己只能出现一次：{:?}",
            seen_by_a.devices
        );

        // 「别人有我没有」：给 A 再加一本 B 没有的
        a.execute(
            "INSERT INTO books (id, path, format, title, author, size, mtime, added_at, hash) \
             VALUES (9, 'D:/only-on-a.pdf', 'pdf', '只有 A 有', NULL, 2048, 1, 0, 'H2')",
            [],
        )
        .unwrap();
        run(&a, &dir).unwrap();
        let seen_by_b = run(&b, &dir).unwrap();
        assert_eq!(seen_by_b.missing.len(), 1, "B 该报出缺哪一本：{seen_by_b:?}");
        assert_eq!(seen_by_b.missing[0].title, "只有 A 有");
        assert_eq!(seen_by_b.missing[0].format, "pdf");
        assert!(!seen_by_b.missing[0].devices.is_empty(), "要说是哪台设备上有");
        // 而且不该凭空在 B 的书库里造一本
        let n: i64 = b.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1, "B 的书库不该多出东西");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 同步目录不存在时要**说清是哪个目录**，不能一句「失败了」。
    #[test]
    fn run_reports_a_missing_directory() {
        let conn = test_db();
        let nowhere = std::env::temp_dir().join("bookshelf-sync-not-here-at-all");
        let e = run(&conn, &nowhere).unwrap_err();
        assert!(e.contains("同步目录不存在"), "{e}");
        assert!(e.contains("bookshelf-sync-not-here-at-all"), "要说清是哪个目录：{e}");
    }

    /// 只读状态不该往同步目录里写文件。
    #[test]
    fn status_does_not_write_anything() {
        let dir = std::env::temp_dir().join("bookshelf-sync-readonly");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let conn = test_db();
        conn.execute("UPDATE books SET hash = 'H' WHERE id = 1", []).unwrap();
        let report = status(&conn, &dir).unwrap();
        assert_eq!(report.devices.len(), 1);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "status 不该落任何文件");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 没算指纹的书不参与同步，但**要能数出来**告诉用户。
    #[test]
    fn books_without_hash_are_counted_not_guessed() {
        let conn = test_db();
        assert_eq!(books_without_hash(&conn).unwrap().len(), 1, "刚建的表里那本没有指纹");

        set_book_hash(&conn, 1, "H", 0, 111).unwrap();
        assert!(books_without_hash(&conn).unwrap().is_empty());

        // 源文件换过（size/mtime 变了）→ 要重算
        conn.execute("UPDATE books SET size = 5 WHERE id = 1", []).unwrap();
        assert_eq!(books_without_hash(&conn).unwrap().len(), 1);
    }

    /// 老库（uid 全空）也能同步：导出时补 uid，补完之后两次导出结果一致。
    #[test]
    fn legacy_rows_get_uids_backfilled_once() {
        let conn = test_db();
        conn.execute("UPDATE books SET hash = 'H' WHERE id = 1", []).unwrap();
        db::add_bookmark(&conn, 1, "cfi/1", Some("旧书签"), 0.1).unwrap();
        db::add_annotation(
            &conn,
            &db::NewAnnotation {
                book_id: 1,
                locator: "cfi/2",
                excerpt: "旧批注",
                note: None,
                color: Some("#fff"),
                chapter: None,
                percent: 0.2,
            },
        )
        .unwrap();

        let first = export(&conn, "A", "A").unwrap();
        let second = export(&conn, "A", "A").unwrap();
        let uids1: Vec<&String> = first.books["H"].bookmarks.keys().collect();
        let uids2: Vec<&String> = second.books["H"].bookmarks.keys().collect();
        assert_eq!(uids1, uids2, "补出来的 uid 必须每次都一样");
        assert!(first.books["H"].bookmarks.keys().all(|u| u.len() == 32));
    }
}
