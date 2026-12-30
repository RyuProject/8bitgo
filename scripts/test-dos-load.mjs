/**
 * DOS「读档」按钮的回归测试。跑：npm run test:dos-load
 *
 * ## 这一份在守什么
 *
 * DOS 没有「把一份快照灌回正在跑的机器」这种操作。js-dos 存的是**盘上被改过的文件**，
 * 而它只在**开机时**调一次 fsChanges.pull —— 所以读档只能是
 * 「重开这一局，让引擎开机时把存档装回盘上」。这条物理约束决定了整个实现的形状，
 * 下面查的每一条都是它的直接推论：
 *
 *   1. 重开必须是**原地**的（换一个 session 号重挂引擎），不是 window.location.reload()。
 *      整页刷新也能读上档，但 React、引擎壳、系统镜像、ROM 全部重走一遍 ——
 *      Windows 客体那种要几十秒，而玩家刚被怪打死、只想回到五分钟前。
 *   2. 联机 / 云游戏 / 看直播**不能**重开：那三种的游戏状态不在本机这一份引擎里，
 *      重开只会把房间拆掉或者断掉那一路。玩家点的是「读档」，绝不会预期这个结果。
 *      ⚠️ 这是最容易被新功能悄悄破坏的一条：以后再加一种「游戏不在本机跑」的会话，
 *      漏掉它不会报错，只会在联机时炸。所以判断被拎进 sessionRestart.ts 单独测。
 *   3. 读档面板必须有**自己**的 <input type=file>。两个面板互斥渲染，
 *      panel === 'fsLoad' 时 💾 面板整块不在 DOM 里，共用 ref 的结果是点了没反应。
 *   4. 八种语言的文案都要有，而且占位符要齐 —— 少一个 {when}，
 *      那一门语言的玩家就永远看不到「存档是什么时候的」，而这正是他决定要不要点的依据。
 *
 * ## 为什么一半是扫源码
 *
 * .tsx 里的 JSX 这套 node 测试加载不了（--experimental-strip-types 只脱类型、不转 JSX，
 * 见 scripts/helpers/ts-loader.mjs）。所以纯逻辑那一半（canRestartInPlace）
 * 真的 import 进来跑，接线那一半只能扫结构 —— 扫的是「接上了没有」，不是「长什么样」。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { canRestartInPlace } from '@/emulator/sessionRestart'
import { dosLoadLimits } from '@/emulator/dosLoadLimits'
import { isWindowsGuestStartupWasmTrap } from '@/emulator/jsdosStartupTrap'
import { needsLockedAbsoluteDosMouse, needsRelativeWindowsGuestMouse, relativeWindowsMouseMovement } from '@/emulator/dosMouse'
import { createSockdriveSaveRunner } from '@/emulator/sockdriveSave'
import { emulatorVariantSaveSlug, parseEmulatorVariantSaveSlug } from '@/emulator/romLanguage'
import { sockdriveVersionedSaveKey } from '@/lib/windowsGuest'
import {
  advanceLockedAbsolutePointer,
  isMouseEventWithinSurface,
  lockedAbsoluteContentRect,
  lockedAbsolutePointerAtClientPosition,
} from '@/emulator/lockedAbsoluteMouse'
import { aspectCorrectedSize } from '@/emulator/recorder'
import {
  parseSockdrivePreload,
  parseOptionalSockdrivePreloadJson,
  parseSockdriveWarmPlan,
  planSockdriveWarmFiles,
  SOCKDRIVE_WARM_MAX_FILES,
  SOCKDRIVE_LARGE_PROFILE_STARTUP_FILES,
  sockdriveWarmFileLimit,
  drainSockdriveWarmResponse,
  readBoundedResponseBytes,
  sockdriveWarmBudget,
  sockdriveWarmConcurrency,
  sockdriveWarmDeadlineMs,
  runSockdriveWarmWithinDeadline,
  sockdriveRuntimePreloadMode,
} from '@/emulator/sockdriveWarm'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')

/**
 * 去注释再扫。
 * 本文件和被扫的源码里都有大段解释「reload」「netplay」的注释，
 * 不去掉的话下面那些「不许出现 X」会被注释文字命中（test-toolbar-line.mjs 踩过）。
 * `(^|[^:])` 那道前置是为了别把 https:// 当成行注释。
 */
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const tools = strip(read('src/emulator/EmulatorTools.tsx'))
const player = strip(read('src/emulator/EmulatorPlayer.tsx'))
const jsdos = strip(read('src/emulator/adapters/jsdos.ts'))
const romLoader = strip(read('src/emulator/romLoader.ts'))
const windowsLaunch = strip(read('src/emulator/windowsLaunch.ts'))
const prewarm = strip(read('src/emulator/prewarm.ts'))

/**
 * 全部跑完再汇总，不在第一条就退出。
 * run-tests.mjs 的文件头写着为什么：test:indexnow 红了三天，而它的 check()
 * 第一条炸了就整个退出，28 条里只跑到第 6 条 —— 后面 22 条一条都没执行。
 */
let pass = 0
const fails = []
const check = (name, fn) => {
  try {
    fn()
    pass++
    console.log('  ✓ ' + name)
  } catch (e) {
    fails.push({ name, e })
    console.log('  ✗ ' + name + ' —— ' + (e?.message ?? e))
  }
}
const checkAsync = async (name, fn) => {
  try {
    await fn()
    pass++
    console.log('  ✓ ' + name)
  } catch (e) {
    fails.push({ name, e })
    console.log('  ✗ ' + name + ' —— ' + (e?.message ?? e))
  }
}

console.log('\n── canRestartInPlace：哪些会话能原地重开 ──')

check('没有会话 → 不能重开（null）', () => assert.equal(canRestartInPlace(null), false))
check('没有会话 → 不能重开（undefined）', () => assert.equal(canRestartInPlace(undefined), false))
check('本地这一局 → 能重开', () => assert.equal(canRestartInPlace({}), true))
check('带无关字段的本地会话 → 能重开', () =>
  assert.equal(canRestartInPlace({ id: 7, game: 'zeek.zip', platform: 'dos' }), true))

check('联机（netplay）→ 不能重开', () => assert.equal(canRestartInPlace({ netplay: { room: 'a' } }), false))

check('Windows 客体在 ci-ready 前的 WASM 陷阱会被准确识别', () => {
  const event = {
    message: 'Uncaught RuntimeError: unreachable',
    filename: 'wasm://wasm/01eb15b6',
    error: { name: 'RuntimeError', message: 'unreachable' },
  }
  assert.equal(isWindowsGuestStartupWasmTrap(event, true, 'ci'), true)
  assert.equal(isWindowsGuestStartupWasmTrap(event, false, 'ci'), false, '普通 DOS / 其他运行时不受影响')
  assert.equal(isWindowsGuestStartupWasmTrap(event, true, 'boot'), false, '客体已建立命令接口后不拦运行中错误')
  assert.equal(isWindowsGuestStartupWasmTrap({ ...event, message: 'Uncaught TypeError: x' }, true, 'ci'), false)
  assert.equal(isWindowsGuestStartupWasmTrap({ ...event, error: { name: 'TypeError' } }, true, 'ci'), false)
  assert.equal(isWindowsGuestStartupWasmTrap({ ...event, filename: 'https://8bitgo.com/app.js' }, true, 'ci'), false)
})
check('云游戏（cloud）→ 不能重开', () => assert.equal(canRestartInPlace({ cloud: { id: 'x' } }), false))
check('看直播（live）→ 不能重开', () => assert.equal(canRestartInPlace({ live: { host: 'b' } }), false))
check('同时联机 + 云游戏 → 不能重开', () =>
  assert.equal(canRestartInPlace({ netplay: {}, cloud: {} }), false))

/*
  ⚠️ 标记为 undefined 不算「有」。
  begin() 是 `{ ...extra }` 展开的，extra 里没给 netplay 时这个键压根不存在；
  但只要有人改成显式传 `netplay: undefined`，一个写成 `'netplay' in s` 的实现
  就会把所有本地会话都判成不能重开 —— 读档按钮全站消失，而且没有任何报错。
*/
check('netplay: undefined 不算联机 → 仍能重开', () =>
  assert.equal(canRestartInPlace({ netplay: undefined, cloud: undefined, live: undefined }), true))

check('netplay: null 不算联机 → 仍能重开', () => assert.equal(canRestartInPlace({ netplay: null }), true))

console.log('\n── 播放器：把重开能力交给工具栏 ──')

check('EmulatorTools 收到 onRestart={restartSession}', () =>
  assert.match(player, /onRestart=\{restartSession\}/))

check('restartSession 走 canRestartInPlace 判定，没有另写一份', () => {
  const i = player.indexOf('const restartSession =')
  assert.ok(i > 0, '找不到 restartSession')
  assert.match(player.slice(i, i + 300), /canRestartInPlace\(session\)/)
})

