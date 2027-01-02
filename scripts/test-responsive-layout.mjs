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

// 顶栏、正文和页脚使用同一份外框尺寸，首页只调整最大宽度。
assert.match(css, /\.site-shell\s*\{[^}]*--layout-gutter:\s*1rem;[^}]*--layout-content-max:\s*1600px;/s)
assert.match(css, /\.site-shell--wide\s*\{[^}]*--layout-content-max:\s*none;/s)
assert.match(css, /@utility layout-frame\s*\{[^}]*max-width:\s*var\(--layout-content-max,\s*1600px\);[^}]*padding-inline:\s*var\(--layout-gutter,\s*1rem\)/s)
assert.match(container, /@apply layout-frame;/)
assert.match(container, /--container-x-gutter:\s*var\(--layout-gutter,\s*1rem\);/)
assert.match(layout, /routePath === '\/' && 'site-shell--wide'/)
assert.match(read('src/components/layout/Topbar.tsx'), /className="layout-frame flex h-16 items-center gap-3"/)
assert.match(read('src/components/layout/Topbar.tsx'), /className="layout-frame border-t border-line py-3"/)
assert.match(read('src/components/layout/Footer.tsx'), /className="layout-frame flex flex-col/)
assert.doesNotMatch(css, /--home-gutter/, '首页不应再定义独立的横向留白')
assert.equal((css.match(/--layout-gutter\s*:/g) ?? []).length, 1, '外框留白只能在应用壳中定义')
assert.equal((css.match(/--layout-content-max\s*:/g) ?? []).length, 2, '内容宽度只允许默认和首页两种配置')
assert.doesNotMatch(css, /\.home-page\s+\.container-x\s*\{[^}]*(?:padding-inline|margin-inline|max-width)\s*:/s,
  '首页外框必须继承共享尺寸')

assert.match(read('src/pages/HomePage.tsx'), /className="home-page pb-8"/)
for (const breakpoint of ['112rem', '128rem', '144rem', '160rem']) {
  assert.match(css, new RegExp(`@container page-content \\(min-width: ${breakpoint}\\)`), `首页缺少 ${breakpoint} 宽屏布局`)
}
assert.match(css, /\.home-page \.adaptive-ranked-grid\s*\{[^}]*repeat\(10, minmax\(0, 1fr\)\)/s)
assert.match(css, /\.home-page \.home-live-track > \.scrollbar-none > \*\s*\{[^}]*flex:\s*1 0/s)
assert.match(css, /\.home-page \.home-game-track > \.scrollbar-none > \*/s)
assert.match(css, /\.home-page \.home-card-skeleton-track\[data-home-card-kind="game"\]/)

console.log('✅ 内容区、卡片网格与加载骨架使用统一的自适应布局规则')

// ---------- 手机游玩布局（2027-01-02）----------
const player = read('src/emulator/EmulatorPlayer.tsx')
const jsnes = read('src/emulator/adapters/jsnes.ts')
const ejs = read('src/emulator/adapters/emulatorjs.ts')
const pad = read('src/emulator/TouchPad.tsx')
// 竖屏开局再转横屏：window resize 早于 React 换版面，只听它画布会停在 116×109
assert.match(jsnes, /new ResizeObserver\(onResize\)/, 'jsnes 画布必须跟着容器尺寸重算')
assert.match(jsnes, /hostResize\?\.observe\(host\)/)
assert.match(jsnes, /hostResize\?\.disconnect\(\)/, '销毁时要摘掉 ResizeObserver')
// 横屏常驻工具栏会把 GBA / SNES 的 L、R 顶出屏幕
assert.match(player, /const landscapeBar = touchDevice && shortViewport && !narrow && \(playMode \|\| fullscreen\)/, '手机横屏游玩时工具栏必须收起、只在触屏矮屏生效')
assert.match(player, /landscapeBar && status === 'running' && \([\s\S]{0,400}aria-expanded=\{landscapeBarOpen\}[\s\S]{0,200}size-11/, '收起后必须留一颗 44px 的入口')
assert.match(player, /const compactRomLang = narrow && \(playMode \|\| fullscreen\)/, '竖屏游玩时语言下拉要收成图标，否则工具栏折成两行')
assert.match(ejs, /\.ejs_virtualGamepad_open \{ display: none !important; \}/, '引擎菜单栏已隐藏，打开它的「☰」不能留成死按钮')
assert.match(ejs, /\.ejs_virtualGamepad_bottom > \.ejs_virtualGamepad_button::after/, '投币 / 开始需要补足触控高度')
for (const id of ['select', 'start', 'arc_coin', 'arc_start']) {
  assert.match(ejs, new RegExp(`\\.ejs_virtualGamepad_bottom > \\.b_${id}\\b`), `横屏时 ${id} 仍压在画面中间`)
}
assert.doesNotMatch(pad, /bottom-\[8%\] left-1\/2/, '浮层 SELECT / START 不能再压在画面底部中间')
for (const lang of ['zh-Hans', 'zh-Hant', 'en', 'ja', 'de', 'fr', 'es', 'it']) {
  assert.match(read(`src/locales/${lang}.ts`), /padHintKeysArcade: '/, `${lang} 缺少街机按键提示`)
}
