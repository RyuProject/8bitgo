/** PSP 接入回归：平台路由、镜像识别和核心补丁不能退回整盘下载。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CACHE, staticCacheHeaders } from '../server/src/cache.js'
import { detectRom } from '../src/emulator/detect.ts'
import { setLangForRender } from '../src/services/lang.ts'
import { loadLocale } from '../src/locales/index.ts'
import { isStreamingDiscPlatform } from '../shared/streaming-disc-platforms.js'
import { isIsolatedRuntimePlatform, isolatedRuntimeRoute } from '../shared/isolated-runtime-platforms.js'
import { createVisibilityTimeout } from '../src/emulator/visibilityTimeout.ts'
import {
  canResumeRomLanguageSwitch,
  nextRomLanguageRestart,
  parsePspVariantSaveSlug,
  pspVariantSaveSlug,
} from '../src/emulator/romLanguage.ts'

// detectRom 的错误文案来自 getT()；独立 Node 回归没有入口启动时，必须先装载基准语言包。
await loadLocale('zh-Hans')
setLangForRender('zh-Hans')

const fakeFile = (name, bytes) => ({
  name,
  size: bytes.byteLength,
  slice(from = 0, to = bytes.byteLength) {
    const part = bytes.slice(from, to)
    return { arrayBuffer: async () => part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) }
  },
})

function fakeVisibilityClock() {
  let time = 0
  let visible = true
  let nextId = 0
  const timers = new Map()
  const canceledCallbacks = []
  const listeners = new Set()
  const api = {
    environment: {
      now: () => time,
      setTimeout(callback, delayMs) {
        const id = ++nextId
        timers.set(id, { at: time + delayMs, callback })
        return id
      },
      clearTimeout(id) {
        const timer = timers.get(id)
        if (timer) canceledCallbacks.push(timer.callback)
        timers.delete(id)
      },
      isVisible: () => visible,
      subscribeVisibility(callback) {
        listeners.add(callback)
        return () => listeners.delete(callback)
      },
    },
    advance(ms) {
      const end = time + ms
      while (true) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (!next || next[1].at > end) break
        time = next[1].at
        timers.delete(next[0])
        next[1].callback()
      }
      time = end
    },
    setVisible(next) {
      visible = next
      for (const listener of listeners) listener()
    },
    fireCanceled() {
      const callbacks = canceledCallbacks.splice(0)
      for (const callback of callbacks) callback()
    },
  }
  return api
}

/* ---------- 前台空闲时限：后台停留不误杀，前台仍按既定预算超时 ---------- */
{
  const clock = fakeVisibilityClock()
  let timedOut = 0
  const timeout = createVisibilityTimeout(100, () => timedOut++, clock.environment)
  clock.advance(40)
  clock.setVisible(false)
  clock.advance(10_000)
  assert.equal(timedOut, 0, '页面隐藏期间 PPSSPP 超时必须暂停')
  clock.setVisible(true)
  clock.advance(59)
  assert.equal(timedOut, 0, '返回前台只继续消耗剩余的 60ms')
  clock.advance(1)
  assert.equal(timedOut, 1, '前台剩余时限耗尽后仍必须超时')
  timeout.dispose()

  const delayedClock = fakeVisibilityClock()
  let delayedTimedOut = 0
  const delayed = createVisibilityTimeout(100, () => delayedTimedOut++, delayedClock.environment)
  delayedClock.advance(40)
  delayedClock.setVisible(false)
  delayedClock.advance(10_000)
  delayedClock.fireCanceled()
  assert.equal(delayedTimedOut, 0, '已取消但迟到的后台计时器不能耗尽前台剩余预算')
  delayedClock.setVisible(true)
  delayedClock.advance(59)
  assert.equal(delayedTimedOut, 0, '恢复前台后仍应保留隐藏前的 60ms 预算')
  delayedClock.advance(1)
  assert.equal(delayedTimedOut, 1, '后台延迟回调退出后，前台预算仍按时耗尽')
  delayed.dispose()

  const resetClock = fakeVisibilityClock()
  let resetTimedOut = 0
  const resettable = createVisibilityTimeout(100, () => resetTimedOut++, resetClock.environment)
  resetClock.advance(70)
  resettable.reset()
  resetClock.advance(99)
  assert.equal(resetTimedOut, 0, '可观测启动进度应续满空闲窗口')
  resetClock.advance(1)
  assert.equal(resetTimedOut, 1, '续期后的窗口仍有确定的截止点')
  resettable.dispose()

  const disposedClock = fakeVisibilityClock()
  let disposedTimedOut = 0
  const disposed = createVisibilityTimeout(20, () => disposedTimedOut++, disposedClock.environment)
  disposed.dispose()
  disposedClock.advance(100)
  assert.equal(disposedTimedOut, 0, '会话正常销毁后不能迟到报超时')
}

