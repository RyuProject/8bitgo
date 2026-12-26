/** GBA 无 WebGL / WebAssembly 时的安全运行时选择与软件画面接线。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gbaFallbackRuntime, usesBuiltInGbaHleBios } from '../src/emulator/gbaFallback.ts'
import { readGbaJs2StorageValue } from '../src/emulator/gbajs2Storage.ts'
import { createInputSourceRouter } from '../src/emulator/inputSourceRouter.ts'

assert.equal(gbaFallbackRuntime({ wasmUnavailable: false, webglUnavailable: false }), null,
  '现代浏览器继续走普通 EmulatorJS/WebGL 路径')
assert.equal(gbaFallbackRuntime({ wasmUnavailable: false, webglUnavailable: true }), 'gbajs2',
  '仅缺 WebGL 时切到 gbajs2-fix Canvas 2D 核心')
assert.equal(gbaFallbackRuntime({ wasmUnavailable: false, webglUnavailable: true, runtimeOverride: 'emulatorjs' }), 'gbajs2',
  '无 WebGL 时能力回退优先于逐游戏的 EmulatorJS 覆盖')
assert.equal(gbaFallbackRuntime({ wasmUnavailable: true, webglUnavailable: false }), 'gbajs2',
  '缺少 WebAssembly 时单机回退仍使用 gbajs2-fix')
assert.equal(gbaFallbackRuntime({ wasmUnavailable: true, webglUnavailable: true }), 'gbajs2',
  '无 WebGL 时 gbajs2-fix 的纯 JavaScript 核心可同时覆盖缺少 WebAssembly 的设备')
assert.equal(gbaFallbackRuntime({ wasmUnavailable: true, webglUnavailable: true, runtimeOverride: 'emulatorjs' }), 'gbajs2',
  '无 WebGL 时能力门禁优先于逐游戏 EmulatorJS 覆盖')
assert.equal(gbaFallbackRuntime({ wasmUnavailable: false, webglUnavailable: false, modernSyntaxUnavailable: true }), 'gbajs2',
  '只有旧语法环境也统一走 gbajs2-fix 的纯 JavaScript 核心')
assert.equal(gbaFallbackRuntime({ wasmUnavailable: false, webglUnavailable: false, modernSyntaxUnavailable: true, runtimeOverride: 'emulatorjs' }), 'gbajs2',
  '旧浏览器不能因逐游戏固定 EmulatorJS 而进入必然的语法错误')
assert.equal(usesBuiltInGbaHleBios('gba', 'mgba'), true,
  'mGBA 的内置 HLE BIOS 应免除常规 GBA 开局对外部 BIOS 的依赖')
assert.equal(usesBuiltInGbaHleBios('gba', 'gbajs2'), true,
  'gbajs2-fix 的内置 HLE BIOS 不依赖外部 BIOS 配置')
assert.equal(usesBuiltInGbaHleBios('arcade', 'mgba'), false,
  '平台与核心必须同时匹配，不能把 BIOS 规则套到其它平台')

const routedKeys = []
const inputSources = createInputSourceRouter((button, down) => routedKeys.push([button, down]))
inputSources.set('a', true, 'keyboard')
inputSources.set('a', true, 'gamepad')
inputSources.set('a', false, 'gamepad')
assert.deepEqual(routedKeys, [['a', true]], '手柄松开不能解除仍按住该键的键盘输入')
inputSources.set('a', false, 'keyboard')
assert.deepEqual(routedKeys, [['a', true], ['a', false]], '最后一个输入源松开时才通知核心')
inputSources.set('b', true, 'keyboard:KeyZ')
inputSources.set('b', true, 'keyboard:KeyX')
inputSources.set('b', false, 'keyboard:KeyZ')
assert.deepEqual(routedKeys.slice(-1), [['b', true]], '松开一个映射到同一动作的键不应释放另一个仍按住的键')
inputSources.set('b', false, 'keyboard:KeyX')
assert.deepEqual(routedKeys.slice(-1), [['b', false]], '同一动作的最后一个物理键松开时才释放核心按键')
inputSources.set('l', true, 'touch:l')
inputSources.set('l', true, 'gamepad')
inputSources.releaseSource('gamepad')
assert.deepEqual(routedKeys.slice(-1), [['l', true]], '清理手柄状态时应保留仍按住的触屏肩键')
inputSources.releaseSource('touch:l')
assert.deepEqual(routedKeys.slice(-1), [['l', false]], '触屏松开后才解除仍被持有的肩键')

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const adapter = read('../src/emulator/adapters/emulatorjs.ts')
const gbajs2 = read('../src/emulator/adapters/gbajs2.ts')
const gbaLinkCable = read('../src/emulator/gbaJs2Cable.ts')
const binjgb = read('../src/emulator/adapters/binjgb.ts')
const registry = read('../src/emulator/registry.ts')
const player = read('../src/emulator/EmulatorPlayer.tsx')
const softwareWebgl = read('../src/emulator/softwareWebgl.ts')
const platformBios = read('../src/services/platformBios.ts')

assert.match(registry, /fallbackId = gbaFallbackRuntime\(/,
  '详情页和 ROM 启动共用同一项 GBA 能力选择')
assert.match(registry, /modernSyntaxUnavailable: ctx\.gbaModernSyntaxUnavailable/,
  '详情页与 ROM 选择都把旧语法能力送入 GBA 运行时选择')
assert.match(adapter, /options\.platform === 'gba' && core === 'mgba' && typeof WebAssembly !== 'undefined'/,
  '软件 WebGL 只扩展到已选的 mGBA，不能误接其它平台核心')
assert.match(adapter, /usesBuiltInGbaHleBios\(options\.platform, core\)/,
  '常规 mGBA 必须在创建引擎 BIOS 下载任务之前应用 HLE BIOS 策略')
assert.match(adapter, /skipPlatformBios \|\| noBiosNeeded \|\| gbaUsesHleBios \? ''/,
  'mGBA HLE BIOS 开局不得探测、预热或交给引擎下载远端 GBA BIOS')
assert.match(adapter, /gbaUsesHleBios && options\.biosUrl[\s\S]*?内置 HLE BIOS/,
  '跳过远端 BIOS 时要说明 mGBA 使用内置 HLE BIOS')
assert.match(adapter, /const softwareWebglFallback = fbneoJs \|\| !webglAvailable/,
  '无 WASM 的 FBNeo 固定使用软件画面，其余仅在无法创建真实 WebGL 时启用')
assert.match(adapter, /Canvas 2D context 已创建/,
  '诊断包能区分软件画面层是否成功创建')
assert.match(adapter, /Canvas 2D context 已创建`\)\n[\s\S]{0,400}?\}, true, fbneoJs\)/,
  'mGBA 与 FBNeo 的软件画面都要挂 WebGLRenderingContext 原型：两者 legacy glue 都无条件做 instanceof 校验')
assert.match(softwareWebgl, /Object\.setPrototypeOf\(impl, webglPrototype\)/,
  'mGBA 伪上下文通过 legacy glue 的 instanceof 检查')
assert.match(softwareWebgl, /hasOwnProperty\.call\(target, prop\)/,
  'mGBA 伪上下文不会误调原型链上的原生 WebGL 方法')
assert.match(softwareWebgl, /webgl1InstanceCheck \? win\.WebGLRenderingContext\?\.prototype/,
  '实例校验开关决定是否挂 WebGL1 原型')
assert.match(player, /gbaWasmUnavailable: platform\.id === 'gba' && !webAssemblyAvailable\(\)/,
  '自动开局要把 WebAssembly 能力传给注册表')
assert.match(player, /gbaModernSyntaxUnavailable: platform\.id === 'gba' && !modernRuntimeSyntaxSupported\(\)/,
  '详情页和本地 ROM 开局都要把现代语法能力传给 GBA 运行时策略')
assert.match(player, /gbaWebglUnavailable: platform\.id === 'gba' && webglUnavailable/,
  '自动开局要把 WebGL 能力传给注册表')
assert.match(gbajs2, /installPadKeyboard\(\(action, down, _seat, code\) =>[\s\S]*?`keyboard:\$\{code\}`/,
  '本站键盘映射用物理键 code 区分同时按下的同一动作绑定')
assert.match(gbajs2, /startGamepadInput\(\(button, down\) => setKey\(button, down, 'gamepad'\)\)/,
  '手柄输入使用来源路由，松开不能清掉键盘或触屏持有的相同动作')
assert.match(gbajs2, /window\.addEventListener\('blur', releaseExtraKeys\)/,
  '窗口失焦时要松开 Q / E 肩键，避免回到游戏后持续误输入')
assert.match(gbajs2, /target\?\.isContentEditable/,
  '编辑富文本时不会误触发 Q / E 肩键')
assert.match(gbajs2, /const destroy = \(\) => \{[\s\S]*?aborter\.abort\(\)/,
  '核心销毁通过共享 AbortController 取消 ROM 传输')
assert.match(platformBios, /resolvePlatformBiosForStartup[\s\S]*?if \(cache === null\)[\s\S]*?fetchPlatformBios\(true\)/,
  'BIOS 绑定表未成功加载时绕过短退避重试一次')
assert.match(platformBios, /startupRetry[\s\S]*?startupRetry = null/,
  '并发开局共享 BIOS 配置重试，避免弱网时请求放大')
// 低能力浏览器与电缆联机共用 gbajs2-fix；其多人桥必须从核心原生串口接口结算。
assert.match(gbajs2, /openGbaLinkNetplay: \(session\) =>/,
  'gbajs2-fix 当前运行时提供电缆联机入口')
assert.match(gbajs2, /attachGbaJs2Cable\(pair\[0\], pair\[1\]\)/,
  '联机的两份核心必须连接到 gbajs2-fix 串口桥')
assert.match(gbajs2, /core\.advanceFrame\(\)/,
  '两份 gbajs2-fix 核心必须由同一帧时钟锁步推进')
assert.match(gbaLinkCable, /startMultiplayerTransfer/,
  '多人模式必须接管 gbajs2-fix 原生 linkLayer 钩子')
assert.match(gbaLinkCable, /normalOutbox/,
  '普通 8/32 位模式必须锁存两端发送值并在帧边界结算')
assert.match(gbaLinkCable, /MAX_PENDING_FRAMES/,
  '缺少串口对端时必须有界失败，不可无限卡住游戏')
assert.equal(readGbaJs2StorageValue('sram', () => ({ getItem: () => 'saved-sram' })), 'saved-sram',
  '允许存储的浏览器仍能恢复本地 SRAM')
assert.equal(readGbaJs2StorageValue('sram', () => null), null,
  'Android WebView 返回 null 存储对象时按无本地存档继续启动')
assert.equal(readGbaJs2StorageValue('sram', () => { throw new Error('存储属性不可用') }), null,
  'localStorage 属性抛错时不阻断游戏启动')
assert.equal(readGbaJs2StorageValue('sram', () => ({ getItem: () => { throw new Error('getItem 被禁用') } })), null,
  'getItem 抛错时不阻断游戏启动')
assert.match(gbajs2, /readGbaJs2StorageValue\(batteryKey\)/,
  'gbajs2-fix 在 ROM 下载后安全读取本地 SRAM')
assert.match(gbajs2, /readGbaJs2StorageValue\(legacyBatteryKey\)/,
  '旧 IodineGBA SRAM 迁移也使用安全读取')
assert.doesNotMatch(gbajs2, /localStorage\.getItem\(/,
  '适配器不留下会因 null localStorage 中断开局的直接读取')
assert.ok(gbajs2.indexOf('readGbaJs2StorageValue(batteryKey)') < gbajs2.indexOf('core.runStable()'),
  'gbajs2-fix 必须在开始运行游戏前写回旧 SRAM')
assert.match(gbajs2, /saveTimer = window\.setInterval\(updateBattery, 30_000\)/,
  'gbajs2-fix 定期把核心 SRAM 刷入本地存储')
assert.match(gbajs2, /window\.addEventListener\('pagehide', onPageHide\)/,
  'gbajs2-fix 离页与销毁时刷新 SRAM')
assert.match(binjgb, /localStorage\.getItem\(key\)/,
  'Binjgb 开局前读本地电池存档')
assert.match(binjgb, /await seedPromise[\s\S]*?module\.HEAPU8\.set\(savedRam, ptr\)/,
  'Binjgb 必须在核心开始读外部 RAM 前恢复保存的 SRAM')
assert.match(binjgb, /batteryTimer = window\.setInterval\(\(\) => \{ void flushBattery\(\) \}, 30_000\)/,
  'Binjgb 定期刷新 SRAM 并同步到已选的云存档')
assert.match(binjgb, /window\.addEventListener\('pagehide', onPageHide\)/,
  'Binjgb 离页时先抓 SRAM 再同步云端')

// 用真实 API 客户端验证：首次网络失败不会被 5 秒退避挡住开局重试，成功的空表与请求失败可区分。
globalThis.__viteEnv = { VITE_API_URL: 'same-origin' }
let biosRequests = 0
globalThis.fetch = async (input) => {
  assert.equal(String(input), '/api/platform-bios/map')
  biosRequests += 1
  if (biosRequests === 1) throw new TypeError('temporary network failure')
  return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
}
const biosService = await import('../src/services/platformBios.ts')
const biosBinding = await biosService.resolvePlatformBiosForStartup('gba')
assert.equal(biosRequests, 2, '首次读取失败后应立即共享强制重试，不受常规退避影响')
assert.deepEqual(biosBinding, { url: '', mapLoaded: true }, '成功读到空表表示确实未配置，而非网络失败')

// BIOS 网络恢复测试完成后再载入注册表：它的元数据依赖可能间接加载服务模块，不应预热上面的 fetch 桩。
const { resolveRuntime } = await import('../src/emulator/registry.ts')
assert.equal(gbaFallbackRuntime({ wasmUnavailable: true, webglUnavailable: false }), 'gbajs2',
  '无 WebAssembly 时单机回退仍固定为 gbajs2-fix')
assert.equal(resolveRuntime({ platform: 'gba', ext: 'gba', gbaModernSyntaxUnavailable: true })?.id, 'gbajs2',
  '详情页与 ROM 选择最终都应由注册表选中纯 JavaScript GBA 运行时')
assert.equal(resolveRuntime({ platform: 'gba', ext: 'gba', runtimeOverride: 'emulatorjs', gbaModernSyntaxUnavailable: true })?.id, 'gbajs2',
  '能力不兼容时逐游戏固定的 EmulatorJS 也要让位')
assert.equal(resolveRuntime({ platform: 'gba', ext: 'gba', gbaWebglUnavailable: true })?.id, 'gbajs2',
  'WebGL 不可用时，GBA 注册表选择 gbajs2-fix')
assert.equal(resolveRuntime({ platform: 'gba', ext: 'gba', gbaWasmUnavailable: true })?.id, 'gbajs2',
  'WebAssembly 不可用时，GBA 注册表仍选择 gbajs2-fix')
assert.equal(resolveRuntime({ platform: 'gba', ext: 'gba', gbaLinkNetplay: true })?.id, 'gbajs2',
  'GBA 电缆联机必须选择统一使用的 gbajs2-fix 核心')
assert.notEqual(resolveRuntime({ platform: 'gba', ext: 'gba', runtimeOverride: 'gbajs2' })?.id, 'gbajs2',
  'WebGL 可用时不能由逐游戏配置提前切入 gbajs2-fix')

console.log('✔ GBA：低能力回退与双机电缆联机统一使用 gbajs2-fix')
