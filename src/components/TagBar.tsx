import type { CSSProperties } from 'react'
import type { Tag } from '../api'

/**
 * 标签的颜色由**名字**稳定派生，不存库。
 *
 * 理由：颜色是纯观感，存下来就要多一列、多一套「改颜色」的界面；
 * 而按名字哈希出来的色相，同一个标签在书架、在列表、在书卡上永远一致，
 * 换台机器重开也一致 —— 界面上需要「区分得开」，不需要「用户能改」。
 */
export function tagHue(name: string): number {
  let h = 11
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360
  return h
}

interface Props {
  tags: Tag[]
  /** 当前筛选的标签名；null = 不筛 */
  active: string | null
  onPick: (name: string | null) => void
}

export default function TagBar({ tags, active, onPick }: Props) {
  // 一个标签都没有就整行不显示 —— 书架上方空挂一个「全部」按钮很奇怪，
  // 而用户此时也确实没有可筛的东西
  if (tags.length === 0) return null

  return (
    <div className="tagbar">
      <button className="tag-chip" data-on={active === null} onClick={() => onPick(null)}>
        全部
      </button>
      {tags.map((tag) => (
        <button
          key={tag.id}
          className="tag-chip"
          data-on={active === tag.name}
          style={{ '--tag-h': tagHue(tag.name) } as CSSProperties}
          // 再点一次取消筛选：筛选是「看一眼这个标签下有什么」，
          // 看完要能一键回到全部，而不是去找那个「全部」按钮
          onClick={() => onPick(active === tag.name ? null : tag.name)}
          title={`${tag.count} 本`}
        >
          {tag.name}
          <span className="tag-n">{tag.count}</span>
        </button>
      ))}
    </div>
  )
}