function writeIsoEntry(bytes, offset, name, extent, size, directory = false) {
  const nameBytes = name === '.' ? new Uint8Array([0]) : name === '..' ? new Uint8Array([1]) : new TextEncoder().encode(name)
  const length = 33 + nameBytes.length + (nameBytes.length % 2 === 0 ? 1 : 0)
  bytes[offset] = length
  const view = new DataView(bytes.buffer)
  view.setUint32(offset + 2, extent, true)
  view.setUint32(offset + 10, size, true)
  bytes[offset + 25] = directory ? 2 : 0
  bytes[offset + 32] = nameBytes.length
  bytes.set(nameBytes, offset + 33)
  return offset + length
}

function validPspIso() {
  const bytes = new Uint8Array(32 * 2048)
  const pvd = 16 * 2048
  bytes[pvd] = 1
  bytes.set(new TextEncoder().encode('CD001'), pvd + 1)
  bytes[pvd + 6] = 1
  bytes.set(new TextEncoder().encode('VcdromX By HJH98'), pvd + 8)
  bytes[pvd + 156] = 34
  new DataView(bytes.buffer).setUint32(pvd + 158, 20, true)
  new DataView(bytes.buffer).setUint32(pvd + 166, 2048, true)
  bytes[pvd + 181] = 2
  bytes[pvd + 188] = 1
  let at = 20 * 2048
  at = writeIsoEntry(bytes, at, '.', 20, 2048, true)
  at = writeIsoEntry(bytes, at, '..', 20, 2048, true)
  writeIsoEntry(bytes, at, 'PSP_GAME', 21, 2048, true)
  at = 21 * 2048
  at = writeIsoEntry(bytes, at, '.', 21, 2048, true)
  at = writeIsoEntry(bytes, at, '..', 20, 2048, true)
  at = writeIsoEntry(bytes, at, 'PARAM.SFO;1', 23, 32)
  writeIsoEntry(bytes, at, 'SYSDIR', 22, 2048, true)
  at = 22 * 2048
  at = writeIsoEntry(bytes, at, '.', 22, 2048, true)
  at = writeIsoEntry(bytes, at, '..', 21, 2048, true)
  writeIsoEntry(bytes, at, 'EBOOT.BIN;1', 24, 128)
  bytes.set(new Uint8Array([0, 0x50, 0x53, 0x46]), 23 * 2048)
  bytes.set(new TextEncoder().encode('~PSP'), 24 * 2048)
  return bytes
}

assert.equal(isStreamingDiscPlatform('psp'), true, 'PSP 上传必须保留裸镜像，不能进入 8BG/ZIP')
assert.equal(isIsolatedRuntimePlatform('psp'), true, 'PPSSPP pthread 必须运行在带 COOP/COEP 的顶层文档')
assert.deepEqual(isolatedRuntimeRoute('/play/psp/monster-hunter'), {
  platform: 'psp',
  slug: 'monster-hunter',
})

const iso = validPspIso()
assert.equal((await detectRom(fakeFile('game.iso', iso))).platform, 'psp', 'PSP ISO 不能被通用 .iso 规则误判成 PS1')

const cso = new Uint8Array(64)
cso.set(new TextEncoder().encode('CISO'))
const csoDetection = await detectRom(fakeFile('game.cso', cso))
assert.equal(csoDetection.platform, undefined, 'CISO 也是 PS2 可用的容器，不能再武断送进 PSP')
assert.deepEqual(csoDetection.candidates, ['psp', 'ps2'], 'CISO 必须只给 PSP / PS2 两个安全候选')

/* ---------- 多语言切换：存档隔离与异步竞态 ---------- */
assert.equal(pspVariantSaveSlug('project-diva', 'ja', 2), 'project-diva~psp-ja', 'PSP 多语言版必须隔离存档键')
assert.equal(pspVariantSaveSlug('project-diva', 'ja', 1), 'project-diva', '单语言 PSP 保留历史存档键')
assert.deepEqual(parsePspVariantSaveSlug('project-diva~psp-zh-Hans'), {
  gameSlug: 'project-diva',
  romLang: 'zh-Hans',
})
assert.deepEqual(parsePspVariantSaveSlug('not-a-marker~psp-!!!'), { gameSlug: 'not-a-marker~psp-!!!' })
assert.deepEqual(parsePspVariantSaveSlug('local:demo~psp-ja'), { gameSlug: 'local:demo~psp-ja' }, '本地文件名不能被误拆成站内语言变体')
assert.equal(nextRomLanguageRestart(null, false, 'ja'), null, '空闲页切语言只换地址，不应擅自开机')
assert.equal(nextRomLanguageRestart(null, true, 'ja'), 'ja', '运行中切语言必须等新地址后重开')
assert.equal(nextRomLanguageRestart('ja', false, 'en'), 'en', '快速连点时最后一次选择必须覆盖旧的重开目标')
assert.equal(canResumeRomLanguageSwitch({
  pending: 'ja', selected: 'ja', resolved: 'ja', romUrl: 'https://assets.example/ja.cso', checking: false,
}), true, '选择、解析结果与地址一致后才能重开')
assert.equal(canResumeRomLanguageSwitch({
  pending: 'ja', selected: 'en', resolved: 'en', romUrl: 'https://assets.example/en.cso', checking: false,
}), false, '旧的日语请求不能盖掉玩家后选的英语')
assert.equal(canResumeRomLanguageSwitch({
  pending: 'ja', selected: 'ja', resolved: 'en', romUrl: 'https://assets.example/en.cso', checking: false,
}), false, '跨语言回退不能冒充玩家选择的版本并自动重开')

