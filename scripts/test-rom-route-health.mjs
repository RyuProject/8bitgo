/**
 * ROM 多线路：线路记分板 / 存在性检查对冲 / 分片按线路分配 + 慢片对冲 + 失败换线 / BIOS 可读线路。
 *
 *   npm run test:rom-route-health
 *
 * 2026-11-18《西游释厄传》浏览器实测：rom.8bitgo.com 的 HEAD 等满 4 秒超时才轮到 download.8bitgo.com（0.17 秒）；
 * 首段测速把握手和首字节算进吞吐，256KB 样本不到 3Mbps，三个 8MB 分片被压成串行下了 20 秒。
 * 这里锁住修法：几条线路读同一个 R2 对象（带同一个 romv），谁快用谁、谁坏绕开谁，但绝不把不同版本的字节拼在一起。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

globalThis.__viteEnv = {
  VITE_ROM_BASE_URL: 'https://download.example.com',
  VITE_ROM_MIRROR_URL: 'https://cn-assets.example.com',
  VITE_ROM_DOWNLOAD_URL: 'https://rom.example.com',
}
const storedValues = new Map()
const storageWrites = new Map()
globalThis.localStorage = {
  getItem: (key) => storedValues.get(key) ?? null,
  setItem: (key, value) => {
    storageWrites.set(key, (storageWrites.get(key) ?? 0) + 1)
    storedValues.set(key, String(value))
  },
  removeItem: (key) => storedValues.delete(key),
}
const windowListeners = new Map()
globalThis.window = {
  setTimeout: setTimeout.bind(globalThis),
  clearTimeout: clearTimeout.bind(globalThis),
  addEventListener: (type, listener) => {
    const listeners = windowListeners.get(type) ?? new Set()
    listeners.add(listener)
    windowListeners.set(type, listeners)
  },
  dispatchEvent: (event) => {
    for (const listener of windowListeners.get(event.type) ?? []) listener(event)
    return true
  },
}

const health = await import('../src/services/romRouteHealth.ts')
const {
  fetchBlobWithProgress, sameObjectRoutes, routeHeadersHedgeDelayMs,
  alternateRouteReprobeThresholdBytes, alternateRouteSampleTimeoutMs,
} = await import('../src/emulator/loadProgress.ts')
const { classifyRomRoute } = await import('../src/services/romHostConfig.ts')
const {
  probeRom, clearRomProbeCache, ROM_PROBE_HEDGE_MS, ROM_PROBE_CACHE_MAX_ENTRIES, ROM_PROBE_MISS_TTL_MS,
  romUrlForKey, romMirrorUrl,
} = await import('../src/services/roms.ts')
const {
  reachableRomAssetUrl, clearReachableRomOrigins, mirrorRomUrl, canonicalRomUrl, primaryRomUrl, createRomHostRouteResolver,
  rememberRomHostForUrl, alternateRomUrls,
} = await import('../src/services/romHosts.ts')
const { chooseRomHost, readCachedRomHost, clearRomHostChoice } = await import('../src/services/romRoute.ts')

let failed = 0
const check = async (name, fn) => {
  health.resetRomRouteHealth()
  clearReachableRomOrigins()
  try {
    await fn()
    console.log(`  ✅ ${name}`)
  } catch (e) {
    failed++
    console.error(`  ❌ ${name}\n     ${e.stack ?? e.message}`)
  }
}

const abortError = () => new DOMException('已取消', 'AbortError')
const headers = (map) => ({ get: (k) => map[k.toLowerCase()] ?? null })
const byteAt = (i) => i % 251
const bodyFor = (start, end) => {
  const out = new Uint8Array(end - start + 1)
  for (let i = 0; i < out.length; i++) out[i] = byteAt(start + i)
  return out
}
const delay = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(abortError()) }, { once: true })
})
/** 一直不回响应头，直到被中止 */
const hang = (signal) => new Promise((_, reject) => {
  if (signal?.aborted) return reject(abortError())
  signal?.addEventListener('abort', () => reject(abortError()), { once: true })
})

await check('明文与 8BG ROM 都能在优选域和大陆镜像间保持同一对象', async () => {
  const mirror = 'https://cn-assets.example.com'
  const base = 'https://download.example.com'
  const plain = romUrlForKey('roms/nes/demo.nes')
  const packed = romUrlForKey('roms/nes/demo.nes.8bg')
  assert.equal(plain, 'https://rom.example.com/roms/nes/demo.nes', '明文仍走站内下载优选域')
  assert.equal(packed, `${base}/roms/nes/demo.nes.8bg`, '8BG 密文首选域不改变')
  assert.equal(primaryRomUrl(plain, true), plain, '明文路线探测测实际首选域')
  assert.equal(primaryRomUrl(`${mirror}/roms/nes/demo.nes`, true), plain, '从镜像回到明文首选域')
  assert.equal(primaryRomUrl(packed, false), packed, '密文仍以基础域测速')
  assert.equal(romMirrorUrl(plain), `${mirror}/roms/nes/demo.nes`, 'rom 域明文可命中 EdgeOne 镜像')
  assert.equal(mirrorRomUrl(packed), `${mirror}/roms/nes/demo.nes.8bg`, '基础域密文可命中 EdgeOne 镜像')
  assert.equal(canonicalRomUrl(`${mirror}/roms/nes/demo.nes`), `${base}/roms/nes/demo.nes`, '切线路后缓存身份仍统一')
  assert.equal(mirrorRomUrl('https://outside.example.com/roms/demo.nes'), '', '外站 URL 不误映射')
  const failoverUrls = alternateRomUrls(`${mirror}/roms/nes/demo.nes?romv=abc`)
  assert.deepEqual(failoverUrls, [
    'https://rom.example.com/roms/nes/demo.nes?romv=abc',
    `${base}/roms/nes/demo.nes?romv=abc`,
    'https://assets.8bitgo.com/roms/nes/demo.nes?romv=abc',
  ], '优选域和镜像都失败后，应保留指向同一 R2 对象的 assets 直连线路')
  assert.deepEqual(alternateRomUrls('https://outside.example.com/roms/demo.nes'), [], '外站地址不能被改写到本站 R2')

  clearRomHostChoice()
  rememberRomHostForUrl(`${mirror}/roms/nes/demo.nes`)
  assert.equal(readCachedRomHost(base, mirror), 'mirror', '镜像命中可更新密文域名对')
  assert.equal(readCachedRomHost('https://rom.example.com', mirror), 'mirror', '镜像命中可更新明文域名对')
  clearRomHostChoice()
  rememberRomHostForUrl(plain)
  assert.equal(readCachedRomHost('https://rom.example.com', mirror), 'primary', '明文下载成功记到实际首选域')
})

await check('同一线路测速结论不会把后续游戏改写成第一个 ROM 路径', async () => {
  let selections = 0
  const resolve = createRomHostRouteResolver(async () => {
    selections++
    return 'mirror'
  })
  const firstPrimary = 'https://rom.example.com/roms/arcade/kof97.zip.8bg?romv=one'
  const firstMirror = 'https://cn-assets.example.com/roms/arcade/kof97.zip.8bg?romv=one'
  const secondPrimary = 'https://rom.example.com/roms/arcade/mslug3.zip.8bg?romv=two'
  const secondMirror = 'https://cn-assets.example.com/roms/arcade/mslug3.zip.8bg?romv=two'
  const first = resolve(firstPrimary, firstMirror)
  const second = resolve(secondPrimary, secondMirror)
  assert.ok(first && second)
  assert.equal(first.choice, second.choice, '同一对域名共享一次线路测速')
  assert.equal(await second.choice, 'mirror')
  assert.equal(first.mirror, firstMirror)
  assert.equal(second.mirror, secondMirror, '后续游戏必须保留自己的 key 与版本号')
  assert.equal(selections, 1)
})
/** 一个 206 回应；pieceDelay > 0 时正文分 4 段慢慢给，且能被中止 */
function rangeResponse(size, range, { pieceDelay = 0, pieceBytes, signal, etag } = {}) {
  const m = /bytes=(\d+)-(\d+)/.exec(range)
  const start = Number(m[1])
  const end = Math.min(Number(m[2]), size - 1)
  const bytes = bodyFor(start, end)
  const step = pieceBytes ?? Math.ceil(bytes.length / 4)
  let at = 0
  const body = new ReadableStream({
    async pull(controller) {
      if (pieceDelay) await delay(pieceDelay, signal)
      if (signal?.aborted) throw abortError()
      if (at >= bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(at, at + step))
      at += step
    },
  })
  return {
    ok: true,
    status: 206,
    headers: headers({ 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1), ...(etag ? { etag } : {}) }),
    body,
  }
}
const readAll = async (blob) => new Uint8Array(await blob.arrayBuffer())
const expectExact = (bytes, size) => {
  assert.equal(bytes.length, size, '总长度')
  for (let i = 0; i < size; i++) if (bytes[i] !== byteAt(i)) assert.fail(`第 ${i} 字节错位`)
}
const hostOf = (url) => new URL(url).host
const CHUNK = 65536
const SIZE = 4 * CHUNK

