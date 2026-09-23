import { useEffect, useState } from 'react'
import type { ConverterStatus } from '../api'
import { api } from '../api'
import TypeControls from './TypeControls'

interface Props {
  dirs: string[]
  busy: string | null
  onAddDir: () => void
  onRemoveDir: (path: string) => void
  onRescan: () => void
  onNotify: (message: string) => void
}

export default function SettingsPanel({
  dirs,
  busy,
  onAddDir,
  onRemoveDir,
  onRescan,
  onNotify,
}: Props) {
  /**
   * Calibre 探测结果。放在设置页而不是打开书时才说 —— 用户装了一堆 DOC，
   * 应该在「准备读」之前就知道自己还差一个组件，而不是点开某本书才撞上。
   */
  const [converter, setConverter] = useState<ConverterStatus | null>(null)
  const [clearing, setClearing] = useState(false)

  useEffect(() => {
    api
      .converterStatus()
      .then(setConverter)
      .catch(() => {})
  }, [])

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
    </div>
  )
}
