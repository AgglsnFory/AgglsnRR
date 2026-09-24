import { Component } from 'react'
import type { ErrorInfo, ReactNode } from 'react'

/**
 * 兜住「页面整个空白」。
 *
 * 2026-09-24 的教训：搜索里有个异常没人接（从 async generator 冒出来的），React 19
 * 直接把整棵树卸掉 —— 桌面窗口里就是一片空白，连「返回书库」都点不到，只能重开。
 * 根因已经修了（见 readers/foliateSearch.ts），但**任何**渲染期错误都会是这个后果，
 * 所以最外层留一张网：出错时至少把话说明白，并给一条能回去的路。
 *
 * 只能用 class 写 —— React 到今天也没有函数组件版的 `componentDidCatch`。
 */
interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 开发时控制台里留一份完整堆栈。这条不是给用户看的，是给下一个来查的人看的。
    console.error('界面崩了：', error, info.componentStack)
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className="crash">
        <div className="crash-card">
          <div className="crash-title">界面崩了</div>
          <p className="crash-body">
            藏书、进度、笔记都在库里，没丢 —— 崩的只是这一层界面。
          </p>
          {/* 错误原文照贴。含糊其辞的「出错了」没法拿去搜、也没法截图给谁看 */}
          <pre className="crash-detail">{error.message || String(error)}</pre>
          <div className="crash-actions">
            <button className="btn" onClick={() => this.setState({ error: null })}>
              重试
            </button>
            <button className="btn" onClick={() => window.location.reload()}>
              重新加载
            </button>
          </div>
        </div>
      </div>
    )
  }
}
