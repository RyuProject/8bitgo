/**
 * 首页只在客户端匹配首页路由后下载；SSR 仍同步输出完整首页，避免搜索结果与首屏变空壳。
 * 这道守卫也确保首页的分包继续经过 Layout 的 Suspense 水合边界。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const routes = read('src/AppRoutes.tsx')
const serverPages = read('src/routes/Pages.tsx')
const clientPages = read('src/routes/Pages.client.tsx')
const layout = read('src/components/layout/Layout.tsx')
const entry = read('src/entry-client.tsx')

assert.match(routes, /HomePage,\s*GamesPage/, '首页路由仍应从 Pages 入口取得页面组件')
assert.match(routes, /element=\{onTvHost\(\) \? <TvPage \/> : <HomePage \/>\}/, '根路由没有继续使用 HomePage')
assert.doesNotMatch(routes, /^import \{ HomePage \} from '@\/pages\/HomePage'$/m, 'AppRoutes 静态导入首页会把首页区块带回入口包')
assert.match(serverPages, /export \{ HomePage \} from '@\/pages\/HomePage'/, 'SSR 必须同步导出首页组件')
assert.match(clientPages, /const loadHomePage = \(\) => import\('@\/pages\/HomePage'\)/, '客户端首页必须使用独立的动态加载器')
assert.match(clientPages, /export const HomePage = lazyNamed\(loadHomePage, 'HomePage'\)/, '客户端首页必须按路由懒加载')
assert.match(layout, /<Suspense[\s\S]*?<Outlet\s*\/>[\s\S]*?<\/Suspense>/, 'Layout 必须保留 SSR 首页的 Suspense 水合边界')
assert.match(entry, /@\/services\/authSession/, '首屏入口应只加载轻量登录态模块')
assert.doesNotMatch(entry, /@\/services\/auth['"]/, '首屏入口不应加载登录 / 注册操作')
assert.match(entry, /@\/services\/romRouteReport/, '线路报告应与首页及玩家共享的 ROM 线路评分模块一起初始化')

for (const file of [
  'src/components/layout/Layout.tsx',
  'src/components/layout/MobileBottomNav.tsx',
  'src/components/layout/Sidebar.tsx',
  'src/components/layout/Topbar.tsx',
  'src/components/home/HomeBanner.tsx',
]) {
  const source = read(file)
  assert.match(source, /@\/services\/authSession/, `${file} 的当前用户显示应使用轻量会话模块`)
  assert.doesNotMatch(source, /@\/services\/auth['"]/, `${file} 不应把账号操作带入首屏模块图`)
}

assert.match(read('src/emulator/EmulatorPlayer.tsx'), /import\(['"]@\/services\/auth['"]\)/, '模拟器写入最近游玩记录时应按需加载账号操作')

for (const file of [
  'src/components/game/GameCover.tsx',
  'src/components/game/CollectionCard.tsx',
  'src/components/layout/SearchBox.tsx',
  'src/components/home/HomeBanner.tsx',
  'src/components/home/sections.tsx',
]) {
  const source = read(file)
  assert.match(source, /@\/services\/gameMedia/, `${file} 的媒体显示应使用轻量媒体 URL 模块`)
  assert.doesNotMatch(source, /@\/services\/roms/, `${file} 不应把 ROM 线路与恢复服务带进页面包`)
}

console.log('✅ 首页客户端分包与同步 SSR 边界均在位')