/*
  「哪些会话不能重挂引擎」这个判断，播放器里有七处要用：工具栏重开、加载失败后的自动重试、
  ROM 迁移期间切备用文件、GBA table trap 后清缓存重取、NDS 新核心崩溃后切兼容核心、
  内存不足后切低内存核心（FBNeo 与 PS1 共用 onOutOfMemory 里算好的同一个 restartable），
  以及 PS1 引擎加载前的内存预检在本局原地换低内存核心（inPlaceMemoryFallback）。七处必须是同一份。

  以前自动重试那儿手写着 `!session.netplay && !session.cloud && !session.live`。
  留着它才是真正的风险：以后新增一种「游戏不在本机跑」的会话，
  sessionRestart.ts 那份改了、这份没改，两份判断分叉 ——
  而分叉的表现只在联机时出现，还不报错。
*/
check('自动重试和读档共用同一份会话判断，没有第二份手写的', () => {
  const hits = player.match(/canRestartInPlace\(session\)/g) ?? []
  assert.equal(hits.length, 7, `canRestartInPlace(session) 用了 ${hits.length} 处，应该是重开、自动重试、两类 ROM 故障恢复、NDS 核心回退、内存不足换低内存核心、PS1 内存预检原地换核心七处`)
  assert.match(player, /ndsCrashFallbackCore\(crashedCore, canRestartInPlace\(session\)/)
  // 2026-11 起 onOutOfMemory 先算一次 restartable，FBNeo 与 PS1 两个低内存回退都只能用它，不许各自再手写一份
  assert.match(player, /const restartable = canRestartInPlace\(session\) && !session\.coreOverridePinned/)
  assert.match(player, /fbneoMemoryFallbackCore\(session\.platform, failedCore, restartable\)/)
  assert.match(player, /psxMemoryFallbackCore\(session\.platform, failedCore, restartable\)/)
  assert.match(player, /inPlaceMemoryFallback:[\s\S]{0,240}?psxMemoryFallbackCore\([^\n]*canRestartInPlace\(session\)/)
  assert.match(player, /isRomPackUrl\(session\.game\)[\s\S]{0,100}?canRestartInPlace\(session\)/)
  assert.match(player, /typeof session\.game === 'string'[\s\S]{0,160}?canRestartInPlace\(session\)/)
  // 2026-10 起中间多了一道「重试也没用」的判断（配置错误、确定性错误），会话判断仍须走 canRestartInPlace
  assert.match(player, /if \(!ready && (?:!retryUseless && )?canRestartInPlace\(session\) && attempt < AUTO_RETRY_LIMIT &&\s+totalRetries < AUTO_RETRY_TOTAL_LIMIT\)/)
  assert.doesNotMatch(
    player,
    /!session\.netplay && !session\.cloud && !session\.live/,
    '播放器里还留着手写的那一份会话种类判断',
  )
})

// 重开要带上这一局的核心覆盖：NDS 已经切到兼容核心时，点「重开」不能又回到会崩的新核心。
check('重开用的是同一局的 ROM / 平台 / 运行时（是重开，不是重新挑）', () =>
  assert.match(player, /begin\(session\.game,\s*session\.platform,\s*session\.runtime,\s*\{\s*coreOverride:\s*session\.coreOverride,\s*coreOverridePinned:\s*session\.coreOverridePinned,\s*manualTriedCores:\s*session\.manualTriedCores,\s*\}\)/))

console.log('\n── DOS 鼠标设置：收进手柄面板 ──')

check('工具栏不再画独立鼠标按钮', () => {
  assert.doesNotMatch(tools, /🖱️/)
  assert.doesNotMatch(tools, /panel === 'dosMouse'/)
})

check('DOS 没插手柄时也保留 🎮 入口', () =>
  assert.match(tools, /caps\.has\('gamepad'\) \|\| Boolean\(handle\.setMouseSensitivity\)/))

check('鼠标速度与上下反转都在 gamepad 面板内', () => {
  const i = tools.indexOf("{panel === 'gamepad' && (")
  assert.ok(i > 0, '找不到 gamepad 面板')
  const body = tools.slice(i)
  assert.match(body, /handle\.setMouseSensitivity/)
  assert.match(body, /tt\.mouseSpeed/)
  assert.match(body, /handle\.setMouseInvert/)
})

console.log('\n── 绝对坐标游戏：Pointer Lock 相对位移转绝对坐标 ──')

check('默认位置从屏幕中心开始，移动量按当前画布尺寸归一化', () => {
  assert.deepEqual(
    advanceLockedAbsolutePointer({ x: 0.5, y: 0.5 }, 80, -60, { width: 800, height: 600 }),
    { x: 0.6, y: 0.4 },
  )
})

check('绝对坐标始终钳在 0～1，不会再把正负位移直接变成四个角', () => {
  assert.deepEqual(
    advanceLockedAbsolutePointer({ x: 0.95, y: 0.05 }, 800, -600, { width: 800, height: 600 }),
    { x: 1, y: 0 },
  )
})

check('全屏切换时画布短暂为 0×0，就保持原位而不是再次撞角', () => {
  assert.deepEqual(
    advanceLockedAbsolutePointer({ x: 0.3, y: 0.7 }, 40, -20, { width: 0, height: 0 }),
    { x: 0.3, y: 0.7 },
  )
})

check('Windows 客体的上下反转仍只反转 Y 轴', () => {
  assert.deepEqual(
    advanceLockedAbsolutePointer({ x: 0.5, y: 0.5 }, 80, 60, { width: 800, height: 600 }, true),
    { x: 0.6, y: 0.4 },
  )
})

check('点击捕获时按实际捕获层的落点校准，Esc 后重新点击不会从旧位置接着跳', () => {
  assert.deepEqual(
    lockedAbsolutePointerAtClientPosition(300, 250, { left: 100, top: 100, width: 800, height: 600 }),
    { x: 0.25, y: 0.25 },
  )
})

check('宽屏播放器按实际 4:3 游戏区换算，左右黑边不占鼠标坐标', () => {
  const rect = lockedAbsoluteContentRect(
    { left: 0, top: 0, width: 1_000, height: 600 },
    { width: 640, height: 480 },
  )
  assert.deepEqual(rect, { left: 100, top: 0, width: 800, height: 600 })
  assert.deepEqual(lockedAbsolutePointerAtClientPosition(100, 300, rect), { x: 0, y: 0.5 })
  assert.deepEqual(lockedAbsolutePointerAtClientPosition(900, 300, rect), { x: 1, y: 0.5 })
})

check('鼠标覆盖层里的子节点仍归属游戏画面，覆盖层外节点不会误收输入', () => {
  const child = {}
  const sibling = {}
  const surface = {
    contains: (node) => node === child,
  }
  assert.equal(isMouseEventWithinSurface(surface, surface), true)
  assert.equal(isMouseEventWithinSurface(child, surface), true)
  assert.equal(isMouseEventWithinSurface(sibling, surface), false)
  assert.equal(isMouseEventWithinSurface(null, surface), false)
  assert.equal(isMouseEventWithinSurface(child, null), false)
})

check('帝国时代 2 相对鼠标回退限制跳变并保持反转设置', () => {
  assert.deepEqual(relativeWindowsMouseMovement(12, -7, 0.5, false), { x: 12, y: -7 })
  assert.deepEqual(relativeWindowsMouseMovement(100, -100, 0.5, true), { x: 50, y: 50 })
  assert.deepEqual(relativeWindowsMouseMovement(2, 3, 1, false), { x: 16, y: 24 })
  assert.deepEqual(relativeWindowsMouseMovement(NaN, Infinity, 0.5, false), { x: 0, y: 0 })
  assert.match(jsdos, /adapterOwnsRelativeMouse[\s\S]{0,150}age-of-empires-ii-dos/)
  assert.match(jsdos, /hookCapturedRelativeWindowsMouse\(ci, host/)
})

await checkAsync('帝国时代 2 连续保存共用读盘，超时后的迟到结果仍会保存', async () => {
  let captures = 0
  let writes = 0
  let release
  const run = createSockdriveSaveRunner(
    () => { captures++; return new Promise((resolve) => { release = resolve }) },
    async (bytes) => { writes++; return bytes[0] },
    100,
  )
  const a = run(), b = run()
  assert.equal(a, b)
  await Promise.resolve()
  release(Uint8Array.of(7))
  assert.equal(await a, 7)
  assert.equal(captures, 1)
  assert.equal(writes, 1)
  const timedOut = run()
  await assert.rejects(timedOut, /读取游戏磁盘进度超时/)
  assert.equal(writes, 1)
  const retry = run()
  assert.equal(captures, 2)
  release(Uint8Array.of(9))
  assert.equal(await retry, 9)
  assert.equal(writes, 2)
  const late = run()
  await assert.rejects(late, /读取游戏磁盘进度超时/)
  release(Uint8Array.of(11))
  for (let i = 0; i < 10; i++) await Promise.resolve()
  assert.equal(writes, 3)
})

await checkAsync('写入期间再次保存会补取最新盘面', async () => {
  let version = 0
  let release
  let entered
  const writing = new Promise((resolve) => { entered = resolve })
  const writes = []
  const run = createSockdriveSaveRunner(
    async () => Uint8Array.of(++version),
    async (bytes) => {
      writes.push(bytes[0])
      if (writes.length === 1) {
        entered()
        await new Promise((resolve) => { release = resolve })
      }
      return bytes[0]
    },
  )
  const first = run()
  await writing
  const second = run(), third = run()
  assert.equal(second, third)
  release()
  assert.equal(await first, 1)
  assert.equal(await second, 2)
  assert.deepEqual(writes, [1, 2])
})

await checkAsync('流式存档没有盘面改动或读取失败时不写入空档', async () => {
  let writes = 0
  const store = async () => { writes++; return true }
  assert.equal(await createSockdriveSaveRunner(async () => null, store)(), null)
  assert.equal(await createSockdriveSaveRunner(async () => new Uint8Array(), store)(), null)
  await assert.rejects(createSockdriveSaveRunner(async () => { throw Error('read') }, store)(), /read/)
  assert.equal(writes, 0)
})

check('帝国时代 2 各语言与游戏盘版本使用独立存档键', () => {
  const slug = 'age-of-empires-ii-dos'
  const langs = ['zh-Hans', 'en', 'fr']
  const disks = [
    'age-of-empires-ii-dos-zh-hans-v1795557740217',
    'age-of-empires-ii-dos-en-v1795556382488',
    'age-of-empires-ii-dos-fr-v1795663358562764935',
  ]
  const keys = langs.map((lang, i) => {
    const variant = emulatorVariantSaveSlug(slug, lang, langs)
    assert.equal(parseEmulatorVariantSaveSlug(variant).gameSlug, slug)
    return sockdriveVersionedSaveKey(variant, `https://assets.8bitgo.com/sockdrives/${disks[i]}`)
  })
  assert.equal(new Set(keys).size, langs.length)
  assert.equal(keys[0], sockdriveVersionedSaveKey(slug, `https://assets.8bitgo.com/sockdrives/${disks[0]}`))
  assert.notEqual(keys[0], sockdriveVersionedSaveKey(slug, 'https://assets.8bitgo.com/sockdrives/age-of-empires-ii-dos-zh-hans-v2'))
})

check('Windows 客体与读位置的 DOS 游戏由适配器独占绝对指针，其他 DOS 保留相对鼠标', () => {
  assert.equal(needsLockedAbsoluteDosMouse('rich-man-3'), true)
  assert.equal(needsLockedAbsoluteDosMouse(' Rich-Man-3 '), true)
  // 《主题医院》只用 0Ch 回调的累计 mickey 差值：绝对桥钳住 0～1 会让一块屏幕点不到，必须走相对。
  assert.equal(needsLockedAbsoluteDosMouse('theme-hospital'), false)
  assert.equal(needsLockedAbsoluteDosMouse('doom'), false)
  assert.equal(needsLockedAbsoluteDosMouse(), false)
  assert.equal(needsRelativeWindowsGuestMouse('xuan-yuan-sword-scar-of-sky', 'Swd3e/swd3e.exe'), true)
  assert.equal(needsRelativeWindowsGuestMouse(' Xuan-Yuan-Sword-Scar-of-Sky ', 'SWD3E.EXE'), true)
  assert.equal(needsRelativeWindowsGuestMouse('xuan-yuan-sword-scar-of-sky', 'launcher.exe'), false)
  assert.equal(needsRelativeWindowsGuestMouse('starcraft', 'Swd3e.exe'), false)
  // 帝国时代 2 的三种语言共用原生鼠标系统盘，路径和大小写变化不应改变输入协议。
  const aoeSystem = 'systems/dos/Windows95_Traditional-Chinese-DirectX7a-UltraLite-v2.jsdos'
  for (const exe of ['EMPIRES2.exe', 'EMPIRES2.EXE', 'AgeOfEmpires2TheAgeOfKing/empires2.EXE']) {
    assert.equal(needsRelativeWindowsGuestMouse('age-of-empires-ii-dos', exe, aoeSystem), true)
  }
  assert.equal(needsRelativeWindowsGuestMouse('age-of-empires-ii-dos~rom-fr', 'EMPIRES2.EXE', aoeSystem), false)
  assert.equal(needsRelativeWindowsGuestMouse('age-of-empires-ii-dos', 'setup.exe', aoeSystem), false)
  assert.equal(needsRelativeWindowsGuestMouse('age-of-empires-ii-dos', 'EMPIRES2.EXE', 'systems/dos/other.jsdos'), false)
  assert.equal(needsRelativeWindowsGuestMouse('starcraft', 'EMPIRES2.EXE', aoeSystem), false)
  assert.match(jsdos, /adapterOwnsAbsoluteMouse\s*=\s*Boolean/)
  assert.match(jsdos, /guest\s*&&\s*needsRelativeWindowsGuestMouse\(compatSlug, options\.dosExecutable, systemUrl\)/)
  assert.match(jsdos, /guest\s*&&\s*!relativeWindowsMouse/)
  assert.match(jsdos, /mouseCapture:\s*Boolean\(options\.mouseCapture\s*&&\s*!adapterOwnsAbsoluteMouse\s*&&\s*!adapterOwnsRelativeMouse\)/)
  assert.match(jsdos, /adapterOwnsAbsoluteMouse\s*\?\s*hookCapturedAbsoluteMouse/)
  assert.match(jsdos, /:\s*hookMouseInvert\(ci/)
  assert.match(jsdos, /rawAbsolute!\.call\(c, pointer\.x, pointer\.y\)/)
  assert.match(jsdos, /lockedAbsoluteContentRect\(canvas\.getBoundingClientRect\(\), JSDOS_DISPLAY_ASPECT\)/)
  assert.match(jsdos, /host\.querySelector<HTMLElement>\('canvas'\) \?\? surface/)
  assert.match(jsdos, /pointerSurface\(target\)/)
  assert.match(jsdos, /target\.closest\('canvas, \.emulator-mouse-overlay'\)/)
  assert.match(jsdos, /isMouseEventWithinSurface\(target, surface\)/)
  assert.match(jsdos, /if \(target != null\) return null/)
  assert.match(jsdos, /const activeLockedSurface = \(\) =>/)
  assert.match(jsdos, /contentRect\(locked\)/)
  assert.match(jsdos, /captureUnavailable = true/)
  assert.match(jsdos, /surface\.requestPointerLock\(\)/)
  assert.match(jsdos, /event\.stopPropagation\(\)/)
  assert.match(jsdos, /dosMouseSpeedMultiplier\(sensitivity\(\)\)/)
  assert.match(jsdos, /if \(!locked\) sendClientPosition\(event, surface\)/)
  assert.doesNotMatch(jsdos, /if \(document\.pointerLockElement === surface\)/)
  assert.match(jsdos, /for \(const type of endEvents\) document\.addEventListener\(type, onEnd as EventListener, true\)/)
  assert.match(jsdos, /document\.addEventListener\('pointerlockerror', onPointerLockError\)/)
  assert.match(jsdos, /window\.addEventListener\('blur', onBlur\)/)
  assert.match(jsdos, /pressButton\(attempt\.button\)/)
  assert.match(jsdos, /attempt\.timeout = window\.setTimeout/)
  assert.match(jsdos, /const result = surface\.requestPointerLock\(\) as Promise<void> \| undefined/)
  assert.match(jsdos, /if \(activeLockedSurface\(\)\) clearCaptureAttempt\(attempt\)/)
  assert.match(jsdos, /\.catch\(\(\) => finishFailedCapture\(attempt\)\)/)
  assert.match(jsdos, /document\.addEventListener\('fullscreenchange', onFullscreenChange\)/)
})

check('DOSBox 核心的 INT 33h 回调补丁（SI/DI 累计 mickey）接在同步脚本里', () => {
  const copy = read('scripts/copy-jsdos.mjs')
  const check = read('scripts/check-jsdos.mjs')
  assert.match(copy, /function patchInt74CumulativeMickeys\(/)
  assert.match(copy, /所有会改动 WASM 的补丁都必须先完成/)
  assert.match(copy, /patchDosboxMouseWasm\(join\(emulatorsDir, 'wdosbox\.wasm'\)\)/)
  assert.match(copy, /patchWasmIntegrity\(loaderPath\)/)
  assert.match(copy, /int74CumulativeMickeys: true/)
  assert.match(copy, /不是恰好一处/)
  assert.match(check, /int74CumulativeMickeys !== true/)
})

check('DOS 画面按 4:3 显示（CRT 比例），绝对坐标与截图同步换算', () => {
  // 2026-11-05《主题医院》：320×200 教授主菜单被 renderAspect=AsIs 放成 1.6:1，横向拉宽 20%。
  assert.match(jsdos, /const JSDOS_RENDER_ASPECT = '4\/3'/)
  assert.match(jsdos, /renderAspect: JSDOS_RENDER_ASPECT/)
  // js-dos 把 canvas 元素本身缩成 4:3、帧缓冲拉伸铺满：坐标以 canvas 为准，整块都可点。
  const canvas = { left: 130, top: 97, width: 634.5, height: 475.875 }
  assert.deepEqual(lockedAbsoluteContentRect(canvas, { width: 4, height: 3 }), canvas)
  assert.deepEqual(lockedAbsolutePointerAtClientPosition(130, 97 + 475.875, canvas), { x: 0, y: 1 })
  // 首帧前 canvas 还铺满播放器时，同样按 4:3 居中，和之后缩好的结果一致。
  assert.deepEqual(
    lockedAbsoluteContentRect({ left: 0, top: 0, width: 1_000, height: 600 }, { width: 4, height: 3 }),
    { left: 100, top: 0, width: 800, height: 600 },
  )
  // 截图：只放大不缩小，4:3 帧原样。
  assert.deepEqual(aspectCorrectedSize(320, 200, 4 / 3), { width: 320, height: 240 })
  assert.deepEqual(aspectCorrectedSize(640, 400, 4 / 3), { width: 640, height: 480 })
  assert.deepEqual(aspectCorrectedSize(720, 400, 4 / 3), { width: 720, height: 540 })
  assert.deepEqual(aspectCorrectedSize(640, 480, 4 / 3), { width: 640, height: 480 })
  assert.deepEqual(aspectCorrectedSize(800, 600, 4 / 3), { width: 800, height: 600 })
  assert.deepEqual(aspectCorrectedSize(256, 240, 4 / 3), { width: 320, height: 240 })
  assert.deepEqual(aspectCorrectedSize(320, 200), { width: 320, height: 200 })
  assert.deepEqual(aspectCorrectedSize(0, 200, 4 / 3), { width: 0, height: 200 })
  assert.match(jsdos, /imageDataToBlob\(\s*await ci\.screenshot\(\),\s*'image\/png',\s*JSDOS_DISPLAY_ASPECT\.width \/ JSDOS_DISPLAY_ASPECT\.height/)
})

check('竖屏播放器出现上下黑边时，也只按实际游戏画面换算坐标', () => {
  const rect = lockedAbsoluteContentRect(
    { left: 20, top: 10, width: 800, height: 800 },
    { width: 640, height: 480 },
  )
  assert.deepEqual(rect, { left: 20, top: 110, width: 800, height: 600 })
  assert.deepEqual(lockedAbsolutePointerAtClientPosition(420, 110, rect), { x: 0.5, y: 0 })
  assert.deepEqual(lockedAbsolutePointerAtClientPosition(420, 710, rect), { x: 0.5, y: 1 })
})

check('异常位移不会把绝对光标污染成 NaN，下一帧仍可继续移动', () => {
  assert.deepEqual(
    advanceLockedAbsolutePointer({ x: 0.25, y: 0.75 }, Number.NaN, Number.POSITIVE_INFINITY, { width: 800, height: 600 }),
    { x: 0.25, y: 0.75 },
  )
})

console.log('\n── DOS / Windows Sockdrive：大型游戏按块读取 ──')

check('DOS 整包与资料片按设备内存、移动端和弱网收紧预算', () => {
  assert.deepEqual(dosLoadLimits({
    deviceMemory: 4,
    hardwareConcurrency: 8,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Mobile)',
  }), {
    arrayBufferBytes: 256 * 1024 * 1024,
    bundleBlobBytes: 768 * 1024 * 1024,
    bundleUnpackedBytes: 512 * 1024 * 1024,
    extraFileBytes: 128 * 1024 * 1024,
    extraTotalBytes: 256 * 1024 * 1024,
    extraConcurrency: 1,
    systemImageBytes: 128 * 1024 * 1024,
  })
  assert.equal(dosLoadLimits({
    deviceMemory: 4,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Mobile)',
  }).bundleBlobBytes, 768 * 1024 * 1024)
  assert.equal(dosLoadLimits({
    deviceMemory: 4,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Mobile)',
  }).bundleUnpackedBytes, 512 * 1024 * 1024)
  assert.deepEqual(dosLoadLimits({
    hardwareConcurrency: 8,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
  }).extraConcurrency, 1)
  assert.deepEqual(dosLoadLimits({ maxTouchPoints: 5, platform: 'MacIntel' }).arrayBufferBytes, 256 * 1024 * 1024)
  assert.equal(dosLoadLimits({ deviceMemory: 8, hardwareConcurrency: 8 }).extraConcurrency, 2)
  assert.equal(dosLoadLimits({ deviceMemory: 8, hardwareConcurrency: 8 }).bundleBlobBytes, 2 * 1024 * 1024 * 1024)
  assert.equal(dosLoadLimits({ deviceMemory: 8, hardwareConcurrency: 8 }).bundleUnpackedBytes, 2 * 1024 * 1024 * 1024)
  assert.equal(dosLoadLimits({ userAgent: 'Desktop' }).systemImageBytes, 512 * 1024 * 1024)
  assert.equal(dosLoadLimits({ deviceMemory: 8, hardwareConcurrency: 8, effectiveType: '2g' }).extraConcurrency, 1)
})

check('本地 DOS ZIP 目录检查与 8BG 解包都响应离页取消', () => {
  assert.match(jsdos, /readBlobRange\(game,\s*0,\s*4,\s*10_000,\s*signal\)/)
  assert.match(jsdos, /isReadyJsdosBundleBlob\(game,\s*30_000,\s*signal,\s*bundleUnpackedLimit\)/)
  assert.match(jsdos, /prepareRemoteDosBundle\([\s\S]{0,300}?bundleBlobLimit,[\s\S]{0,100}?bundleUnpackedLimit,\s*(?:onRomNetworkStage,\s*)?\)/)
  assert.match(jsdos, /prepareRemoteDosBundle\([\s\S]{0,300}?bundleBlobLimit,[\s\S]{0,100}?bundleUnpackedLimit,\s*onRomNetworkStage,\s*\)/,
    '远端 DOS ROM 阶段应把下载器网络计时接回启动漏斗')
  assert.match(jsdos, /makeJsdosBundle\([\s\S]{0,800}?dosLoadLimitsForBrowser\(\)\.bundleUnpackedBytes/)
  assert.match(jsdos, /makeWindowsGameLayer\([\s\S]{0,500}?dosLoadLimitsForBrowser\(\)\.bundleUnpackedBytes/)
  assert.match(jsdos, /readBlobRange\(loaded\.blob,\s*0,\s*loaded\.blob\.size,\s*ROM_PACK_READ_TIMEOUT_MS,\s*signal\)/,
    '远端普通 ZIP 转成重打包字节前必须遵守取消和 Blob 读取时限')
  assert.match(romLoader, /unpackRomPack\(data,\s*\(\)\s*=>\s*\{[\s\S]*?\},\s*signal\)/)
  assert.match(romLoader, /unpackIfNeeded\(data,\s*limits,\s*onProgress,\s*signal\)/)
  assert.match(romLoader, /\} catch \(error\) \{\s*if \(signal\?\.aborted\) throw signal\.reason \?\? error\s*await romCacheDelete\(cacheKey\)/,
    '缓存完整性校验被取消时必须保留数据并跳过回源')
})

check('Win95 / PC-98 悬停时预热正确的 DOSBox-X 核心和系统盘版本探测', () => {
  assert.match(player, /prewarmCore = psxSimdUnsupported\s*\? null\s*:\s*pageRuntime\?\.id === 'jsdos' && \(dosPc98 \|\| effectiveDosSystemUrl \|\| dosBackend === 'dosboxX'\)/,
    'PS1 SIMD 预检不能改变 DOSBox-X 预热选择')
  assert.match(player, /prewarmRuntime\(pageRuntime\?\.id, warmCore, aggressive, \{/)
  assert.match(player, /prewarmSystemCache\(effectiveDosSystemUrl, signal\)/)
  assert.match(prewarm, /\(\(forceJspi \|\| jspiEnabled\(\)\) \? 'wdosbox-x-jspi' : 'wdosbox-x'\)/)
  assert.match(prewarm, /warmHttpCache\(`\$\{emulatorRoot\}\$\{stem\}\.wasm`, signal\)/)
  assert.match(prewarm, /allowsSpeculativePlayerPreload\(connection\)/)
  assert.match(read('src/emulator/preloadPolicy.ts'), /if \(connection\.saveData\) return false/)
  assert.match(read('src/emulator/preloadPolicy.ts'), /connection\.effectiveType !== '4g'/)
})

check('配置流式目录后不再下载整包 ROM', () => {
  assert.match(jsdos, /const romTask = settled\(streamingGame\s*\?\s*Promise\.resolve\(null\)/)
  assert.match(jsdos, /streamingGame\s*\?\s*options\.dosExtras\?\.length/)
})

check('Sockdrive 不把系统镜像下载结束误记成 ROM 下载开始', () => {
  assert.match(player, /const isStreamingDosSession = session\.runtime\.id === 'jsdos' && Boolean\(dosSockdriveUrlRef\.current\)/)
  assert.match(player, /if \(next\.phase === 'rom' && !isStreamingDosSession\)/)
})

check('流式盘按预算选择官方预取，并挂到 DOSBox-X 的 Sockdrive', () => {
  assert.match(jsdos, /buildSockdriveWindowsGuestConfig\(systemConfig, sockdriveUrl, dosboxConfig\)/)
  assert.match(jsdos, /streamingGame \? \{ sockdrivePreload \} : \{\}/)
  assert.match(jsdos, /guestLaunchCommand = streamingGame[\s\S]*?windowsSockdriveExecutableCommand\(gameExecutable, guest\.gameDrive\)/)
  assert.match(jsdos, /windowsSockdriveRegistryCommand\(registryImport, guest\.gameDrive\)/)
  assert.match(jsdos, /windowsGameNeedsDirectDrawFocusRefresh\([\s\S]*?compatSlug,[\s\S]*?gameExecutable,[\s\S]*?\)/)
  assert.match(jsdos, /guest\.launchPrepareCommand,\s*guest\.refreshDirectDrawAfterLaunch/)
  assert.match(windowsLaunch, /refreshDirectDrawWhenBlack\(\)/)
  assert.match(windowsLaunch, /frameIsBlank\(frame\)/)
  assert.match(windowsLaunch, /waitForLateDirectDraw \? 300_000 : 60_000/)
  assert.match(windowsLaunch, /blankFor = frameIsBlank\(frame\) \? blankFor \+ 1_500 : 0/)
  assert.match(windowsLaunch, /waitForLateDirectDraw && blankFor < 12_000/)
  assert.match(jsdos, /guest\.refreshDirectDrawAfterLaunch,\s*compatSlug === 'age-of-empires-ii-dos'/)
  // Alt+Tab 也必须跨过客体键盘轮询；退回同一 tick 的 tap 会让 DirectDraw 黑屏修复静默失效。
  assert.match(windowsLaunch, /chord\(WIN_KEY\.leftAlt, WIN_KEY\.tab/)
})

check('纯 DOS Sockdrive 自动叠 DOS 7.1 启动盘，再把远程游戏盘作为 D: 启动', () => {
  assert.match(jsdos, /streamingGame \? defaultDos71SystemUrl\(\) : ''/)
  assert.match(jsdos, /const dosSystemGuest = streamingGame && isDos71SystemUrl\(systemUrl\)/)
  assert.match(jsdos, /dosSystemGuest[\s\S]*?dosSockdriveProgramCommand\(gameExecutable, guest\.gameDrive\)/)
  assert.match(jsdos, /scheduleDosGuestLaunch\(/)
  assert.match(jsdos, /options\.dosLaunchDelay \?\? 8/)
  assert.match(jsdos, /静态 Sockdrive 需要 DOSBox-X/)
  // DOS 7.1 + Sockdrive 与 Windows 客体同用前台计时：建盘一段、ci 之后自启动一段，不再是 90 秒墙钟。
  assert.doesNotMatch(jsdos, /90_000/)
  assert.match(jsdos, /if \(guest\) \{\s*armGuestStartupTimeout\('ci', windowsGuestStartupBudgetMs\(options\.dosLaunchDelay \?\? \(dosSystemGuest \? 8 : 24\)\)\)/)
  assert.match(jsdos, /armGuestStartupTimeout\('boot', windowsGuestLaunchBudgetMs\(options\.dosLaunchDelay \?\? \(dosSystemGuest \? 8 : 24\)\)\)/)
})

check('兼容表按目录 slug 查：第二语言版的存档后缀不能让逐游戏修正失效', () => {
  assert.match(jsdos, /const compatSlug = options\.gameSlug \? parseEmulatorVariantSaveSlug\(options\.gameSlug\)\.gameSlug : undefined/)
  for (const fn of [
    'dosGameCompatibilityExecutable', 'dosGameCompatibilityLaunchArguments', 'dosGameCompatibilityStartupCommands',
    'windowsGameCompatibilityRegistryImport', 'dosGameCompatibilityExtras', 'needsLockedAbsoluteDosMouse',
  ]) {
    assert.doesNotMatch(jsdos, new RegExp(`${fn}\\(options\\.gameSlug`), `${fn} 不能直接吃存档键`)
  }
  assert.match(jsdos, /windowsGameCompatibilityDosboxConfig\(\s*compatSlug,/)
  assert.match(jsdos, /windowsGameCompatibilityExtras\(\s*compatSlug,/)
  // 存档键仍按语言版隔离
  assert.match(jsdos, /const baseSaveKey = options\.gameSlug \|\| `local:/)
})

check('普通 DOS / 纯 DOS 流式盘也自动存档，不用玩家再点「保存进度」（2026-11-15）', () => {
  // 三类会话各自的检查点；Win9x 流式盘中途存扇区不安全，保持手动
  assert.match(jsdos, /const autoCheckpointKind:[^=]+= fullWindowsGuest\s*\? 'windows'\s*: streamingGame\s*\? \(dosSystemGuest \? 'sockdrive' : null\)\s*: 'files'/)
  // 计时器不再只给 Windows 客体开
  assert.match(jsdos, /if \(autoCheckpointKind && saveKey && !autoSaveTimer\)/)
  assert.doesNotMatch(jsdos, /fullWindowsGuest && typeof ci\.persist === 'function'\) \{[^}]*setInterval/)
  // 普通 DOS 取的是和「保存进度」同一包；流式盘只取扇区差异
  assert.match(jsdos, /currentCi\.persistSockdrives\(\)/)
  assert.match(jsdos, /currentCi\.persist\(true\)/)
  // 只写浏览器，云端由待同步队列补；内容没变不重复写
  assert.match(jsdos, /await storeChanges\(changes, 'local'\)/)
  assert.match(jsdos, /if \(lastPush\?\.ok && sameBytes\(lastBytes, changes\)\) return/)
  // 切后台、离开页面、拆会话都补一次
  assert.match(jsdos, /const onAutoSaveHidden = \(\) => \{\s*if \(document\.visibilityState === 'hidden'\) void persistAutoCheckpoint\(\)/)
  assert.match(jsdos, /const onAutoSavePageHide = \(\) => void persistAutoCheckpoint\(\)/)
  assert.match(jsdos, /const finalGuestCheckpoint = autoCheckpointKind && ci && saveKey\s*\? persistAutoCheckpoint\(\)/)
})

check('普通 DOS：引擎壳起来不等于 DOSBox 在跑，8 秒兜底不能提前撤遮罩', () => {
  assert.doesNotMatch(jsdos, /if \(engineUp \|\| ci\) markReady\(\)/)
  assert.match(jsdos, /if \(ci\) \{\s*markReady\(\)\s*return\s*\}/)
  assert.match(jsdos, /startAdapterOwnedTimeout\(\s*PLAIN_DOS_CI_BUDGET_MS,/)
  assert.match(jsdos, /if \(!engineUp\) \{\s*plainDosWaitingForEngine = true\s*cancelGuestStartupTimeout = startAdapterOwnedTimeout\(\s*PLAIN_DOS_ENGINE_BUDGET_MS - 8_000,/)
  assert.match(jsdos, /if \(!guest && plainDosWaitingForEngine && !readySent\) armPlainDosCiTimeout\(\)/,
    '慢网下引擎壳迟到时应转入完整 DOSBox 启动预算')
})

check('点了开始就与系统盘 / 游戏包并行预热本局核心，且后端判断与 Dos() 一致', () => {
  assert.match(jsdos, /warmJsdosCore\([\s\S]{0,220}undefined,\s*pc98,?\s*\)/)
  assert.match(jsdos, /backend: pc98 \|\| guest \|\| options\.dosBackend === 'dosboxX' \? 'dosboxX' : 'dosbox'/)
  const warmAt = jsdos.indexOf('warmJsdosCore(')
  const dosAt = jsdos.indexOf('props = Dos(host')
  assert.ok(warmAt > 0 && warmAt < dosAt, '预热必须在等下载之前发出')
})

check('ci-ready 后放掉主线程上的启动副本（initFs 原件与 blob URL）', () => {
  assert.match(jsdos, /if \(initFs\) initFs\.length = 0/)
  assert.match(jsdos, /for \(const url of objectUrls\.splice\(0\)\) URL\.revokeObjectURL\(url\)/)
})

check('绝对坐标会话：手柄 / 触屏的相对位移换算成绝对坐标，清理时还原', () => {
  assert.match(jsdos, /c\.sendMouseRelativeMotion = relativeInput/)
  assert.match(jsdos, /if \(c\.sendMouseRelativeMotion === relativeInput\) c\.sendMouseRelativeMotion = rawRelative/)
  assert.match(jsdos, /if \(relative\) \{\s*rawRelative!\.call\(c, dx, inverted\(\) \? -dy : dy\)/)
  assert.match(jsdos, /advanceLockedAbsolutePointer\(pointer, dx, dy, contentRect\(surface\), inverted\(\)\)/)
})

check('Sockdrive 的保存绕开 js-dos 的 canSave（配置含 qcow2 时恒为 false），只取扇区差异', () => {
  assert.match(jsdos, /if \(streamingGame\) \{\s*const c = ci\s*if \(!c \|\| !saveKey \|\| typeof c\.persistSockdrives !== 'function'\)/)
  assert.match(jsdos, /await c\.persistSockdrives\(\)/)
  assert.doesNotMatch(jsdos, /c\.persist\(true\)/)
  assert.match(jsdos, /await storeChanges\(data\)/)
})

check('流式盘必须走 URL bundle 入口，否则 js-dos 会把 changes URL 留空、保存永远失败', () => {
  assert.match(jsdos, /makeJsdosConfigBundle\(guest\.dosboxConf\)/)
  assert.match(jsdos, /streamingGame\s*\?\s*\{\s*url:\s*primaryUrl,\s*initFs\s*\}/)
  assert.match(jsdos, /verifySockdriveForLaunch\(sockdriveUrl, abort\.signal, Boolean\(systemUrl\), \(\) => options\.onStartupActivity\?\.\(\)\)/)
  assert.match(jsdos, /method:\s*'HEAD'/)
  assert.match(jsdos, /Sockdrive 分块 \$\{sample\} 读取失败/)
})

check('流式盘按网络与系统镜像竞争自适应预热，且热点等待有总时限', () => {
  assert.match(jsdos, /preload_ranges\.metaj/)
  assert.match(jsdos, /const warmBudget = sockdriveWarmBudget\(connection\?\.effectiveType, Boolean\(connection\?\.saveData\)\)/)
  assert.match(jsdos, /const warmFileLimit = sockdriveWarmFileLimit\(\(profile \?\? plan\.preload\)\.length\)/)
  assert.match(jsdos, /const profile = warmBudget > 0\s*\? await readSockdrivePreloadProfile\(url, plan, signal, cache\)\s*: null/)
  assert.match(jsdos, /parseOptionalSockdrivePreloadJson\(new TextDecoder\(\)\.decode\(bytes\), plan\.rangeCount, plan\.dropped\)/)
  assert.match(jsdos, /return parsed\.ranges/)
  assert.match(jsdos, /planSockdriveWarmFiles\(\s*plan,\s*profile,\s*warmBudget/)
  assert.match(jsdos, /sockdriveWarmFileLimit/)
  assert.match(jsdos, /runSockdriveWarmWithinDeadline\(/)
  assert.match(jsdos, /sockdriveWarmDeadlineMs\(connection\?\.effectiveType, sharesLargeDownload\)/)
  assert.match(jsdos, /onProgress: \(\) => onActivity\?\.\(\)/)
  assert.match(jsdos, /armIdle\(\)\s*onActivity\?\.\(\)/)
  assert.match(jsdos, /warmBudget === 0 \|\| warmResult === 'timeout'\s*\? 'none'\s*:\s*sockdriveRuntimePreloadMode\(plan, profile, warmedFiles\)/)
  assert.match(jsdos, /Math\.min\(concurrency, warmFiles\.length\)/)
  assert.match(jsdos, /const cache = sockdriveCacheMode\(url\)/)
  assert.match(jsdos, /return 'reload'/)
  assert.match(jsdos, /if \(cache === 'reload'\) await warmSockdriveFile\(url, sample, signal, cache\)/)
  assert.match(jsdos, /rememberSockdriveCacheRepair\(url\)/)
  assert.match(jsdos, /loaded !== file\.expectedBytes/)
  assert.match(jsdos, /response\.body\?\.cancel\(\)\.catch\(\(\) => \{\}\)/, '错误响应体必须取消，不能继续占连接和缓存写入')
  assert.doesNotMatch(jsdos, /const bytes = await fetchWithProgress\(`\$\{url\}\/\$\{file\.name\}`/)
})

check('Sockdrive 在开始按钮悬停时提前预热，正式启动复用同一任务而不重复下载', () => {
  assert.match(player, /prewarmSockdriveCache\(dosSockdriveUrl, Boolean\(effectiveDosSystemUrl\), signal\)/)
  assert.match(player, /dosSockdriveUrl && \(aggressive \|\| clickAttempt\)/, '只在真实悬停或已点击开局时触发 Sockdrive 热点下载')
  assert.match(jsdos, /const sockdrivePrewarmTasks = new Map/)
  assert.match(jsdos, /const prewarmed = sockdrivePrewarmTasks\.get\(url\)/)
  assert.match(jsdos, /await awaitSockdrivePrewarm\(prewarmed\.task, signal\)/)
  assert.match(jsdos, /prewarmed\.claimed = true/)
  assert.match(jsdos, /prewarmed\.permanent = true[\s\S]*releaseSockdrivePrewarmLeases\(prewarmed\)/, '开局接手后悬停取消信号不能打断共享任务')
  assert.match(jsdos, /export function cancelSockdrivePrewarm\(value: string\)/)
  assert.match(player, /cancelSockdrivePrewarm\(prewarmUrl\)/, '切换页面时要结束未被开局接管的预热')
  assert.match(jsdos, /if \(signal\.aborted\) prewarmed\.controller\.abort\(signal\.reason\)/, '开局接管后玩家离页也要停掉预热自己的请求')
  assert.match(jsdos, /verifySockdriveForLaunch\(sockdriveUrl, abort\.signal, Boolean\(systemUrl\), \(\) => options\.onStartupActivity\?\.\(\)\)/)
  assert.doesNotMatch(jsdos, /verifySockdriveMetadata\(sockdriveUrl, abort\.signal, Boolean\(systemUrl\)\)/)
})

check('热点清单按真实对象去重，并在预算边界停止', () => {
  const plan = parseSockdriveWarmPlan({
    size: 1024,
    ahead_read: 262144,
    range_count: 4,
    sector_size: 512,
    dropped_ranges: [3],
    small_ranges: [0, 2],
    preload_ranges: [0, 1],
  })
  const profile = parseSockdrivePreload([2, 0, 1], plan.rangeCount, plan.dropped)
  assert.deepEqual(planSockdriveWarmFiles(plan, profile, 1024 * 1024), [
    { name: 'preload.raw', expectedBytes: 524288 },
    { name: '1.raw', expectedBytes: 262144 },
  ])
  assert.deepEqual(planSockdriveWarmFiles(plan, profile, 600000), [
    { name: 'preload.raw', expectedBytes: 524288 },
  ])
  assert.equal(
    sockdriveRuntimePreloadMode(plan, profile, planSockdriveWarmFiles(plan, profile, 1024 * 1024)),
    'default',
  )
  assert.equal(
    sockdriveRuntimePreloadMode(plan, profile, planSockdriveWarmFiles(plan, profile, 600000)),
    'none',
  )
  assert.equal(sockdriveRuntimePreloadMode(plan, [], []), 'default')
  assert.deepEqual(parseOptionalSockdrivePreloadJson('[2,0]', plan.rangeCount, plan.dropped), {
    ranges: [2, 0], error: null,
  })
  const malformedProfile = parseOptionalSockdrivePreloadJson('{broken', plan.rangeCount, plan.dropped)
  assert.equal(malformedProfile.ranges, null)
  assert.equal(typeof malformedProfile.error, 'string')
  const invalidProfile = parseOptionalSockdrivePreloadJson('[99]', plan.rangeCount, plan.dropped)
  assert.equal(invalidProfile.ranges, null)
  assert.match(invalidProfile.error ?? '', /无效的预取分块/)
  assert.deepEqual(
    planSockdriveWarmFiles(plan, invalidProfile.ranges, 1024 * 1024),
    planSockdriveWarmFiles(plan, null, 1024 * 1024),
    '无效的可选清单应退回主清单预热，而不是阻断开局',
  )
  assert.equal(
    sockdriveRuntimePreloadMode(plan, null, planSockdriveWarmFiles(plan, null, 1024 * 1024)),
    'none',
    '外置清单 404 时不能让上游把 JSON 错误体当数组',
  )
  assert.equal(sockdriveWarmConcurrency('4g', false, true), 2)
  assert.equal(sockdriveWarmConcurrency('4g', false, false), 4)
  assert.equal(sockdriveWarmConcurrency('3g', false, false), 2)
  assert.equal(sockdriveWarmConcurrency('2g', false, false), 1)
  assert.equal(sockdriveWarmConcurrency('4g', true, false), 1)
  assert.equal(sockdriveWarmBudget('4g', false), 8 * 1024 * 1024)
  assert.equal(sockdriveWarmBudget('3g', false), 8 * 1024 * 1024)
  assert.equal(sockdriveWarmBudget('2g', false), 0)
  assert.equal(sockdriveWarmBudget('4g', true), 0)
  assert.equal(sockdriveWarmDeadlineMs('4g', false), 20_000)
  assert.equal(sockdriveWarmDeadlineMs('3g', false), 30_000)
  assert.equal(sockdriveWarmDeadlineMs('3g', true), 45_000)
  assert.equal(sockdriveWarmFileLimit(27), SOCKDRIVE_WARM_MAX_FILES, '小型启动轨迹仍完整预热')
  assert.equal(sockdriveWarmFileLimit(64), SOCKDRIVE_WARM_MAX_FILES, '中型清单保留既有启动覆盖')
  assert.equal(sockdriveWarmFileLimit(245), SOCKDRIVE_LARGE_PROFILE_STARTUP_FILES, '整段试玩清单只挡住启动前缀')
  const scarOfSkyPlan = parseSockdriveWarmPlan({
    size: 2 * 1024 * 1024,
    ahead_read: 262144,
    range_count: 8192,
    sector_size: 512,
    dropped_ranges: [],
    small_ranges: [],
    preload_ranges: Array.from({ length: 27 }, (_, index) => index),
  })
  const scarOfSkyWarmed = planSockdriveWarmFiles(
    scarOfSkyPlan, scarOfSkyPlan.preload, sockdriveWarmBudget('3g', false), SOCKDRIVE_WARM_MAX_FILES,
  )
  assert.equal(scarOfSkyWarmed.length, 27, '3G 下也要装齐《天之痕》6.75MB 启动清单')
  assert.equal(sockdriveRuntimePreloadMode(scarOfSkyPlan, scarOfSkyPlan.preload, scarOfSkyWarmed), 'default')
  const falloutPlan = parseSockdriveWarmPlan({
    size: 2 * 1024 * 1024,
    ahead_read: 262144,
    range_count: 8192,
    sector_size: 512,
    dropped_ranges: Array.from({ length: 5975 }, (_, index) => index),
    small_ranges: [],
    preload_ranges: Array.from({ length: 245 }, (_, index) => 5975 + index),
  })
  const falloutWarm = planSockdriveWarmFiles(
    falloutPlan, falloutPlan.preload, sockdriveWarmBudget('4g', false), sockdriveWarmFileLimit(falloutPlan.preload.length),
  )
  assert.equal(falloutWarm.length, 8, 'Fallout 的 245 项整段试玩清单只阻塞前 8 个启动热点')
  assert.equal(falloutWarm.reduce((total, file) => total + file.expectedBytes, 0), 2 * 1024 * 1024)
  assert.equal(sockdriveRuntimePreloadMode(falloutPlan, falloutPlan.preload, falloutWarm), 'none', '未预热全清单时让 Sockdrive 按需读剩余块')
  assert.throws(() => parseSockdrivePreload([3], plan.rangeCount, plan.dropped), /无效的预取分块/)
  assert.throws(() => parseSockdriveWarmPlan({
    size: 3 * 1024 * 1024,
    ahead_read: 262144,
    range_count: 12288,
    sector_size: 512,
  }), /磁盘大小与分块数量/)
  assert.throws(() => parseSockdriveWarmPlan({
    size: 32 * 1024,
    ahead_read: 32 * 1024 * 1024,
    range_count: 1,
    sector_size: 512,
    dropped_ranges: [],
    small_ranges: [],
    preload_ranges: [],
  }), /单个分块超过 16MB/, '小清单不能要求移动端一次读取 32 MiB')
})

await checkAsync('Sockdrive 启动清单在未知长度响应中边收边限流并取消超限流', async () => {
  const withinLimit = await readBoundedResponseBytes(new Response(new Uint8Array([1, 2, 3])), 3)
  assert.deepEqual([...withinLimit], [1, 2, 3])

  let canceled = false
  const oversized = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(5)) },
    cancel() { canceled = true },
  }))
  await assert.rejects(() => readBoundedResponseBytes(oversized, 4), /响应体超过 4 字节/)
  assert.equal(canceled, true, '超限时要取消流，不能继续下载或保留连接')
  await assert.rejects(() => readBoundedResponseBytes(new Response(null), 4), /不支持安全流式读取/)
})

await checkAsync('Sockdrive 分块预热按元数据限长，不安全的非流式响应不申请整块缓冲', async () => {
  let activity = 0
  const bytes = await drainSockdriveWarmResponse(new Response(new Uint8Array([1, 2, 3])), 3, () => { activity++ })
  assert.equal(bytes, 3)
  assert.ok(activity > 0)

  let canceled = false
  const oversized = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(5)) },
    cancel() { canceled = true },
  }))
  await assert.rejects(() => drainSockdriveWarmResponse(oversized, 4), /长度超过 4/)
  assert.equal(canceled, true, '超限分块必须取消流')

  let allocated = false
  const noLength = {
    headers: new Headers(),
    body: null,
    arrayBuffer: async () => { allocated = true; return new ArrayBuffer(8) },
  }
  await assert.rejects(() => drainSockdriveWarmResponse(noLength, 8), /不支持安全流式读取/)
  assert.equal(allocated, false, '无流且无 Content-Length 时不能申请未知大小缓冲')
})

await checkAsync('Sockdrive 预热有总时限，慢速滴流不会无限挡住启动', async () => {
  const parent = new AbortController()
  let warmAborted = false
  let drips = 0
  const outcome = await runSockdriveWarmWithinDeadline(parent.signal, 25, (signal) => new Promise((_resolve, reject) => {
    // 先记一块已到达的数据；系统繁忙时 1ms interval 可能和 25ms 截止计时器同时变为就绪。
    drips++
    const drip = setInterval(() => { drips++ }, 1)
    signal.addEventListener('abort', () => {
      warmAborted = true
      clearInterval(drip)
      reject(signal.reason)
    }, { once: true })
  }))
  assert.equal(outcome, 'timeout')
  assert.equal(warmAborted, true, '总时限必须把正在进行的分块请求一起中止')
  assert.ok(drips > 0, '持续有少量数据也不能不断重置总启动时限')
  assert.equal(await runSockdriveWarmWithinDeadline(parent.signal, 100, async () => {}), 'complete')
  await assert.rejects(
    runSockdriveWarmWithinDeadline(parent.signal, 100, async () => { throw new Error('真实分块错误') }),
    /真实分块错误/,
    'HTTP / 内容错误仍要失败，不能被误当成可选预热超时',
  )

  const canceled = new AbortController()
  const task = runSockdriveWarmWithinDeadline(canceled.signal, 100, (signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  canceled.abort(new DOMException('leave', 'AbortError'))
  await assert.rejects(task, { name: 'AbortError' }, '离页取消不能被吞成可选预热超时')
})

check('Win95 致命错误是终态，迟到的 ci-ready 与兜底定时器不能再报成功', () => {
  assert.match(jsdos, /let terminalErrorSent = false/)
  assert.match(jsdos, /const failLoad = [\s\S]*?terminalErrorSent = true[\s\S]*?options\.onError/)
  assert.match(jsdos, /if \(destroyed \|\| readySent \|\| terminalErrorSent\) return/)
  assert.match(jsdos, /if \(destroyed \|\| terminalErrorSent\) return/)
  assert.match(jsdos, /failLoad\(fmt\(rt\.jsdosRunFailed/)
})

check('普通 DOS、Sockdrive 与整包 Windows 游戏盘使用不同存档槽', () => {
  assert.match(jsdos, /const saveSlot = streamingGame \? 1 : fullWindowsGuest \? 2 : 0/)
  assert.match(jsdos, /sockdriveVersionedSaveKey\(baseSaveKey, canonicalRomUrl\(sockdriveUrl\)\)/)
  assert.match(jsdos, /windowsGuestSaveKey\(baseSaveKey, fingerprint\)/)
  assert.match(jsdos, /get saveArchiveKey\(\)/)
  assert.match(jsdos, /return\s*\{\s*\n\s*caps,\s*\n\s*saveSlot,/)
  assert.match(jsdos, /pullSave\('jsdos', saveKey, saveSlot\)/)
  assert.match(jsdos, /pushSave\('jsdos', saveKey, data, saveSlot, target, saveMetadata\)/)
  assert.match(jsdos, /pushSave\('jsdos', saveKey, payload, saveSlot, undefined, saveMetadata\)/)
  assert.match(jsdos, /deleteSave\('jsdos', saveKey, saveSlot\)/)
})

console.log('\n── 工具栏：📂 读档 ──')

check("panel 状态里有 'fsLoad'", () => assert.match(tools, /'fsSave'\s*\|\s*'fsLoad'/))

check('📂 按钮按 fsFile 能力显示（只有 js-dos 会报这个能力）', () => {
  const i = tools.indexOf('📂')
  assert.ok(i > 0, '找不到 📂 按钮')
  // 按钮区带有联机禁用提示，源片段会变长；能力门仍必须包住整个入口。
  assert.match(tools.slice(Math.max(0, i - 1800), i), /caps\.has\('fsFile'\)/)
})

check('点 📂 开面板，不是点一下就重开', () => {
  const i = tools.indexOf('📂')
  const seg = tools.slice(Math.max(0, i - 1800), i)
  assert.match(seg, /setPanel\(panel === 'fsLoad' \? null : 'fsLoad'\)/)
  assert.doesNotMatch(seg, /onClick=\{restartNow\}/, '📂 按钮直接重开了，没有先给警告面板')
})

const panel = (() => {
  const i = tools.indexOf("{panel === 'fsLoad' && (")
  assert.ok(i > 0, "找不到 panel === 'fsLoad' 面板")
  return tools.slice(i)
})()

check('读档面板把「会丢掉没存的进度」说出来了', () => assert.match(panel, /tt\.fsLoadWarn/))

check('读档面板会说现在有没有存档、存在哪儿、什么时候存的', () => {
  assert.match(panel, /tt\.fsLoadHave/)
  assert.match(panel, /tt\.fsLoadNone/)
  assert.match(panel, /timeAgo\(archived\.updatedAt/)
})

check('「读档并重开」调 restartNow', () => assert.match(panel, /onClick=\{restartNow\}/))

check('联机期间禁止单边载入状态或重启 DOS 房间', () => {
  assert.match(player, /manualStateLoadBlocked=\{Boolean\([\s\S]{0,300}netplayOn[\s\S]{0,300}session\?\.cloud[\s\S]{0,300}ipxPanelOpen/)
  assert.match(tools, /if \(manualStateLoadBlockedRef\.current \|\| !file \|\| !handle\.loadState/)
  assert.match(tools, /if \(manualStateLoadBlockedRef\.current \|\| !archivable/)
  assert.match(tools, /if \(andRestart && manualStateLoadBlockedRef\.current\)/)
  assert.match(tools, /disabled=\{fsSaving \|\| manualStateLoadBlocked\}/)
})

check('读档面板用自己的 fsLoadFileRef，不蹭 💾 面板那个（蹭了会点了没反应）', () => {
  assert.match(panel, /ref=\{fsLoadFileRef\}/)
  assert.match(panel, /fsLoadFileRef\.current\?\.click\(\)/)
  assert.doesNotMatch(panel, /fsFileRef/, '读档面板里出现了 💾 面板那个 ref')
})

check('fsLoadFileRef 真的被声明了（不是拼错的新标识符）', () =>
  assert.match(tools, /const fsLoadFileRef = useRef<HTMLInputElement \| null>\(null\)/))

check('「从文件读档」是导入 + 重开一次做完', () =>
  assert.match(panel, /doFsImport\(e\.target\.files\?\.\[0\], true\)/))

check('doFsImport 的 andRestart 分支真的会重开', () => {
  const i = tools.indexOf('const doFsImport =')
  assert.ok(i > 0)
  const body = tools.slice(i, i + 1400)
  assert.match(body, /if \(andRestart\)/)
  assert.match(body, /restartNow\(\)/)
})

check('整页刷新只剩 restartNow 里那一处兜底', () => {
  const hits = tools.match(/window\.location\.reload\(\)/g) ?? []
  assert.equal(hits.length, 1, `window.location.reload() 出现了 ${hits.length} 次，应该只有 restartNow 里那一处`)
  const i = tools.indexOf('const restartNow =')
  assert.ok(i > 0, '找不到 restartNow')
  assert.ok(
    tools.indexOf('window.location.reload()') > i && tools.indexOf('window.location.reload()') < i + 400,
    'reload 不在 restartNow 里 —— 某个按钮又在直接刷整页了',
  )
})

check('restartNow 有 onRestart 就原地重开，没有才刷整页', () => {
  const i = tools.indexOf('const restartNow =')
  const body = tools.slice(i, i + 400)
  assert.match(body, /if \(onRestart\) onRestart\(\)/)
  assert.match(body, /else window\.location\.reload\(\)/)
})

check('💾 面板里那颗「↻ 重开这一局」也改走 restartNow 了', () => {
  const i = tools.indexOf('tt.fsImportReload')
  assert.ok(i > 0)
  assert.match(tools.slice(Math.max(0, i - 400), i), /onClick=\{restartNow\}/)
})

console.log('\n── 八种语言的文案 ──')

const LANGS = ['zh-Hans', 'zh-Hant', 'en', 'ja', 'de', 'fr', 'es', 'it']
const KEYS = ['fsLoad', 'fsLoadWhy', 'fsLoadWarn', 'fsLoadHave', 'fsLoadNone', 'fsLoadConfirm', 'fsLoadFile']
/** 取某个键的字面量值。单引号和双引号两种写法都要认（带撇号的语言用双引号） */
const valueOf = (src, key) => {
  const m = src.match(new RegExp(`\\n\\s*${key}: (['"])((?:\\\\.|(?!\\1).)*)\\1,`))
  return m ? m[2] : null
}

for (const lang of LANGS) {
  const src = read(`src/locales/${lang}.ts`)
  check(`${lang}：七个键都在`, () => {
    const missing = KEYS.filter((k) => valueOf(src, k) === null)
    assert.deepEqual(missing, [], `缺：${missing.join(', ')}`)
  })
  /*
    占位符缺一个不会报错，只会**静默少一段信息**。
    fsLoadHave 少了 {when}，那门语言的玩家永远看不到存档是什么时候的 ——
    而这正是他判断「要不要点下去」的唯一依据。
  */
  check(`${lang}：fsLoadHave 的 {where} 和 {when} 都在`, () => {
    const v = valueOf(src, 'fsLoadHave') ?? ''
    assert.ok(v.includes('{where}'), '少了 {where}')
    assert.ok(v.includes('{when}'), '少了 {when}')
  })
  check(`${lang}：读档文案不是照抄基准语言以外的空串`, () => {
    for (const k of KEYS) assert.ok((valueOf(src, k) ?? '').trim().length > 0, `${k} 是空的`)
  })
}

/*
  组件里引用到的每个 tt.fsLoadX，基准语言（zh-Hans，Translation 类型的来源）里都得有。
  tsc 也拦得住这件事，但 npm test 不跑 tsc —— 而这一句是本地改文案时最容易漏的一步。
*/
check('组件引用的 fsLoad* 文案键在基准语言里都存在', () => {
  const zh = read('src/locales/zh-Hans.ts')
  const used = [...new Set([...tools.matchAll(/tt\.(fsLoad[A-Za-z]*)/g)].map((m) => m[1]))]
  assert.ok(used.length >= 6, `只扫到 ${used.length} 个 fsLoad* 引用，正则可能失效了`)
  const missing = used.filter((k) => valueOf(zh, k) === null)
  assert.deepEqual(missing, [], `zh-Hans 里没有：${missing.join(', ')}`)
})

check('适配器自有启动预算期间给播放器看门狗报活（#2501 / #2575 / #2231 建盘被误记 timeout）', () => {
  const src = read('src/emulator/adapters/jsdos.ts')
  assert.match(src, /const startAdapterOwnedTimeout = \(budgetMs: number, onTimeout: \(\) => void\)/)
  assert.match(src, /options\.onStartupActivity\?\.\(\)\n\s*\}, ADAPTER_OWNED_HEARTBEAT_MS\)/)
  // Windows 客体两段与普通 DOS 等 ci-ready 都必须走带报活的计时器，不能再直接 startActiveTimeout
  assert.match(src, /cancelGuestStartupTimeout = startAdapterOwnedTimeout\(\n\s*budgetMs,/)
  assert.match(src, /cancelGuestStartupTimeout = startAdapterOwnedTimeout\(\n\s*PLAIN_DOS_CI_BUDGET_MS,/)
  assert.equal((src.match(/cancelGuestStartupTimeout = startActiveTimeout\(/g) ?? []).length, 0)
  const ms = Number(src.match(/ADAPTER_OWNED_HEARTBEAT_MS = ([\d_]+)/)?.[1].replace(/_/g, ''))
  assert.ok(ms > 0 && ms < 60_000, '报活间隔必须远小于播放器 120 秒看门狗')
})

check('Windows 客体 ci-ready 前的 WASM 陷阱立即失败并在销毁时卸载监听器', () => {
  const src = read('src/emulator/adapters/jsdos.ts')
  assert.match(src, /window\.addEventListener\('error', guestStartupWasmErrorListener\)/)
  assert.match(src, /isWindowsGuestStartupWasmTrap\(event, fullWindowsGuest, windowsLaunchStage\)/)
  assert.match(src, /failLoad\(fmt\(rt\.jsdosRunFailed, \{ msg: detail \}\), 'runtime'\)/)
  assert.match(src, /window\.removeEventListener\('error', guestStartupWasmErrorListener\)/)
})

check('引擎脚本未到时缓住的 ROM / 系统镜像进度仍给看门狗报活（#1666 / #2623）', () => {
  const src = read('src/emulator/adapters/jsdos.ts')
  assert.match(src, /if \(engineDone && systemDone\) options\.onProgress\?\.\(progress\)\n(?:\s*\/\/.*\n)*\s*else options\.onStartupActivity\?\.\(\)/)
  assert.match(src, /if \(engineDone\) options\.onProgress\?\.\(latestSystemProgress\)\n\s*else options\.onStartupActivity\?\.\(\)/)
})

check('js-dos 主入口不论加速或同源都有限时，失败标签清理后再回退', () => {
  const src = read('src/emulator/adapters/jsdos.ts')
  const edgeMs = Number(src.match(/JSDOS_EDGE_SCRIPT_TIMEOUT_MS = ([\d_]+)/)?.[1].replace(/_/g, ''))
  const originMs = Number(src.match(/JSDOS_ENTRY_TIMEOUT_MS = ([\d_]+)/)?.[1].replace(/_/g, ''))
  assert.ok(edgeMs >= 10_000 && edgeMs < 60_000)
  assert.ok(originMs >= edgeMs && originMs < 120_000)
  assert.match(src, /loadJsdosScript\(document, `\$\{root\}js-dos\.js`, \(\) => win\.Dos, \{\n\s*timeoutMs: root === JSDOS_PATH \? JSDOS_ENTRY_TIMEOUT_MS : JSDOS_EDGE_SCRIPT_TIMEOUT_MS,/)
  assert.match(src, /if \(root === JSDOS_PATH\) throw error\n\s*console\.warn\(/)
  assert.match(src, /return loadFrom\(JSDOS_PATH\)/)
})

check('加速入口被预热判坏时主动取消脚本请求并持久化改走同源（#2756 / #2758）', () => {
  const src = read('src/emulator/adapters/jsdos.ts')
  // 只在加速入口上订阅；判坏时 abort 当前脚本，helper 会拆掉标签与超时器。
  assert.match(src, /onRuntimeEdgeBad\('jsdos', \(\) => \{\n\s*console\.warn\(/)
  assert.match(src, /controller\.abort\(new Error\('js-dos 加速入口已判坏'\)\)/)
  // 入口脚本在加速入口上失败是硬证据：持久化（不是只影响本页的 markJsdosEdgeFailed）
  const fallback = src.slice(src.indexOf('loading = loadFrom(root)'), src.indexOf('}).catch((e) => {', src.indexOf('loading = loadFrom(root)')))
  assert.match(fallback, /markRuntimeEdgeBad\('jsdos'\)/)
  assert.doesNotMatch(fallback, /markJsdosEdgeFailed\(\)/)
  // 开局前的任意失败仍只影响本页（可能是 ROM / 内存问题，不该把线路记 2 小时）
  assert.match(src, /if \(usedJsdosEdge && !readySent\) markJsdosEdgeFailed\(\)/)
  const prewarm = read('src/emulator/prewarm.ts')
  assert.match(prewarm, /function prewarmJsdos\([^)]*\) \{\n\s*watchJsdosEdge\(\)/)
  assert.match(prewarm, /export function warmJsdosCore\([^)]*\) \{\n\s*watchJsdosEdge\(\)/)
})

check('DOS 触屏键鼠失焦 / 卸载会松开，取消触控不会误点，短屏键盘可滚动', () => {
  const keyboard = read('src/emulator/DosKeyboard.tsx')
  const mouse = read('src/emulator/DosMousePad.tsx')
  assert.match(keyboard, /watchDosTouchInputFocusLoss\(input\)/)
  assert.match(mouse, /watchDosTouchInputFocusLoss\(input,\s*\(\) =>/)
  assert.match(mouse, /pointerId\.current = null/)
  assert.match(keyboard, /return \(\) => \{\n\s*stopWatching\(\)\n\s*input\.releaseAll\(\)/)
  assert.match(keyboard, /onPointerCancel: \(e: ReactPointerEvent<HTMLButtonElement>\)/)
  assert.match(keyboard, /touchAction: 'pan-y'/)
  assert.match(mouse, /watchDosTouchInputFocusLoss\(input,\s*\(\) =>/)
  assert.match(mouse, /onPointerUp=\{\(e\) => onEnd\(e, true\)\}/)
  assert.match(mouse, /onPointerCancel=\{\(e\) => onEnd\(e, false\)\}/)
  assert.match(mouse, /onLostPointerCapture=\{\(e\) => onEnd\(e, false\)\}/)
})

check('Sockdrive 存档解析器随 DOSBox worker 自带，不依赖主页面 window 全局', () => {
  const assetVersion = read('src/emulator/paths.ts').match(/JSDOS_ASSET_VERSION = '([^']+)'/)?.[1]
  assert.ok(assetVersion, '找不到 js-dos 资源版本')
  const runtimes = ['wdosbox.js', 'wdosbox-x.js', 'wdosbox-x-jspi.js']
  const encodeUint32 = (value) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255]
  const encodeEntry = (url, payload) => {
    const urlBytes = new TextEncoder().encode(url)
    return Uint8Array.from([
      ...encodeUint32(urlBytes.length), ...urlBytes,
      ...encodeUint32(payload.length), ...payload,
    ])
  }
  const payloads = [Uint8Array.from([1, 2, 3]), Uint8Array.from([9, 8])]
  const bundle = new Uint8Array([
    ...encodeEntry('https://assets.8bitgo.com/dos/game-a/', payloads[0]),
    ...encodeEntry('http://assets.8bitgo.com/dos/game-b/', payloads[1]),
  ])

  for (const runtimeName of runtimes) {
    const runtime = read(`public/jsdos/v${assetVersion}/emulators/${runtimeName}`)
    const helperStart = runtime.indexOf('function __8bitgoTraverseSockdriveChanges(')
    const helperEnd = runtime.indexOf('function emsc_extract_bundle_to_fs()', helperStart)
    assert.ok(helperStart >= 0 && helperEnd > helperStart, `${runtimeName} 缺少 worker 本地解析器`)
    assert.match(runtime, /__8bitgoTraverseSockdriveChanges\(bytes,/)
    assert.doesNotMatch(runtime, /\btraverseSockdriveChanges\(bytes,/)

    // 只给 worker 标准内置对象，不提供 window 或主线程导出的解析器。
    const workerRealm = { TextDecoder, Uint8Array }
    runInNewContext(`${runtime.slice(helperStart, helperEnd)};globalThis.parseSockdrive = __8bitgoTraverseSockdriveChanges`, workerRealm)
    const restored = []
    assert.equal(workerRealm.parseSockdrive(bundle, (url, changes) => restored.push([url, [...changes]])), true)
    assert.deepEqual(restored, [
      ['https://assets.8bitgo.com/dos/game-a/', [...payloads[0]]],
      ['http://assets.8bitgo.com/dos/game-b/', [...payloads[1]]],
    ])
    const malformed = []
    assert.equal(workerRealm.parseSockdrive(new Uint8Array([...bundle, 4, 0, 0]), (url) => malformed.push(url)), false)
    assert.deepEqual(malformed, [], '损坏层不能只回放一部分扇区差异')
    assert.equal(workerRealm.parseSockdrive(encodeEntry('file:///unsafe', payloads[0]), () => assert.fail('非 HTTP URL 不能恢复')), false)
  }
})

console.log('')
if (fails.length) {
  for (const f of fails) console.error('✗ ' + f.name + '\n' + (f.e?.stack ?? f.e))
  console.error(`\n❌ ${fails.length} 条失败 / 共 ${pass + fails.length} 条`)
  process.exit(1)
}
console.log(`✅ DOS 读档：${pass} 条全过`)