const adapter = readFileSync(new URL('../src/emulator/adapters/ppsspp.ts', import.meta.url), 'utf8')
const player = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
const profileSaves = readFileSync(new URL('../src/components/profile/CloudSaves.tsx', import.meta.url), 'utf8')
const prewarm = readFileSync(new URL('../src/emulator/prewarm.ts', import.meta.url), 'utf8')
const paths = readFileSync(new URL('../src/emulator/paths.ts', import.meta.url), 'utf8')
const pspVersion = /PPSSPP_VERSION\s*=\s*'([^']+)'/.exec(paths)?.[1]
const pspGeneration = /PPSSPP_RUNTIME_GENERATION\s*=\s*'(v\d+)'/.exec(paths)?.[1]
assert.ok(pspVersion && pspGeneration, '必须有当前 PPSSPP 实体目录')
const pspFile = (name) => readFileSync(new URL('../public/ppsspp/v' + pspVersion + '/' + pspGeneration + '/' + name, import.meta.url), 'utf8')
const host = pspFile('host.js')
const audioWorklet = pspFile('audio-worklet.js')
const runtimeScript = pspFile('PPSSPPSDL.js')
const detail = readFileSync(new URL('../src/pages/GameDetailPage.tsx', import.meta.url), 'utf8')
const ssr = readFileSync(new URL('../server/src/ssr.js', import.meta.url), 'utf8')
const serverIndex = readFileSync(new URL('../server/src/index.js', import.meta.url), 'utf8')
const workerHttp = readFileSync(new URL('../worker/src/http.js', import.meta.url), 'utf8')
const workerIndex = readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8')
const workerConfig = readFileSync(new URL('../worker/wrangler.toml', import.meta.url), 'utf8')
assert.match(detail, /usesIsolatedLaunchCard = requiresIsolation && !isInlineIsolatedPlatform\(game\?\.platform\)/, '行内隔离平台应保留完整详情页')
assert.match(readFileSync(new URL('../shared/inline-isolated-platforms.js', import.meta.url), 'utf8'), /'psp'/, 'PSP 必须列入行内隔离平台')
assert.match(host, /arguments:\s*\[[\s\S]*?'--windowed'[\s\S]*?'--xres'[\s\S]*?'--yres'/, 'PSP 必须限制浏览器后备缓冲，不能继续按整块 Retina 屏渲染')
assert.match(host, /width:\s*480,\s*height:\s*272/, '性能优先档必须使用 PSP 原生画布')
assert.match(host, /width:\s*640,\s*height:\s*360/, '普通设备画布上限应为 640×360')
assert.match(host, /width:\s*720,\s*height:\s*408/, '明确高配桌面设备画布上限应为 720×408')
assert.match(host, /__ppssppAudioWorkletUrl/, 'PSP 外壳必须把独立音频线程脚本交给核心')
assert.match(host, /RUNTIME_SCRIPT = 'PPSSPPSDL\.js'/, 'v34 必须从同一不可变目录加载完整核心胶水')
assert.match(host, /CORE_ASSET_PATH = '\.\/'/, 'v34 的 Wasm 与 data 必须和桥、胶水位于同一实体目录')
assert.match(host, /return coreUrl\(path\)/, 'PPSSPP 核心资源经 coreUrl 解析：默认 v34 同源，大陆访客的 wasm / data 走加速入口')
assert.match(host, /__8bitgoPspRangeBrokerWorker = new Worker\(await workerUrlReady\)/, 'PSP 页面必须启动 Range Broker 专用 Worker')
assert.match(host, /\['mobile', 'qq-compat'\]\.includes\(profile\.id\)/, '移动浏览器与 QQ 浏览器必须启用 PPSSPP 自带触控')
assert.match(host, /TouchButtonHideSeconds = 0/, '移动端触控不能闲置几秒后自动消失')
assert.match(host, /\[TouchControls\.Portrait\][\s\S]*?DPadX = 0\.20[\s\S]*?AnalogStickY = 0\.60[\s\S]*?ActionButtonCenterX = 0\.75/, '竖屏方向键、摇杆和面键必须避开游戏画面并留在视口内')
assert.match(host, /const qqBrowser = \/\(\?:QQBrowser\|MQQBrowser\\\/\|QQ\\\/\)\/i/, 'QQ Browser 必须进入保守性能档')
assert.match(host, /id: 'qq-compat', width: 480, height: 272, separateSasThread: false/, 'QQ Browser 必须使用 PSP 原生画布并关闭额外 SAS 线程')
assert.match(host, /Promise\.race\(\[syncSaves\(\), flushDeadline\]\)/, 'PPSSPP RuntimeError 上报前必须等待有限时长的电池存档冲刷')
assert.match(runtimeScript, /var qqBrowser=\/\(\?:QQBrowser\|MQQBrowser\\\/\|QQ\\\/\)\/i/, 'Worker 画布上限必须识别 QQ Browser')
assert.match(runtimeScript, /var mobileDevice=\/Android\|iPhone\|iPad\|iPod\|Mobile\/i/, 'Worker 画布上限必须识别移动设备')
assert.match(runtimeScript, /var highEndDesktop=cores>=8&&memory>=8&&!mobileDevice&&!slow&&!qqBrowser/, '只有明确的高配桌面设备可使用最高档画布')
assert.match(runtimeScript, /maxWidth=qqBrowser\|\|mobileDevice\|\|slow\|\|low\?480:highEndDesktop\?720:640/, '核心实际绘图缓冲必须套用性能优先的三级上限')
assert.match(host, /: new URL\(path, location\.href\)\.href/, '不在加速名单里的文件仍按同目录解析')
assert.ok(paths.includes("PPSSPP_CORE_ASSET_GENERATION = '" + pspGeneration + "'"), 'Range 胶水、核心和桥必须按同一实体代次发布')
assert.match(paths, /PPSSPP_FRAME_REVISION = '\d+'/,'PPSSPP 入口 HTML 必须有独立的浏览器缓存换代号')
assert.match(adapter, /iframe\.src = ppssppFrameUrl\(\)/, 'PPSSPP iframe 必须使用可换代的入口地址')
assert.match(prewarm, /warmHttpCache\(ppssppFrameUrl\(\), options\.signal\)/, 'PSP 预热必须与 iframe 使用同一个入口地址并接受悬停取消信号')
assert.match(adapter, /MOUNT_TIMEOUT_MS = 300_000/, '大型 PSP 镜像冷启动不能被旧的 180 秒计时器误杀')
assert.match(adapter, /const refreshPendingActivity = \(\) => \{[\s\S]*?if \(entry\.activityTimeoutMs\) armPendingTimeout/, '启动响应只应在可观测进度前进时续期')
assert.match(adapter, /const read = \(\) => \{[\s\S]*?text !== lastStatusText[\s\S]*?refreshPendingActivity\(\)/, '桥的核心下载进度必须刷新启动空闲窗口')
assert.match(adapter, /message\.type === 'stream-progress'[\s\S]*?refreshPendingActivity\(\)/, 'ROM Range 字节进展必须刷新启动空闲窗口')
assert.match(host, /getPreloadedPackage[\s\S]*fetchCoreData/, 'PSP data 包网络中断后必须由桥自动重试')
assert.match(host, /attempts = 3[\s\S]*30_000/, 'PSP data 包必须有有限重试和无进度超时')
assert.match(host, /catch \(error\) \{[\s\S]*?controller\.abort\('核心资源本次下载失败，终止旧数据流'\)/, '核心 data 重试前必须中止上一条响应流')
assert.match(audioWorklet, /registerProcessor\('ppsspp-audio'/, 'PSP AudioWorklet 没有注册处理器')
assert.match(audioWorklet, /Atomics\.load[\s\S]*Atomics\.store/, 'PSP AudioWorklet 必须直接消费共享 PCM 环形缓冲')
assert.match(detail, /pspNeedsDocumentReload[\s\S]*?window\.location\.reload\(\)/, '站内跳进 PSP 详情页后必须重新请求隔离文档')
assert.ok(
  /EXPERIMENTAL_PLATFORMS\.has\(platform\.id\) && platform\.id !== 'psp'/.test(detail) ||
  /platform\.runtime === 'ppsspp'[\s\S]*?ppssppExperimental/.test(detail),
  'PSP 必须排除实验性提示或使用自己的 PPSSPP 提示，不能显示 PS2 文案',
)
assert.match(ssr, /const inlineIsolatedPlayer = data\?\.route === 'game' && isInlineIsolatedPlatform\(data\.game\?\.platform\)/, '行内隔离平台详情页必须由服务端加隔离头')
assert.match(readFileSync(new URL('../shared/inline-isolated-platforms.js', import.meta.url), 'utf8'), /'psp'/, 'PSP 必须列入服务端行内隔离平台')
assert.match(ssr, /isolatedDocument[\s\S]*?'Cross-Origin-Opener-Policy': 'same-origin'[\s\S]*?'Cross-Origin-Embedder-Policy': 'require-corp'/, 'PSP 详情页缺少 COOP/COEP')
assert.match(serverIndex, /app\.get\('\/ppsspp\/v0dbfaca'[\s\S]*?CACHE\.none[\s\S]*?v43\/index\.html\?embed=1&frame=6/, '旧 PSP bundle 的无 index 入口必须跳到当前实体运行时，不能继续 404 或命中旧缓存')
const staticHeaders = new Map()
staticCacheHeaders({ setHeader: (name, value) => staticHeaders.set(name, value) }, '/dist/client/ppsspp/v0dbfaca/v34/index.html')
assert.equal(staticHeaders.get('Cache-Control'), CACHE.engine, 'PPSSPP 入口 HTML 不能按 immutable 缓存，避免错误响应长期卡在 iframe')
assert.match(workerHttp, /'Cross-Origin-Resource-Policy', 'cross-origin'/, '隔离详情页的跨源封面会被 COEP 拦截')
assert.match(workerIndex, /PSP_RANGE_BYTES = 2 \* 1024 \* 1024/, 'PSP 边缘缓存必须与核心的 2 MiB Range 对齐')
assert.match(workerIndex, /\^\\\/roms\\\/\(\?:psx\|psp\|ps2\|gamecube\|wii\)\\\//, 'PSP 按需读盘必须进入 2 MiB 分片缓存计划')
assert.match(workerIndex, /\^\\\/roms\\\/\[\^\/\]\+\\\/\.\+/, '完整下载型 ROM 必须进入 8 MiB 分片缓存计划')
assert.match(workerIndex, /ifMatch && !contentAddressed && ifMatch !== `"\$\{version\}"`/, 'romv 分片必须拒绝不匹配的 If-Match；只有路径含内容哈希且无 romv 的 CHD 可免于 R2 ETag 比对')
assert.match(workerConfig, /image\.8bitgo\.com\/\*/, '封面域名必须经过会添加 CORP 的 R2 Worker')
assert.match(adapter, /const candidates = rankRomRoutes\(\[game, \.\.\.alternateRomUrls\(game\)\]\)[\s\S]*?selectPspRangeRoute\(candidates, probeController\.signal, probeScoredRange\)/, 'PPSSPP 必须按线路记分板排序后对冲探测当前 ROM 线路与备用线路')
assert.match(adapter, /void remoteProbe\.catch\(\(\) => \{\}\)/, '提前探测失败不能在 host-ready 前产生未处理拒绝')
assert.match(adapter, /let selected = await startRemoteProbe\(options\.game\)/, '挂盘必须等待已提前启动的探测结果')
assert.match(adapter, /if \(speculativeProbe && !probe\.rangeSupported && !probeController\.signal\.aborted\) \{[\s\S]*?remoteProbe = null[\s\S]*?selected = await startRemoteProbe\(options\.game\)/, '提前探测碰到短暂断网后，正式挂盘前必须允许补探一次')
assert.ok(/iframe\.src =[^\n]+[\s\S]*?if \(typeof options\.game === 'string' && globalThis\.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined'\) \{\s*speculativeProbe = true\s*void startRemoteProbe\(options\.game\)/.test(adapter), 'iframe 启动后应并行探测远程盘，未隔离页面不得抢拉镜像')
assert.match(adapter, /RANGE_PROBE_TIMEOUT_MS = 20_000/)
assert.match(adapter, /probeController\.abort\(\)/)
assert.match(adapter, /streamDiscSize = probe\.size/, 'Range 探测必须记下镜像总量，开始读盘时声明按需流式读取')
assert.doesNotMatch(adapter, /loaded: 2, total: probe\.size/, '探测那 2 字节不能再报成 rom 进度：速度栏会显示「1 B/s」，进度也会提前跳进 rom 段')
assert.match(adapter, /options\.onProgress\?\.\(\{ phase: 'rom', loaded, total, streaming: true \}\)/, '进入 rom 阶段时必须带镜像总量与流式标记')
assert.match(adapter, /const CORE_PROGRESS_TEXT = \/正在下载 PSP 核心资源…/, '核心资源下载进度要从桥的状态行接出来')
assert.ok(host.includes('正在下载 PSP 核心资源…') && host.includes('正在流式读取游戏'), '桥的状态文案变了，适配器的 CORE_PROGRESS_TEXT / STREAM_READ_TEXT 要跟着改')
assert.match(adapter, /phase: 'engine', ratio/, '流式启动时核心下载期间留在 engine 阶段')
assert.match(adapter, /caps\.add\('volume'\)/, 'PSP 必须提供音量（核心总输出 GainNode）')
assert.match(adapter, /caps\.add\('screenshot'\)/, 'PSP 必须提供截图（captureStream，不碰占位 canvas 的 toBlob）')
assert.match(adapter, /caps\.add\('record'\)/, 'PSP 必须提供录像（captureSources 早已给直播用）')
assert.match(adapter, /captureCanvasScreenshot\(canvas, \{ directFallback: false \}\)/)
assert.match(adapter, /window\.clearInterval\(volumeTimer\)/, '销毁时必须停掉音量守护计时器')
assert.match(adapter, /phase: 'rom', loaded, total, streaming: true/, '累计 Range 字节不能再冒充整盘下载完成度')
assert.match(adapter, /request\('mount-remote'/)
assert.match(adapter, /message\.type === 'runtime-error'/)
assert.match(adapter, /if \(bootStarted \|\| destroyed \|\| fatalReported\) return/)
assert.match(adapter, /const failSession = [\s\S]*?rejectPending\(pendingMessage\)/, 'PSP 致命错误必须终止仍在等待的桥请求')
assert.match(adapter, /if \(destroyed \|\| fatalReported\) return[\s\S]*?ready = true/, '致命错误后的迟到回复不能把会话重新标成成功')
assert.match(adapter, /ppssppFrameUrl\(\)/)
assert.match(adapter, /focusFrame\(iframe\)/, 'PSP 启动和工具栏交互后必须把键盘焦点无滚动地还给模拟器')
assert.match(adapter, /frameGamepads\(iframe\)/, 'PSP 手柄状态必须从实际运行游戏的 iframe 读取')
assert.match(adapter, /caps\.add\('saveState'\)/, 'PSP 启动后必须上报统一即时存档能力')
assert.match(adapter, /caps\.add\('remapKeys'\)/, 'PSP 启动后必须提供原生改键入口')
assert.match(player, /pspVariantSaveSlug\(gameSlugRef\.current, romLangRef\.current, romLangCountRef\.current\)/, 'PSP 多语言会话没有冻结语言专属存档键')
assert.match(player, /canResumeRomLanguageSwitch\(/, 'PSP 语言切换必须挡住旧探测结果抢跑')
assert.match(player, /loadingRomStream/, 'PSP 加载遮罩必须明确显示按需流式读取')
assert.match(player, /discStreamed/, '大镜像提示不能再谎称本局必须下载整包')
assert.match(player, /useState<'stream' \| 'download'>\('stream'\)/, 'PSP 必须默认流式传输')
assert.match(player, /<select[\s\S]*?value=\{pspLoadMode\}[\s\S]*?value="stream"[\s\S]*?value="download"/, '开始游戏旁边必须提供流式与整包两种模式')
assert.match(player, /pspLoadMode: session\.pspLoadMode/, '开局模式必须冻结在会话里，重渲染不能改变已启动的读盘路径')
assert.match(profileSaves, /parsePspVariantSaveSlug/, '个人页必须把 PSP 存档后缀还原成基础游戏链接')
assert.match(adapter, /captureSources\(\)/, 'PSP 必须把画布和声音暴露给直播链路')
assert.doesNotMatch(adapter, /fetch\s*\(options\.game/)
assert.doesNotMatch(adapter, /arrayBuffer\s*\(\)/)

assert.match(host, /FS\.filesystems\?\.IDBFS/)
assert.match(host, /FS\.mount\(idbfs/)
assert.match(host, /MEMSTICK_DIRS = \['PSP', 'PSP\/SYSTEM', 'PSP\/SAVEDATA', 'PSP\/PPSSPP_STATE', 'PSP\/GAME'\]/, '首次启动前必须准备 PPSSPP 会立即使用的标准记忆棒目录')
assert.match(host, /for \(const directory of MEMSTICK_DIRS\) FS\.mkdirTree/, '记忆棒子目录必须在 IDBFS 读完、核心 main 放行前创建')
assert.match(host, /MEMSTICK_SEED_FILES = \['PSP\/SYSTEM\/controls\.ini'\]/, '首次启动必须给先读后写的控制器配置准备空文件')
assert.match(host, /FS\.stat\(path\)[\s\S]*?FS\.writeFile\(path, new Uint8Array\(\)\)/, '控制器配置只能在缺失时创建，不能覆盖玩家已有改键')
assert.match(host, /finally \{[\s\S]*?removeRunDependency\('8bitgo-ppsspp-idbfs'\)/, '目录准备失败也不能永久卡住 PPSSPP 启动依赖')
assert.match(host, /localDisc = await openLocalDisc\(file\)/, '本地光盘必须走浏览器内的 Range 通道')
assert.doesNotMatch(host, /FS\.mount\([^\n]*WORKERFS|FS\.createLazyFile\(/, '主线程不能挂 WORKERFS，也不能用同步 XHR 的 LazyFile')
assert.match(host, /if \(!gameBootConfirmed\) return/, '本地与远程盘都必须等核心真正确认 Booted')
assert.match(host, /__ppssppRangeError/)
assert.match(host, /canvas\.width !== 300 \|\| canvas\.height !== 150/)
assert.match(host, /gameBootConfirmed/)
assert.match(host, /BOOTED_LOG_PATTERN = \/\\bBooted\\s\+\.\+\\\.\\\.\\\.\//, '远程 PSP 启动必须等待核心确认镜像已经 Booted')
assert.match(host, /print\(text\)[\s\S]*?observeCoreLog\(message\)[\s\S]*?printErr\(text\)[\s\S]*?observeCoreLog\(message\)/, 'Booted 可能走 stdout 或 stderr，两路都必须观察')
assert.match(host, /saveSyncEnabled = false/)
assert.match(host, /syncRunning/)
assert.match(host, /8bitgo-ppsspp-state/)
assert.match(host, /nativeCommand\(1\)/)
assert.match(host, /nativeCommand\(2\)/)
assert.match(host, /open-controls/)
assert.match(host, /--appendconfig=\$\{PERFORMANCE_CONFIG_PATH\}/, 'PSP 通用兼容配置必须在单游戏配置之后强制合并')
assert.match(host, /`--memstick=\$\{SAVE_ROOT\}`/, 'PSP 镜像必须与记忆棒根目录强制隔离，且长参数必须使用等号')
assert.doesNotMatch(host, /'--memstick',\s*SAVE_ROOT/, '拆开的 memstick 参数会被 PPSSPP 误认成第二个待启动文件')
assert.match(host, /VerticalSync = False/)
assert.match(host, /LowLatencyPresent = False/)
assert.match(host, /InflightFrames = 2/, '所有 PSP 游戏必须保留两帧呈现余量，不能再用单帧激进档')
assert.match(host, /FrameSkip = 0[\s\S]*AutoFrameSkip = False/, '兼容档不能靠跳帧伪造性能，否则会丢画面和操作采样')
assert.match(host, /InternalResolution = 1/, '所有 PSP 游戏必须统一使用原生 1x 内部分辨率')
assert.match(host, /SkipBufferEffects = False[\s\S]*SkipGPUReadbackMode = 0[\s\S]*HighQualityDepth = True/, '所有 PSP 游戏必须保留完整 framebuffer 效果、GPU 回读与深度精度')
assert.doesNotMatch(host, /核心没有 Range 遥测回调，使用首帧兼容判据/, 'v22 不能在真实读盘前误报运行中')
assert.match(runtimeScript, /__8bitgoCreatePspRangeXhr/, 'PSP 运行时没有接入 Emscripten Fetch 顺序预读')
assert.match(runtimeScript, /__8bitgoPspRangeWarmStats/, 'PSP 运行时缺少预读缓存诊断')
assert.match(runtimeScript, /MAX_CONCURRENCY = 4/, '快速网络必须允许四路滚动预读')
assert.match(runtimeScript, /MAX_CACHE_BYTES = 24 \* 1024 \* 1024/, 'PSP 滚动缓冲必须保留受限的 24 MiB 上限')
assert.match(runtimeScript, /demandTakeovers/, '正式读盘追上预读时必须记录并执行抢占')
assert.match(runtimeScript, /cancelQueuedAndInflight\(\)/, '正式请求抢占时必须停止其它投机请求')
assert.match(audioWorklet, /missingFrames[\s\S]*this\.recovering/, '音频欠载必须平滑衰减并报告真实缺失时长')
assert.match(host, /isOwnRuntimeFailure/, '第三方脚本异常不能再伪装成 Range 故障并终止游戏')
const runtimeInit = /onRuntimeInitialized\(\)\s*\{([\s\S]*?)\n\s*\},\n\s*onAbort/.exec(host)?.[1] ?? ''
assert.ok(runtimeInit, '必须能定位 PPSSPP onRuntimeInitialized 回调')
assert.doesNotMatch(runtimeInit, /respond\s*\(/, 'WASM 初始化完成不等于游戏已读盘，不能提前回复成功')
assert.doesNotMatch(host, /fetch\s*\(\s*(?:remote(?:\?\.)?\.url|gamePath)/)
assert.doesNotMatch(host, /fetch\s*\([^)]*(?:remote(?:\?\.)?\.url|gamePath)[^)]*\)[\s\S]{0,300}arrayBuffer\s*\(/)

const patch = readFileSync(new URL('../vendor/ppsspp/patches/0001-range-streaming.patch', import.meta.url), 'utf8')
for (const marker of [
  'EMSCRIPTEN_FETCH_SYNCHRONOUS',
  'fetch->status == 206',
  'BLOCK_BYTES = 2 * 1024 * 1024',
  'MAX_CACHE_BYTES = 96 * 1024 * 1024',
  '-sPROXY_TO_PTHREAD=1',
  '-sOFFSCREEN_FRAMEBUFFER=1',
  '-lidbfs.js',
  '__ppssppRangeProgress',
  '__ppssppRangeError',
  'If-Match',
  'If-Unmodified-Since',
  'status == 412',
  'status == 429',
  'emscripten_thread_sleep',
  'HTTP Range offset overflow',
  '#include <GLES3/gl3.h>',
  'GLboolean gl3stubInit()',
  'EMSCRIPTEN_WEBGL_CONTEXT_PROXY_ALWAYS',
  'emscripten_webgl_create_context',
  'emscripten_webgl_commit_frame',
]) {
  assert.ok(patch.includes(marker), `核心补丁缺少 ${marker}`)
}
const chdRangePatch = readFileSync(new URL('../vendor/ppsspp/patches/0007-chd-range-performance.patch', import.meta.url), 'utf8')
for (const marker of ['CHD_BLOCK_BYTES = 512 * 1024', 'blockBytes_ = CHD_BLOCK_BYTES', 'cursor / blockBytes_']) {
  assert.ok(chdRangePatch.includes(marker), `CHD Range 性能补丁缺少 ${marker}`)
}
const coldStartPatch = readFileSync(new URL('../vendor/ppsspp/patches/0008-web-cold-start.patch', import.meta.url), 'utf8')
for (const marker of ['CHD_BLOCK_BYTES = 2 * 1024 * 1024', '--exclude-file', '*/assets/debugger/*', '约 86 秒', '约 93 秒']) {
  assert.ok(coldStartPatch.includes(marker), `PSP 冷启动补丁缺少 ${marker}`)
}
const workerCanvasPatch = readFileSync(new URL('../vendor/ppsspp/patches/0009-worker-offscreen-canvas.patch', import.meta.url), 'utf8')
for (const marker of ['-sOFFSCREENCANVAS_SUPPORT=1', 'EMSCRIPTEN_WEBGL_CONTEXT_PROXY_FALLBACK', 'attrs.renderViaOffscreenBackBuffer = false']) {
  assert.ok(workerCanvasPatch.includes(marker), `Worker OffscreenCanvas 补丁缺少 ${marker}`)
}
const wasmFfmpegPatch = readFileSync(new URL('../vendor/ppsspp/patches/0010-wasm-ffmpeg.patch', import.meta.url), 'utf8')
for (const marker of ['WASM_USE_FFMPEG ?= OFF', '-DUSE_FFMPEG=$(WASM_USE_FFMPEG)', '-DFFMPEG_DIR=$(WASM_FFMPEG_DIR)']) {
  assert.ok(wasmFfmpegPatch.includes(marker), `Web FFmpeg 补丁缺少 ${marker}`)
}
assert.match(prewarm, /runtime === 'ppsspp'/, 'PSP 运行时没有接入统一预热入口')
assert.match(prewarm, /ppssppFrameUrl\(\)/, 'PSP 入口预热没有复用真实 iframe 的缓存换代地址')
assert.match(prewarm, /ppssppAsset\('PPSSPPSDL\.wasm'\)/, 'PSP 悬停没有预热 Wasm 核心')
assert.match(prewarm, /ppssppAsset\('PPSSPPSDL\.data'\)/, 'PSP 悬停没有预热 data 包')
assert.match(prewarm, /hasHoverIntent\(\) && pspCorePreloadAllowed\(\)/, 'PSP 悬停预热必须限制在真实桌面悬停和非省流网络')
{
  const { allowsPspCorePreload } = await import('../src/emulator/preloadPolicy.ts')
  assert.equal(allowsPspCorePreload({ effectiveType: '3g', rtt: 600, downlink: 1 }, false), true, '桌面慢网最需要提前取核心')
  assert.equal(allowsPspCorePreload(undefined, false), true)
  assert.equal(allowsPspCorePreload({ saveData: true }, false), false)
  assert.equal(allowsPspCorePreload({ effectiveType: '2g' }, false), false)
  assert.equal(allowsPspCorePreload({ type: 'wifi' }, true), true)
  assert.equal(allowsPspCorePreload({ type: 'cellular' }, true), false, '手机流量不提前取')
  assert.equal(allowsPspCorePreload(undefined, true), false, '手机分不清是不是流量时不取')
}

const sdlAudioPatch = readFileSync(new URL('../vendor/ppsspp/patches/0002-sdl2-pthread-audio.patch', import.meta.url), 'utf8')
assert.match(sdlAudioPatch, /this->spec\.freq = MAIN_THREAD_EM_ASM_INT/, 'SDL 采样率读取必须代理回主线程')

const pthreadAudioPatch = readFileSync(new URL('../vendor/ppsspp/patches/0003-pthread-audio-ring.patch', import.meta.url), 'utf8')
assert.match(pthreadAudioPatch, /Wasm audio bridge started/, 'PPSSPP 必须用共享环形缓冲区跨线程播放音频')
assert.match(pthreadAudioPatch, /PumpWasmAudioBridge\(\)/, 'PPSSPP 工作线程必须主动填充共享音频缓冲区')
assert.match(pthreadAudioPatch, /每帧重复设置同一个定时器只会增加 Worker 调度抖动/, 'PPSSPP 主循环不能每帧重设同一个调度器')

const proxiedWebglPatch = readFileSync(new URL('../vendor/ppsspp/patches/0004-emscripten-proxied-webgl-preloop.patch', import.meta.url), 'utf8')
assert.match(proxiedWebglPatch, /!GL\.currentContextIsProxied/, '代理 WebGL 上下文不能执行只适用于本地上下文的 VBO 预帧维护')

const webFeaturesPatch = readFileSync(new URL('../vendor/ppsspp/patches/0005-web-save-controls-bridge.patch', import.meta.url), 'utf8')
for (const marker of [
  '__ppssppBridgeSetCommand',
  '__ppssppBridgePopupOpen',
  '__ppssppNativeResult',
  'SaveState::SaveSlot(prefix, 0',
  'SaveState::LoadSlot(prefix, 0',
  'UIMessage::SHOW_CONTROL_MAPPING',
]) {
  assert.ok(webFeaturesPatch.includes(marker), `PSP 存档/改键桥补丁缺少 ${marker}`)
}

// #1791：mount 由适配器 300 秒判死，期间给播放器 120 秒看门狗报活，结束（成功 / 失败）必须停
assert.match(adapter, /const MOUNT_HEARTBEAT_MS = 15_000/)
assert.match(adapter, /const mountHeartbeat = window\.setInterval\(/, 'mount 期间要给启动看门狗报活')
assert.match(adapter, /\} finally \{\n\s*window\.clearInterval\(mountHeartbeat\)/, 'mount 结束必须停掉报活')

console.log('✔ PSP 平台、ISO/CSO 识别、隔离路由与 Range 核心约束通过')

// 两条线路同时探测时，慢线路必须取消，全部失败时仍保留失败原因。
await import('./test-psp-range-probe.mjs')