await check('启动遥测只报告匿名线路类别，并标记真实完整响应来源', async () => {
  assert.equal(classifyRomRoute('https://rom.example.com/roms/demo.zip?secret=ignored'), 'download')
  assert.equal(classifyRomRoute('https://cn-assets.example.com/roms/demo.zip'), 'mirror')
  assert.equal(classifyRomRoute('https://download.example.com/roms/demo.zip'), 'primary')
  assert.equal(classifyRomRoute('https://outside.example/roms/demo.zip'), 'external')

  const stages = []
  const blob = await fetchBlobWithProgress('https://rom.example.com/roms/demo.zip?romv=1', {
    fetchImpl: async () => new Response(new Uint8Array(1024), {
      status: 200,
      headers: { 'content-length': '1024', 'content-type': 'application/octet-stream' },
    }),
    chunkBytes: 2048,
    routeHealth: false,
    onNetworkStage: (stage, route) => stages.push([stage, route]),
  })
  assert.equal(blob.size, 1024)
  assert.deepEqual(stages, [['start', undefined], ['first-byte', undefined], ['complete', 'download']])

  const primary = 'https://rom.example.com/roms/mixed.zip?romv=1'
  const mirror = 'https://cn-assets.example.com/roms/mixed.zip?romv=1'
  const requests = []
  const mixedStages = []
  health.recordRomRouteTransfer(mirror, 100_000_000, 1000)
  const mixedBlob = await fetchBlobWithProgress(primary, {
    fetchImpl: async (url, init) => {
      requests.push(String(url))
      return rangeResponse(2 * CHUNK, init.headers.Range, {
        signal: init.signal,
        pieceDelay: String(url).startsWith(primary) ? 10 : 0,
      })
    },
    chunkBytes: CHUNK,
    maxConcurrency: 1,
    routeHealth: true,
    alternateUrls: [mirror],
    networkHints: { downlinkMbps: 100 },
    onNetworkStage: (stage, route) => mixedStages.push([stage, route]),
  })
  assert.equal(mixedBlob.size, 2 * CHUNK)
  assert.ok(requests.some((url) => url.startsWith(mirror)), `后续分片确实从另一条线路读取：${requests.join(', ')}`)
  assert.deepEqual(mixedStages.at(-1), ['complete', 'mixed'], '完成事件标出实际参与的多条线路')
})

console.log('\n一、线路记分板')

await check('响应头对冲延迟有较短默认值，并把 RTT / 慢线路历史耗时封顶', async () => {
  assert.equal(routeHeadersHedgeDelayMs(0, 0), 1500, '首次没有网络样本时最多先等 1.5 秒')
  assert.equal(routeHeadersHedgeDelayMs(300, 0), 1500, '低 RTT 不改变默认等待')
  assert.equal(routeHeadersHedgeDelayMs(700, 0), 2100, '高 RTT 仍给握手留余量')
  assert.equal(routeHeadersHedgeDelayMs(0, 1300), 1950, '已见响应头耗时按 1.5 倍估算')
  assert.equal(routeHeadersHedgeDelayMs(0, 4060), 2500, '慢线路历史耗时不能把等待推到 2.5 秒以上')
  assert.equal(routeHeadersHedgeDelayMs(1000, 3000), 2500, '动态估算有统一上限')
  assert.equal(routeHeadersHedgeDelayMs(100, 100, 5000), 5000, '测试专用覆盖值仍可强制延后对冲')
})

await check('没有记录时保持调用方的原顺序', async () => {
  const A = 'https://a.test/r.zip?romv=1'
  const B = 'https://b.test/r.zip?romv=1'
  const C = 'https://c.test/r.zip?romv=1'
  assert.deepEqual(health.rankRomRoutes([A, B, C]), [A, B, C])
})

await check('线路状态 LRU 有界且保留最近访问的热点源站', async () => {
  const key = '8bitgo.rom-route-health.v1'
  const route = (index) => `https://route-${index}.example.com/rom.zip`
  const now = Date.now()
  for (let index = 0; index < 128; index++) health.recordRomRouteTransfer(route(index), 64 * 1024, 20, now + index)
  assert.ok(health.romRouteRate(route(0), now + 128) > 0, '使用热点线路应刷新淘汰顺序')
  health.recordRomRouteTransfer(route(128), 64 * 1024, 20, now + 129)
  assert.ok(health.romRouteRate(route(0), now + 129) > 0, '热点线路应继续保留')
  assert.equal(health.romRouteRate(route(1), now + 129), undefined, '最久未使用线路应淘汰')
  assert.ok(health.romRouteRate(route(128), now + 129) > 0, '新线路应可立即参与排序')

  window.dispatchEvent({ type: 'pagehide' })
  const saved = JSON.parse(localStorage.getItem(key))
  assert.equal(Object.keys(saved).length, 128, '持久化记录也必须有界')
  assert.ok(saved['https://route-0.example.com'], '持久化保留热点源站')
  assert.equal(saved['https://route-1.example.com'], undefined, '持久化不应保留被淘汰的旧源站')
})

await check('读取旧版超量记分板后即使没有新下载也会收敛落盘', async () => {
  const key = '8bitgo.rom-route-health.v1'
  const originalStorage = globalThis.localStorage
  const originalWindow = globalThis.window
  const legacyNow = Date.now()
  const values = new Map([[key, JSON.stringify(Object.fromEntries(Array.from({ length: 200 }, (_, index) => [
    `https://legacy-${index}.example.com`,
    { rate: index + 1, rateAt: legacyNow + index, failures: 0 },
  ]))) ]])
  const listeners = new Map()
  globalThis.localStorage = {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, String(value)),
    removeItem: (name) => values.delete(name),
  }
  globalThis.window = {
    setTimeout: setTimeout.bind(globalThis),
    clearTimeout: clearTimeout.bind(globalThis),
    addEventListener: (type, listener) => {
      const group = listeners.get(type) ?? new Set()
      group.add(listener)
      listeners.set(type, group)
    },
    dispatchEvent: (event) => {
      for (const listener of listeners.get(event.type) ?? []) listener(event)
      return true
    },
  }
  let legacyHealth
  try {
    legacyHealth = await import(`../src/services/romRouteHealth.ts?legacy-lru=${Date.now()}`)
    assert.equal(legacyHealth.romRouteRate('https://legacy-0.example.com/rom.zip'), undefined,
      '加载时应丢弃最久未使用的旧线路')
    assert.ok(legacyHealth.romRouteRate('https://legacy-199.example.com/rom.zip') > 0,
      '加载时应保留最近使用的旧线路')
    window.dispatchEvent({ type: 'pagehide' })
    const saved = JSON.parse(localStorage.getItem(key))
    assert.equal(Object.keys(saved).length, 128, '仅访问旧分数后离页也应压缩旧版存储')
    assert.ok(saved['https://legacy-199.example.com'])
    assert.equal(saved['https://legacy-0.example.com'], undefined)
  } finally {
    legacyHealth?.resetRomRouteHealth()
    globalThis.localStorage = originalStorage
    globalThis.window = originalWindow
  }
})

await check('高频分片样本合并写入；离页时持久化最新线路状态', async () => {
  const A = 'https://a.test/r.zip'
  const key = '8bitgo.rom-route-health.v1'
  const before = storageWrites.get(key) ?? 0
  health.recordRomRouteTransfer(A, 1_000_000, 500)
  health.recordRomRouteTransfer(A, 1_200_000, 500)
  health.recordRomRouteTransfer(A, 1_400_000, 500)
  assert.equal(storageWrites.get(key) ?? 0, before, '每片更新只改内存，不应同步重写 localStorage')
  assert.ok(health.romRouteRate(A) > 0, '同一页的线路排序应立即看到内存中的新样本')
  window.dispatchEvent({ type: 'pagehide' })
  assert.equal(storageWrites.get(key), before + 1, '离页时把合并后的最新状态写一次')
  const saved = JSON.parse(localStorage.getItem(key))
  assert.equal(saved['https://a.test'].rateAt > 0, true)
})

await check('一次故障排到后面，连续两次熔断，任何一次成功立即恢复', async () => {
  const A = 'https://a.test/r.zip'
  const B = 'https://b.test/r.zip'
  const t = Date.now()
  health.recordRomRouteFailure(A, 'network', t)
  assert.equal(health.isRomRouteOpen(A, t), false)
  assert.deepEqual(health.rankRomRoutes([A, B], t), [B, A])
  health.recordRomRouteFailure(A, 'timeout', t + 6000)
  assert.equal(health.isRomRouteOpen(A, t + 6000), true, '连续两次故障熔断')
  assert.deepEqual(health.rankRomRoutes([A, B], t + 6000), [B, A])
  health.recordRomRouteTransfer(A, 1 << 20, 100, t + 6000)
  assert.equal(health.isRomRouteOpen(A, t + 6000), false, '成功一次就恢复')
})

await check('同一批请求一起失败只算一次（2026-11-18 明文 + 8BG 两个 HEAD 同时超时，一次开页就熔断）', async () => {
  const A = 'https://a.test/r.zip'
  const t = Date.now()
  health.recordRomRouteFailure(A, 'timeout', t)
  health.recordRomRouteFailure(A, 'timeout', t + 1)
  health.recordRomRouteFailure(A, 'network', t + 4000)
  assert.equal(health.isRomRouteOpen(A, t + 4000), false, '5 秒内的几次失败合成一次')
  health.recordRomRouteFailure(A, 'timeout', t + 5000)
  assert.equal(health.isRomRouteOpen(A, t + 5000), true, '窗口从第一次失败算起、不顺延：5 秒后的再一次照常累计')
})

await check('熔断只是排到最后，不从候选里删掉', async () => {
  const A = 'https://a.test/r.zip'
  const B = 'https://b.test/r.zip'
  const t = Date.now()
  for (const url of [A, B]) {
    health.recordRomRouteFailure(url, 'network', t - 6000)
    health.recordRomRouteFailure(url, 'network', t)
    assert.equal(health.isRomRouteOpen(url, t), true)
  }
  assert.deepEqual(health.rankRomRoutes([A, B], t), [A, B], '全部熔断时仍按原顺序全部给出')
})

