import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
const playerChunk = readFileSync(new URL('../src/emulator/PlayerChunk.tsx', import.meta.url), 'utf8')

assert.doesNotMatch(source, /import\s+\{\s*TouchPad\s*\}\s+from\s+['"]\.\/TouchPad['"]/, '触屏手柄不能静态进入播放器主模块')
assert.match(source, /const loadTouchPad = \(\) => import\('\.\/TouchPad'\)/, '触屏手柄应独立成按需 chunk')
assert.match(source, /lazy\(\(\) => importWithRetry\(loadTouchPad, touchPadChunk, import\.meta\.url\)[\s\S]{0,350}?tagLazyFailure\(error, touchPadChunk, 'TouchPad'\)[\s\S]{0,150}?then\(\(\{ TouchPad \}\) => \(\{ default: TouchPad \}\)\)\)/)
assert.match(source, /if \(!touchDevice \|\| !caps\.has\('touchpad'\)\) return[\s\S]*?loadTouchPad\(\)\.catch/, '只在触屏设备且运行时确实需要时提前预载')
assert.equal((source.match(/<LazyTouchPad\b/g) ?? []).length, 2, '浮层和行内布局都必须使用同一个懒加载组件')
assert.equal((source.match(/<Suspense fallback=\{null\}>[\s\S]*?<LazyTouchPad\b/g) ?? []).length, 2, '两种布局都必须有非阻塞的 Suspense 边界')
assert.match(playerChunk, /onPointerDown=\{preloadPlayer\}/, '只在玩家按下开始按钮时预载播放器')
assert.doesNotMatch(playerChunk, /onPointerEnter=\{preloadPlayer\}/, '只悬停开始按钮不能预载播放器')
assert.match(playerChunk, /onFocus=\{preloadPlayer\}/, '键盘聚焦开始按钮时也能提前预载')
assert.match(playerChunk, /function newStartupIntentId\(\)[\s\S]*?cryptoApi\?\.randomUUID[\s\S]*?cryptoApi\?\.getRandomValues/, '轻量壳使用强随机启动 id，不等播放器 chunk 下载')
assert.match(playerChunk, /onStart=\{\(\) => \{\s*const intent = \{ attemptId: newStartupIntentId\(\), startedAt: Date\.now\(\) \}\s*if \(props\.startupVisitId\) setStartupIntent\(intent\)\s*setDeferredAction\('start'\)/, '在详情页开始按钮点击时记录真实计时起点，并仅在启动遥测启用时传入 attempt')
assert.match(playerChunk, /initialStartupAttemptId=\{startupIntent\?\.attemptId \?\? props\.initialStartupAttemptId\}[\s\S]*?initialStartupStartedAt=\{startupIntent\?\.startedAt \?\? props\.initialStartupStartedAt\}[\s\S]*?initialStartupClickPending=\{Boolean\(startupIntent\) \|\| Boolean\(props\.initialStartupClickPending\)\}/, '真实点击 id 和时间必须传入播放器，并保留跨页继承的原始值')
assert.doesNotMatch(playerChunk, /preloadRuntimeAdapter|import\('\.\/runtimes'\)/, '轻量壳不能添加运行时动态导入依赖，守住页面懒加载预算')
assert.match(source, /\(!inherited \|\| initialStartupClickPending\)[\s\S]*?event: 'start_click'[\s\S]*?elapsedMs: 0/, '播放器挂载后补记点击事件时仍以轻量壳点击为计时 0 点')
assert.match(playerChunk, /'relative flex w-full flex-col overflow-hidden bg-black',[\s\S]*?DETAIL_PAGE_STAGE_ASPECT[\s\S]*?stageHeightCap\(false\)/, '详情页占位的桌面比例与高度上限必须落在播放器外框')
assert.match(playerChunk, /'relative w-full flex-none overflow-hidden bg-black sm:flex-1 sm:aspect-auto',[\s\S]*?mobileScreenAspect\(platformId\)/, '移动端占位画面必须沿用真实播放器的平台比例')
assert.match(playerChunk, /h-\[57px\].*sm:h-\[49px\]/, '占位必须按触屏 / 桌面工具栏的真实高度预留版位，避免挂载时推移详情内容')
assert.match(source, /pagePresentation && 'h-48 sm:h-auto sm:min-h-48'/, '手机启动控件固定外框高度，避免内容增加时因 auto margin 重新居中造成 CLS')
assert.match(source, /pagePresentation && !playMode && !overlayBar && 'max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:scrollbar-none'/, '详情页手机流内工具栏必须保持一行并可横向滚动，与 57px 占位高度一致；浮在画面上时保留下拉菜单空间')

assert.doesNotMatch(playerChunk, /if \(props\.romUnavailable \|\| props\.romUnreachable\) return false/, '在线 ROM 不可用时仍应保留轻量壳，避免首屏提前下载播放器')
assert.match(playerChunk, /props\.romUrl \? onStart : onOpenPlayer/, '没有在线 ROM 时，主按钮应在用户主动点击后再打开完整播放器')
assert.match(playerChunk, /const romUnavailable = !props\.romUrl && !props\.romChecking && \(props\.romUnavailable \|\| props\.romUnreachable\)/, '轻量壳仍要区分在线 ROM 不可用状态')

console.log('✅ 触屏手柄已从播放器主模块拆出，并只为确实需要的触屏会话预载')
