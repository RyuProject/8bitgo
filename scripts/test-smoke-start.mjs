/**
 * 开局冒烟脚本的纯函数与 redeploy 接线（2026-11-15 #4）。跑：npm run test:smoke-start
 * 真正开一局要 Chrome 和网络，不放进常规测试；手动：node scripts/smoke-start.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  adultGateReason,
  CHROME_CANDIDATES,
  createStartupEventGate,
  devToolsUrlOf,
  findChrome,
  MAME_CHD_TIMEOUT_MS,
  MOBILE_GAMEPAD_SUMMARY_EXPRESSION,
  MOBILE_PRIVATE_START_EXPRESSION,
  POST_START_STATE_EXPRESSION,
  START_ACTION_TIMEOUT_MS,
  mobileUserAgentOf,
  PRIVATE_START_EXPRESSION,
  PRIVATE_START_TIMEOUT_MS,
  TOUCH_EVENT_TRACE_SETUP_EXPRESSION,
  smokeProfileOf,
  smokeNetworkPathOf,
  summarizeSmokeNetworkRequests,
  startupDetailOf,
  startupEventOf,
  startupEventsOf,
  timeoutForGame,
  verdictOf,
  waitWithin,
  WEAK_NETWORK_PROFILE,
} from './smoke-start.mjs'

assert.equal(verdictOf('first_frame'), 'pass')
assert.equal(verdictOf('failed'), 'fail')
assert.equal(verdictOf('timeout'), 'fail')
assert.equal(verdictOf('slow_start'), '', '慢启动不是结论，继续等')
assert.equal(verdictOf('game_playable'), '')
assert.equal(startupEventOf(JSON.stringify({ event: 'first_frame', elapsedMs: 3 })), 'first_frame')
assert.deepEqual(
  startupEventsOf(JSON.stringify({ events: [{ event: 'runtime_ready' }, { event: 'first_frame' }] })),
  ['runtime_ready', 'first_frame'],
  '冒烟必须能从合并上报中识别 NDS 首帧',
)
assert.equal(startupEventOf(JSON.stringify({ events: [{ event: 'runtime_ready' }, { event: 'first_frame' }] })), 'runtime_ready')
assert.deepEqual(startupEventsOf('not json'), [])
assert.equal(startupEventOf('not json'), '')
assert.equal(startupEventOf(undefined), '')
assert.equal(startupDetailOf(JSON.stringify({ detail: '仍在下载 ROM：6.2MB/8.6MB，平均 2.9Mbps' })), '仍在下载 ROM：6.2MB/8.6MB，平均 2.9Mbps')
assert.equal(
  startupDetailOf(JSON.stringify({ detail: 'ROM https://assets.example/game.zip token=secret 192.168.1.2' })),
  'ROM [URL] token=[已隐藏] [IP]',
  '冒烟日志要复用服务端脱敏规则，不能把 URL、凭据或 IP 写出来',
)
assert.equal(startupDetailOf(JSON.stringify({ detail: 'x'.repeat(200) })).length, 160, '详情沿用服务端 160 字符上限')
assert.equal(startupDetailOf('not json'), '')

// 未登录冒烟被年龄门拦下时，播放器根本没有挂载；不能写成“没有首帧”。
assert.equal(adultGateReason({ adult: true, allowed: false, reason: 'login' }), '年龄门：login')
assert.equal(adultGateReason({ adult: true, allowed: true }), '')
assert.equal(adultGateReason({ adult: false, allowed: false }), '')
assert.equal(timeoutForGame({ arcadeMameDisks: [{ storedBytes: 40 * 1024 * 1024 }] }, 150_000), MAME_CHD_TIMEOUT_MS)
assert.equal(timeoutForGame({ arcadeMameDisks: [{ storedBytes: 1 }] }, 150_000), 150_000)
assert.equal(await waitWithin(Promise.resolve('ok'), 1, '不应超时'), 'ok')
await assert.rejects(waitWithin(new Promise(() => {}), 1, '测试超时'), /测试超时/)
assert.equal(START_ACTION_TIMEOUT_MS, 8_000)
{
  const gate = createStartupEventGate()
  const pending = gate.waitFor('first_interaction', 100)
  gate.observe('first_interaction')
  assert.equal(await pending, 'first_interaction', '移动输入事件应唤醒正在等待的验收')
  assert.equal(await gate.waitFor('first_interaction', 1), 'first_interaction', '先到达的输入事件也应被记住')
  await assert.rejects(gate.waitFor('first_interaction_missing', 1), /first_interaction_missing/, '没有真实输入回报时必须失败')
}
assert.deepEqual(smokeProfileOf(), { mobile: false, weakNetwork: false, traceNetwork: false, cpuThrottleRate: 1 })
assert.deepEqual(smokeProfileOf(['--mobile', '--weak-network', '--slow-cpu']), { mobile: true, weakNetwork: true, traceNetwork: true, cpuThrottleRate: 4 })
assert.deepEqual(smokeProfileOf([], { SMOKE_MOBILE: '1', SMOKE_WEAK_NETWORK: '1', SMOKE_CPU_THROTTLE_RATE: '2.5' }), {
  mobile: true, weakNetwork: true, traceNetwork: true, cpuThrottleRate: 2.5,
})
assert.equal(smokeProfileOf(['--trace-network']).traceNetwork, true)
assert.equal(smokeProfileOf([], { SMOKE_CPU_THROTTLE_RATE: '99' }).cpuThrottleRate, 20, 'CPU 节流率必须有上限')
assert.equal(smokeProfileOf([], { SMOKE_CPU_THROTTLE_RATE: 'invalid' }).cpuThrottleRate, 1, '无效节流率回到默认')
assert.deepEqual(WEAK_NETWORK_PROFILE, { latency: 500, downloadThroughput: 64_000, uploadThroughput: 16_000 })
assert.equal(
  smokeNetworkPathOf('https://assets.8bitgo.com/roms/arcade/game.zip?token=secret&sig=private'),
  'assets.8bitgo.com/roms/arcade/game.zip',
  '网络诊断只允许记录 host/path，不能输出 ROM 签名参数',
)
assert.equal(smokeNetworkPathOf('not a URL'), '')
assert.deepEqual(summarizeSmokeNetworkRequests([
  { path: 'assets.8bitgo.com/roms/arcade/game.8bg', startTime: 1, endTime: 4.4, status: 200, bytes: 2 * 1048576, fromDiskCache: true },
  { path: '8bitgo.com/api/games/demo', startTime: 2, endTime: 4, status: 200, bytes: 200 },
  { path: 'assets.8bitgo.com/roms/arcade/failed.zip', startTime: 3, endTime: 3.1, status: 0, bytes: 0, failure: 'net::ERR_FAILED' },
  { path: 'assets.8bitgo.com/tiny.json', startTime: 5, endTime: 5.1, status: 200, bytes: 100 },
]), [
  { path: 'assets.8bitgo.com/roms/arcade/game.8bg', status: 200, bytes: 2 * 1048576, seconds: 3.4000000000000004, cached: true, failed: '' },
  { path: '8bitgo.com/api/games/demo', status: 200, bytes: 200, seconds: 2, cached: false, failed: '' },
  { path: 'assets.8bitgo.com/roms/arcade/failed.zip', status: 0, bytes: 0, seconds: 0.10000000000000009, cached: false, failed: 'net::ERR_FAILED' },
], '只汇总大请求、慢请求和失败请求')
assert.equal(
  mobileUserAgentOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36'),
  'Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UP1A.231005.007) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36',
  '移动验收必须同时模拟真实移动 UA，并保留当前 Chrome 主版本',
)
assert.equal(mobileUserAgentOf(''), '')

assert.equal(findChrome({ CHROME_PATH: '/x/chrome' }, (p) => p === '/x/chrome'), '/x/chrome', 'CHROME_PATH 优先')
assert.equal(findChrome({}, (p) => p === CHROME_CANDIDATES.at(-1)), CHROME_CANDIDATES.at(-1))
assert.equal(findChrome({ CHROME_PATH: '/missing' }, () => false), '', '都找不到返回空串（脚本据此退出码 2）')

const src = readFileSync(new URL('./smoke-start.mjs', import.meta.url), 'utf8')
assert.match(src, /urlPattern: '\*\/api\/games\/\*\/startup\*'/, '启动漏斗请求必须拦下，冒烟不能进生产统计')
assert.match(src, /urlPattern: '\*\/api\/games\/\*\/play\*'/, '游玩次数也不能被冒烟刷高')
assert.match(src, /Fetch\.fulfillRequest/)
assert.doesNotMatch(src, /\/games\/\$\{encodeURIComponent\(slug\)\}\?autoplay=1/, '不能用 autoplay 跳过开局前的不公开设置')
assert.equal(PRIVATE_START_TIMEOUT_MS, 90_000)
assert.ok(
  PRIVATE_START_EXPRESSION.indexOf('liveButton.click()') < PRIVATE_START_EXPRESSION.indexOf('ready-for-mouse'),
  '必须先关闭默认公开直播，再找开始按钮的真实输入位置',
)
assert.match(PRIVATE_START_EXPRESSION, /aria-pressed/)
assert.match(PRIVATE_START_EXPRESSION, /unsafe-toggle/)
assert.match(MOBILE_PRIVATE_START_EXPRESSION, /liveButton\.click\(\)[\s\S]*?ready-for-touch/)
assert.doesNotMatch(MOBILE_PRIVATE_START_EXPRESSION, /startButton\.click\(\)/, '手机开局要送真实触摸事件')
assert.match(PRIVATE_START_EXPRESSION, /ready-for-mouse/)
assert.doesNotMatch(PRIVATE_START_EXPRESSION, /startButton\.click\(\)/, '桌面开局要送真实鼠标事件')
const runPrivateStart = new Function('window', 'document', `return ${PRIVATE_START_EXPRESSION}`)
const runMobilePrivateStart = new Function('window', 'document', `return ${MOBILE_PRIVATE_START_EXPRESSION}`)
{
  const actions = []
  const pickRom = {
    innerText: '选择 ROM 开始游戏', disabled: false,
    hasAttribute: () => false, getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 40 }),
  }
  const start = {
    innerText: '▶\n开始游戏', disabled: false, title: '',
    hasAttribute: () => false, getAttribute: () => null,
    click: () => actions.push('start'),
    closest: () => start,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 40 }),
  }
  const live = {
    innerText: '开局自动直播', disabled: false,
    title: '开始游戏后会自动公开直播', ariaLabel: '开局自动直播', pressed: 'true',
    hasAttribute: (name) => name === 'aria-pressed',
    getAttribute(name) { return name === 'aria-pressed' ? this.pressed : null },
    click() { actions.push('private'); this.pressed = 'false' },
  }
  const window = {}
  const document = { querySelectorAll: () => [pickRom, start, live], elementFromPoint: () => start }
  assert.deepEqual(runPrivateStart(window, document), { state: 'waiting-private' })
  assert.deepEqual(actions, ['private'], '启用直播时首轮只能切到不公开，不能开局')
  assert.deepEqual(runPrivateStart(window, document), { state: 'ready-for-mouse', point: { x: 60, y: 40 } })
  assert.deepEqual(actions, ['private'], '确认不公开后才向真实鼠标输入交出开始按钮坐标')
  const mobile = runMobilePrivateStart(window, document)
  assert.equal(mobile.state, 'ready-for-touch')
  assert.equal(mobile.startText, '▶\n开始游戏', '不能把“选择 ROM 开始游戏”当成启动按钮')
  assert.deepEqual(mobile.point, { x: 60, y: 40 })
  assert.equal(mobile.hitStartButton, true)
}
{
  let started = false
  const start = { innerText: 'Start game', disabled: false, hasAttribute: () => false, click: () => { started = true } }
  const unknown = { innerText: 'Layout', title: '', disabled: false, pressed: 'true', hasAttribute: () => true, getAttribute: () => 'true', click() {} }
  assert.deepEqual(runPrivateStart({}, { querySelectorAll: () => [start, unknown] }), { state: 'unsafe-toggle' })
  assert.equal(started, false, '识别不了启用开关时必须停止，不能冒险开局')
}
assert.match(src, /startSmokeGamePrivately\(cdp, sessionId, PRIVATE_START_TIMEOUT_MS, SMOKE_PROFILE\.mobile\)/, '移动验收必须用触摸事件点开始')
assert.match(src, /Input\.dispatchTouchEvent/, '手机开始、投币和开始键必须走触摸输入')
assert.match(src, /await sleep\(100\)[\s\S]*?type: 'touchEnd'/, '触摸按下与抬起之间要留出真实点击时长')
assert.match(src, /Input\.dispatchMouseEvent/, '桌面开局必须走真实鼠标输入')
assert.match(src, /startupGate\.waitFor\('start_click', START_ACTION_TIMEOUT_MS\)/, '点击后必须确认播放器收到开始事件')
assert.match(src, /gameNotFound: gameResult\?\.status === 404/)
assert.match(src, /if \(preflight\.gameNotFound\)/, '游戏 API 确认 404 时立即跳过，不空等启动超时')
assert.match(src, /Target\.createTarget/, '每款仍通过独立 DevTools 标签页隔离运行')
assert.match(src, /测试标签页不可用/, '标签页创建失败必须按测试基础设施归因')
assert.match(src, /TARGET_CLOSE_TIMEOUT_MS/, '关闭标签页不能无限阻塞，避免吞掉已经得出的首帧结论')
assert.match(src, /PAGE_NAVIGATION_COMMAND_TIMEOUT_MS/, '公网详情页 SSR 回包可慢于普通 CDP 命令，导航要保留独立预算')
assert.match(src, /infrastructureFailed \? 2 : 0/, '测试基础设施失败走退出码 2，不能触发生产回滚')
assert.match(src, /const target = await sendWithin[\s\S]*?targetId = target\.targetId[\s\S]*?const attached = await sendWithin[\s\S]*?sessionId = attached\.sessionId/, '创建和附加标签页要用明确赋值，避免连续括号解构触发 ASI 函数调用')

/*
  收尾不能改写冒烟结论（2026-11-18 生产两次部署：两款游戏都到了首帧，删 Chrome profile 报 ENOTEMPTY，
  退出码变成 2，redeploy 记成「冒烟没有运行」、发飞书告警、/tmp 留下 30MB）。
*/
const launch = src.slice(src.indexOf('async function launchChrome'), src.indexOf('async function smokeOne'))
assert.match(launch, /DISABLE_WEBGL \? \['--disable-webgl'\]/, '可显式关闭 WebGL，回归 Canvas 2D 退路')
assert.match(src, /const DISABLE_WEBGL = process\.env\.SMOKE_DISABLE_WEBGL === '1'/, '禁 WebGL 只由专用验收环境变量触发')
assert.match(src, /Emulation\.setDeviceMetricsOverride/, '移动档必须真正切到手机设备指标')
assert.match(src, /Emulation\.setTouchEmulationEnabled/, '移动档必须启用触屏输入')
assert.match(src, /Network\.setUserAgentOverride/, '移动档必须模拟手机 UA，不能把窄屏桌面当成手机')
assert.match(MOBILE_GAMEPAD_SUMMARY_EXPRESSION, /ejs_virtualGamepad_parent/)
assert.match(MOBILE_GAMEPAD_SUMMARY_EXPRESSION, /ejs-vgamepad-active/)
assert.match(MOBILE_GAMEPAD_SUMMARY_EXPRESSION, /coinPoint: pointOf\('\.b_arc_coin'\)/)
assert.match(MOBILE_PRIVATE_START_EXPRESSION, /hitStartButton: hitTarget\?\.closest\('button'\) === startButton/)
assert.match(MOBILE_PRIVATE_START_EXPRESSION, /startText: startButton\.innerText/)
assert.match(TOUCH_EVENT_TRACE_SETUP_EXPRESSION, /isTrusted: event\.isTrusted/)
assert.match(TOUCH_EVENT_TRACE_SETUP_EXPRESSION, /document\.addEventListener\(type, event/)
assert.match(POST_START_STATE_EXPRESSION, /startButtons:/)
assert.match(src, /mobileControls\.coinPoint[\s\S]*?mobileControls\.startPoint/, '手机档要实际触发投币与开始按钮')
assert.match(src, /mobileControls\.visibleButtonCount < 2/, '移动档要确认至少有投币和开始等可见触控键')
assert.match(src, /Network\.emulateNetworkConditions/, '弱网档必须节流游戏页面的网络')
assert.match(src, /Network\.loadingFinished/, '弱网诊断必须统计真实资源传输时长与字节数')
assert.match(src, /smokeNetworkPathOf\(request\?\.url\)/, '网络诊断不能保留签名 URL 查询串')
assert.match(src, /HTTP \$\{request\.status\}/, '网络诊断必须保留 HTTP 状态码和下载失败原因')
assert.match(src, /Emulation\.setCPUThrottlingRate/, '慢 CPU 档必须节流游戏主线程')
assert.match(launch, /\{ stdio: 'ignore', detached: true \}/, 'Chrome 必须 detached 自成进程组，整组才能一起停')
assert.match(launch, /process\.kill\(-proc\.pid, signal\)/, '关 Chrome 时按进程组发信号，渲染 / GPU 子进程一起停')
const remove = launch.slice(launch.indexOf('const removeProfile'), launch.indexOf('const portFile'))
assert.match(remove, /try \{\s*rmSync\(profile, \{[^}]*maxRetries: \d+[^}]*\}\)\s*\} catch/, '删 profile 要带重试，并且吞掉错误')
const close = launch.slice(launch.indexOf('async close()'))
assert.doesNotMatch(close, /^\s*rmSync\(/m, '关 Chrome 时不能直接 rmSync：抛错会冒到 main().catch 变成退出码 2')
assert.match(close, /killGroup\('SIGKILL'\)[\s\S]*removeProfile\(\)/, '整组 SIGKILL 之后再删目录')
// 2026-11-21 生产巡检：DevToolsActivePort 已建出、还没写内容就被读走 → ws://127.0.0.1:undefined → Invalid URL
assert.equal(devToolsUrlOf(''), '', '空文件 = 还没写完')
assert.equal(devToolsUrlOf('9222'), '', '只有端口、缺路径 = 还没写完')
assert.equal(devToolsUrlOf('9222\n/devtools/bro'), '', '路径没写完')
assert.equal(devToolsUrlOf('0\n/devtools/browser/abc'), '', '端口 0 不算')
assert.equal(devToolsUrlOf('40123\n/devtools/browser/0f6e-1\n'), 'ws://127.0.0.1:40123/devtools/browser/0f6e-1')
assert.doesNotMatch(src, /readFileSync\(portFile[^)]*\)\.trim\(\)\.split/, '不能文件一出现就直接拆端口')