await check('真实吞吐快 15% 以上才越过排在前面的线路', async () => {
  const A = 'https://a.test/r.zip'
  const B = 'https://b.test/r.zip'
  health.recordRomRouteTransfer(A, 1_000_000, 1000)
  health.recordRomRouteTransfer(B, 1_100_000, 1000)
  assert.deepEqual(health.rankRomRoutes([A, B]), [A, B], '只快 10%：不换')
  health.resetRomRouteHealth()
  health.recordRomRouteTransfer(A, 1_000_000, 1000)
  health.recordRomRouteTransfer(B, 4_000_000, 1000)
  assert.deepEqual(health.rankRomRoutes([A, B]), [B, A])
})

await check('计时分辨率以下的 64 KiB 缓冲突发不能参与线路切换或记分', async () => {
  assert.equal(health.romRouteSampleMbps(64 * 1024, 1), null, '1 ms 内读到的首段可能早已缓冲，不是可信吞吐')
  assert.ok(health.romRouteSampleMbps(64 * 1024, 250) < 2.1, '已缓冲正文仍按请求总耗时保守估算，不会得到数百 Mbps')
  assert.equal(health.romRouteSampleMbps(64 * 1024 - 1, 100), null, '少于 64 KiB 的样本不参与比较')
  assert.equal(health.romRouteSampleMbps(64 * 1024, health.ROUTE_MIN_SAMPLE_MS), 64 * 1024 * 8 / (20 * 1000))
  const candidate = 'https://buffered.example.com/rom.zip'
  health.recordRomRouteTransfer(candidate, 64 * 1024, 1)
  assert.equal(health.romRouteRate(candidate), undefined, '同一无效样本也不能污染后续开局的记分板')
  const src = readFileSync(new URL('../src/emulator/loadProgress.ts', import.meta.url), 'utf8')
  assert.match(src, /const measuredMbps = romRouteSampleMbps\(loaded, comparisonElapsedMs\)[\s\S]*?if \(measuredMbps === null\) return null/,
    '备用线路只有通过共享样本门槛才可用于抢先换线')
  assert.match(src, /const comparisonElapsedMs = Math\.max\(1, sampledAt - requestStartedAt\)/,
    '正文抢在响应头前缓冲时也必须计入请求耗时，避免虚报线速')
})

await check('弱网备用线路复测不再额外等 512 KiB', async () => {
  assert.equal(alternateRouteReprobeThresholdBytes({ effectiveType: '3g' }), 128 * 1024, '3G 用一个弱网首样本就复测')
  assert.equal(alternateRouteReprobeThresholdBytes({ downlinkMbps: 1.2 }), 128 * 1024, '已知低带宽同样缩短复测')
  assert.equal(alternateRouteReprobeThresholdBytes({ effectiveType: '4g', downlinkMbps: 12 }), 512 * 1024, '普通快网保留较长间隔，避免探测噪声')
  assert.equal(alternateRouteSampleTimeoutMs({ effectiveType: '3g', downlinkMbps: 1.35 }), 3500, '3G 给低速备用线路足够时间读满 64 KiB')
  assert.equal(alternateRouteSampleTimeoutMs({ effectiveType: '4g', downlinkMbps: 12 }), 1500, '高速网络不增加探测等待')
  assert.equal(alternateRouteSampleTimeoutMs({ saveData: true, effectiveType: '4g' }), 1500, '省流量模式不延长被禁用的额外探测')
  const src = readFileSync(new URL('../src/emulator/loadProgress.ts', import.meta.url), 'utf8')
  assert.match(src, /routeSampleBytes - alternateProbeBytes < alternateReprobeThresholdBytes/,
    '分片重测闸门必须使用按网络能力计算的阈值')
})

await check('分片负载分摊沿用故障折扣，不让稍快但近期失败的线路反超', async () => {
  const A = 'https://a.test/x.zip?romv=1'
  const B = 'https://b.test/x.zip?romv=1'
  // B 的原始测速比 A 快 50%，但近期失败折扣后低于 A；首片也会把 A 的实测速率更新到低于 B 原始测速。
  health.recordRomRouteTransfer(A, 1_000_000, 1000)
  health.recordRomRouteTransfer(B, 1_500_000, 1000)
  health.recordRomRouteFailure(B, 'network')
  const size = 4 * CHUNK
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push(`${hostOf(url)} ${init.headers.Range}`)
    return rangeResponse(size, init.headers.Range, { pieceDelay: 1, signal: init.signal })
  }
  // 这条用例验证的是调度是否复用既有故障折扣；让真实事件循环停顿影响吞吐样本，
  // 会把测试机负载误当线路质量并让结论随机翻转，所以固定性能时钟、不生成新的测速样本。
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => 0 } })
  try {
    const blob = await fetchBlobWithProgress(A, {
      // 128 KiB 样本让调度抖动不会把 A 偶然测成低于 B 折扣后吞吐；断言仍检查下一片的真实选路。
      fetchImpl, chunkBytes: 2 * CHUNK, routeHealth: true, routeHedgeMs: 5000, maxConcurrency: 1,
      alternateUrls: [B], networkHints: { downlinkMbps: 100 },
    })
    expectExact(await readAll(blob), size)
  } finally {
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
    else Reflect.deleteProperty(globalThis, 'performance')
  }
  assert.ok(
    requests.includes(`a.test bytes=${2 * CHUNK}-${4 * CHUNK - 1}`),
    `B 的原始速率较高但近期失败后，下一片应留在 A：${requests.join(', ')}`,
  )
})

await check('太小的样本和过期的吞吐都不算数', async () => {
  const A = 'https://a.test/r.zip'
  health.recordRomRouteTransfer(A, 1000, 50)
  assert.equal(health.romRouteRate(A), undefined, '1KB 主要是调度抖动')
  const now = Date.now()
  health.recordRomRouteTransfer(A, 1 << 20, 100, now - health.ROUTE_RATE_TTL_MS - 1000)
  assert.equal(health.romRouteRate(A, now), undefined, '半小时前的吞吐不再可信')
  health.recordRomRouteTransfer(A, 1 << 20, 100, now)
  assert.ok(health.romRouteRate(A, now) > 10_000)
})

console.log('\n二、哪些线路可以混着取分片')

await check('只有路径与查询串（含 romv）完全相同的线路才进分片池', async () => {
  const A = 'https://a.test/roms/arcade/x.zip?romv=etag1'
  assert.deepEqual(sameObjectRoutes(A, [
    'https://b.test/roms/arcade/x.zip?romv=etag1',
    'https://c.test/roms/arcade/x.zip?romv=etag2',
    'https://d.test/roms/arcade/y.zip?romv=etag1',
    'https://a.test/roms/arcade/x.zip?romv=etag1',
  ]), [A, 'https://b.test/roms/arcade/x.zip?romv=etag1'])
  assert.deepEqual(sameObjectRoutes('https://a.test/x.zip', ['https://b.test/x.zip']), ['https://a.test/x.zip'], '不带 romv 绝不混片')
})

console.log('\n三、分片下载')

await check('响应头迟迟不来：另一条线路同时请求，先回的赢，内容逐字节正确', async () => {
  const urls = []
  const fetchImpl = async (url, init) => {
    urls.push(String(url))
    if (hostOf(url) === 'a.test') return hang(init.signal)
    return rangeResponse(SIZE, init.headers.Range, { signal: init.signal })
  }
  const started = Date.now()
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 30, maxConcurrency: 2,
    alternateUrls: ['https://b.test/x.zip?romv=1'], networkHints: {},
  })
  expectExact(await readAll(blob), SIZE)
  assert.ok(Date.now() - started < 3000, '不能等满看门狗')
  assert.ok(urls.some((url) => hostOf(url) === 'b.test'))
  assert.ok(health.romRouteRate('https://a.test/') === undefined)
})

await check('首段小样本探测失效后，持续吞吐下降会触发一次复测并切到快线', async () => {
  const chunk = 1024 * 1024
  const size = chunk * 2
  const urls = []
  let aBytesPulled = 0
  let aAborted = false
  let bProbeCount = 0
  let aBytesAtSecondProbe = 0
  const fetchImpl = async (url, init) => {
    const host = hostOf(url)
    const range = init.headers.Range
    urls.push(`${host} ${range}`)
    if (host === 'b.test' && range === `bytes=0-${chunk - 1}` && bProbeCount < 2) {
      bProbeCount++
      if (bProbeCount === 1) return hang(init.signal)
      aBytesAtSecondProbe = aBytesPulled
      return rangeResponse(size, range, { signal: init.signal, pieceDelay: 30 })
    }
    if (host === 'a.test' && range === `bytes=0-${chunk - 1}`) {
      const start = 0
      const bytes = bodyFor(start, chunk - 1)
      let at = 0
      const body = new ReadableStream({
        async pull(controller) {
          try {
            await delay(180, init.signal)
          } catch {
            aAborted = true
            throw abortError()
          }
          if (init.signal.aborted) {
            aAborted = true
            throw abortError()
          }
          if (at >= bytes.length) return controller.close()
          const next = bytes.subarray(at, Math.min(at + 64 * 1024, bytes.length))
          at += next.length
          aBytesPulled += next.length
          controller.enqueue(next)
        },
      })
      return {
        ok: true,
        status: 206,
        headers: headers({ 'content-range': `bytes 0-${chunk - 1}/${size}`, 'content-length': String(chunk) }),
        body,
      }
    }
    return rangeResponse(size, range, { signal: init.signal })
  }
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=slow-body', {
    fetchImpl,
    chunkBytes: chunk,
    maxConcurrency: 1,
    retries: 0,
    routeHealth: true,
    alternateUrls: ['https://b.test/x.zip?romv=slow-body'],
    networkHints: {},
  })
  expectExact(await readAll(blob), size)
  assert.equal(bProbeCount, 2, '小样本探测未取得结果后最多只补测一次')
  assert.ok(aBytesAtSecondProbe >= 9 * 64 * 1024, `复测要等当前线路比首次探测多收至少 512 KiB，实际 ${aBytesAtSecondProbe}`)
  assert.equal(aAborted, true, '确认备用线路明显更快后应及时停止慢首片')
  assert.ok(urls.includes(`b.test bytes=0-${chunk - 1}`), '最终首片应从验证过的快线路重取')
})

