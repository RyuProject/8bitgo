import { readFileSync } from 'node:fs'
/**
 * ROM 探测缓存的回归测试。
 *
 * 盯的是这个坑：`probeRomUrl` 以前把**所有**失败都永久缓存，包括超时和 5xx。
 * 于是一次网络抖动就能让一款 ROM 好端端躺在 R2 上的游戏，在整个单页应用会话里
 * 一直显示「游戏没有当前语言版本 / 选择 ROM 开始游戏」—— 切来切去都没用，
 * 只有整页刷新才恢复。区分「服务器说没有」和「这次没问出来」是这里的全部重点。
 *
 * 跑：cd .. && npm run test:rom-probe
 */
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

/* ---- 浏览器环境的最小桩：模块里用的是 window.setTimeout ---- */
globalThis.window = { setTimeout: setTimeout.bind(globalThis), clearTimeout: clearTimeout.bind(globalThis) }

/** 按脚本排好的响应依次回，并记下发了几次请求 */
let plan = []
let calls = 0
let methods = []
globalThis.fetch = async (_url, init = {}) => {
  calls++
  methods.push(init.method ?? 'GET')
  const step = plan.shift()
  if (!step) throw new Error('fetch 次数超出脚本预期')
  if (step.throw) throw new Error(step.throw)
  return {
    ok: step.status >= 200 && step.status < 300,
    status: step.status,
    headers: { get: (k) => step.headers?.[k.toLowerCase()] ?? null },
  }
}
const script = (...steps) => {
  plan = steps
  calls = 0
  methods = []
}

const { probeRomUrl, probeRom, clearRomProbeCache, ROM_PROBE_SUCCESS_TTL_MS, ROM_PROBE_MISS_TTL_MS, conventionalKeys, romCandidates, playbackRomCandidates, playbackRomCandidatesForSelection, romProbeExpected, dosExecutableForRom, dosSockdriveForRom, dosStartupCommandsForRom, streamedRomCandidateForSelection, versionedRomUrl, romKeysOf, unbindKeyPatch, shouldTryRomCandidateAfterUncertain, nextRomCandidateKey, slugFromKey, romUrlForKey, coverThumbKey, romMirrorUrl, getRomMirrorBase } = await import(
  fileURLToPath(new URL('../src/services/roms.ts', import.meta.url))
)
// 红宝石封面是外链：没有 -96 缩略图时必须回原图，不能把空 key 拼成资源域名根目录。
const externalCover = 'https://mms1.baidu.com/example.jpg'
assert.equal(coverThumbKey(externalCover), '')
assert.equal(romUrlForKey(coverThumbKey(externalCover), 'https://assets.8bitgo.com'), '')
assert.equal(romUrlForKey(externalCover, 'https://assets.8bitgo.com'), externalCover)
const { ROM_LANGS, normalizeRomLanguageCode, romLanguageLabel } = await import(fileURLToPath(new URL('../src/config/languages.ts', import.meta.url)))
const { romCacheKey } = await import(fileURLToPath(new URL('../src/emulator/romCache.ts', import.meta.url)))
const { chooseFasterRomRoute, chooseRomHost, clearRomHostChoice, clearRomRouteSpeedCache, ROM_ROUTE_PROBE_PATH } = await import(fileURLToPath(new URL('../src/services/romRoute.ts', import.meta.url)))
const { recordRomRouteTransfer, resetRomRouteHealth } = await import(fileURLToPath(new URL('../src/services/romRouteHealth.ts', import.meta.url)))
const { isolatedEmbedFor } = await import(fileURLToPath(new URL('../shared/isolated-embeds.js', import.meta.url)))
const { builtinWebGameFor } = await import(fileURLToPath(new URL('../shared/builtin-web-games.js', import.meta.url)))
const { gameRowToApi, dosExecutableOf, dosStartupCommandsOf, relationsInPatch, romRelationRows } = await import(fileURLToPath(new URL('../server/src/mappers.js', import.meta.url)))
// ts-loader 为了让 ROM 探测测试保持轻量，会把平台表换成空桩；补齐流式光盘真正用到的格式。
const { platformMap: testPlatformMap } = await import('@/data/platforms')
testPlatformMap.psx = { romExtensions: ['.bin', '.cue', '.iso', '.img', '.pbp', '.chd', '.zip'] }
testPlatformMap.ps2 = { romExtensions: ['.iso', '.chd', '.cso', '.zso', '.isz', '.bin', '.elf'] }
testPlatformMap.psp = { romExtensions: ['.iso', '.cso', '.chd', '.pbp', '.elf', '.prx'] }
testPlatformMap.gamecube = { romExtensions: ['.iso', '.gcm', '.rvz', '.ciso', '.gcz', '.dol', '.elf'] }
testPlatformMap.wii = { romExtensions: ['.iso', '.rvz', '.ciso', '.gcz', '.wbfs', '.wad', '.dol', '.elf'] }

let url = 0
const next = () => `https://assets.example.com/roms/nes/game-${++url}.zip`

/* ---------- PS1：后台绑定的裸 CHD 必须直接探测，不能派生不存在的 .chd.8bg ---------- */
{
  const key = 'roms/psx/world-soccer.zh-Hans.chd'
  const candidates = playbackRomCandidates({ platform: 'psx', roms: { 'zh-Hans': key } }, 'zh-Hans')
  assert.deepEqual(candidates.map((candidate) => candidate.key), [key], 'PS1 裸 CHD 绑定直接使用 R2 中已有对象，不额外请求 .chd.8bg')

  const legacyPack = 'roms/psx/gran-turismo-2.en.chd.8bg'
  const legacyCandidates = playbackRomCandidates({ platform: 'psx', roms: { en: legacyPack } }, 'zh-Hans')
  assert.deepEqual(
    legacyCandidates.map(({ key: candidateKey, derivedPacked }) => ({ key: candidateKey, derivedPacked: Boolean(derivedPacked) })),
    [
      { key: 'roms/psx/gran-turismo-2.en.chd', derivedPacked: false },
      { key: legacyPack, derivedPacked: true },
    ],
    '旧 PS1 8BG 绑定优先同目录裸 CHD，缺失时保留打包文件回退',
  )
  assert.equal(
    shouldTryRomCandidateAfterUncertain(legacyCandidates[0], legacyCandidates[1]),
    true,
    '裸 CHD 的 Range 探测不确定时仍可尝试旧 8BG 文件',
  )

  const externalPack = 'https://rom.example.com/gran-turismo-2.en.chd.8bg'
  assert.deepEqual(
    playbackRomCandidates({ platform: 'psx', roms: { en: externalPack } }, 'zh-Hans').map((candidate) => candidate.key),
    [externalPack],
    '第三方绝对地址不派生本站裸 CHD 地址',
  )

  const keys = conventionalKeys({ platform: 'psx', slug: 'demo' })
  const rawChd = keys.indexOf('roms/psx/demo.chd')
  const packedChd = keys.indexOf('roms/psx/demo.chd.8bg')
  assert.ok(rawChd >= 0 && packedChd > rawChd, '无显式绑定时，PS1 约定探测也先试可 Range 读取的裸 CHD，再保留旧 8BG 回退')
}

/* ---------- PS2 约定地址：ISO 直接给 Play!，不能让历史 ZIP 抢先 ---------- */
{
  const keys = conventionalKeys({ platform: 'ps2', slug: 'demo' })
  assert.equal(keys[0], 'roms/ps2/demo.iso', 'PS2 默认先探裸 ISO')
  assert.ok(keys.some((key) => key.endsWith('.chd')), 'PS2 也保留 Play! 支持的压缩光盘格式')
  assert.ok(!keys.some((key) => key.endsWith('.zip')), 'PS2 不能把外层 ZIP 当成光盘镜像')
}

/* ---------- PSP 约定地址：同样只探支持随机读取的裸容器 ---------- */
{
  const keys = conventionalKeys({ platform: 'psp', slug: 'demo' })
  assert.equal(keys[0], 'roms/psp/demo.iso', 'PSP 默认先探裸 ISO')
  assert.ok(keys.some((key) => key.endsWith('.cso')), 'PSP 应探 PPSSPP 支持的 CSO')
  assert.ok(!keys.some((key) => key.endsWith('.zip') || key.endsWith('.8bg')), 'PSP 不能探外层 ZIP / 8BG')
  const candidates = playbackRomCandidates({ platform: 'psp', rom: 'roms/psp/demo.cso' }, 'zh-Hans')
  assert.deepEqual(candidates.map((candidate) => candidate.key), ['roms/psp/demo.cso'], 'PSP 绑定地址不能派生 8BG')
}

