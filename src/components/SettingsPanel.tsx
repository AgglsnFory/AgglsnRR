import { open, save } from '@tauri-apps/plugin-dialog'
import { useCallback, useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import type {
  ConverterStatus,
  DictFile,
  DictStatus,
  IndexReport,
  IndexStatus,
  MissingBook,
  SyncReport,
  Tag,
} from '../api'
import { api, humanSize } from '../api'
import { WEB_SEARCH, usePrefs } from '../prefs'
import type { WebSearchKey } from '../prefs'
import { tagHue } from './TagBar'
import TypeControls from './TypeControls'

/**
 * 「问 AI」的几个常见服务预设。
 *
 * 点一下只填**地址和模型名** —— Key 是各人自己的，谁也替不了谁填，
 * 所以填完还剩最后一步，界面上直说。地址一律写到 `/v1` 为止：
 * 后面的 `/chat/completions` 由后端补（见 `src-tauri/src/ai.rs` 的 `endpoint`）。
 *
 * 这几个地址里最容易踩的坑是**少写 `/v1`** —— 那样服务端回 404，
 * 而 404 在用户眼里像「服务坏了」，不像「地址少了一段」。
 */
const AI_PRESETS = [
  { label: '商汤 SenseNova', base: 'https://token.sensenova.cn/v1', model: 'deepseek-v4-flash' },
  { label: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: '本地 Ollama', base: 'http://localhost:11434/v1', model: 'qwen2.5:7b' },
]

interface Props {
  dirs: string[]
  busy: string | null
  onAddDir: () => void
  onRemoveDir: (path: string) => void
  onRescan: () => void
  /** 清理完失效图书后要刷新书库列表（书架上那本已经不存在的书该消失了） */
  onBooksChanged: () => void
  onNotify: (message: string) => void
}

export default function SettingsPanel({
  dirs,
  busy,
  onAddDir,
  onRemoveDir,
  onRescan,
  onBooksChanged,
  onNotify,
}: Props) {
  /**
   * Calibre 探测结果。放在设置页而不是打开书时才说 —— 用户装了一堆 DOC，
   * 应该在「准备读」之前就知道自己还差一个组件，而不是点开某本书才撞上。
   */
  const [converter, setConverter] = useState<ConverterStatus | null>(null)
  const [clearing, setClearing] = useState(false)
  const [status, setStatus] = useState<IndexStatus | null>(null)
  const [building, setBuilding] = useState(false)
  /** 上次建索引没成功的书与原因。不显示的话「失败 3 本」等于没说 */
  const [problems, setProblems] = useState<IndexReport['problems']>([])

  /**
   * 源文件已经不在了的书。`null` = 还没查过（按钮显示「检查失效图书」），
   * 空数组 = 查过、没有（显示「没有失效的图书」）。
   *
   * 刻意分两步：先查后删。这些书的记录里带着书签和阅读进度，
   * 而「文件不见了」的原因常常是暂时的（移动硬盘没插、网盘同步到一半），
   * 一声不响就清掉等于把用户的笔记也一起扔了。
   */
  const [missing, setMissing] = useState<MissingBook[] | null>(null)
  const [checking, setChecking] = useState(false)
  const [cleaning, setCleaning] = useState(false)

  const checkMissing = async () => {
    setChecking(true)
    try {
      setMissing(await api.missingBooks())
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setChecking(false)
    }
  }

  const cleanMissing = async () => {
    setCleaning(true)
    try {
      const report = await api.cleanMissingBooks()
      setMissing(null)
      onBooksChanged()
      onNotify(
        report.removed
          ? `已清理 ${report.removed} 本源文件已不在的书`
          : '没有需要清理的书',
      )
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setCleaning(false)
    }
  }

  const refreshIndex = useCallback(() => {
    api
      .indexStatus()
      .then(setStatus)
      .catch(() => {})
  }, [])

  useEffect(() => {
    api
      .converterStatus()
      .then(setConverter)
      .catch(() => {})
    refreshIndex()
  }, [refreshIndex])

  const build = async (force = false) => {
    setBuilding(true)
    try {
      const report = await api.buildIndex(force)
      setProblems(report.problems)
      refreshIndex()
      onNotify(`索引完成：新增 ${report.indexed} 本，跳过 ${report.skipped} 本，失败 ${report.failed} 本`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setBuilding(false)
    }
  }

  const dropIndex = async () => {
    try {
      const removed = await api.clearIndex()
      setProblems([])
      refreshIndex()
      onNotify(removed ? `已清掉 ${removed} 本书的索引` : '索引本来就是空的')
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    }
  }

  // ---- 离线词典 ----

  const [dict, setDict] = useState<DictStatus | null>(null)
  const [files, setFiles] = useState<DictFile[]>([])
  const [importing, setImporting] = useState<string | null>(null)

  const refreshDict = useCallback(() => {
    api
      .dictStatus()
      .then(setDict)
      .catch(() => {})
    api
      .listDictFiles()
      .then(setFiles)
      .catch(() => {})
  }, [])

  useEffect(() => {
    refreshDict()
  }, [refreshDict])

  const doImport = async (path: string, label: string) => {
    setImporting(label)
    try {
      const report = await api.importDict(path)
      refreshDict()
      // 替换了多少条要说出来：同一部词典导第二遍时，用户需要知道「没有翻倍」
      const replaced = report.replaced ? `，替换旧版 ${report.replaced.toLocaleString()} 条` : ''
      onNotify(`已导入《${report.book}》${report.entries.toLocaleString()} 条${replaced}`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setImporting(null)
    }
  }

  const pickAndImport = async () => {
    const picked = await open({
      multiple: false,
      title: '选择词典文件（TSV）',
      filters: [{ name: '词典 TSV', extensions: ['tsv'] }],
    })
    if (typeof picked === 'string') await doImport(picked, '正在导入…')
  }

  const dropDict = async (book: string) => {
    try {
      const removed = await api.removeDict(book)
      refreshDict()
      onNotify(`已移除《${book}》（${removed.toLocaleString()} 条）`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    }
  }

  const clearCache = async () => {
    setClearing(true)
    try {
      const removed = await api.clearConverterCache()
      onNotify(removed ? `已清掉 ${removed} 个转换缓存` : '转换缓存本来就是空的')
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setClearing(false)
    }
  }

  /**
   * 窗口大小/位置记忆的「撤销键」。窗口几何不进数据库（只落在数据目录的
   * window-state.json），所以这里既能删记忆又能当场把窗口摆回默认尺寸 ——
   * 如果只删文件，用户点了之后要重启才生效，看着像没点到。
   */
  const resetWindow = async () => {
    try {
      onNotify(await api.resetWindowBounds())
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    }
  }

  /**
   * 书库备份：SQLite 在线备份（含 WAL），不是拷贝 library.db 文件本身。
   * 让用户自己挑路径 —— 自动塞进应用目录里的备份，换机器时一样找不到。
   */
  const pickBackup = async () => {
    const picked = await save({
      title: '备份书库',
      defaultPath: 'AgglsnRR-书库备份.db',
      filters: [{ name: 'SQLite 数据库', extensions: ['db'] }],
    })
    if (typeof picked !== 'string') return
    try {
      const path = await api.backupLibrary(picked)
      onNotify(`书库已备份到：${path}`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    }
  }

  /**
   * 标签管理。
   *
   * 改名与删除**刻意不放在书架的书卡面板里**：这两个操作会波及所有挂着这个标签的书，
   * 而书卡面板是「给这一本分类」的上下文 —— 在那儿做全局改动太容易误触。
   * 低频、影响面大 → 挪到设置页，离顺手点的地方远一点。
   */
  const [tags, setTags] = useState<Tag[]>([])
  const [renaming, setRenaming] = useState<{ id: number; name: string } | null>(null)
  /** 正等着二次确认的那个标签 id。删除会波及 N 本书的归类，值得多问一句 */
  const [dropping, setDropping] = useState<number | null>(null)
  const [tagBusy, setTagBusy] = useState(false)

  // ---- 划词问 AI ----
  const { prefs, update } = usePrefs()
  /** Key 默认遮起来：设置面板可能被旁人一眼看到 */
  const [showKey, setShowKey] = useState(false)
  const [aiTesting, setAiTesting] = useState(false)
  /**
   * 「测试连接」的结果**就地显示**，不走右上角那条通知。
   *
   * 因为服务端的错误原文（`invalid_api_key` / `model not found` / 余额不足）
   * 可能有一两百字，而它正是用户唯一能拿来定位问题的东西 ——
   * 塞进一条小提示里会被截掉，等于把最有用的信息丢了。
   */
  const [aiTest, setAiTest] = useState<{ ok: boolean; msg: string } | null>(null)

  /**
   * 试一次真调用，只发「你好」。
   *
   * 专门留这个按钮，是因为配置错误（地址少一段、Key 粘错、模型名打错）
   * 在划词问答里撞见的时机是「正在读书」，那时候用户要的是答案、不是排错。
   * 在这里失败了，他知道自己正处在「配置」这件事里，服务端说什么就改什么。
   */
  const testAi = async () => {
    setAiTesting(true)
    setAiTest(null)
    try {
      const answer = await api.aiChat({
        base: prefs.aiBase,
        key: prefs.aiKey,
        model: prefs.aiModel,
        messages: [{ role: 'user', content: '你好' }],
      })
      setAiTest({ ok: true, msg: `连上了，它回了一句：${answer.slice(0, 60)}` })
    } catch (e) {
      setAiTest({ ok: false, msg: e instanceof Error ? e.message : String(e) })
    } finally {
      setAiTesting(false)
    }
  }

  useEffect(() => {
    api
      .listTags()
      .then(setTags)
      .catch(() => {})
  }, [])

  // ---- 多设备同步 ----

  /**
   * 上一次「看」的结果。用 `syncStatus` 取（**只读**）——
   * 打开设置页不该往用户的网盘里写东西。
   */
  const [sync, setSync] = useState<SyncReport | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [printing, setPrinting] = useState(false)
  /**
   * 同步失败的原话，就地显示。
   *
   * 这里最容易撞上的错都是**环境问题**：目录不存在、网盘客户端还没建好那个文件夹、
   * 目录只读。原文（含具体路径）是唯一能让人自己修好的线索，
   * 塞进右上角一条小提示会被截掉。和「测试连接」同一个道理。
   */
  const [syncErr, setSyncErr] = useState<string | null>(null)

  const syncDir = prefs.syncDir

  /**
   * 目录**从参数进来**，不读外面的 `syncDir`。
   *
   * 不是洁癖：`pickSyncDir` 里刚 `update({ syncDir })` 完就调它，
   * 那一刻闭包里的 `syncDir` 还是旧值（空的），读它等于白跑一趟 ——
   * 「选完目录却什么都没显示」就是这么来的。
   */
  const refreshSync = useCallback((dir: string) => {
    if (!dir) {
      setSync(null)
      return
    }
    api
      .syncStatus(dir)
      // 看不了就静静地把状态清掉 —— 打开设置页时弹一条错误太吵，
      // 用户真要点「立即同步」时，错误会在那儿等着他
      .then(setSync)
      .catch(() => setSync(null))
  }, [])

  useEffect(() => {
    refreshSync(syncDir)
  }, [refreshSync, syncDir])

  const pickSyncDir = async () => {
    const picked = await open({ directory: true, title: '选择同步目录（网盘里那个文件夹）' })
    if (typeof picked !== 'string') return
    update({ syncDir: picked })
    setSyncErr(null)
    // 选完目录就顺手把指纹算了。
    //
    // 不留给用户「记得回来点一下」是因为：跨设备认书**全靠内容指纹**
    // （路径和大小都靠不住），没指纹的书一本都传不过去，而那种失败是
    // **静默**的 —— 同步报告一切正常，就是什么都没同步。把这道一次性成本
    // 放在「刚选完目录」这一下，正是用户愿意等的时候。
    // （第一遍同步不用在这儿发起：App 那边盯着 `syncDir`，改了就会自己跑。）
    await fingerprintBooks(picked)
  }

  /** 算书籍指纹。慢的那一步，单独一个动作 —— 混进「同步」会让同步看起来卡死 */
  const fingerprintBooks = async (dir: string) => {
    setPrinting(true)
    setSyncErr(null)
    try {
      const report = await api.syncFingerprint()
      // 说清「还剩几本」而不是「算好了几本」：还剩着就意味着这次同步
      // 会漏掉那些书，而用户看着「完成」是不会去查的
      onNotify(
        report.left > 0
          ? `已算好 ${report.done} 本，还有 ${report.left} 本没算（点『立即同步』时会再试）`
          : `全部 ${report.done} 本的指纹都算好了`,
      )
      if (report.problems.length > 0) {
        setSyncErr(
          `有 ${report.problems.length} 本没能算指纹：\n` +
            report.problems
              .slice(0, 5)
              .map((p) => `· ${p.title}：${p.reason}`)
              .join('\n'),
        )
      }
      refreshSync(dir)
    } catch (e) {
      setSyncErr(e instanceof Error ? e.message : String(e))
    } finally {
      setPrinting(false)
    }
  }

  const runSync = async (dir: string) => {
    setSyncing(true)
    setSyncErr(null)
    try {
      const report = await api.syncRun(dir)
      setSync(report)
      onNotify(
        report.pulled > 0
          ? `同步完成：取回 ${report.pulled} 条改动`
          : '同步完成：这边已经是最新的',
      )
    } catch (e) {
      setSyncErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSyncing(false)
    }
  }

  const commitRename = async () => {
    if (!renaming) return
    const name = renaming.name.trim()
    // 改成空名等于删掉，但走的是两条完全不同的路 —— 挡住，别让用户以为改成空就是删
    if (!name) return
    setTagBusy(true)
    try {
      setTags(await api.renameTag(renaming.id, name))
      setRenaming(null)
      // 新名字要出现在书卡和标签栏上，书架那边得重读一遍
      onBooksChanged()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setTagBusy(false)
    }
  }

  const dropTag = async (tag: Tag) => {
    setTagBusy(true)
    try {
      setTags(await api.deleteTag(tag.id))
      setDropping(null)
      onBooksChanged()
      onNotify(`已删掉「${tag.name}」，${tag.count} 本书的归类也一并取消`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : String(e))
    } finally {
      setTagBusy(false)
    }
  }

  return (
    <div className="settings">
      <div className="group">
        <div className="group-head">窗口与书库备份</div>
        <p className="group-desc">
          窗口的大小、位置与最大化状态会自动记住（写在数据目录的 <b>window-state.json</b>，
          不进书库数据库）。想回到出厂尺寸就点下面第一颗按钮，当场生效，不必重启。
          <br />
          书库备份用 SQLite 的在线备份，会把 WAL 里还没落盘的最新进度、书签一起带出来；
          <b>不要</b>自己复制 library.db —— 那样会漏掉最近几次改动。批注另有导出功能（笔记页）。
        </p>
        <div className="group-foot">
          <button className="btn" onClick={() => void resetWindow()}>
            恢复默认窗口大小
          </button>
          <button className="btn btn-primary" onClick={() => void pickBackup()}>
            备份书库…
          </button>
        </div>
      </div>
      <div className="group">
        <div className="group-head">全文搜索索引</div>
        <p className="group-desc">
          全文搜索需要先把每本书的正文抽出来存一份可搜索的副本（<b>只读</b>：不改动、
          不搬动原文件，删掉只是下次要重建）。抽正文用与阅读引擎同一套解析：
          EPUB / MOBI / AZW3 / FB2 直接抽，TXT / Markdown / HTML 剥掉标记，
          DOC 之类要先在本应用里打开过一次（那样才会经过 Calibre 转换）。
          PDF 会尽量抽取文字层；扫描版（纯图片）没有文字可抽，会记在下面的失败清单里。
        </p>
        <div className="dir-row">
          <span className="dir-path">
            {status === null
              ? '正在读取…'
              : `已索引 ${status.indexed} / ${status.books} 本 · ${status.chars.toLocaleString()} 字`}
          </span>
          {status && status.indexed < status.books && <span className="pill">未完成</span>}
        </div>
        {problems.length > 0 && (
          <p className="group-desc">
            上次没建成的：
            {problems.map((p) => `${p.title}（${p.reason}）`).join('；')}
          </p>
        )}
        <div className="group-foot">
          <button className="btn btn-primary" onClick={() => build()} disabled={building}>
            {building ? '正在建立索引…' : '建立索引'}
          </button>
          {/* 重建：抽正文的规则以后若调整，已有索引不会自己更新，得能强制重抽 */}
          <button className="btn" onClick={() => build(true)} disabled={building || !status?.indexed}>
            强制重建
          </button>
          <button className="btn" onClick={dropIndex} disabled={building || !status?.indexed}>
            清除索引
          </button>
        </div>
      </div>
      <div className="group">
        <div className="group-head">AI 随手问</div>
        <p className="group-desc">
          阅读时划一段话，浮层上会多一个「问 AI」——点了就在右侧抽屉里问它：
          这句什么意思、这段话的背景、让它翻译或概括都行，还能接着追问。
          走的是 <b>OpenAI 兼容</b>接口，商汤 / DeepSeek / 通义 / 本地 Ollama 通用，
          下面点一个预设把地址和模型名填好，再粘上自己的 Key 就能用。
        </p>
        <div className="ai-presets">
          {AI_PRESETS.map((p) => (
            <button
              key={p.label}
              className="btn"
              onClick={() => {
                update({ aiBase: p.base, aiModel: p.model })
                setAiTest(null)
                onNotify(`已填好「${p.label}」的地址和模型名，还差你自己的 Key`)
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="ai-field">
          <span className="ai-label">服务地址</span>
          <input
            className="find-input"
            value={prefs.aiBase}
            placeholder="https://token.sensenova.cn/v1"
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => update({ aiBase: e.target.value })}
          />
        </div>
        <div className="ai-field">
          <span className="ai-label">API Key</span>
          <input
            className="find-input"
            type={showKey ? 'text' : 'password'}
            value={prefs.aiKey}
            placeholder="sk-…（本地模型可以留空）"
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => update({ aiKey: e.target.value })}
          />
          {/* 默认遮着，但得能翻出来核对 —— 粘错一位是常事，
              而错了之后的表现是「连不上」，光看一堆圆点排不出来 */}
          <button className="btn" onClick={() => setShowKey((v) => !v)}>
            {showKey ? '隐藏' : '显示'}
          </button>
        </div>
        <div className="ai-field">
          <span className="ai-label">模型名</span>
          <input
            className="find-input"
            value={prefs.aiModel}
            placeholder="deepseek-v4-flash"
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => update({ aiModel: e.target.value })}
          />
        </div>
        <div className="group-foot">
          <button className="btn btn-primary" onClick={() => void testAi()} disabled={aiTesting}>
            {aiTesting ? '测试中…' : '测试连接'}
          </button>
          <span className="ai-hint">Key 明文存在 library.db 里（跟其它设置同一张表）</span>
        </div>
        {aiTest && (
          <p className="ai-result" data-ok={aiTest.ok ? 'true' : 'false'}>
            {aiTest.msg}
          </p>
        )}
      </div>
      <div className="group">
        <div className="group-head">书库目录</div>
        <p className="group-desc">
          引用式书库：只扫描建索引，<b>不改名、不搬动、不复制</b>你的书。
          移除目录或移除某本书，都只删索引，硬盘上的原文件原封不动。
        </p>
        {dirs.length === 0 ? (
          <div className="dir-row">
            <span className="dir-path">还没有添加任何目录</span>
          </div>
        ) : (
          dirs.map((dir) => (
            <div className="dir-row" key={dir}>
              <span className="dir-path" title={dir}>
                {dir}
              </span>
              <button className="btn" onClick={() => onRemoveDir(dir)}>
                移除
              </button>
            </div>
          ))
        )}
        <div className="group-foot">
          <button className="btn btn-primary" onClick={onAddDir} disabled={!!busy}>
            {busy ?? '添加目录'}
          </button>
          <button className="btn" onClick={onRescan} disabled={!!busy || dirs.length === 0}>
            重新扫描
          </button>
        </div>
      </div>
      <div className="group">
        <div className="group-head">清理失效图书</div>
        <p className="group-desc">
          你在硬盘上直接删掉的电子书，书库里还会留着一条记录（书签与阅读进度也在里面）。
          这里先<b>查出来给你看</b>，确认之后再清 —— 因为文件「不见了」常常是暂时的：
          移动硬盘没插、网盘同步到一半，都会看起来像被删了。
          <b>清理只删记录，不碰硬盘上的任何文件。</b>
        </p>
        {missing === null ? (
          <div className="group-foot">
            <button className="btn" onClick={() => void checkMissing()} disabled={checking}>
              {checking ? '正在检查…' : '检查失效图书'}
            </button>
          </div>
        ) : missing.length === 0 ? (
          <div className="group-foot">
            <span className="dir-path">没有失效的图书，书库是齐的。</span>
            <button className="btn" onClick={() => setMissing(null)}>
              知道了
            </button>
          </div>
        ) : (
          <>
            <div className="dir-row">
              <span className="dir-path">
                发现 <b>{missing.length}</b> 本的源文件已不在（下面列出前 50 本）
              </span>
            </div>
            <div className="missing-list">
              {missing.slice(0, 50).map((book) => (
                <div className="missing-row" key={book.id}>
                  <span className="missing-title" title={book.title}>
                    {book.title}
                  </span>
                  <span className="missing-path" title={book.path}>
                    {book.path}
                  </span>
                </div>
              ))}
              {missing.length > 50 && (
                <div className="missing-row">
                  <span className="missing-path">…还有 {missing.length - 50} 本</span>
                </div>
              )}
            </div>
            <div className="group-foot">
              <button
                className="btn btn-primary"
                onClick={() => void cleanMissing()}
                disabled={cleaning}
              >
                {cleaning ? '正在清理…' : `确认清理这 ${missing.length} 本`}
              </button>
              <button className="btn" onClick={() => setMissing(null)} disabled={cleaning}>
                取消
              </button>
            </div>
          </>
        )}
      </div>
      <div className="group">
        <div className="group-head">标签</div>
        <p className="group-desc">
          标签是给书分类用的，只存在书库索引里。
          <b>改名和删除都不碰硬盘上的文件，也不删书</b>
          —— 删掉一个标签只是把书上的这个归类取消掉，书本身、书签、进度、笔记全都在。
          给书打标签在书架上：点书卡右下角那个标签图标。
        </p>
        {tags.length === 0 ? (
          <div className="dir-row">
            <span className="dir-path">还没有任何标签。在书卡上打一个，它就会出现在这里。</span>
          </div>
        ) : (
          <div className="tag-admin">
            {tags.map((tag) => (
              <div className="tag-admin-row" key={tag.id}>
                <span
                  className="tag-dot"
                  style={{ '--tag-h': tagHue(tag.name) } as CSSProperties}
                  aria-hidden
                />
                {renaming?.id === tag.id ? (
                  <>
                    <input
                      className="tag-admin-input"
                      autoFocus
                      maxLength={24}
                      value={renaming.name}
                      onChange={(e) => setRenaming({ id: tag.id, name: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void commitRename()
                        }
                        if (e.key === 'Escape') setRenaming(null)
                      }}
                    />
                    <button
                      className="btn"
                      onClick={() => void commitRename()}
                      disabled={tagBusy || !renaming.name.trim()}
                    >
                      保存
                    </button>
                    <button className="btn" onClick={() => setRenaming(null)}>
                      取消
                    </button>
                  </>
                ) : dropping === tag.id ? (
                  <>
                    {/* 把后果写全：「删掉标签」听起来像是只少一个词，
                        实际上是 N 本书的归类一起没了。数字摆在眼前才选得明白。 */}
                    <span className="tag-admin-name tag-admin-warn">
                      {`删掉「${tag.name}」？这 ${tag.count} 本书会失去这个归类`}
                    </span>
                    <button
                      className="btn btn-danger"
                      onClick={() => void dropTag(tag)}
                      disabled={tagBusy}
                    >
                      确认删除
                    </button>
                    <button className="btn" onClick={() => setDropping(null)}>
                      取消
                    </button>
                  </>
                ) : (
                  <>
                    <span className="tag-admin-name">{tag.name}</span>
                    <span className="tag-count">{tag.count} 本</span>
                    <button
                      className="btn"
                      onClick={() => setRenaming({ id: tag.id, name: tag.name })}
                    >
                      改名
                    </button>
                    <button className="btn" onClick={() => setDropping(tag.id)}>
                      删除
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="group">
        <div className="group-head">窗口与多开</div>
        <p className="group-desc">
          书架上右键一本书（或点书卡上的「新窗口」图标）选「在新窗口打开」，会再启动
          一份本程序并直接翻到那本书 —— 两本对着读时，这是唯一能同时看见两边的做法。
          两个窗口用的是<b>同一个书库</b>：标签、笔记、书签都共享，阅读进度各记各的
          （同一本书在两边读，后保存的那次会覆盖先前的位置）。
        </p>
        <button
          className="switch"
          data-on={prefs.multiInstance}
          onClick={() => update({ multiInstance: !prefs.multiInstance })}
        >
          <span className="switch-dot" aria-hidden />
          允许同时开多个窗口
          <em>{prefs.multiInstance ? '可多开' : '只留一个界面'}</em>
        </button>
        <p className="group-desc">
          关掉之后：「新窗口」入口会变灰；再启动一次本程序也不会多出第二个窗口，
          而是把已经开着的那份切到前台。
        </p>
      </div>
      <div className="group">
        <div className="group-head">主题与排版</div>
        <p className="group-desc">
          这里的设置与阅读时的「排版」抽屉是同一份，改完立刻全局生效并持久化。
        </p>
        <TypeControls />
      </div>
      <div className="group">
        <div className="group-head">离线词典</div>
        <p className="group-desc">
          阅读时划词查询，走本地词典，<b>不联网</b>。词典是可替换的：用
          <b>tools/stardict2tsv.py</b> 把任何 StarDict 词典转成 TSV，放进
          <b>data/dict</b> 目录（或在下面从任意位置导入），这里就会列出来。
          词典存在单独的 dict.db 里，与书库分开 —— 删词典不影响书和阅读进度。
        </p>
        {dict && dict.books.length > 0 ? (
          dict.books.map((b) => (
            <div className="dir-row" key={b.name}>
              <span className="dir-path" title={b.name}>
                {b.name}
              </span>
              <span className="pill">{b.entries.toLocaleString()} 条</span>
              <button className="btn" onClick={() => dropDict(b.name)}>
                移除
              </button>
            </div>
          ))
        ) : (
          <div className="dir-row">
            <span className="dir-path">还没有词典</span>
          </div>
        )}

        {files.length > 0 && (
          <>
            <p className="group-desc">
              在 data/dict 里发现 {files.length} 个词典文件，点「导入」即可用：
            </p>
            {files.map((f) => (
              <div className="dir-row" key={f.path}>
                <span className="dir-path" title={f.path}>
                  {f.name} · {humanSize(f.bytes)}
                </span>
                <button
                  className="btn btn-primary"
                  onClick={() => doImport(f.path, f.name)}
                  disabled={!!importing}
                >
                  {importing === f.name ? '导入中…' : '导入'}
                </button>
              </div>
            ))}
          </>
        )}

        <div className="group-foot">
          {/* 几十万条的导入要几秒，按钮上直接顶着状态，免得用户以为没反应 */}
          <button className="btn" onClick={pickAndImport} disabled={!!importing}>
            {importing && !files.some((f) => f.name === importing) ? '正在导入…' : '从文件导入…'}
          </button>
        </div>
      </div>
      <div className="group">
        <div className="group-head">网上探索</div>
        <p className="group-desc">
          阅读时划一段文字，浮层上会多一个「网上探索」——用系统默认浏览器搜这段文字。
          本地词典查不到的（典故出处、这句话是不是引用、别的译本怎么写）交给
          搜索引擎更快。默认必应；上不了谷歌就别选它。
        </p>
        <div className="ai-field">
          <span className="ai-label">搜索引擎</span>
          <select
            value={prefs.webSearch}
            onChange={(e) => update({ webSearch: e.target.value as WebSearchKey })}
          >
            {Object.entries(WEB_SEARCH).map(([key, engine]) => (
              <option key={key} value={key}>
                {engine.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="group">
        <div className="group-head">阅读引擎</div>
        <p className="group-desc">
          EPUB / MOBI / AZW3 / FB2 / CBZ 由内置引擎直接解析，PDF 走 pdf.js，
          TXT / Markdown / HTML 由文本引擎读取（标记会在后端先剥掉）。
          剩下这些格式没有可用的开源解析器，借用 Calibre 转成 EPUB 再读：
          <b>
            {(converter?.formats ?? ['doc', 'docx', 'rtf', 'odt', 'chm', 'lit'])
              .map((f) => f.toUpperCase())
              .join(' / ')}
          </b>
          。
        </p>
        <div className="dir-row">
          <span className="dir-path" title={converter?.path ?? undefined}>
            {converter === null
              ? '正在检测…'
              : converter.available
                ? `Calibre 已就绪 · ${converter.path}`
                : '未检测到 Calibre'}
          </span>
          {converter && !converter.available && <span className="pill" data-warn="true">缺失</span>}
        </div>
        {converter && !converter.available && (
          <p className="group-desc">
            装好 Calibre 后重开本应用即可，安装包在 <b>{converter.download}</b>。
            装在非常规位置的话，设环境变量 <b>BOOKSHELF_CALIBRE</b> 指向 ebook-convert 也可以。
          </p>
        )}
        <div className="group-foot">
          {/* 刻意**不**跟随 Calibre 的可用性禁用：缓存是纯产物，
              哪天把 Calibre 卸了、或换成了别的版本，照样该能清掉旧结果 */}
          <button className="btn" onClick={clearCache} disabled={clearing}>
            {clearing ? '清理中…' : '清除转换缓存'}
          </button>
        </div>
      </div>
      <div className="group">
        <div className="group-head">多设备同步</div>
        <p className="group-desc">
          让<b>阅读进度、书签、批注、标签</b>跟着你走。做法是
          <b>一台设备一个文件</b>：选一个网盘客户端正在同步的文件夹
          （坚果云 / OneDrive / iCloud Drive 都行），每台设备只往里写自己那一个
          <code>device-*.json</code>，别人的文件只读不改 —— 所以不会出现两边互相覆盖。
          <b>书的原文件不在同步范围内</b>，那个你自己拷。
        </p>
        <div className="dir-row">
          <span className="dir-path" title={syncDir}>
            {syncDir || '还没选同步目录'}
          </span>
          <button className="btn" onClick={() => void pickSyncDir()}>
            {syncDir ? '换一个' : '选择…'}
          </button>
          {syncDir && (
            <button className="btn" onClick={() => update({ syncDir: '' })}>
              关掉同步
            </button>
          )}
        </div>

        {syncDir && (
          <>
            {sync && sync.pending > 0 && (
              <p className="group-desc">
                还有 <b>{sync.pending}</b> 本没算指纹，这几本暂时同步不了
                （跨设备认书只能靠文件内容，算一次就存下来）。点下面的「算指纹」补上。
              </p>
            )}
            {sync && sync.devices.length > 0 && (
              <>
                <div className="group-desc">参与同步的设备：</div>
                {sync.devices.map((d) => (
                  <div className="dir-row" key={d.id}>
                    <span className="dir-path">
                      <b>{d.name || d.id.slice(0, 8)}</b>
                      {d.isSelf ? '（这台）' : ''} · {d.books} 本 ·{' '}
                      {new Date(d.updatedAt).toLocaleString('zh-CN')}
                    </span>
                  </div>
                ))}
              </>
            )}
            {sync && sync.missing.length > 0 && (
              <>
                <div className="group-desc">
                  别人有、你这里没有的 <b>{sync.missing.length}</b> 本
                  —— 把文件也拷过来，它们的进度和批注就会自动接上：
                </div>
                <div className="missing-list">
                  {sync.missing.slice(0, 50).map((m) => (
                    <div className="missing-row" key={m.hash}>
                      <span className="missing-title" title={m.title}>
                        {m.title}
                      </span>
                      <span className="missing-path">
                        {m.format.toUpperCase()} · {humanSize(m.size)} · 在{' '}
                        {m.devices.join('、')}
                      </span>
                    </div>
                  ))}
                  {sync.missing.length > 50 && (
                    <div className="missing-row">
                      <span className="missing-path">…还有 {sync.missing.length - 50} 本</span>
                    </div>
                  )}
                </div>
              </>
            )}
            {sync && sync.problems.length > 0 && (
              <p className="ai-result" data-ok="false">
                {sync.problems.join('\n')}
              </p>
            )}

            <div className="group-foot">
              <button
                className="btn btn-primary"
                onClick={() => void runSync(syncDir)}
                disabled={syncing || printing}
              >
                {syncing ? '同步中…' : '立即同步'}
              </button>
              <button
                className="btn"
                onClick={() => void fingerprintBooks(syncDir)}
                disabled={printing}
              >
                {printing ? '正在算…' : '算指纹'}
              </button>
            </div>
            <p className="ai-hint">
              <b>每次开应用、以及读完一本书关掉阅读器时都会自动同步一次</b>
              —— 这里这个按钮是给「想马上拉一下」用的。
            </p>
          </>
        )}
        {syncErr && (
          <p className="ai-result" data-ok="false">
            {syncErr}
          </p>
        )}
      </div>






      {/* 划词的第二个去处：往外走。上一块（离线词典）是「不联网」的，
          这一块是「联网」的 —— 两者同源（都从划词开始），所以挨着放 */}


      {/* 同步放在 AI 前面：AI 得先去服务商那边领 Key 才能用，
          而同步只要有个网盘文件夹就能开，门槛低得多 */}

      {/* AI 放到最后：它得先去服务商那边领一个 Key 才能用，
          不像前面那些「打开就能调」，不该占好位置 */}
    </div>
  )
}