await check('备用线路快速返回 HTML 错误页时不抢赢或中止仍在下载的有效线路', async () => {
  const urls = []
  let primaryCompleted = false
  const fetchImpl = async (url, init) => {
    const host = hostOf(url)
    urls.push(`${host} ${init.headers.Range}`)
    if (host === 'b.test') {
      return new Response('<!doctype html><title>edge error</title>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    }
    await delay(80, init.signal)
    primaryCompleted = true
    return rangeResponse(SIZE, init.headers.Range, { signal: init.signal })
  }
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
    fetchImpl,
    chunkBytes: CHUNK,
    routeHealth: true,
    routeHedgeMs: 15,
    maxConcurrency: 1,
    alternateUrls: ['https://b.test/x.zip?romv=1'],
    networkHints: {},
    check: (res) => {
      if (/text\/html/i.test(res.headers.get('content-type') ?? '')) throw new Error('HTML error page')
    },
  })
  expectExact(await readAll(blob), SIZE)
  assert.equal(primaryCompleted, true, '先收到坏备用响应后，原线路仍应完成当前分片')
  assert.ok(urls.includes('a.test bytes=0-65535'), `首片应保留有效原线路：${urls.join(', ')}`)
  assert.ok(urls.includes('b.test bytes=0-65535'), `应实际触发备用线路对冲：${urls.join(', ')}`)
})

await check('首片响应头对冲改线后，真实占用量跟随获胜线路，后续并发片不继续挤在该线路', async () => {
  const size = 6 * CHUNK
  const requests = []
  // 确保迁移到 B 的在途占用会让仍有较高有效速率的 A 接到下一片。
  health.recordRomRouteTransfer('https://a.test/x.zip?romv=1', 2_000_000, 1000)
  health.recordRomRouteTransfer('https://b.test/x.zip?romv=1', 1_000_000, 1000)
  const fetchImpl = async (url, init) => {
    const host = hostOf(url)
    const range = init.headers.Range
    requests.push(`${host} ${range}`)
    // 只有首片的原线路不回响应头，确保首片由备用域提供；其余范围两域都能正常服务。
    if (host === 'a.test' && range === 'bytes=0-65535') return hang(init.signal)
    return rangeResponse(size, range, { pieceDelay: 10, signal: init.signal })
  }
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 20, maxConcurrency: 3,
    alternateUrls: ['https://b.test/x.zip?romv=1'], networkHints: { downlinkMbps: 100 },
  })
  expectExact(await readAll(blob), size)
  assert.ok(
    requests.includes(`a.test bytes=${CHUNK}-${2 * CHUNK - 1}`),
    `首片由 b.test 接手后，第一个并发新片应使用仍空闲的 a.test：${requests.join(', ')}`,
  )
})

await check('错误响应不能抢赢仍在等待的有效线路（快 404 / HTML + 慢 206）', async () => {
  const size = CHUNK
  for (const invalidResponse of [
    new Response('missing', { status: 404 }),
    new Response('<html>upstream error</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
  ]) {
    const urls = []
    const fetchImpl = async (url, init) => {
      const host = hostOf(url)
      urls.push(host)
      if (host === 'a.test') {
        await delay(80, init.signal)
        return rangeResponse(size, init.headers.Range, { signal: init.signal })
      }
      return invalidResponse
    }
    const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
      fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 10, maxConcurrency: 1,
      alternateUrls: ['https://b.test/x.zip?romv=1'], networkHints: {},
      check: (res) => {
        if (/text\/html/i.test(res.headers.get('content-type') ?? '')) throw new Error('HTML error page')
      },
    })
    expectExact(await readAll(blob), size)
    assert.deepEqual(urls, ['a.test', 'b.test'], '两条线路都应响应，坏响应不得中止主线路')
  }
  assert.equal(health.isRomRouteOpen('https://a.test/x.zip'), false, '错误线路的快速 404 不能记成主线路失速')
})

await check('一片在一条线路上断了：换另一条重下这一片，不整局失败', async () => {
  const urls = []
  const fetchImpl = async (url, init) => {
    urls.push(`${hostOf(url)} ${init.headers.Range}`)
    if (hostOf(url) === 'a.test' && init.headers.Range.startsWith(`bytes=${CHUNK}-`)) throw new TypeError('Failed to fetch')
    return rangeResponse(SIZE, init.headers.Range, { signal: init.signal })
  }
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 5000, maxConcurrency: 1, retries: 2,
    alternateUrls: ['https://b.test/x.zip?romv=1'], networkHints: {},
  })
  expectExact(await readAll(blob), SIZE)
  assert.ok(urls.includes(`b.test bytes=${CHUNK}-${2 * CHUNK - 1}`), `第二片应在 b.test 上重下：${urls.join(', ')}`)
})

await check('尾部对冲：一条线路上的片下得特别慢，空出来的一路去另一条线路重下，先完的落盘', async () => {
  const requests = []
  const fetchImpl = async (url, init) => {
    const range = init.headers.Range
    requests.push(`${hostOf(url)} ${range}`)
    // a.test 首片正常，之后的片正文每段要等 300ms（整片 1.2 秒）
    const slow = hostOf(url) === 'a.test' && !range.startsWith('bytes=0-')
    return rangeResponse(SIZE, range, { pieceDelay: slow ? 300 : 0, signal: init.signal })
  }
  const started = Date.now()
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 40, maxConcurrency: 2,
    alternateUrls: ['https://b.test/x.zip?romv=1'], networkHints: { downlinkMbps: 100 },
  })
  expectExact(await readAll(blob), SIZE)
  const elapsed = Date.now() - started
  const slowOnA = requests.filter((r) => r.startsWith('a.test') && !r.includes('bytes=0-')).map((r) => r.split(' ')[1])
  assert.ok(slowOnA.length > 0, `测试前提：至少有一片分给了 a.test（${requests.join(', ')}）`)
  for (const range of slowOnA) assert.ok(requests.includes(`b.test ${range}`), `a.test 上的慢片 ${range} 应在 b.test 上对冲`)
  assert.ok(elapsed < 1000, `对冲后不必等满慢片的 1.2 秒（实际 ${elapsed}ms）`)
})

await check('慢片救援：只开一路时，某一片在原线路上几乎不动，也换线重下（2026-11-30《拳皇 2003》23KB/s 爬了 362 秒）', async () => {
  const requests = []
  const fetchImpl = async (url, init) => {
    const range = init.headers.Range
    requests.push(`${hostOf(url)} ${range}`)
    // a.test 第二片每 16KB 要等 2 秒（整片 8 秒），其余正常
    const stuck = hostOf(url) === 'a.test' && range === `bytes=${CHUNK}-${2 * CHUNK - 1}`
    return rangeResponse(SIZE, range, { pieceDelay: stuck ? 2000 : 0, signal: init.signal })
  }
  const started = Date.now()
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 5000, rescueHedgeMs: 40, maxConcurrency: 1,
    alternateUrls: ['https://b.test/x.zip?romv=1'], networkHints: { effectiveType: '3g', downlinkMbps: 1.45, rttMs: 950 },
  })
  expectExact(await readAll(blob), SIZE)
  const elapsed = Date.now() - started
  assert.ok(requests.includes(`b.test bytes=${CHUNK}-${2 * CHUNK - 1}`), `卡住的第二片应在 b.test 上重下：${requests.join(', ')}`)
  assert.ok(elapsed < 2500, `救援后不必等满 8 秒（实际 ${elapsed}ms）`)
})

/**
 * 三条线路，只有第二片出问题：第几个来取它的线路，就按 lanes[第几个] 的行为答复（与具体选中哪个域名无关）。
 * { ms } = 正文每段（共 4 段）间隔；{ status } = 直接回错误；{ hang } = 一直不回响应头。
 */
const stuckSecondPart = async (lanes, opts = {}) => {
  const range = `bytes=${CHUNK}-${2 * CHUNK - 1}`
  const order = []
  let active = 0
  let maxActive = 0
  const fetchImpl = async (url, init) => {
    if (init.headers.Range !== range) return rangeResponse(SIZE, init.headers.Range, { signal: init.signal })
    const lane = lanes[order.length] ?? { ms: 0 }
    order.push(hostOf(url))
    active++
    maxActive = Math.max(maxActive, active)
    init.signal.addEventListener('abort', () => { active-- }, { once: true })
    if (lane.status) { active--; return { ok: false, status: lane.status, headers: headers({}), body: null } }
    if (lane.hang) return hang(init.signal)
    return rangeResponse(SIZE, range, { pieceDelay: lane.ms, signal: init.signal })
  }
  const started = Date.now()
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 5000, rescueHedgeMs: 40, maxConcurrency: 1,
    alternateUrls: ['https://b.test/x.zip?romv=1', 'https://c.test/x.zip?romv=1'],
    networkHints: { effectiveType: '3g', downlinkMbps: 1.45, rttMs: 950 }, ...opts,
  })
  expectExact(await readAll(blob), SIZE)
  return { order, maxActive, elapsed: Date.now() - started }
}

await check('慢片救援换到的线路也慢：再换到第三条，同一片最多两路在下（2027-01-02《拳皇 97 风云再起》第三片）', async () => {
  const { order, maxActive, elapsed } = await stuckSecondPart([{ ms: 1500 }, { ms: 1000 }, { ms: 0 }])
  assert.equal(new Set(order).size, 3, `三条线路各试一次：${order.join(', ')}`)
  assert.equal(order.length, 3)
  assert.ok(maxActive <= 2, `换线要先停掉上一条救援，实际同时 ${maxActive} 路`)
  assert.ok(elapsed < 2000, `不必等满 4 秒（实际 ${elapsed}ms）`)
})