/* ---------- Dolphin 约定地址：同样必须是可随机读取的裸容器 ---------- */
for (const platform of ['gamecube', 'wii']) {
  const keys = conventionalKeys({ platform, slug: 'demo' })
  assert.ok(keys[0].endsWith('.iso'), `${platform} 默认先探 ISO`)
  assert.ok(keys.some((key) => key.endsWith('.rvz')), `${platform} 应探 Dolphin 的 RVZ 容器`)
  assert.ok(!keys.some((key) => key.endsWith('.zip') || key.endsWith('.8bg')), `${platform} 不能探外层 ZIP / 8BG`)
  const candidates = playbackRomCandidates({ platform, rom: `roms/${platform}/demo.rvz` }, 'zh-Hans')
  assert.deepEqual(candidates.map((candidate) => candidate.key), [`roms/${platform}/demo.rvz`], `${platform} 绑定地址不能派生 8BG`)
}

/* ---------- 内置 Web 游戏：不依赖 ROM 根地址，也不该对自己的同源入口发 R2 HEAD ---------- */
for (const [slug, entry] of [
  ['diablo', 'https://diablo.8bitgo.com/web/diablo/'],
  ['terraria', 'https://terraria.8bitgo.com/web/terraria/'],
  ['plants-vs-zombies', 'https://pvz.8bitgo.com/web/PvZ/cn/'],
]) {
  const game = { platform: 'html5', slug }
  assert.deepEqual(conventionalKeys(game), [entry], `${slug} 应自动识别为站内 Web 游戏`)
  assert.equal(romProbeExpected(game, 'zh-Hans'), true, `${slug} 没配 VITE_ROM_BASE_URL 也应可播放`)
}
const pvz = { platform: 'html5', slug: 'plants-vs-zombies' }
assert.deepEqual(conventionalKeys(pvz, 'de'), ['https://pvz.8bitgo.com/web/PvZ/de/'], 'PvZ 德语选择必须切到德语入口')
assert.deepEqual(conventionalKeys(pvz, 'fr'), ['https://pvz.8bitgo.com/web/PvZ/fr/'], 'PvZ 法语选择必须切到法语入口')
assert.deepEqual(conventionalKeys(pvz, 'es'), ['https://pvz.8bitgo.com/web/PvZ/es/'], 'PvZ 西班牙语选择必须切到西班牙语入口')
assert.deepEqual(conventionalKeys(pvz, 'it'), ['https://pvz.8bitgo.com/web/PvZ/it/'], 'PvZ 意大利语选择必须切到意大利语入口')
assert.deepEqual(conventionalKeys(pvz, 'en'), ['https://pvz.8bitgo.com/web/PvZ/en/'], 'PvZ 英语选择必须切到英语入口')
assert.equal(isolatedEmbedFor('terraria')?.embed, 'https://terraria.8bitgo.com/web/terraria/', 'Terraria 必须通过独立 Pages 走隔离薄壳')
assert.equal(isolatedEmbedFor('diablo'), undefined, 'Diablo 不需要 COOP/COEP，保持普通详情页即可')

/* ---------- 大 ROM 的主/备用路径测速：只选完整来源，绝不混片 ---------- */
{
  let routeCalls = 0
  const routeFetch = async (requestUrl) => {
    routeCalls++
    // 快慢两边拉开到 2ms / 300ms：npm test 并行时事件循环会被堵几十毫秒，2 对 20 会在同一轮里一起触发、
    // 量出来几乎一样快，断言随机变红。下面的 timeoutMs 也相应放宽，保证慢的一边不是被超时判输的。
    const delay = String(requestUrl).includes('backup.example.com') ? 2 : 300
    const bytes = new Uint8Array(1024)
    return {
      ok: true,
      status: 206,
      body: new ReadableStream({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(bytes)
            controller.close()
          }, delay)
        },
      }),
    }
  }
  const chosen = await chooseFasterRomRoute(
    { url: 'https://primary.example.com/large.zip', size: 64 * 1024 * 1024 },
    { url: 'https://backup.example.com/large.zip', size: 64 * 1024 * 1024 },
    { fetchImpl: routeFetch, sampleBytes: 1024, timeoutMs: 2000, cacheResults: false },
  )
  assert.equal(chosen, 'backup', '备用域名样本明显更快时应整份改走备用源')
  assert.equal(routeCalls, 2, '两个不同域名各取一份小样本')

  const parentListeners = new Set()
  let parentListenerAdds = 0
  let parentListenerRemoves = 0
  const parentSignal = {
    aborted: false,
    addEventListener(type, listener) {
      if (type !== 'abort') return
      parentListenerAdds++
      parentListeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type !== 'abort') return
      parentListenerRemoves++
      parentListeners.delete(listener)
    },
  }
  await chooseFasterRomRoute(
    { url: 'https://primary-cleanup.example.com/large.zip', size: 64 * 1024 * 1024 },
    { url: 'https://backup-cleanup.example.com/large.zip', size: 64 * 1024 * 1024 },
    { fetchImpl: routeFetch, sampleBytes: 1024, timeoutMs: 2000, cacheResults: false, signal: parentSignal },
  )
  assert.equal(parentListenerAdds, 1, '双线路测速共用一次父取消监听')
  assert.equal(parentListenerRemoves, 1, '测速完成后必须移除父取消监听')
  assert.equal(parentListeners.size, 0, '多次 ROM 选路不能把取消监听留在长驻页面')

  routeCalls = 0
  assert.equal(
    await chooseFasterRomRoute(
      { url: 'https://same.example.com/a.zip', size: 64 * 1024 * 1024 },
      { url: 'https://same.example.com/b.zip', size: 64 * 1024 * 1024 },
      { fetchImpl: routeFetch, sampleBytes: 1024, cacheResults: false },
    ),
    'primary',
    '同一域名通常是同一条网络路径，不浪费双份测速流量',
  )
  assert.equal(routeCalls, 0)

  assert.equal(
    await chooseFasterRomRoute(
      { url: 'https://primary.example.com/large.zip', size: 64 * 1024 * 1024 },
      { url: 'https://backup.example.com/large.zip', size: 64 * 1024 * 1024 },
      { fetchImpl: routeFetch, hints: { saveData: true }, cacheResults: false },
    ),
    'primary',
    '省流量模式不应为了测速额外下载两个样本',
  )
  assert.equal(routeCalls, 0)
}

/* ---------- 同源主/备用文件的近期真实吞吐可复用，不重下测速样本 ---------- */
{
  resetRomRouteHealth()
  clearRomRouteSpeedCache()
  recordRomRouteTransfer('https://primary-learned.example.com/roms/game.zip', 8 * 1024 * 1024, 1000)
  recordRomRouteTransfer('https://backup-learned.example.com/roms/game.zip', 32 * 1024 * 1024, 1000)
  let calls = 0
  const chosen = await chooseFasterRomRoute(
    { url: 'https://primary-learned.example.com/roms/game.zip', size: 64 * 1024 * 1024 },
    { url: 'https://backup-learned.example.com/roms/game.zip', size: 64 * 1024 * 1024 },
    { fetchImpl: async () => { calls++; throw new Error('近期线路样本足够时不应重复测速') }, cacheResults: false },
  )
  assert.equal(chosen, 'backup', '近期真实下载证明备用域至少快 15% 时应复用该结论')
  assert.equal(calls, 0, '复用线路记分板时不应额外下载两个 ROM 样本')
  resetRomRouteHealth()
}

