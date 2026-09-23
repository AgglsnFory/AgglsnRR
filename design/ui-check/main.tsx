/**
 * 排版抽屉的**真组件**实测页 —— 挂 src/components/TypeControls.tsx 本体，
 * 用同一个 PrefsProvider，让 CDP 去点真按钮、读真 DOM。
 *
 * 为什么值得单独做：自定义配色最关键的一条是「调背景时字色自动跟随，
 * 对比度与三条建议当场重算」。那是 React 的渲染行为 ——
 * design/probe 走 foliate + 原生 DOM，不经过组件，验不到；
 * 真机上验又得先装书、还得人盯着看。所以把组件单独挂起来。
 *
 * 跑法：npm run dev → http://localhost:1420/design/ui-check/
 */
import { createRoot } from 'react-dom/client'
import TypeControls from '../../src/components/TypeControls'
import { PrefsProvider } from '../../src/prefs'
import '../../src/styles.css'

createRoot(document.getElementById('root')!).render(
  <PrefsProvider>
    <div className="drawer">
      <div className="drawer-head">
        <span>排版</span>
      </div>
      <div className="drawer-body">
        <div className="group">
          <TypeControls />
        </div>
      </div>
    </div>
  </PrefsProvider>,
)