await check('救援线路直接报错或一直不回响应头，也接着换下一条', async () => {
  for (const second of [{ status: 503 }, { hang: true }]) {
    health.resetRomRouteHealth()
    const { order, elapsed } = await stuckSecondPart([{ ms: 1500 }, second, { ms: 0 }])
    assert.equal(new Set(order).size, 3, `${JSON.stringify(second)}：${order.join(', ')}`)
    assert.ok(elapsed < 2000, `${JSON.stringify(second)}：实际 ${elapsed}ms`)
  }
})

await check('三条线路都慢：每条只试一次，不来回重下', async () => {
  const { order } = await stuckSecondPart([{ ms: 400 }, { ms: 400 }, { ms: 400 }, { ms: 400 }])
  assert.equal(order.length, new Set(order).size, `不应重复试同一条线路：${order.join(', ')}`)
  assert.ok(order.length <= 3)
})

await check('救援正常推进时不再换线', async () => {
  const { order } = await stuckSecondPart([{ ms: 1500 }, { ms: 40 }, { ms: 0 }], { rescueHedgeMs: 200 })
  assert.equal(order.length, 2, order.join(', '))
})

await check('尾部对冲换到的线路也慢：同样再换一条', async () => {
  const { order, elapsed } = await stuckSecondPart([{ ms: 1500 }, { ms: 1000 }, { ms: 0 }], {
    maxConcurrency: 2, routeHedgeMs: 200, networkHints: { downlinkMbps: 100 },
  })
  assert.equal(new Set(order).size, 3, order.join(', '))
  assert.ok(elapsed < 2500, `实际 ${elapsed}ms`)
})

await check('救援优先去测过确实快的线路，不拿没测过的碰运气', async () => {
  health.recordRomRouteTransfer('https://c.test/', 50_000_000, 1000)
  const { order } = await stuckSecondPart([{ ms: 1500 }, { ms: 0 }], {
    // c 有记录、b 没有；第二片若本来就落在 c 上，b 是唯一没试过的快线，不在此测
    alternateUrls: ['https://b.test/x.zip?romv=1', 'https://c.test/x.zip?romv=1'],
  })
  assert.notEqual(order[0], 'c.test', '测试前提：出问题的不是 c')
  assert.equal(order[1], 'c.test', order.join(', '))
})

await check('慢片救援不误伤：备用线路记分板更慢时，稳定下载的片不重下', async () => {
  health.recordRomRouteTransfer('https://b.test/', 1_000, 1000)
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push(`${hostOf(url)} ${init.headers.Range}`)
    return rangeResponse(SIZE, init.headers.Range, { pieceDelay: hostOf(url) === 'a.test' ? 10 : 0, signal: init.signal })
  }
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 5000, rescueHedgeMs: 60, maxConcurrency: 1,
    alternateUrls: ['https://b.test/x.zip?romv=1'], networkHints: {},
  })
  expectExact(await readAll(blob), SIZE)
  assert.equal(requests.filter((r) => r.startsWith('b.test')).length, 0, `不应去更慢的 b.test 重下：${requests.join(', ')}`)
})

await check('不带 romv 的地址：不跨线路取分片、也不对冲', async () => {
  const urls = []
  const fetchImpl = async (url, init) => {
    urls.push(String(url))
    if (hostOf(url) === 'a.test') await delay(80, init.signal)
    return rangeResponse(SIZE, init.headers.Range, { signal: init.signal })
  }
  const blob = await fetchBlobWithProgress('https://a.test/x.zip', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 10, maxConcurrency: 2,
    alternateUrls: ['https://b.test/x.zip'], networkHints: {},
  })
  expectExact(await readAll(blob), SIZE)
  assert.ok(urls.every((url) => hostOf(url) === 'a.test'), urls.join(', '))
})

await check('省流量模式：不为同一段字节同时问两条线路', async () => {
  const urls = []
  const fetchImpl = async (url, init) => {
    urls.push(String(url))
    if (hostOf(url) === 'a.test') await delay(80, init.signal)
    return rangeResponse(SIZE, init.headers.Range, { signal: init.signal })
  }
  const blob = await fetchBlobWithProgress('https://a.test/x.zip?romv=1', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, routeHedgeMs: 10, maxConcurrency: 1,
    alternateUrls: ['https://b.test/x.zip?romv=1'], networkHints: { saveData: true },
  })
  expectExact(await readAll(blob), SIZE)
  const ranges = urls.length
  assert.equal(ranges, SIZE / CHUNK, `每片只请求一次（${urls.join(', ')}）`)
})

await check('记分板认定原线路熔断：开局就改走另一条', async () => {
  health.recordRomRouteFailure('https://a.test/', 'network', Date.now() - 6000)
  health.recordRomRouteFailure('https://a.test/', 'network')
  assert.equal(health.isRomRouteOpen('https://a.test/'), true)
  const urls = []
  const fetchImpl = async (url, init) => {
    urls.push(String(url))
    return rangeResponse(SIZE, init.headers.Range, { signal: init.signal })
  }
  const blob = await fetchBlobWithProgress('https://a.test/x.zip', {
    fetchImpl, chunkBytes: CHUNK, routeHealth: true, maxConcurrency: 1,
    alternateUrls: ['https://b.test/x.zip'], networkHints: {},
  })
  expectExact(await readAll(blob), SIZE)
  assert.equal(hostOf(urls[0]), 'b.test')
})

await check('首段吞吐从响应头算起，握手和首字节不压低并发', async () => {
  const src = readFileSync(new URL('../src/emulator/loadProgress.ts', import.meta.url), 'utf8')
  assert.match(src, /const sampleStartedAt = answer\.headersAt/)
  assert.match(src, /startedAt = monotonicNow\(\)\n      validateResponse\(res, opts\.check\)/, '备用线路采样同一口径')
})

await check('尾部对冲的响应头换线会迁移并释放实际线路占用', async () => {
  const src = readFileSync(new URL('../src/emulator/loadProgress.ts', import.meta.url), 'utf8')
  const start = src.indexOf('  const runHedge = async (index: number, route: string, lane')
  const end = src.indexOf('\n  let cursor = 0', start)
  assert.ok(start >= 0 && end > start, '应找到尾部对冲调度器')
  const runHedge = src.slice(start, end)
  assert.match(runHedge, /let reservedRoute = route/, '每个对冲任务要记录当前占用线路')
  assert.match(runHedge, /reservedRoute = moveRouteLoad\(reservedRoute, answer\.route\)/, '响应头竞速换线后要迁移占用')
  assert.match(runHedge, /loadRoute\(reservedRoute, -1\)/, '收尾要释放实际服务线路')
  assert.doesNotMatch(runHedge, /loadRoute\(route, -1\)/, '不能再释放旧线路并让实际线路显得空闲')
})

await check('首片 64 KiB 已显示慢速时就比较备用线路，不等并发估算样本', async () => {
  const chunk = 1 << 20
  const size = 4 * chunk
  let primaryBytes = 0
  let bytesAtProbe = -1
  let alternateCalls = 0
  const fetchImpl = async (url, init) => {
    const host = hostOf(url)
    const range = init.headers.Range
    if (host === 'b.test') {
      alternateCalls++
      if (alternateCalls === 1) bytesAtProbe = primaryBytes
      return rangeResponse(size, range, { signal: init.signal, pieceDelay: 30 })
    }
    const match = /bytes=(\d+)-(\d+)/.exec(range)
    const start = Number(match[1])
    const end = Math.min(Number(match[2]), size - 1)
    const bytes = bodyFor(start, end)
    let at = 0
    const body = new ReadableStream({
      async pull(controller) {
        if (at >= bytes.length) return controller.close()
        await delay(350, init.signal)
        const next = Math.min(bytes.length, at + 64 * 1024)
        controller.enqueue(bytes.subarray(at, next))
        primaryBytes += next - at
        at = next
      },
    })
    return {
      ok: true,
      status: 206,
      headers: headers({ 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) }),
      body,
    }
  }
  const blob = await fetchBlobWithProgress('https://a.test/early-slow.zip?romv=1', {
    fetchImpl,
    chunkBytes: chunk,
    routeHealth: true,
    maxConcurrency: 1,
    alternateUrls: ['https://b.test/early-slow.zip?romv=1'],
    networkHints: {},
  })
  expectExact(await readAll(blob), size)
  assert.equal(bytesAtProbe, 64 * 1024, `备用测速应在首个 64 KiB 慢样本后启动，实际 ${bytesAtProbe} 字节`)
  assert.ok(alternateCalls >= 2, '备用测速确认更快后，完整首片应从备用线路重取')
})

