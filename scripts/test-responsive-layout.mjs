import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const css = read('src/index.css')
const layout = read('src/components/layout/Layout.tsx')

assert.match(layout, /<main className="site-main flex-1">/, '主要内容区必须定义尺寸容器，断点才能避开侧栏误判')
assert.match(css, /\.site-main\s*\{[^}]*container-name:\s*page-content;[^}]*container-type:\s*inline-size;/s)
assert.match(css, /\.site-main\s*\{[^}]*min-width:\s*0;/s, 'flex 内容区必须允许收缩，防止长内容撑出横向滚动')

// 横滑轨道、骨架和箭头共用内容间距，断点变化时不能把整页撑宽。
const container = css.match(/@utility container-x\s*\{([^}]+)\}/s)?.[1] ?? ''
const bleed = css.match(/@utility container-bleed\s*\{([^}]+)\}/s)?.[1] ?? ''
assert.match(container, /--container-x-gutter:\s*[^;]+;/)
assert.match(container, /padding-inline:\s*var\(--container-x-gutter\);/)
assert.match(bleed, /margin-inline:\s*calc\(var\(--container-x-gutter,\s*1rem\)\s*\*\s*-1\);/)
assert.match(bleed, /padding-inline:\s*var\(--container-x-gutter,\s*1rem\);/)
assert.match(bleed, /scroll-padding-inline-start:\s*var\(--container-x-gutter,\s*1rem\);/)
const track = read('src/components/ui/HScroll.tsx')
const home = read('src/pages/HomePage.tsx')
assert.match(track, /\? 'container-bleed'/, '横滑轨道必须使用内容容器的间距')
assert.match(track, /overscroll-x-contain/, '轨道滑到尽头时不能带动页面横向滚动')
assert.match(track, /-right-\[var\(--container-x-gutter,1rem\)\]/, '右侧箭头不能越过内容容器的留白')
assert.match(home, /container-bleed flex gap-4 overflow-hidden/, '首页骨架必须与真实轨道共用间距')
assert.match(css, /\.home-page\s*\{[^}]*overflow-x:\s*clip;/s, '首页不能横向溢出')
assert.match(css, /html:has\(\.home-page\)\s*\{[^}]*overscroll-behavior-x:\s*none;/s, '首页边缘不能横向回弹')

for (const breakpoint of ['36rem', '56rem', '72rem', '90rem']) {
  assert.match(css, new RegExp(`@container page-content \\(min-width: ${breakpoint}\\)`), `缺少 ${breakpoint} 容器断点`)
}

const skeleton = read('src/components/ui/PageSkeleton.tsx')
assert.match(skeleton, /className = 'adaptive-game-grid'/, '通用游戏骨架默认使用自适应网格')
assert.match(skeleton, /className="mt-8 adaptive-game-grid"/, '路由级占位必须与游戏列表共用列数')

const pairedGrids = [
  ['src/pages/GamesPage.tsx', 'adaptive-game-grid', 2],
  ['src/pages/CollectionPage.tsx', 'adaptive-game-grid', 2],
  ['src/pages/RoomsPage.tsx', 'adaptive-game-grid', 2],
  ['src/pages/CollectionsPage.tsx', 'adaptive-entity-grid', 2],
  ['src/pages/AppsPage.tsx', 'adaptive-app-grid', 2],
  ['src/pages/BlogPage.tsx', 'adaptive-blog-grid', 2],
  ['src/components/profile/MyCollections.tsx', 'adaptive-entity-grid', 2],
]

for (const [path, className, expectedUses] of pairedGrids) {
  const source = read(path)
  const count = source.split(className).length - 1
  assert.ok(count >= expectedUses, `${path} 的骨架和真实内容没有共用 ${className} 网格`)
}

assert.match(read('src/pages/RoomsPage.tsx'), /<ul className="adaptive-room-grid">/, '房间卡片需要按内容宽度自适应')
assert.match(css, /\.adaptive-room-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/s)

// 首页允许铺满超宽屏，其他页面仍使用共享容器的阅读宽度。
assert.match(css, /@utility container-x\s*\{[^}]*max-w-\[1600px\]/s)
assert.match(css, /\.home-page \.container-x\s*\{[^}]*max-width:\s*none;[^}]*padding-inline:\s*var\(--home-gutter\)/s)
// 搜索框外框与首页内容必须从同一条左边线开始，宽屏也不能扩大首页留白。
assert.match(css, /\.home-page \.container-x\s*\{[^}]*--home-gutter:\s*1rem;/s)
assert.match(read('src/components/layout/Topbar.tsx'), /className="flex h-16 items-center gap-3 px-4"/)
assert.match(read('src/pages/HomePage.tsx'), /className="home-page pb-8"/)
for (const breakpoint of ['112rem', '128rem', '144rem', '160rem']) {
  assert.match(css, new RegExp(`@container page-content \\(min-width: ${breakpoint}\\)`), `首页缺少 ${breakpoint} 宽屏布局`)
}
assert.match(css, /\.home-page \.adaptive-ranked-grid\s*\{[^}]*repeat\(10, minmax\(0, 1fr\)\)/s)
assert.match(css, /\.home-page \.home-live-track > \.scrollbar-none > \*\s*\{[^}]*flex:\s*1 0/s)
assert.match(css, /\.home-page \.home-game-track > \.scrollbar-none > \*/s)
assert.match(css, /\.home-page \.home-card-skeleton-track\[data-home-card-kind="game"\]/)

console.log('✅ 内容区、卡片网格与加载骨架使用统一的自适应布局规则')