const watch = readFileSync(new URL('../deploy/smoke-watch/8bitgo-smoke-watch.sh', import.meta.url), 'utf8')
assert.match(watch, /-name '8bitgo-smoke-\*' -mmin \+\d+ -exec rm -rf/, '定时巡检兜底清掉以前没删掉的 profile')

const redeploy = readFileSync(new URL('../deploy/redeploy.sh', import.meta.url), 'utf8')
// 2026-11-17 全站 EmulatorJS 事故后改成默认打开、失败重试一次、仍失败回滚（健康检查 200 拦不住「游戏全打不开」）。
// 细节断言在 test-redeploy.mjs；这里只钉住与本脚本退出码的约定：2 = 环境不满足，只告警不回滚。
assert.match(redeploy, /SMOKE_TEST:-1/, '默认打开')
const smokeAt = redeploy.indexOf('scripts/smoke-start.mjs')
assert.ok(smokeAt > redeploy.indexOf('if health_ok && ps2_headers_ok'), '健康检查通过之后才冒烟')
const smokeBlock = redeploy.slice(smokeAt, redeploy.indexOf('log "✅ 部署完成', smokeAt))
assert.match(smokeBlock, /2\)\n\s*log "⚠️⚠️ 开局冒烟没有运行[^\n]*\n\s*notify [^\n]*\n\s*;;/, '退出码 2（没有 Chrome / 脚本自身出错）只告警，不能回滚')
assert.match(smokeBlock, /\*\)\n\s*if \[ "\$\{SMOKE_ROLLBACK:-1\}" = "1" \]; then[\s\S]*?rollback/, '只有真的跑了且失败（退出码 1）才回滚')
assert.doesNotMatch(smokeBlock, /\bdie /, '冒烟失败走回滚，不是 die（die 不回滚，会把坏版本留在线上）')
console.log('✔ 开局冒烟：判据、找 Chrome、拦截统计、redeploy 默认运行且失败回滚、没有 Chrome 只告警')