await check('首片虽高于绝对慢速线但明显落后历史备用线路时仍复测并以新样本确认', async () => {
  const chunk = 1 << 20
  const size = 4 * chunk
  // 近 30 分钟的线路记录只触发“复测”；B 的本次 Range 仍须实际快于 A 才能接管。
  health.recordRomRouteTransfer('https://b.test/x.zip?romv=1', 1_250_000, 1000)
  let primaryAborted = false
  let alternateCalls = 0
  const fetchImpl = async (url, init) => {
    const host = hostOf(url)
    const match = /bytes=(\d+)-(\d+)/.exec(init.headers.Range)
    const start = Number(match[1])
    const end = Math.min(Number(match[2]), size - 1)
    if (host === 'b.test') {
      alternateCalls++
      return rangeResponse(size, init.headers.Range, { signal: init.signal, pieceDelay: 30 })
    }
    const bytes = bodyFor(start, end)
    let at = 0
    const body = new ReadableStream({
      async pull(controller) {
        if (at >= bytes.length) return controller.close()
        try { await delay(100, init.signal) } catch (error) {
          primaryAborted = error.name === 'AbortError'
          throw error
        }
        const next = Math.min(bytes.length, at + 64 * 1024)
        controller.enqueue(bytes.subarray(at, next))
        at = next
      },
    })
    return {
      ok: true,
      status: 206,
      headers: headers({ 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) }),
      body,
    }
  }
  const blob = await fetchBlobWithProgress('https://a.test/relative-slow.zip?romv=1', {
    fetchImpl,
    chunkBytes: chunk,
    routeHealth: true,
    maxConcurrency: 1,
    alternateUrls: ['https://b.test/relative-slow.zip?romv=1'],
    networkHints: {},
  })
  expectExact(await readAll(blob), size)
  assert.ok(alternateCalls >= 2, '历史备用速度应触发测速，确认后应从备用线路重取首片')
  assert.equal(primaryAborted, true, '确认备用线路本次明显更快后应取消原首片')
})

await check('响应头已到但正文停滞时，短暂等待后改测同对象备用线路', async () => {
  const chunk = 1 << 20
  const size = 2 * chunk
  let primaryAborted = false
  let alternateCalls = 0
  const fetchImpl = async (url, init) => {
    if (hostOf(url) === 'b.test') {
      alternateCalls++
      return rangeResponse(size, init.headers.Range, { signal: init.signal, pieceDelay: 30 })
    }
    const match = /bytes=(\d+)-(\d+)/.exec(init.headers.Range)
    const start = Number(match[1])
    const end = Math.min(Number(match[2]), size - 1)
    const body = new ReadableStream({
      pull() {
        return new Promise((_, reject) => {
          if (init.signal.aborted) {
            primaryAborted = true
            reject(abortError())
          } else {
            init.signal.addEventListener('abort', () => {
              primaryAborted = true
              reject(abortError())
            }, { once: true })
          }
        })
      },
    })
    return {
      ok: true,
      status: 206,
      headers: headers({ 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) }),
      body,
    }
  }
  const started = Date.now()
  const blob = await fetchBlobWithProgress('https://a.test/stalled-body.zip?romv=1', {
    fetchImpl,
    chunkBytes: chunk,
    routeHealth: true,
    maxConcurrency: 1,
    alternateUrls: ['https://b.test/stalled-body.zip?romv=1'],
    networkHints: {},
  })
  const elapsed = Date.now() - started
  expectExact(await readAll(blob), size)
  assert.equal(primaryAborted, true, '备用测速成功后应立即停止停滞的首片')
  assert.ok(alternateCalls >= 2, '应完成一次备用测速并从备用线路续开')
  assert.ok(elapsed < 4_000, `不应等到 30 秒下载看门狗（${elapsed}ms）`)
})

await check('弱网慢备用线路能在扩展预算内读满测速样本，主 ROM 流保持可取消', async () => {
  const chunk = 1 << 20
  const size = 2 * chunk
  let primaryAborted = false
  let alternateCalls = 0
  const fetchImpl = async (url, init) => {
    if (hostOf(url) === 'b.test') {
      alternateCalls++
      // 64 KiB 分四段约 2.2 秒送完：超过旧 1.5 秒预算，但符合 3G 下约 0.24 Mbps 的真实采样。
      return rangeResponse(size, init.headers.Range, {
        signal: init.signal,
        pieceDelay: alternateCalls === 1 ? 550 : 0,
        pieceBytes: alternateCalls === 1 ? 16 * 1024 : undefined,
      })
    }
    const range = /bytes=(\d+)-(\d+)/.exec(init.headers.Range)
    const start = Number(range[1])
    const end = Math.min(Number(range[2]), size - 1)
    const body = new ReadableStream({
      pull() {
        return new Promise((_, reject) => {
          if (init.signal.aborted) {
            primaryAborted = true
            reject(abortError())
          } else {
            init.signal.addEventListener('abort', () => {
              primaryAborted = true
              reject(abortError())
            }, { once: true })
          }
        })
      },
    })
    return {
      ok: true,
      status: 206,
      headers: headers({ 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) }),
      body,
    }
  }
  const started = Date.now()
  const blob = await fetchBlobWithProgress('https://a.test/weak-slow-alternate.zip?romv=1', {
    fetchImpl,
    chunkBytes: chunk,
    routeHealth: true,
    maxConcurrency: 1,
    retries: 0,
    stallMs: 5_500,
    alternateUrls: ['https://b.test/weak-slow-alternate.zip?romv=1'],
    networkHints: { effectiveType: '3g', downlinkMbps: 1.35, rttMs: 250 },
  })
  const elapsed = Date.now() - started
  expectExact(await readAll(blob), size)
  assert.equal(primaryAborted, true, '确认更快后应释放停滞的主线路请求')
  assert.ok(alternateCalls >= 2, '测速通过后整片应从备用线路重新获取')
  assert.ok(elapsed < 5_000, `备用线路应在弱网探测预算内接管，实际 ${elapsed}ms`)
})

await check('首片早期采样只做预取，正式并发按完整分片吞吐校正', async () => {
  const chunk = 1 << 20
  const size = 6 * chunk
  const starts = []
  let releaseParts
  const partsReleased = new Promise((resolve) => { releaseParts = resolve })
  let fourPartsStarted
  const fourStarted = new Promise((resolve) => { fourPartsStarted = resolve })
  const fetchImpl = async (_url, init) => {
    const range = init.headers.Range
    const match = /bytes=(\d+)-(\d+)/.exec(range)
    const start = Number(match[1])
    const end = Number(match[2])
    if (start === 0) {
      const bytes = bodyFor(0, end)
      const body = new ReadableStream({
        start(controller) {
          setTimeout(() => {
            // 3G 提示会把早期样本缩到 128 KiB：约 5 Mbps（两路）；完整片约 42 Mbps（四路），给定时抖动留足余量。
            controller.enqueue(bytes.subarray(0, 128 * 1024))
            controller.enqueue(bytes.subarray(128 * 1024))
            controller.close()
          }, 200)
        },
      })
      return {
        ok: true,
        status: 206,
        headers: headers({ 'content-range': `bytes 0-${end}/${size}`, 'content-length': String(chunk) }),
        body,
      }
    }
    starts.push(start)
    if (starts.length === 4) fourPartsStarted()
    await partsReleased
    return rangeResponse(size, range)
  }
  const blobTask = fetchBlobWithProgress('https://a.test/first-sample.zip?romv=1', {
    fetchImpl,
    chunkBytes: chunk,
    maxConcurrency: 4,
    networkHints: { effectiveType: '3g', hardwareConcurrency: 8, deviceMemoryGb: 8 },
  })
  const reachedFour = await Promise.race([
    fourStarted.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 2_000)),
  ])
  releaseParts()
  const blob = await blobTask
  assert.equal(reachedFour, true, `整片测速应在后续分片中放开四路；实际起始偏移：${starts.join(', ')}`)
  assert.deepEqual(starts.slice(0, 4), [chunk, 2 * chunk, 3 * chunk, 4 * chunk])
  expectExact(await readAll(blob), size)
})

await check('完整首片降档时取消超出正式并发的早期预取', async () => {
  const chunk = 1 << 20
  const size = 4 * chunk
  const requestsByStart = new Map()
  let releasePartOne
  let abortedEarly = 0
  const abortedStarts = []
  let resolveAborts
  const twoAborts = new Promise((resolve) => { resolveAborts = resolve })
  const controller = new AbortController()
  const fetchImpl = async (_url, init) => {
    const match = /bytes=(\d+)-(\d+)/.exec(init.headers.Range)
    const start = Number(match[1])
    const end = Number(match[2])
    const attempt = (requestsByStart.get(start) ?? 0) + 1
    requestsByStart.set(start, attempt)
    if (start === 0) {
      const bytes = bodyFor(0, end)
      const body = new ReadableStream({
        start(stream) {
          // 256 KiB / 25 ms 约 84 Mbps，早期样本会先放出四路；整片延长到 1.2 秒后约 7 Mbps。
          setTimeout(() => {
            stream.enqueue(bytes.subarray(0, 256 * 1024))
            setTimeout(() => {
              stream.enqueue(bytes.subarray(256 * 1024))
              stream.close()
            }, 1175)
          }, 25)
        },
      })
      return {
        ok: true,
        status: 206,
        headers: headers({ 'content-range': `bytes 0-${end}/${size}`, 'content-length': String(chunk) }),
        body,
      }
    }
    // 首次请求是早期预取。保留 index 1，其余要在完整测速降档后被中止；正常 worker 会重下被取消的块。
    if (attempt === 1 && start === chunk) {
      return new Promise((resolve, reject) => {
        releasePartOne = () => resolve(rangeResponse(size, init.headers.Range))
        if (init.signal.aborted) return reject(abortError())
        init.signal.addEventListener('abort', () => reject(abortError()), { once: true })
      })
    }
    if (attempt === 1) {
      return new Promise((resolve, reject) => {
        if (init.signal.aborted) return reject(abortError())
        init.signal.addEventListener('abort', () => {
          abortedEarly++
          abortedStarts.push(start)
          if (abortedEarly === 2) resolveAborts()
          reject(abortError())
        }, { once: true })
      })
    }
    return rangeResponse(size, init.headers.Range)
  }
  const blobTask = fetchBlobWithProgress('https://a.test/slow-after-burst.zip?romv=1', {
    fetchImpl,
    chunkBytes: chunk,
    maxConcurrency: 4,
    signal: controller.signal,
    networkHints: { hardwareConcurrency: 8, deviceMemoryGb: 8 },
  })
  const canceled = await Promise.race([
    twoAborts.then(() => true),
    delay(2_500).then(() => false),
  ])
  if (!canceled) {
    controller.abort()
    await blobTask.catch(() => {})
    assert.equal(canceled, true, `降档后应中止多余预取；各 Range 请求数：${JSON.stringify([...requestsByStart])}`)
  }
  releasePartOne?.()
  const blob = await blobTask
  assert.equal(abortedEarly, 2, `只中止正式并发之外的两片；实为 ${abortedEarly} 次，偏移 ${JSON.stringify(abortedStarts)}，请求 ${JSON.stringify([...requestsByStart])}`)
  assert.equal(requestsByStart.get(chunk), 1, '正式两路预算内的早期分片应被保留')
  assert.equal(requestsByStart.get(2 * chunk), 2, '取消的分片应由正式 worker 按新预算重下')
  assert.equal(requestsByStart.get(3 * chunk), 2, '尚未轮到的早期分片也应取消后按新预算重下')
  expectExact(await readAll(blob), size)
})