/* ---------- 小 ROM（NES）放开大小门槛后也测速 ---------- */
{
  let calls = 0
  const smallFetch = async (url) => {
    calls++
    const fast = url.includes('mirror')
    const bytes = new Uint8Array(512)
    /*
      慢的一边给 300ms 而不是 40ms：npm test 并行跑几十套时事件循环常被堵住几十毫秒，
      两个定时器会在同一轮里一起触发，量出来的速度几乎相等（镜像赢不了 15% 的门槛），
      这条断言就随机变红。拉开差距后结论只取决于被测逻辑，不取决于机器忙不忙。
      下面「一边挂住」那条要求 1 秒内定局，300ms 仍在预算之内。
    */
    return {
      ok: true,
      status: 206,
      body: new ReadableStream({
        start(c) { setTimeout(() => { c.enqueue(bytes); c.close() }, fast ? 1 : 300) },
      }),
    }
  }
  const small = { size: 40 * 1024 }
  assert.equal(
    await chooseFasterRomRoute(
      { url: 'https://assets.example.com/roms/nes/a.zip', ...small },
      { url: 'https://mirror.example.com/roms/nes/a.zip', ...small },
      { fetchImpl: smallFetch, cacheResults: false },
    ),
    'primary',
    '默认门槛下 40KB 的 ROM 不测速',
  )
  assert.equal(calls, 0)
  assert.equal(
    await chooseFasterRomRoute(
      { url: 'https://assets.example.com/roms/nes/a.zip', ...small },
      { url: 'https://mirror.example.com/roms/nes/a.zip', ...small },
      { fetchImpl: smallFetch, cacheResults: false, minBytes: 0, timeoutMs: 2000 },
    ),
    'backup',
    'minBytes: 0 时小 ROM 也测速，镜像更快就整局走镜像',
  )
  assert.equal(calls, 2)
  // 一边挂住不回：另一边取完样本就立即定局，不能等满超时
  const hangFetch = async (url, init) => {
    if (url.includes('mirror')) {
      return await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
    }
    return smallFetch(url)
  }
  const t0 = Date.now()
  assert.equal(
    await chooseFasterRomRoute(
      { url: 'https://assets.example.com/roms/nes/b.zip', ...small },
      { url: 'https://mirror.example.com/roms/nes/b.zip', ...small },
      { fetchImpl: hangFetch, cacheResults: false, minBytes: 0, timeoutMs: 3000 },
    ),
    'primary',
  )
  // 主域那份样本本身就要 300ms（见 smallFetch）；上限取 2 秒：仍远小于 3 秒超时，足以证明没在等镜像，
  // 又不会因为 npm test 并行时机器一时卡顿就误报。
  assert.ok(Date.now() - t0 < 2000, `主域先取完样本就应定局，不等镜像 3 秒超时（实际 ${Date.now() - t0}ms）`)
}

/* ---------- 外站双源测速缓存有界，并保留近期热点 ---------- */
{
  // 这个区块验证的是本地测速 LRU；真实传输记分板应保持空白，避免其先验绕过测速缓存。
  resetRomRouteHealth()
  clearRomRouteSpeedCache()
  let backupCalls = 0
  const response = () => new Response(new Uint8Array(1024), { status: 206 })
  const fetchImpl = async (url, init) => {
    if (new URL(url).hostname.startsWith('primary-')) {
      // 主源始终等选路器取消，不用 100ms 定时模拟慢路；避免调度暂停把两个样本都写进测速缓存并污染容量边界。
      return await new Promise((_, reject) => {
        const abort = () => reject(new Error('aborted'))
        if (init.signal.aborted) abort()
        else init.signal.addEventListener('abort', abort, { once: true })
      })
    }
    backupCalls++
    return response()
  }
  const run = (index) => chooseFasterRomRoute(
    { url: `https://primary-${index}.example.com/rom.zip`, size: 64 * 1024 * 1024 },
    { url: `https://backup-${index}.example.com/rom.zip`, size: 64 * 1024 * 1024 },
    { fetchImpl, cacheResults: true, sampleBytes: 1024, timeoutMs: 1000, minBytes: 0 },
  )

  assert.equal(await run(0), 'backup')
  for (let index = 1; index <= 127; index++) assert.equal(await run(index), 'backup')
  const beforeRefresh = backupCalls
  assert.equal(await run(0), 'backup', '容量将满时访问热点线路应刷新它的 LRU 顺序')
  assert.equal(backupCalls, beforeRefresh, '热点刷新仍应复用已有测速结果')
  assert.equal(await run(128), 'backup')
  const beforeHotHit = backupCalls
  assert.equal(await run(0), 'backup', '最近重新访问的线路仍应命中缓存')
  assert.equal(backupCalls, beforeHotHit, 'LRU 命中不应重复请求热点备用源')

  assert.equal(await run(129), 'backup', '新来源加入时应正常完成测速')
  const beforeEvictedHit = backupCalls
  assert.equal(await run(1), 'backup', '超出容量的旧线路应重新测速而非永久驻留')
  assert.equal(backupCalls, beforeEvictedHit + 1, '最久未使用的备用源应从有界缓存淘汰')
  const beforeRecentHit = backupCalls
  assert.equal(await run(129), 'backup')
  assert.equal(backupCalls, beforeRecentHit, '最新线路应留在缓存中')
  clearRomRouteSpeedCache()
  resetRomRouteHealth()
}

