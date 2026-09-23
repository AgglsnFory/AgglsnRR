(function () {
  const root = document.getElementById('root')
  const overlay =
    document.querySelector('vite-error-overlay') ||
    document.querySelector('[data-plugin-error]') ||
    document.querySelector('.vite-error-overlay')

  const txt = (document.body.innerText || '').replace(/\s+/g, ' ').trim()
  return {
    title: document.title,
    hasRoot: !!root,
    rootChildren: root ? root.children.length : -1,
    errorOverlay: overlay ? (overlay.textContent || '').replace(/\s+/g, ' ').slice(0, 300) : null,
    bodyText: txt.slice(0, 240),
    // 关键控件是否真的渲染出来了
    hasTitleBar: !!document.querySelector('.titlebar'),
    hasReadBtn: !!document.querySelector('.home-card, .hero, .empty-state, .home'),
    theme: document.documentElement.dataset.theme || null,
    bodyBg: getComputedStyle(document.body).backgroundColor,
  }
})()