await check('备用线路测速不暂停当前 ROM 正文；小文件首片结束就取消慢探测', async () => {
  const size = 1 << 20
  const chunk = size
  let alternateAborted = false
  let primaryChunks = 0
  const fetchImpl = async (url, init) => {
    if (hostOf(url) === 'b.test') {
      return new Promise((_, reject) => {
        if (init.signal.aborted) {
          alternateAborted = true
          reject(abortError())
          return
        }
        init.signal.addEventListener('abort', () => {
          alternateAborted = true
          reject(abortError())
        }, { once: true })
      })
    }
    const range = /bytes=(\d+)-(\d+)/.exec(init.headers.Range)
    const start = Number(range[1])
    const end = Math.min(Number(range[2]), size - 1)
    const bytes = bodyFor(start, end)
    let offset = 0
    const body = new ReadableStream({
      async pull(controller) {
        if (offset === 0) await delay(750, init.signal)
        if (init.signal.aborted) throw abortError()
        if (offset >= bytes.length) return controller.close()
        const next = Math.min(bytes.length, offset + 256 * 1024)
        controller.enqueue(bytes.subarray(offset, next))
        offset = next
        primaryChunks++
      },
    })
    return {
      ok: true,
      status: 206,
      headers: headers({ 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) }),
      body,
    }
  }
  const started = Date.now()
  const blob = await fetchBlobWithProgress('https://a.test/slow.bin?romv=1', {
    fetchImpl,
    chunkBytes: chunk,
    routeHealth: true,
    maxConcurrency: 1,
    alternateUrls: ['https://b.test/slow.bin?romv=1'],
    networkHints: {},
  })
  const elapsed = Date.now() - started
  expectExact(await readAll(blob), size)
  assert.equal(primaryChunks, 4, '首片正文应在备用线路探测等待期间继续读完')
  assert.ok(elapsed < 1_300, `备用线路失去响应不应在首片读包体中额外阻塞 1.5 秒（${elapsed}ms）`)
  assert.equal(alternateAborted, true, '首片已完整时应取消尚未返回响应头的测速请求')
})

console.log('\n四、ROM 存在性检查（HEAD）')

const ROM = 'https://rom.example.com/roms/nes/x.nes'
const headOk = (etag) => ({ ok: true, status: 200, headers: headers({ etag, 'content-length': '1024', 'content-type': 'application/octet-stream' }) })

await check('第一条线路不答复：约 1 秒后同时问下一条，先答「在」的赢，输家被中止', async () => {
  clearRomProbeCache()
  let romAborted = false
  globalThis.fetch = async (url, init) => {
    if (hostOf(url) === 'rom.example.com') {
      init.signal.addEventListener('abort', () => { romAborted = true }, { once: true })
      return hang(init.signal)
    }
    return headOk('"e1"')
  }
  const started = Date.now()
  const outcome = await probeRom(ROM, 4000, false, { retry: false })
  const elapsed = Date.now() - started
  assert.equal(outcome.url, 'https://download.example.com/roms/nes/x.nes?romv=e1')
  assert.ok(elapsed >= ROM_PROBE_HEDGE_MS - 50 && elapsed < ROM_PROBE_HEDGE_MS + 1500, `不必等满 4 秒（实际 ${elapsed}ms）`)
  assert.ok(romAborted, '赢家出现后输家立刻中止')
})

await check('原地址答「没有」就是最终结论，不再问别的线路', async () => {
  clearRomProbeCache()
  const asked = []
  globalThis.fetch = async (url) => {
    asked.push(hostOf(url))
    return { ok: false, status: 404, headers: headers({}) }
  }
  const outcome = await probeRom(ROM, 4000, false, { retry: false })
  assert.equal(outcome.url, '')
  assert.equal(outcome.certain, true)
  assert.deepEqual(asked, ['rom.example.com'])
})

await check('备用线路答「没有」不抢先定案：继续问其余线路', async () => {
  clearRomProbeCache()
  globalThis.fetch = async (url, init) => {
    const host = hostOf(url)
    if (host === 'rom.example.com') return hang(init.signal)
    if (host === 'download.example.com') return { ok: false, status: 404, headers: headers({}) }
    return headOk('"e2"')
  }
  const outcome = await probeRom(ROM, 1500, false, { retry: false })
  assert.equal(outcome.url, 'https://cn-assets.example.com/roms/nes/x.nes?romv=e2')
})

await check('超时过一次的线路排到后面：下一次检查先问别的线路', async () => {
  const asked = []
  globalThis.fetch = async (url, init) => {
    asked.push(hostOf(url))
    if (hostOf(url) === 'rom.example.com') return hang(init.signal)
    return headOk('"e3"')
  }
  clearRomProbeCache()
  await probeRom(ROM, 300, false, { retry: false })
  assert.equal(health.rankRomRoutes([ROM, 'https://download.example.com/roms/nes/x.nes'])[0], 'https://download.example.com/roms/nes/x.nes')
  clearRomProbeCache()
  asked.length = 0
  const started = Date.now()
  const outcome = await probeRom(ROM, 4000, false, { retry: false })
  assert.equal(asked[0], 'download.example.com')
  assert.ok(outcome.url.startsWith('https://download.example.com/'))
  assert.ok(Date.now() - started < 500, '不再先撞熔断中的线路')
})

await check('有界结果缓存仍会按原 TTL 重新探测', async () => {
  clearRomProbeCache()
  const realNow = Date.now
  let now = realNow()
  let requests = 0
  globalThis.fetch = async () => {
    requests++
    return { ok: false, status: 404, headers: headers({}) }
  }
  try {
    Date.now = () => now
    const url = 'https://cache.test/ttl.nes'
    await probeRom(url, 4000, false, { retry: false })
    await probeRom(url, 4000, false, { retry: false })
    assert.equal(requests, 1, '有效期内复用 404 结论')

    now += ROM_PROBE_MISS_TTL_MS + 1
    await probeRom(url, 4000, false, { retry: false })
    assert.equal(requests, 2, '确定缺失仍只缓存 1 分钟')
  } finally {
    Date.now = realNow
  }
})

await check('ROM 探测结论缓存有界且复访的游戏优先保留', async () => {
  clearRomProbeCache()
  let requests = 0
  globalThis.fetch = async () => {
    requests++
    return { ok: false, status: 404, headers: headers({}) }
  }
  const cacheUrl = (id) => `https://cache.test/rom-${id}.nes`
  for (let id = 0; id < ROM_PROBE_CACHE_MAX_ENTRIES; id++) {
    const outcome = await probeRom(cacheUrl(id), 4000, false, { retry: false })
    assert.equal(outcome.certain, true)
  }
  assert.equal(requests, ROM_PROBE_CACHE_MAX_ENTRIES)

  await probeRom(cacheUrl(0), 4000, false, { retry: false })
  assert.equal(requests, ROM_PROBE_CACHE_MAX_ENTRIES, '未过期的复访应命中缓存并刷新 LRU 顺序')

  await probeRom(cacheUrl(ROM_PROBE_CACHE_MAX_ENTRIES), 4000, false, { retry: false })
  await probeRom(cacheUrl(0), 4000, false, { retry: false })
  assert.equal(requests, ROM_PROBE_CACHE_MAX_ENTRIES + 1, '新增结论淘汰旧条目后，最近访问项仍应命中')

  await probeRom(cacheUrl(1), 4000, false, { retry: false })
  assert.equal(requests, ROM_PROBE_CACHE_MAX_ENTRIES + 2, '最久未访问项应被淘汰并在再次访问时重新探测')
})

console.log('\n五、BIOS / 线路选择也读记分板')

await check('BIOS：第一条线路不答复时 600ms 后同时问下一条', async () => {
  globalThis.fetch = async (url, init) => {
    if (hostOf(url) === 'download.example.com') return hang(init.signal)
    return { ok: true, status: 206, headers: headers({}), body: null }
  }
  const started = Date.now()
  const url = await reachableRomAssetUrl('https://download.example.com/roms/bios/neogeo.zip')
  assert.equal(hostOf(url), 'rom.example.com')
  assert.ok(Date.now() - started < 1500)
})

// 2026-11-20《实况足球 2000》大陆实测：优选域响应头秒回、正文 7 KB/s，1 字节探测选中它，512KB 的 PS1 BIOS 下了 74 秒
await check('BIOS：响应头秒回、正文很慢的线路输给先读完样本的线路', async () => {
  const BIOS = 512 * 1024
  globalThis.fetch = async (url, init) => {
    const slow = hostOf(url) === 'rom.example.com'
    return rangeResponse(BIOS, init.headers.Range, { pieceDelay: slow ? 1500 : 10, signal: init.signal })
  }
  const started = Date.now()
  const url = await reachableRomAssetUrl('https://rom.example.com/roms/bios/scph1001.bin')
  assert.notEqual(hostOf(url), 'rom.example.com', '不能只看响应头')
  assert.ok(Date.now() - started < 1500, '对冲后快线路先读完')
  assert.ok((health.romRouteRate(url) ?? 0) > 0, '样本吞吐记进记分板，下一局和 ROM 下载也看得见')
})