/* ---------- 主域 / 加速镜像的线路选择：固定小探针、有先验、可缓存 ---------- */
{
  const primary = 'https://assets.example.com'
  const mirror = 'https://cn-assets.example.com'
  const seen = []
  const timedFetch = (delays) => async (url, init) => {
    seen.push(url)
    const delay = url.startsWith(mirror) ? delays.mirror : delays.primary
    if (delay === Infinity) {
      return await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    }
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, delay)
      init.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true })
    })
    return new Response(new Uint8Array(1024))
  }
  const base = { cacheResults: false, hints: {} }
  /*
    探针用真定时器模拟延迟：npm test 并行跑时事件循环会被堵几十毫秒，快慢两边若只差几十毫秒，
    会在同一轮里一起触发、量出来一样快。所以「明显更快」拉开到 10 / 400ms；
    「快不到 15%」保持 46:50 的比例但放大到 184 / 200ms，给计时抖动留出余量。
  */
  assert.equal(await chooseRomHost(primary, mirror, { ...base, fetchImpl: timedFetch({ primary: 400, mirror: 10 }) }), 'mirror', '镜像明显更快就走镜像')
  assert.ok(seen.every((url) => url.endsWith(ROM_ROUTE_PROBE_PATH)), '测的是固定探针，不是 ROM 本身')
  assert.equal(await chooseRomHost(primary, mirror, { ...base, fetchImpl: timedFetch({ primary: 200, mirror: 184 }) }), 'primary', '默认主域时镜像要快 15% 才赢')
  assert.equal(await chooseRomHost(primary, mirror, { ...base, prefer: 'mirror', fetchImpl: timedFetch({ primary: 46, mirror: 50 }) }), 'mirror', '大陆访客默认镜像')
  assert.equal(await chooseRomHost(primary, mirror, { ...base, prefer: 'mirror', fetchImpl: timedFetch({ primary: 5, mirror: 80 }) }), 'mirror', '大陆访客不测速：主域探针再快也走镜像（探针量不出吞吐）')
  assert.equal(await chooseRomHost(primary, mirror, { ...base, prefer: 'mirror', fetchImpl: timedFetch({ primary: Infinity, mirror: Infinity }), timeoutMs: 100 }), 'mirror', '两边都测不出就用默认')
  assert.equal(await chooseRomHost(primary, mirror, { ...base, fetchImpl: timedFetch({ primary: Infinity, mirror: 20 }), timeoutMs: 2000 }), 'mirror', '主域挂住、镜像能到就走镜像')

  const t0 = Date.now()
  assert.equal(await chooseRomHost(primary, mirror, { ...base, fetchImpl: timedFetch({ primary: 10, mirror: Infinity }) }), 'primary')
  // 探针默认超时是 8 秒（HOST_PROBE_TIMEOUT_MS）；2 秒内定局就说明没在等镜像，留出并行跑测试时的卡顿余量。
  assert.ok(Date.now() - t0 < 2000, `默认方先到就定局，不等另一边 8 秒超时（实际 ${Date.now() - t0}ms）`)

  let fetched = 0
  const counting = async () => { fetched++; return new Response(new Uint8Array(8)) }
  assert.equal(await chooseRomHost(primary, mirror, { ...base, prefer: 'mirror', fetchImpl: counting, hints: { saveData: true } }), 'mirror')
  assert.equal(fetched, 0, '省流量直接用默认，不发探针')
  assert.equal(await chooseRomHost(primary, primary, { ...base, fetchImpl: counting }), 'primary')
  assert.equal(fetched, 0, '没有独立镜像时不测')

  const store = new Map()
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  const cached = { cacheResults: true, storage, hints: {} }
  assert.equal(await chooseRomHost(primary, mirror, { ...cached, fetchImpl: timedFetch({ primary: 400, mirror: 10 }) }), 'mirror')
  fetched = 0
  assert.equal(await chooseRomHost(primary, mirror, { ...cached, fetchImpl: counting }), 'mirror', '30 分钟内复用结论')
  assert.equal(fetched, 0, '复用结论不再发探针')
  // 主域赢过一次的旧结论，不能让大陆访客继续走主域（BIOS / 系统盘也读这份缓存）
  store.clear()
  clearRomHostChoice()
  assert.equal(await chooseRomHost(primary, mirror, { ...cached, fetchImpl: timedFetch({ primary: 5, mirror: 80 }) }), 'primary')
  fetched = 0
  assert.equal(await chooseRomHost(primary, mirror, { ...cached, prefer: 'mirror', fetchImpl: counting }), 'mirror', '大陆访客覆盖旧的主域结论')
  assert.equal(fetched, 0, '大陆访客不发探针')
  assert.equal(await chooseRomHost(primary, mirror, { ...cached, fetchImpl: counting }), 'mirror', '缓存里已改成镜像')

  // 明文 ROM 与 8BG 密文有不同首选域；同一 localStorage 项必须同时留住两对域名的测速结论。
  const multiStorage = new Map()
  const multiCached = { cacheResults: true, storage: {
    getItem: (key) => multiStorage.get(key) ?? null,
    setItem: (key, value) => multiStorage.set(key, value),
  }, fetchImpl: counting, hints: {} }
  const plainPrimary = 'https://rom-choice.example.com'
  const packedPrimary = 'https://download-choice.example.com'
  const sharedMirror = 'https://edge-choice.example.com'
  clearRomHostChoice()
  assert.equal(await chooseRomHost(plainPrimary, sharedMirror, { ...multiCached, prefer: 'mirror' }), 'mirror')
  assert.equal(await chooseRomHost(packedPrimary, sharedMirror, { ...multiCached, prefer: 'mirror' }), 'mirror')
  const storedChoices = JSON.parse(multiStorage.get('8bitgo.rom-host.v1'))
  assert.equal(storedChoices.choices.length, 2, '两对域名都保留在有界持久缓存中')
  clearRomHostChoice()
  assert.equal(await chooseRomHost(plainPrimary, sharedMirror, { ...multiCached, prefer: 'primary', hints: { saveData: true } }), 'mirror', '重载后恢复明文域名对结论')
  assert.equal(await chooseRomHost(packedPrimary, sharedMirror, { ...multiCached, prefer: 'primary', hints: { saveData: true } }), 'mirror', '重载后恢复密文域名对结论')
  assert.equal(fetched, 0, '恢复两对缓存时不发送探针')

  // 单页应用切换很多外链游戏时，内存线路缓存与 localStorage 都只能保留最近 32 对。
  // 触碰过的热点应继续留在内存；冷线路对从两层缓存淘汰后回到默认线路。
  const lruStorage = new Map()
  const lruCached = { ...multiCached, storage: {
    getItem: (key) => lruStorage.get(key) ?? null,
    setItem: (key, value) => lruStorage.set(key, value),
  } }
  const routePair = (index) => [`https://lru-primary-${index}.example.com`, `https://lru-mirror-${index}.example.com`]
  clearRomHostChoice()
  for (let index = 0; index < 32; index++) {
    const [routePrimary, routeMirror] = routePair(index)
    assert.equal(await chooseRomHost(routePrimary, routeMirror, { ...lruCached, prefer: 'mirror' }), 'mirror')
  }
  const [hotPrimary, hotMirror] = routePair(0)
  assert.equal(await chooseRomHost(hotPrimary, hotMirror, { ...lruCached, prefer: 'primary', hints: { saveData: true } }), 'mirror', '读取线路结论会刷新内存 LRU 热度')
  for (let index = 32; index < 40; index++) {
    const [routePrimary, routeMirror] = routePair(index)
    assert.equal(await chooseRomHost(routePrimary, routeMirror, { ...lruCached, prefer: 'mirror' }), 'mirror')
  }
  assert.equal(await chooseRomHost(hotPrimary, hotMirror, { ...lruCached, prefer: 'primary', hints: { saveData: true } }), 'mirror', '被访问过的热点在超过缓存容量后仍留在内存')
  const [coldPrimary, coldMirror] = routePair(1)
  assert.equal(await chooseRomHost(coldPrimary, coldMirror, { ...lruCached, prefer: 'primary', hints: { saveData: true } }), 'primary', '最久未使用的线路对从内存和持久缓存淘汰')
  const lruChoices = JSON.parse(lruStorage.get('8bitgo.rom-host.v1'))
  assert.equal(lruChoices.choices.length, 32, '持久缓存维持 32 对上限')
  clearRomHostChoice()
  const [latestPrimary, latestMirror] = routePair(39)
  assert.equal(await chooseRomHost(latestPrimary, latestMirror, { ...lruCached, prefer: 'primary', hints: { saveData: true } }), 'mirror', '同毫秒写入时最近线路对仍排在持久缓存前部')
  assert.equal(fetched, 0, '内存与持久缓存的 LRU 验证不发网络探针')

  const roms = readFileSync(new URL('../src/services/roms.ts', import.meta.url), 'utf8')
  assert.match(roms, /primaryRomUrl\(url, !isRomPackUrl\(key\), getRomBase\(\), getRomMirrorBase\(\)\)/, '明文与 8BG ROM 按各自首选域测速')
  assert.match(roms, /chooseRomHost\(primaryOrigin, mirrorOrigin, \{[\s\S]{0,120}?prefer: coverCdnHint\(\) === 'cn' \? 'mirror' : 'primary'/, '各线路对沿用原默认选择，大陆访客优先镜像')
  assert.doesNotMatch(roms, /MIRROR_RACE_ANY_SIZE_PLATFORMS/, '不再按平台 / 大小决定要不要测')
  assert.match(roms, /Promise\.race\(\[\s*route\.choice,[\s\S]*?ROM_HOST_WAIT_MS/, '开局对测速只做有限等待，测速本身在后台跑完')
  // 网络失败的语言锁：一次抖动 / CDN 5xx / 失速不会触发 window 'online'，被跳过的主地址必须在每轮自动重试前回到候选链，
  // 锁住的一轮整体算「没问出来」（同语言备用源 404 也不算确定缺失），放弃时也按读不到报。
  assert.match(roms, /finish\(uncertain \|\| Boolean\(langLock\), traces, Boolean\(langLock\)\)/, '语言锁下的一轮按 uncertain 进自动重试')
  assert.match(roms, /autoRetries\.current \+= 1\s*\n(?:\s*\/\*[\s\S]*?\*\/\s*\n)?\s*releaseNetworkFailedKeys\(\)\s*\n\s*timer = window\.setTimeout/, '每轮自动重试前归还网络失败跳过的 key')
  assert.match(roms, /reportProbeFailure\(game, traces, uncertain \|\| networkOnly, networkOnly\)/, '语言锁下放弃不报确定缺失')
  assert.match(roms, /const again = \(\) => \{[\s\S]{0,200}?releaseNetworkFailedKeys\(\)[\s\S]{0,80}?networkLangLock\.current = null/, '联网事件仍解锁并归还')
  const route = readFileSync(new URL('../src/services/romRoute.ts', import.meta.url), 'utf8')
  assert.match(route, /const HOST_PROBE_TIMEOUT_MS = 8000/, '探针上限要能熬过详情页刚打开时的连接争抢')
}

/* ---------- ROM 约定地址：明文优先，历史 8BG 继续回退 ---------- */
{
  const keys = conventionalKeys({ platform: 'nes', slug: 'demo' })
  assert.equal(keys[0], 'roms/nes/demo.zip', '未绑定游戏先探明文 ROM')
  assert.ok(keys.indexOf('roms/nes/demo.zip.8bg') > keys.indexOf('roms/nes/demo.zip'), '历史 8BG 约定地址仍作为回退')
  assert.equal(slugFromKey('roms/nes/super-mario-bros.nes.8bg'), 'super-mario-bros', '自动匹配要剥掉容器和 ROM 两层扩展名')
  assert.equal(slugFromKey('roms/nds/rhythm-heaven.srl'), 'rhythm-heaven', 'NDS 的 .srl 上传后也要能自动匹配游戏')
}

/* ---------- 外站 ZIP：fragment 选内层文件，ETag 也只进 fragment，不污染签名 URL ---------- */
{
  const u = 'https://files.example.com/archive.zip?token=signed#rom=folder%2Fgame.nes'
  const versioned = versionedRomUrl(u, '"etag-1"')
  assert.equal(versioned, `${u}&romv=etag-1`)
  assert.equal(romCacheKey(u), '', '无内容版本时不能缓存外站文件')
  assert.equal(romCacheKey(`${u}&v=1`), `${u}&v=1`, '管理员手工版本可作为缓存键')
  assert.equal(romCacheKey(versioned), versioned, 'ETag 版本可作为缓存键')
  script(
    { status: 405 },
    { status: 206, headers: { etag: '"etag-2"', 'content-length': '1', 'content-range': 'bytes 0-0/50000000' } },
  )
  const outcome = await probeRom(u)
  assert.equal(outcome.url, `${u}&romv=etag-2`)
  assert.equal(outcome.size, 50_000_000, 'Range 探测要取 Content-Range 总长，不能把单字节片段当作 ROM 大小')
  assert.deepEqual(methods, ['HEAD', 'GET'], 'HEAD 不可用时只用 GET Range 探一下')

  const unknown = 'https://files.example.com/archive-no-total.zip?token=signed#rom=game.nes'
  script(
    { throw: 'HEAD 被跨域策略拒绝' },
    { status: 206, headers: { 'content-length': '1' } },
  )
  assert.equal((await probeRom(unknown)).size, undefined, 'Range 响应没有 Content-Range 总长时必须返回未知大小')
}

/* ---------- 1. 服务器明确说没有 → 缓存，不重复问 ---------- */
{
  const u = next()
  script({ status: 404 })
  assert.equal(await probeRomUrl(u), '', '404 就是没有')
  assert.equal(await probeRomUrl(u), '', '再问一次仍然是没有')
  assert.equal(calls, 1, '确定性的「没有」要缓存，不该重复发请求')
}

/* ---------- 2. 没问出来 → 不缓存，下次真的会重新问 ---------- */
{
  const u = next()
  script({ status: 503 }, { status: 503 })
  assert.equal(await probeRomUrl(u), '')
  assert.equal(calls, 2, '没问出结论时当场重试一次')

  // 关键：这一次必须真的重新发请求，而不是复读上面那个失败
  script({ status: 200, headers: { etag: '"abc"' } })
  const again = await probeRomUrl(u)
  assert.ok(again.includes('romv=abc'), '网络恢复后要能探到，而不是被上一轮的失败钉死')
  assert.equal(calls, 1)
}

/* ---------- 3. 抖一下就好 → 内部重试直接救回来 ---------- */
{
  const u = next()
  script({ throw: '模拟断网' }, { status: 200, headers: { etag: 'W/"v2"' } })
  const got = await probeRomUrl(u)
  assert.ok(got.includes('romv=v2'), '第一次连不上、第二次成功，应当返回可播放地址')
  assert.equal(calls, 2)
}

/* ---------- 4. 超时（abort）也算「没问出来」 ---------- */
{
  const u = next()
  script({ throw: 'The operation was aborted' }, { throw: 'The operation was aborted' })
  assert.equal(await probeRomUrl(u), '')
  script({ status: 200, headers: { etag: '"late"' } })
  assert.ok((await probeRomUrl(u)).includes('romv=late'), '超时过的地址下次必须重新探')
}

/* ---------- 5. 200 但回的是 HTML → 确定性的假阳性，要缓存 ---------- */
{
  const u = next()
  script({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  assert.equal(await probeRomUrl(u), '', '落到 SSR 兜底路由的 HTML 不算 ROM')
  assert.equal(await probeRomUrl(u), '')
  assert.equal(calls, 1, '这是确定的结论，不用反复问')
}

/* ---------- 6. 手动清缓存 → 刚传上去的 ROM 不用刷新整页就能被认出来 ---------- */
{
  const u = next()
  script({ status: 404 })
  assert.equal(await probeRomUrl(u), '')
  clearRomProbeCache([u])
  script({ status: 200, headers: { etag: '"just-uploaded"' } })
  assert.ok((await probeRomUrl(u)).includes('romv=just-uploaded'), '清掉缓存后应重新探测')
}

/* ---------- 7. 没有 ETag 就不加 romv，避免把地址弄脏 ---------- */
{
  const u = next()
  script({ status: 200 })
  assert.equal(await probeRomUrl(u), u, '拿不到 ETag 时原样返回')
}

/* ---------- 7.1 对象覆盖后刷新旧 ETag，新上传对象也要脱离旧 404 ---------- */
{
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const replaced = next()
    script({ status: 200, headers: { etag: '"old-rom"' } })
    assert.ok((await probeRomUrl(replaced)).includes('romv=old-rom'))
    script({ status: 200, headers: { etag: '"new-rom"' } })
    assert.ok((await probeRomUrl(replaced)).includes('romv=old-rom'), '有效期内复用已知版本，避免多余 HEAD')
    assert.equal(calls, 0)
    now += ROM_PROBE_SUCCESS_TTL_MS + 1
    assert.ok((await probeRomUrl(replaced)).includes('romv=new-rom'), '同 key 覆盖后必须重新取 ETag，避免继续读旧 ROM 缓存')
    assert.equal(calls, 1)

    const published = next()
    script({ status: 404 })
    assert.equal(await probeRomUrl(published), '')
    script({ status: 200, headers: { etag: '"newly-uploaded"' } })
    assert.equal(await probeRomUrl(published), '', '短期内沿用确定的 404，避免重复探测')
    assert.equal(calls, 0)
    now += ROM_PROBE_MISS_TTL_MS + 1
    assert.ok((await probeRomUrl(published)).includes('romv=newly-uploaded'), '对象上传后短时间内应能从旧 404 恢复')
    assert.equal(calls, 1)
  } finally {
    Date.now = realNow
    clearRomProbeCache()
  }
}

/* ---------- 8. certain 要如实报上来 ---------- */
/*
  播放器的自动重试就是看这一位：certain === false 才排下一轮退避重试，
  确定性的「没有」一次都不重试（见 services/roms.ts 的 useRomUrl）。
  probeRomUrl 把它丢掉了，所以这里直接验 probeRom。
*/
{
  const u = next()
  script({ status: 404 })
  assert.deepEqual(
    await probeRom(u),
    { url: '', certain: true, reason: 'http', status: 404 },
    '404 是确定的「没有」，并把原因如实带上（诊断用）',
  )
}
{
  const u = next()
  script({ status: 503 }, { status: 503 })
  const outcome = await probeRom(u)
  assert.equal(outcome.url, '')
  assert.equal(outcome.certain, false, '5xx 是「没问出来」，播放器要靠这一位决定自动重试')
}
{
  const u = next()
  script({ throw: '模拟断网' }, { throw: '模拟断网' })
  const netOutcome = await probeRom(u)
  assert.equal(netOutcome.certain, false, '连不上同样是「没问出来」')
  assert.equal(netOutcome.reason, 'network', 'fetch 抛异常且没超时 → network（CORS / 被插件拦也走这里）')
}
{
  const u = next()
  script({ status: 200, headers: { etag: '"ok"' } })
  const outcome = await probeRom(u)
  assert.equal(outcome.certain, true)
  assert.ok(outcome.url.includes('romv=ok'))
}

/* ---------- 8.1 播放器关闭内层重试：一次超时不能在一轮里偷偷翻倍 ---------- */
{
  const u = next()
  script({ status: 503 })
  const outcome = await probeRom(u, 4000, false, { retry: false })
  assert.equal(outcome.certain, false)
  assert.equal(calls, 1, 'useRomUrl 已有外层退避时，每轮只能发一次 HEAD')
}

/* ---------- 8.2 页面切走会真正 abort 在途 HEAD ---------- */
{
  const u = next()
  const fakeFetch = globalThis.fetch
  let requestSignal
  globalThis.fetch = (_url, init = {}) => new Promise((_resolve, reject) => {
    requestSignal = init.signal
    const abort = () => reject(new DOMException('Aborted', 'AbortError'))
    if (requestSignal?.aborted) abort()
    else requestSignal?.addEventListener('abort', abort, { once: true })
  })
  const controller = new AbortController()
  const pending = probeRom(u, 10_000, false, { signal: controller.signal, retry: false })
  controller.abort()
  const outcome = await pending
  assert.equal(requestSignal?.aborted, true, '上层 signal 必须传到真实 fetch')
  assert.equal(outcome.reason, 'aborted', '切页取消不能伪装成一次 10 秒超时')
  globalThis.fetch = fakeFetch
}

/* ---------- 8.3 清缓存后，早先在途的旧 404 不能晚到并重新污染缓存 ---------- */
{
  const u = next()
  const fakeFetch = globalThis.fetch
  let finishOld
  globalThis.fetch = () => new Promise((resolve) => {
    finishOld = () => resolve({
      ok: false,
      status: 404,
      headers: { get: () => null },
    })
  })
  const oldProbe = probeRom(u, 10_000, false, { retry: false })
  clearRomProbeCache([u])
  finishOld()
  await oldProbe
  globalThis.fetch = fakeFetch

  script({ status: 200, headers: { etag: '"new-object"' } })
  assert.ok((await probeRomUrl(u)).includes('romv=new-object'), '清缓存前启动的旧请求不能把旧 404 写回来')
  assert.equal(calls, 1, '旧请求返回后仍应重新访问服务器')
}

/* ---------- 9. 语言回退链必须覆盖**全部** ROM_LANGS ---------- */
/*
  踩过的坑：这条链原本是手写的五项 [requested, 'en', 'ja', 'zh-Hans', 'zh-Hant']，
  而 ROM_LANGS 有八项 —— fr / de / es / it 永远不会被当作回退。
  后果是一款只传了西语版的游戏（超级玛丽兄弟的 es 槽就是这么来的），
  在非西语站点下报「游戏没有当前语言版本」，而那个 ROM 就躺在 R2 上。
  下面第一条是逐个语言槽的普查：以后往 ROM_LANGS 里加语言却忘了管回退链，这里会红。
*/
{
  const { romLangsOf } = await import(fileURLToPath(new URL('../src/services/roms.ts', import.meta.url)))
  assert.equal(normalizeRomLanguageCode('ko'), 'ko', '允许自定义韩语语言槽')
  assert.equal(normalizeRomLanguageCode('pt-br'), 'pt-BR', '自定义语言码按 BCP-47 规范大小写归一')
  assert.equal(normalizeRomLanguageCode('this-is-too-long'), null, '拒绝超过数据库 VARCHAR(10) 上限的语言码')
  assert.equal(normalizeRomLanguageCode('not a code'), null, '拒绝无效语言码')
  assert.equal(romLanguageLabel('ru'), 'русский', '自定义俄语槽使用俄语自身的自称')
  assert.equal(romLanguageLabel('pt-BR'), 'português (Brasil)', '带地区的自定义槽使用对应地区 locale 的自称')

  const game = { roms: { en: 'g.en.zip', 'zh-Hans': 'g.zh.zip', ko: 'g.ko.zip', 'pt-BR': 'g.pt.zip' } }
  assert.deepEqual(romLangsOf(game), ['zh-Hans', 'en', 'ko', 'pt-BR'], '内置语言保留顺序，自定义槽稳定追加')
  assert.deepEqual(romLangsOf({ slug: 'plants-vs-zombies', roms: {} }), ['zh-Hans', 'en', 'fr', 'de', 'es', 'it'], 'PvZ 语言菜单只列出已接入的语言版本')
  const undertaleLanguages = builtinWebGameFor('undertale').romLanguages
  assert.deepEqual(Object.keys(undertaleLanguages), ['zh-Hans', 'en', 'es', 'fr', 'de'], 'Undertale 语言选择器应包含五种已接入版本')
  assert.equal(undertaleLanguages.fr, 'https://8bitgo-undertale.pages.dev/web/undertale/?lang=fr', '法语版本必须使用稳定 Pages.dev 启动器')
  assert.equal(undertaleLanguages.de, 'https://8bitgo-undertale.pages.dev/web/undertale/?lang=de', '德语版本必须使用稳定 Pages.dev 启动器')
  const stoneAge = { slug: 'stone-age-online', platform: 'html5',
    rom: 'https://stoneage.8bitgo.com/?server=wss%3A%2F%2Fapi.8bitgo.com',
    roms: { en: 'https://stoneage.8bitgo.com/?server=wss%3A%2F%2Fapi.8bitgo.com' } }
  assert.deepEqual(playbackRomCandidatesForSelection(stoneAge, 'zh-Hans'), [{
    key: 'https://8bitgo-stone-age.pages.dev/?server=wss%3A%2F%2Fapi.8bitgo.com', lang: 'en',
  }], '石器时代必须固定走稳定 Pages.dev 地址，并保留统一 API WebSocket')
  assert.deepEqual(romLangsOf(stoneAge), ['en'], '石器时代只有英语版本时不显示语言选择器')
  assert.deepEqual(playbackRomCandidatesForSelection(stoneAge, 'zh-Hans', 'zh-Hans'), [{
    key: 'https://8bitgo-stone-age.pages.dev/?server=wss%3A%2F%2Fapi.8bitgo.com', lang: 'en',
  }], '旧页面残留的简体中文首选应回落到石器时代唯一英语版本')
  assert.deepEqual(romCandidates(game, 'zh-Hans', 'ko').map((candidate) => candidate.lang), ['ko', 'en', 'zh-Hans', 'pt-BR'], '玩家可选自定义槽，未显式切换时自定义 ROM 仍在回退链')
  assert.deepEqual(playbackRomCandidatesForSelection({ platform: 'psx', ...game }, 'zh-Hans', 'pt-BR').map((candidate) => candidate.lang), ['pt-BR'], '手选自定义语言不会静默回退到其它版本')

  const mapped = romRelationRows({
    roms: { ko: 'roms/nes/game.ko.zip' },
    romBackups: { ko: 'https://backup.example/game.ko.zip' },
    dosExecutables: { ko: 'KO/START.EXE' },
    dosStartupCommands: { ko: 'set LANG=KO' },
    dosSockdrives: { ko: 'sockdrive/game/ko-v1' },
  })[0]
  assert.equal(mapped.lang, 'ko', '服务端关联映射保存自定义语言键')
  assert.equal(mapped.dosExecutable, 'KO/START.EXE', 'DOS 启动配置随自定义语言槽持久化')
  assert.equal(mapped.dosSockdrive, 'sockdrive/game/ko-v1', 'Sockdrive 随自定义语言槽持久化')
}
{
  for (const slot of ROM_LANGS) {
    const game = { roms: { [slot]: `roms/nes/only-${slot}.nes` } }
    const got = romCandidates(game, 'zh-Hans')
    assert.equal(got.length, 1, `只有 ${slot} 一个槽时应该仍能回退到它，实际拿到 ${got.length} 个候选`)
    assert.equal(got[0].key, `roms/nes/only-${slot}.nes`)
    assert.equal(got[0].lang, slot)
  }
}
{
  // 站点语言的槽排最前，然后才是 en / ja / 中文，其余语言垫后
  const game = {
    roms: {
      'zh-Hans': 'roms/nes/g.zh.nes',
      en: 'roms/nes/g.en.nes',
      ja: 'roms/nes/g.ja.nes',
      es: 'roms/nes/g.es.nes',
    },
  }
  assert.deepEqual(
    romCandidates(game, 'zh-Hans').map((c) => c.lang),
    ['zh-Hans', 'en', 'ja', 'es'],
    '当前语言优先，其次 en / ja，其余语言垫后',
  )
  // 玩家在工具栏里手动选的语言优先级最高，但后面的回退要留着
  assert.deepEqual(
    romCandidates(game, 'zh-Hans', 'es').map((c) => c.lang),
    ['es', 'en', 'ja', 'zh-Hans'],
    'prefer 排第一，回退链仍在（所选槽的对象可能已经被删了）',
  )
  assert.deepEqual(
    playbackRomCandidatesForSelection({ platform: 'psp', ...game }, 'zh-Hans', 'es').map((c) => c.lang),
    ['es'],
    '玩家手动选西语时只能启动西语镜像，不能静默回退后仍声称切换成功',
  )
}
{
  // 同一个对象绑到多个槽时只探一次，别浪费 HEAD
  const game = { roms: { en: 'roms/nes/same.nes', ja: 'roms/nes/same.nes', es: 'roms/nes/same.nes' } }
  assert.equal(romCandidates(game, 'en').length, 1, '同一个 key 只保留第一次出现')
}
{
  // 同语言备用必须紧跟主地址；只有两者都失败才允许跨语言回退。
  const game = {
    roms: {
      'zh-Hans': 'https://primary.example.com/game.zip',
      en: 'roms/nes/game.en.zip',
    },
    romBackups: { 'zh-Hans': 'roms/nes/game.zh-Hans.zip' },
  }
  assert.deepEqual(
    romCandidates(game, 'zh-Hans').map(({ key, lang, backup }) => ({ key, lang, backup: Boolean(backup) })),
    [
      { key: 'https://primary.example.com/game.zip', lang: 'zh-Hans', backup: false },
      { key: 'roms/nes/game.zh-Hans.zip', lang: 'zh-Hans', backup: true },
      { key: 'roms/nes/game.en.zip', lang: 'en', backup: false },
    ],
    '同语言备用排在其它语言之前',
  )
  const candidates = romCandidates(game, 'zh-Hans')
  assert.equal(shouldTryRomCandidateAfterUncertain(candidates[0], candidates[1]), true, '主地址超时后仍尝试同语言备用')
  assert.equal(shouldTryRomCandidateAfterUncertain(candidates[1], candidates[2]), false, '备用也无法确认时停止，不把本机断网误判成跨语言缺失')
  const playback = playbackRomCandidates({ platform: 'nes', ...game }, 'zh-Hans')
  assert.deepEqual(
    playback.slice(0, 4).map(({ key, derivedPacked, backup }) => ({ key, derivedPacked: Boolean(derivedPacked), backup: Boolean(backup) })),
    [
      { key: 'https://primary.example.com/game.zip', derivedPacked: false, backup: false },
      { key: 'roms/nes/game.zh-Hans.zip', derivedPacked: false, backup: true },
      { key: 'roms/nes/game.zh-Hans.zip.8bg', derivedPacked: true, backup: true },
      { key: 'roms/nes/game.en.zip', derivedPacked: false, backup: false },
    ],
    '对象 key 自动先探明文原件，旁边的 .8bg 保留为回退；完整外链保持原样',
  )
  assert.equal(shouldTryRomCandidateAfterUncertain(playback[1], playback[2]), true, '明文备用源超时后仍应尝试它的 8BG 回退')
  assert.equal(
    nextRomCandidateKey(candidates.map((candidate) => candidate.key), candidates[0].key, new Set()),
    candidates[1].key,
    '主包真实加载失败后要切同语言备用，不能因为 HEAD 曾成功就反复打开主包',
  )
  assert.equal(
    nextRomCandidateKey(candidates.map((candidate) => candidate.key), candidates[0].key, new Set([candidates[1].key])),
    candidates[2].key,
    '备用也失败后继续往后走，且不能重新选择已经失败的 key',
  )
  assert.deepEqual(romKeysOf(game), [
    'https://primary.example.com/game.zip',
    'roms/nes/game.en.zip',
    'roms/nes/game.zh-Hans.zip',
  ], 'ROM 存储页也要把备用对象算作绑定')
  assert.deepEqual(
    unbindKeyPatch(game, 'roms/nes/game.zh-Hans.zip'),
    { romBackups: undefined },
    '从 ROM 存储页解绑备用对象时要清掉备用字段',
  )
}
{
  // 同一 ZIP 的 URL 一样，但所选语言槽必须保留，启动文件由它决定。
  const game = {
    roms: { en: 'roms/dos/shared.zip', 'zh-Hans': 'roms/dos/shared.zip' },
    dosExecutable: 'START.BAT',
    dosExecutables: { en: 'EN/RUN.BAT', 'zh-Hans': 'CN/RUN.BAT' },
    dosStartupCommands: { 'zh-Hans': 'imgmount d "./CD/HEROES2_fixed.cue" -t cdrom' },
    dosSockdrive: 'sockdrives/shared-legacy-v1',
    dosSockdrives: { en: 'sockdrives/shared-en-v2', 'zh-Hans': 'sockdrives/shared-zh-hans-v3' },
  }
  const english = romCandidates(game, 'en')[0]
  const chinese = romCandidates(game, 'zh-Hans')[0]
  assert.equal(english.key, chinese.key)
  assert.equal(dosExecutableForRom(game, english), 'EN/RUN.BAT')
  assert.equal(dosExecutableForRom(game, chinese), 'CN/RUN.BAT')
  assert.equal(dosStartupCommandsForRom(game, chinese), game.dosStartupCommands['zh-Hans'], '共用 ZIP 的中文槽独自挂载光盘')
  assert.equal(dosStartupCommandsForRom(game, english), undefined, '免 CD 英文槽不会继承中文挂盘命令')
  assert.equal(dosSockdriveForRom(game, chinese), game.dosSockdrives['zh-Hans'], '中文 ROM 只挂中文流式盘')
  assert.equal(dosSockdriveForRom(game, english), game.dosSockdrives.en, '英文 ROM 只挂英文流式盘')
  assert.equal(dosSockdriveForRom(game, { lang: 'ja' }), undefined, '出现逐语言配置后，未迁移语言走完整包而不是误挂旧全局盘')
  assert.equal(dosSockdriveForRom({ dosSockdrive: game.dosSockdrive }, { lang: 'ja' }), game.dosSockdrive, '完全没有逐语言配置的旧数据继续使用全局流式盘')

  const scarOfSky = {
    platform: 'dos',
    dosBackend: 'dosboxX',
    roms: { 'zh-Hant': 'roms/dos/scar-of-sky.zh-Hant.zip.8bg' },
    dosSockdrives: { 'zh-Hant': 'sockdrives/scar-of-sky-zh-hant-v1' },
  }
  assert.equal(
    streamedRomCandidateForSelection(scarOfSky, 'zh-Hans')?.lang,
    'zh-Hant',
    '只有繁体盘的 Win95 游戏应直接命中繁体 Sockdrive，不先 HEAD 大型回退包',
  )
  assert.equal(
    streamedRomCandidateForSelection(scarOfSky, 'zh-Hans', 'zh-Hans'),
    undefined,
    '玩家明确选择尚未迁移的语言时不能偷偷挂另一语言的 Sockdrive',
  )
  assert.equal(
    streamedRomCandidateForSelection({ ...scarOfSky, dosBackend: 'dosbox' }, 'zh-Hans'),
    undefined,
    '普通 DOSBox 不支持 Sockdrive，不能跳过整包探测',
  )
  assert.equal(dosExecutableForRom(game, { lang: 'ja' }), 'START.BAT', '未配置的语言使用原有默认入口')
  assert.equal(dosExecutableForRom(game, {}), 'START.BAT', '旧版通用 ROM 沿用默认入口')
  const fromApi = gameRowToApi(
    { slug: 'shared', title: 'Shared DOS', platform: 'dos', dos_executable: 'START.BAT' },
    { roms: game.roms, dosExecutables: game.dosExecutables, dosStartupCommands: game.dosStartupCommands, dosSockdrives: game.dosSockdrives },
  )
  assert.deepEqual(fromApi.dosExecutables, game.dosExecutables, 'API 把各语言入口送回后台编辑表单')
  assert.deepEqual(fromApi.dosStartupCommands, game.dosStartupCommands, 'API 把各语言命令送回后台编辑表单')
  assert.deepEqual(fromApi.dosSockdrives, game.dosSockdrives, 'API 把各语言流式盘送回播放器和后台')
  assert.equal(dosExecutableForRom(fromApi, chinese), 'CN/RUN.BAT')
  assert.equal(dosExecutableOf('CN\\RUN.BAT'), 'CN/RUN.BAT', '后端将 DOS 反斜杠规整为 ZIP 相对路径')
  assert.equal(dosExecutableOf('../RUN.BAT'), null, '不能把相对路径穿出 ZIP')
  assert.equal(relationsInPatch({ dosExecutables: { en: 'EN/RUN.BAT' } }).roms, true, '只更新入口时也要写 ROM 关联表')
  assert.equal(relationsInPatch({ dosStartupCommands: { 'zh-Hans': game.dosStartupCommands['zh-Hans'] } }).roms, true, '只更新挂盘命令时也要写 ROM 关联表')
  assert.equal(relationsInPatch({ romBackups: { en: 'roms/dos/shared-backup.zip' } }).roms, true, '只更新备用地址时也要写 ROM 关联表')
  assert.equal(relationsInPatch({ dosSockdrives: { en: 'sockdrives/shared-en-v2' } }).roms, true, '只更新流式盘时也要写 ROM 关联表')
  const previous = [{ lang: 'en', object_key: 'roms/dos/shared.zip', dos_executable: 'EN/RUN.BAT', dos_startup_commands: 'imgmount d "./CD/OLD.cue" -t cdrom', dos_sockdrive: 'sockdrives/shared-en-v1' }]
  assert.equal(romRelationRows({ roms: { en: 'roms/dos/shared.zip' } }, previous, true)[0].dosExecutable, 'EN/RUN.BAT', '只改 ROM 绑定且 key 不变时保留入口')
  assert.equal(romRelationRows({ roms: { en: 'roms/dos/new.zip' } }, previous, true)[0].dosExecutable, null, '换 ZIP 后旧入口不能沿用')
  assert.equal(romRelationRows({ dosExecutables: { en: 'EN/NEW.BAT' } }, previous, true)[0].dosExecutable, 'EN/NEW.BAT', '只改入口时保留 ROM key')
  assert.equal(romRelationRows({ roms: { en: 'roms/dos/shared.zip' } }, previous)[0].dosExecutable, 'EN/RUN.BAT', '旧后台整体保存相同 ROM 时不抹掉入口')
  assert.equal(romRelationRows({ roms: { en: 'roms/dos/shared.zip' }, dosExecutables: {} }, previous)[0].dosExecutable, null, '新后台明确清空入口时可删除旧值')
  assert.equal(romRelationRows({ roms: { en: 'roms/dos/shared.zip' } }, previous)[0].dosStartupCommands, previous[0].dos_startup_commands, '旧后台整体保存同一 ZIP 时保留挂盘命令')
  assert.equal(romRelationRows({ roms: { en: 'roms/dos/new.zip' } }, previous)[0].dosStartupCommands, null, '换 ZIP 后不能继承旧光盘镜像路径')
  assert.equal(romRelationRows({ dosStartupCommands: {} }, previous, true)[0].dosStartupCommands, null, '清空最后一个语言命令时可删除旧值')
  assert.equal(romRelationRows({ roms: { en: 'roms/dos/shared.zip' } }, previous)[0].dosSockdrive, previous[0].dos_sockdrive, '相同 ROM key 保留逐语言流式盘')
  assert.equal(romRelationRows({ roms: { en: 'roms/dos/new.zip' } }, previous)[0].dosSockdrive, null, '换 ROM 后不能继承旧语言流式盘')
  assert.equal(romRelationRows({ dosSockdrives: {} }, previous, true)[0].dosSockdrive, null, '可明确清空最后一个逐语言流式盘')
  assert.equal(dosStartupCommandsOf('imgmount d "./CD/DISC.cue" -t cdrom\r\n'), 'imgmount d "./CD/DISC.cue" -t cdrom', '后端规整多行挂盘命令')
  assert.throws(() => dosStartupCommandsOf('[autoexec]\nmount c .'), /不能填写/, '命令不能注入 DOSBox 配置节')
  assert.throws(
    () => dosStartupCommandsOf('imgmount d "D:\\Games\\homm2_cn\\CD\\HEROES2_fixed.cue" -t cdrom'),
    /ZIP 内的相对路径/,
    '后台不能保存站长电脑上的绝对路径，浏览器里的 DOSBox-X 看不见它',
  )
  assert.equal(
    dosStartupCommandsOf('imgmount d "CD\\HEROES2_fixed.cue" -t cdrom'),
    'imgmount d "CD\\HEROES2_fixed.cue" -t cdrom',
    'ZIP 内的 DOS 风格相对路径仍然合法',
  )
  assert.throws(
    () => dosStartupCommandsOf('imgmount d "https://files.example.com/HEROES2.cue" -t cdrom'),
    /ZIP 内的相对路径/,
    'CUE 不能绕过游戏 ZIP 读取外部 URL',
  )
}
{
  const previous = [{
    lang: 'en',
    object_key: 'https://primary.example.com/game.zip',
    backup_key: 'roms/nes/game.en.zip',
    dos_executable: null,
  }]
  assert.equal(
    romRelationRows({ roms: { en: previous[0].object_key } }, previous)[0].backupKey,
    previous[0].backup_key,
    '旧后台保存相同主地址时不能抹掉备用地址',
  )
  assert.equal(
    romRelationRows({ romBackups: { en: 'roms/nes/new-backup.zip' } }, previous, true)[0].backupKey,
    'roms/nes/new-backup.zip',
    '只改备用地址时保留主地址',
  )
  assert.equal(
    romRelationRows({ romBackups: {} }, previous, true)[0].backupKey,
    null,
    '显式空对象可清除最后一个备用地址',
  )
  assert.equal(
    romRelationRows({ roms: { en: 'roms/nes/different.zip' } }, previous)[0].backupKey,
    null,
    '换主文件时旧备用地址也要作废，避免语言包错配',
  )
  const api = gameRowToApi(
    { slug: 'backup', title: 'Backup', platform: 'nes' },
    { roms: { en: previous[0].object_key }, romBackups: { en: previous[0].backup_key } },
  )
  assert.deepEqual(api.romBackups, { en: previous[0].backup_key }, 'API 把备用地址送回播放器和后台')
}
{
  // 旧数据的无语言 rom 垫在最后，且不与语言槽重复
  const withGeneric = { rom: 'roms/nes/legacy.nes', roms: { en: 'roms/nes/g.en.nes' } }
  assert.deepEqual(
    romCandidates(withGeneric, 'fr').map((c) => c.key),
    ['roms/nes/g.en.nes', 'roms/nes/legacy.nes'],
    '通用 rom 是最后的回退',
  )
  const dup = { rom: 'roms/nes/g.en.nes', roms: { en: 'roms/nes/g.en.nes' } }
  assert.equal(romCandidates(dup, 'en').length, 1, '通用 rom 和语言槽指向同一个对象时不重复')
}

/* ---------- romProbeExpected：首帧要不要先按「正在确认」渲染 ---------- */
/*
  为什么值一组断言：这个返回值决定 useRomUrl 的**初始态**，也就是服务端渲染出来的
  那一帧。它以前只看 effectiveRomKey（后台显式绑定的语言槽），于是靠约定 key
  探测的游戏——绝大多数——首帧落到 idle，主按钮先写「选择本地 ROM」，
  effect 一跑变「正在准备在线版本…」，探完再变「开始游戏」：三段文案。

  另一半同样重要：这个判断必须在 SSR 和水合时算出同一个值，所以它只看构建时的
  VITE_ROM_BASE_URL，**不看 localStorage 覆盖**。下面最后一条锁的就是这点。
*/
{
  const bound = { slug: 'contra', platform: 'nes', roms: { en: 'roms/nes/contra.en.nes' } }
  const unbound = { slug: 'contra', platform: 'nes' }
  const external = { slug: 'x', platform: 'html5', rom: 'https://example.com/x/index.html' }
  const rooted = { slug: 'y', platform: 'html5', rom: '/games/y/index.html' }

  const saved = globalThis.__viteEnv

  // 根地址没配 = 没接云端 ROM：不该空转一帧「正在确认」
  globalThis.__viteEnv = {}
  assert.equal(romProbeExpected(bound, 'en'), false, '没配根地址时，连显式绑定也探不了')
  assert.equal(romProbeExpected(unbound, 'en'), false, '没配根地址时，约定 key 更探不了')
  // 但自带完整地址的 key 不依赖根地址
  assert.equal(romProbeExpected(external, 'en'), true, '外链 key 不需要根地址')
  assert.equal(romProbeExpected(rooted, 'en'), true, '站内绝对路径 key 不需要根地址')

  globalThis.__viteEnv = { VITE_ROM_BASE_URL: 'https://assets.example.com' }
  assert.equal(romProbeExpected(bound, 'en'), true, '有绑定、有根地址：首帧就该是「正在确认」')
  assert.equal(
    romProbeExpected(unbound, 'en'),
    true,
    '这条是这次修的正主：没有绑定记录、靠约定 key 探的游戏，首帧也必须是「正在确认」，' +
      '否则按钮会先谎报「选择本地 ROM」再改口',
  )
  assert.equal(romProbeExpected(undefined, 'en'), false, '没有游戏对象时不探')

  // localStorage 覆盖不参与判断：SSR 那一侧看不到它，参与了就是 hydration mismatch
  globalThis.__viteEnv = {}
  globalThis.localStorage = { getItem: (k) => (k === '8bitgo.rom.base' ? 'https://mine.example.com' : null) }
  assert.equal(
    romProbeExpected(unbound, 'en'),
    false,
    'localStorage 里的根地址覆盖只存在于管理员自己的浏览器；初始态不能看它，否则服务端和客户端算出两个值',
  )
  delete globalThis.localStorage

  globalThis.__viteEnv = saved
}

{
  // 加速镜像：只换主 ROM 域上的同一个对象，路径和 romv 原样保留；其余地址一律不碰
  const saved = globalThis.__viteEnv
  globalThis.__viteEnv = { VITE_ROM_BASE_URL: 'https://assets.8bitgo.com', VITE_ROM_MIRROR_URL: 'https://cn-assets.8bitgo.com/' }
  assert.equal(getRomMirrorBase(), 'https://cn-assets.8bitgo.com')
  assert.equal(
    romMirrorUrl('https://assets.8bitgo.com/roms/psp/gt.zh-Hans.chd?romv=abc-115'),
    'https://cn-assets.8bitgo.com/roms/psp/gt.zh-Hans.chd?romv=abc-115',
  )
  assert.equal(romMirrorUrl('https://image.8bitgo.com/covers/gt.webp'), '', '封面域不是 ROM 主域')
  assert.equal(romMirrorUrl('https://example.com/roms/x.chd'), '', '外链不走镜像')
  assert.equal(romMirrorUrl('/web/PvZ'), '', '站内路径不走镜像')
  assert.equal(romMirrorUrl('https://assets.8bitgo.com.evil.com/x'), '', '只认主域加路径分隔符，不认同前缀的别的域')
  // 管理员覆盖了根地址时，镜像回源的是另一个桶：不启用
  globalThis.localStorage = { getItem: (k) => (k === '8bitgo.rom.base' ? 'https://mine.example.com' : null) }
  assert.equal(getRomMirrorBase(), '')
  assert.equal(romMirrorUrl('https://mine.example.com/roms/x.chd'), '')
  delete globalThis.localStorage
  globalThis.__viteEnv = { VITE_ROM_BASE_URL: 'https://assets.8bitgo.com' }
  assert.equal(romMirrorUrl('https://assets.8bitgo.com/roms/x.chd'), '', '没配镜像就不测速')
  globalThis.__viteEnv = saved
}

console.log('✅ ROM 探测测试通过：确定没有 / 单层重试 / 真实取消 / 缓存失效竞态 / 全语言回退 / 首帧探测判定')
