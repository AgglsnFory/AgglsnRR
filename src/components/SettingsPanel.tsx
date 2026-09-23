import TypeControls from './TypeControls'

interface Props {
  dirs: string[]
  busy: string | null
  onAddDir: () => void
  onRemoveDir: (path: string) => void
  onRescan: () => void
}

export default function SettingsPanel({ dirs, busy, onAddDir, onRemoveDir, onRescan }: Props) {
  return (
    <div className="settings">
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
        <div className="group-head">主题与排版</div>
        <p className="group-desc">
          这里的设置与阅读时的「排版」抽屉是同一份，改完立刻全局生效并持久化。
        </p>
        <TypeControls />
      </div>
    </div>
  )
}