await check('BIOS：排第一的线路测过但很慢，不免探测', async () => {
  // 只有它测过（约 7 字节/毫秒）、别的没测过：排序把没测过的当成一样快，它仍排第一
  health.recordRomRouteTransfer('https://rom.example.com/', 64 * 1024, 9000)
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls++
    const slow = hostOf(url) === 'rom.example.com'
    return rangeResponse(512 * 1024, init.headers.Range, { pieceDelay: slow ? 1500 : 10, signal: init.signal })
  }
  const url = await reachableRomAssetUrl('https://rom.example.com/roms/bios/scph1001.bin')
  assert.ok(calls > 0, '慢线路不能免探测直接用')
  assert.notEqual(hostOf(url), 'rom.example.com')
})

await check('BIOS：探测只读 64KB 样本，不把整份 BIOS 拖下来', async () => {
  const ranges = []
  globalThis.fetch = async (url, init) => {
    ranges.push(init.headers.Range)
    return rangeResponse(4 << 20, init.headers.Range, { pieceDelay: 10, signal: init.signal })
  }
  await reachableRomAssetUrl('https://rom.example.com/roms/bios/neogeo.zip')
  assert.deepEqual([...new Set(ranges)], ['bytes=0-65535'])
})

await check('后台直开：用探测到的 R2 ETag 固定链接版本并保留查询与片段', async () => {
  const version = '0123456789abcdef0123456789abcdef'
  globalThis.fetch = async (url, init) => rangeResponse(4 << 20, init.headers.Range, {
    signal: init.signal,
    etag: `"${version}"`,
  })
  const url = await reachableRomAssetUrl(
    'https://download.example.com/roms/bios/neogeo.zip?source=admin#open',
    undefined,
    { sampleBytes: 8 * 1024, forceProbe: true, pinVersionToEtag: true },
  )
  const parsed = new URL(url)
  assert.equal(parsed.searchParams.get('romv'), version)
  assert.equal(parsed.searchParams.get('source'), 'admin')
  assert.equal(parsed.hash, '#open')
})

await check('后台直开：没有有效 ETag 时不添加 romv', async () => {
  globalThis.fetch = async (url, init) => rangeResponse(4 << 20, init.headers.Range, { signal: init.signal, etag: '"not-an-r2-etag"' })
  const url = await reachableRomAssetUrl(
    'https://download.example.com/roms/bios/neogeo.zip',
    undefined,
    { sampleBytes: 8 * 1024, forceProbe: true, pinVersionToEtag: true },
  )
  assert.equal(new URL(url).searchParams.has('romv'), false)
})

await check('BIOS：排第一的线路刚有真实下载就直接用，不发探测', async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error('不该探测') }
  health.recordRomRouteTransfer('https://download.example.com/', 8 << 20, 1000)
  const url = await reachableRomAssetUrl('https://download.example.com/roms/bios/pgm.zip')
  assert.equal(hostOf(url), 'download.example.com')
  assert.equal(calls, 0)
})

await check('主域 / 镜像：记分板有结论时不跑 64KB 小探针', async () => {
  let calls = 0
  const counting = async () => { calls++; throw new Error('不该探测') }
  health.recordRomRouteFailure('https://cn-assets.example.com/', 'network', Date.now() - 6000)
  health.recordRomRouteFailure('https://cn-assets.example.com/', 'network')
  const opts = { fetchImpl: counting, cacheResults: true, storage: null }
  assert.equal(await chooseRomHost('https://download.example.com', 'https://cn-assets.example.com', { ...opts, prefer: 'mirror' }), 'primary', '镜像熔断：大陆访客也走主域')
  health.resetRomRouteHealth()
  health.recordRomRouteTransfer('https://download.example.com/', 1 << 20, 1000)
  health.recordRomRouteTransfer('https://cn-assets.example.com/', 8 << 20, 1000)
  assert.equal(await chooseRomHost('https://download.example.com', 'https://cn-assets.example.com', opts), 'mirror', '镜像真实吞吐快得多')
  assert.equal(calls, 0)
})

await check('光盘候选（PSP / Dolphin / PS2）都按记分板排序', async () => {
  for (const file of ['ppsspp', 'dolphin']) {
    const src = readFileSync(new URL(`../src/emulator/adapters/${file}.ts`, import.meta.url), 'utf8')
    // 这两处的多线路逐条探测上线后，候选必须经过记分板排序
    if (/alternateRomUrls\(game\)/.test(src)) {
      assert.match(src, /const candidates = rankRomRoutes\(\[game, \.\.\.alternateRomUrls\(game\)\]\)/, file)
    }
  }
  const play = readFileSync(new URL('../src/emulator/adapters/play.ts', import.meta.url), 'utf8')
  assert.match(play, /rankRomRoutes\(\[options\.game, \.\.\.alternateRomUrls\(options\.game\)\]\)/)
})

await check('真实用户回报：托管优选域加大陆镜像对照，合并同批结果', async () => {
  const report = await import('../src/services/romRouteReport.ts')
  report.takeRouteReport()
  const seen = []
  health.setRomRouteListener((origin, ok, _kind, sample) => {
    seen.push([origin, ok])
    report.noteRouteResult(origin, ok, sample)
  })
  try {
    const t = 5_000_000
    health.recordRomRouteFailure('https://rom.8bitgo.com/roms/a.zip', 'network', t)
    health.recordRomRouteFailure('https://rom.8bitgo.com/roms/a.zip.8bg', 'timeout', t + 100) // 同一批，合并
    health.recordRomRouteTransfer('https://download.8bitgo.com/roms/a.zip', 128 * 1024, 100, t + 200)
    health.recordRomRouteTransfer('https://cn-assets.8bitgo.com/roms/a.zip', 256 * 1024, 200, t + 250)
    health.recordRomRouteFailure('https://assets.8bitgo.com/roms/a.zip', 'network', t + 300) // 不托管
    assert.equal(seen.length, 4)
    const body = JSON.parse(report.takeRouteReport())
    assert.deepEqual(body.r, [
      { h: 'rom.8bitgo.com', ok: 0, fail: 1 },
      { h: 'download.8bitgo.com', ok: 1, fail: 0, b: 128 * 1024, ms: 100, n: 1 },
      { h: 'cn-assets.8bitgo.com', ok: 1, fail: 0, b: 256 * 1024, ms: 200, n: 1 },
    ])
    assert.equal(report.takeRouteReport(), null, '取过一次就清空')
    assert.equal(report.routeReportHost('http://rom.8bitgo.com'), '', '只认 https')
  } finally {
    health.setRomRouteListener(null)
  }
})

await check('后台测速：只给大陆访客、省流量 / 2G / 后台 / 6 小时内不测，结果进记分板', async () => {
  const sampler = await import('../src/services/romRouteSampler.ts')
  const route = await import('../src/services/romRoute.ts')
  assert.equal(sampler.SAMPLE_PROBE_PATH, route.ROM_ROUTE_PROBE_PATH, '与选线探针是同一个对象')
  const base = { hint: 'cn', hidden: false, lastAt: 0, now: 100_000_000, random: 0.1 }
  assert.equal(sampler.shouldSampleRoutes(base), true)
  assert.equal(sampler.shouldSampleRoutes({ ...base, hint: 'main' }), false)
  assert.equal(sampler.shouldSampleRoutes({ ...base, hint: '' }), false)
  assert.equal(sampler.shouldSampleRoutes({ ...base, hidden: true }), false)
  assert.equal(sampler.shouldSampleRoutes({ ...base, connection: { saveData: true } }), false)
  assert.equal(sampler.shouldSampleRoutes({ ...base, connection: { effectiveType: 'slow-2g' } }), false)
  assert.equal(sampler.shouldSampleRoutes({ ...base, connection: { effectiveType: '3g' } }), true)
  assert.equal(sampler.shouldSampleRoutes({ ...base, lastAt: base.now - 60_000 }), false)
  assert.equal(sampler.shouldSampleRoutes({ ...base, lastAt: base.now - sampler.SAMPLE_INTERVAL_MS }), true)
  assert.equal(sampler.shouldSampleRoutes({ ...base, random: 0.9 }), false)

  const seen = []
  health.setRomRouteListener((origin, ok, kind, sample) => seen.push([origin, ok, kind, sample?.bytes ?? 0]))
  try {
    const body = (n) => new Response(new Uint8Array(n))
    await sampler.__test.sampleOne('https://rom.8bitgo.com', async () => body(64 * 1024))
    await sampler.__test.sampleOne('https://download.8bitgo.com', async () => body(1000))
    await sampler.__test.sampleOne('https://rom.8bitgo.com', async () => new Response('x', { status: 502 }))
    health.resetRomRouteHealth() // 刚记过 download 失败，5 秒内的第二次会被合并
    await sampler.__test.sampleOne('https://download.8bitgo.com', async () => { throw new TypeError('Failed to fetch') })
    assert.deepEqual(seen.map((x) => [x[0], x[1], x[2] ?? null]), [
      ['https://rom.8bitgo.com', true, null],
      ['https://download.8bitgo.com', false, 'network'],
      ['https://rom.8bitgo.com', false, 'server'],
      ['https://download.8bitgo.com', false, 'network'],
    ])
  } finally {
    health.setRomRouteListener(null)
  }
  const entry = readFileSync(new URL('../src/entry-client.tsx', import.meta.url), 'utf8')
  assert.match(entry, /import\('@\/services\/romRouteSampler'\)/, '测速模块按需加载，不进首屏')
})

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过 ✅')
