// 从管理页的真实调用入口测试：200 HTML、错大小和清理失败都不能伪装成成功。
import assert from 'node:assert/strict'

const storage = () => {
  const values = new Map()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  }
}
globalThis.localStorage = storage()
globalThis.sessionStorage = storage()
globalThis.__viteEnv = { VITE_API_URL: 'same-origin' }
globalThis.localStorage.setItem('8bitgo.rom.api', 'https://w.test')
globalThis.localStorage.setItem('8bitgo.rom.base', 'https://assets.test')
globalThis.sessionStorage.setItem('8bitgo.rom.token', 'test-token')
// Sockdrive 轮询的退避不应让离线回归真的等十几秒；这里仍保留异步边界，能抓同步递归。
globalThis.window = {
  setInterval,
  clearInterval,
  setTimeout: (fn) => { queueMicrotask(fn); return 1 },
  clearTimeout,
}

let xhrResponse = () => ({ status: 200, body: '<html>wrong endpoint</html>' })
globalThis.XMLHttpRequest = class {
  upload = {}
  status = 0
  responseText = ''
  headers = {}
  open(method, url) { this.method = method; this.url = url }
  setRequestHeader(name, value) { this.headers[name] = value }
  send(blob) {
    // xhrResponse 可以返回 Promise：用来观察「几片同时在途」
    queueMicrotask(async () => {
      const result = await xhrResponse(this, blob)
      this.status = result.status
      this.responseText = result.body
      this.onload?.()
    })
  }
  abort() { this.onabort?.() }
}

const { uploadRom, deleteRomDir, headRom, listRomObjects } = await import('../src/services/roms.ts')
const { adaptiveUploadConcurrency, uploadRomMultipart, listOrphanUploads, abortOrphanUpload, listPendingUploads, MultipartUploadGate, PART_NUMBER_HEADER, partUploadUrl, preferredUploadConcurrency } = await import('../src/services/romMultipart.ts')
const { matchesRomPackSource, romPackWorkerConcurrency } = await import('../src/services/romPack.ts')
const {
  clearPendingSockdriveCreation,
  createSockdriveConversion,
  preserveSockdriveSourceAfterCreateError,
  rememberPendingSockdriveCreation,
  rememberedPendingSockdriveCreation,
  waitForSockdriveConversion,
} = await import('../src/services/sockdriveConversion.ts')
const { ApiError } = await import('../src/services/api.ts')

// 两条 HTTP/2 PUT 同时被 reset 后，后续任务必须单路恢复；不能各自重试再制造一次连接级风暴。
{
  const gate = new MultipartUploadGate(2, 2)
  let rejectFirst
  let rejectSecond
  const first = gate.run(() => new Promise((_resolve, reject) => { rejectFirst = reject }))
  const second = gate.run(() => new Promise((_resolve, reject) => { rejectSecond = reject }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(gate.snapshot().active, 2)
  rejectFirst({ status: 0 })
  rejectSecond({ status: 0 })
  await Promise.allSettled([first, second])
  assert.equal(gate.snapshot().limit, 1)

  let releaseRecovery
  const recovery = gate.run(() => new Promise((resolve) => { releaseRecovery = resolve }))
  let laterStarted = false
  const later = gate.run(async () => { laterStarted = true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(laterStarted, false, '网络错误后只能有一片进入新连接')
  releaseRecovery()
  await recovery
  await later
  assert.equal(gate.snapshot().limit, 1, '少量成功不能过早恢复并发')
}
console.log('✅ HTTP/2 连接级错误会把分片上传收敛到单路，避免并发重试风暴')

assert.equal(adaptiveUploadConcurrency(8 * 1024 * 1024, 2_000, { hardwareConcurrency: 8 }), 4)
assert.equal(adaptiveUploadConcurrency(8 * 1024 * 1024, 8_000, { hardwareConcurrency: 8 }), 3)
assert.equal(adaptiveUploadConcurrency(8 * 1024 * 1024, 30_000, { hardwareConcurrency: 8 }), 1)
assert.equal(adaptiveUploadConcurrency(8 * 1024 * 1024, 2_000, { saveData: true, hardwareConcurrency: 8 }), 1)
assert.equal(adaptiveUploadConcurrency(8 * 1024 * 1024, 2_000, { deviceMemoryGb: 2, hardwareConcurrency: 8 }), 2)
console.log('✅ 首个真实分片会按实测上行速度、设备内存与省流量模式选择 1–4 路')

// Chrome 按 HTTP RTT 估 effectiveType：大陆直连 LAX（RTT ~300ms）常被报成 3g，实际上行仍有十几 Mbps。
// 有真实样本时只看样本；没有样本时 3g 也至少两路，不能再锁死单路。
assert.equal(adaptiveUploadConcurrency(8 * 1024 * 1024, 3_000, { effectiveType: '3g', rttMs: 300, hardwareConcurrency: 8 }), 4)
assert.equal(adaptiveUploadConcurrency(8 * 1024 * 1024, 6_000, { effectiveType: '3g', rttMs: 300, hardwareConcurrency: 8 }), 3)
assert.equal(adaptiveUploadConcurrency(0, 0, { effectiveType: '3g', hardwareConcurrency: 8 }), 2)
assert.equal(adaptiveUploadConcurrency(8 * 1024 * 1024, 2_000, { effectiveType: '2g', hardwareConcurrency: 8 }), 1)
assert.equal(preferredUploadConcurrency({ effectiveType: '3g', hardwareConcurrency: 8, deviceMemoryGb: 8 }), 4)
assert.equal(preferredUploadConcurrency({ saveData: true, hardwareConcurrency: 8, deviceMemoryGb: 8 }), 1)
console.log('✅ effectiveType=3g 只在没有实测样本时参考，不再把高 RTT 线路锁成单路')

// 同一次断连打掉的几片只算一次故障；新连接上第一片成功后回到故障前的一半，再每两片升一档。
{
  let now = 0
  const gate = new MultipartUploadGate(4, 4, () => now, { hardwareConcurrency: 8 })
  await gate.run(async () => { now += 2_000 }, 8 * 1024 * 1024)
  assert.equal(gate.snapshot().limit, 4)
  const rejectors = []
  const inFlight = Array.from({ length: 4 }, () => gate.run(() => new Promise((_resolve, reject) => rejectors.push(reject))))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(gate.snapshot().active, 4)
  for (const reject of rejectors) reject({ status: 0 })
  await Promise.allSettled(inFlight)
  assert.equal(gate.snapshot().limit, 1, '新连接先只放一片')
  assert.equal(gate.snapshot().recovering, 'network')
  await gate.run(async () => { now += 2_000 }, 8 * 1024 * 1024)
  assert.equal(gate.snapshot().limit, 2, '新连接验证可用后回到故障前的一半，不从单路一档档爬')
  await gate.run(async () => { now += 2_000 }, 8 * 1024 * 1024)
  assert.equal(gate.snapshot().limit, 2)
  await gate.run(async () => { now += 2_000 }, 8 * 1024 * 1024)
  assert.equal(gate.snapshot().limit, 3, '连接断开后每两片成功升一档')
  await gate.run(async () => { now += 2_000 }, 8 * 1024 * 1024)
  await gate.run(async () => { now += 2_000 }, 8 * 1024 * 1024)
  assert.equal(gate.snapshot().limit, 4)
  assert.equal(gate.snapshot().recovering, null)
}
console.log('✅ 一次断连只降一次档：新连接确认可用后回到一半并发，再每两片升一档')

assert.equal(romPackWorkerConcurrency(100 * 1024 * 1024, { hardwareConcurrency: 8, deviceMemory: 8 }), 4)
assert.equal(romPackWorkerConcurrency(100 * 1024 * 1024, { hardwareConcurrency: 4, deviceMemory: 4 }), 2)
assert.equal(romPackWorkerConcurrency(100 * 1024 * 1024, { hardwareConcurrency: 8, deviceMemory: 2 }), 1)
assert.equal(romPackWorkerConcurrency(8 * 1024 * 1024, { hardwareConcurrency: 16, deviceMemory: 16 }), 1)
console.log('✅ 8BG 压缩加密按 CPU、内存与分块数选择 1–4 路 Worker，不会在低内存设备上过载')

// 失败重试只能复用“逐块原文 SHA 全部一致”的密文；同名、同大小、同 mtime 仍不够安全。
{
  const chunkSize = 8 * 1024 * 1024
  const source = new Uint8Array(chunkSize + 17)
  source[123] = 7
  source[chunkSize + 3] = 9
  const sha256 = async (bytes) => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex')
  const chunks = []
  for (let at = 0; at < source.byteLength; at += chunkSize) {
    const bytes = source.slice(at, Math.min(source.byteLength, at + chunkSize))
    chunks.push({ sourceSize: bytes.byteLength, sha256: await sha256(bytes), encodedSize: bytes.byteLength, cipherSize: bytes.byteLength + 16 })
  }
  const header = { originalSize: source.byteLength, chunkSize, chunks }
  const original = new File([source], 'retry.zip', { lastModified: 123 })
  let verified = 0
  assert.equal(await matchesRomPackSource(original, header, ({ loaded }) => { verified = loaded }), true)
  assert.equal(verified, source.byteLength)

  const changed = source.slice()
  changed[Math.floor(chunkSize / 2)] ^= 1
  assert.equal(await matchesRomPackSource(new File([changed], 'retry.zip', { lastModified: 123 }), header), false)
}
console.log('✅ 8BG 失败重试会逐块校验源 ROM；内容变化时绝不复用旧密文')

// 第一片是真实测速；高速链路直接放开，故障后仍须单路恢复，不能把多条重试一起打回边缘。
{
  let now = 0
  const gate = new MultipartUploadGate(4, 1, () => now, { hardwareConcurrency: 8 })
  assert.equal(gate.snapshot().limit, 1)
  await gate.run(async () => { now += 2_000 }, 8 * 1024 * 1024)
  assert.equal(gate.snapshot().limit, 4)
  assert.equal(gate.snapshot().calibrated, true)
  assert.ok(gate.snapshot().measuredMbps > 30)
  await assert.rejects(gate.run(async () => { throw { status: 503 } }))
  assert.equal(gate.snapshot().limit, 1)
  for (let i = 0; i < 4; i++) await gate.run(async () => { now += 2_000 }, 8 * 1024 * 1024)
  assert.equal(gate.snapshot().limit, 2, '故障后每四片只恢复一档')
}
console.log('✅ 高速上传测速后可升至四路；HTTP/2、限流和网关故障会降为单路并逐档恢复')

const headRequests = []
globalThis.fetch = async (url, init) => {
  headRequests.push({ url: String(url), method: init?.method ?? 'GET' })
  if (String(url).includes('prefix=covers%2Fdemo.webp')) {
    return Response.json({ objects: [
      { key: 'covers/demo.webp', size: 11, bucket: 'ROMS' },
      { key: 'covers/demo.webp', size: 22, bucket: 'COVERS' },
    ] })
  }
  return Response.json({ objects: [] })
}
assert.deepEqual(await headRom('covers/demo.webp'), { exists: true, size: 22 })
assert.deepEqual(await headRom('roms/nes/missing.nes.8bg'), { exists: false })
assert.equal(headRequests.every((request) => request.method === 'GET' && request.url.includes('/list?prefix=')), true)
console.log('✅ 上传前对象检测用 200 列表响应；不存在不再制造 HEAD 404，封面优先检查 COVERS 桶')

const small = new Blob(['abc'])
await assert.rejects(uploadRom(small, 'roms/nes/demo.nes'), /上传响应不完整/)
console.log('✅ 200 HTML 不会被当成成功上传')

xhrResponse = () => ({ status: 200, body: JSON.stringify({ ok: true, key: 'roms/nes/demo.nes', size: 2 }) })
await assert.rejects(uploadRom(small, 'roms/nes/demo.nes'), /对象大小不符/)
console.log('✅ 单发 PUT 的返回大小必须与原文件相同')
xhrResponse = () => ({ status: 200, body: JSON.stringify({ ok: true, key: 'roms/nes/demo.nes', size: 3 }) })
assert.equal((await uploadRom(small, 'roms/nes/demo.nes')).size, 3)
console.log('✅ 正常的小文件上传仍可完成')

const uploads = [
  { marker: '_uploads/one.marker', key: 'roms/ps2/one.iso', uploadId: 'up-1', size: 1, name: 'one.iso', at: '2026-09-15' },
  { marker: '_uploads/two.marker', key: 'roms/ps2/two.iso', uploadId: 'up-2', size: 1, name: 'two.iso', at: '2026-09-15' },
]
const seen = []
globalThis.fetch = async (url) => {
  seen.push(String(url))
  if (String(url).endsWith('/multipart')) return Response.json({ uploads: [uploads[0]], truncated: true, cursor: 'next' })
  if (String(url).includes('cursor=next')) return Response.json({ uploads: [uploads[1]], truncated: false })
  return Response.json({ error: 'abort denied' }, { status: 500 })
}
assert.deepEqual(await listOrphanUploads(), uploads)
assert.equal(seen.length, 2)
await assert.rejects(abortOrphanUpload(uploads[0]), /abort denied/)
console.log('✅ 残留列表翻完所有页；清理失败会报错')

let aborts = 0
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('?uploads')) return Response.json({ uploadId: 'up-large', marker: '_uploads/large.marker' })
  if (String(url).includes('uploadId=up-large') && init?.method === 'POST') return Response.json({ ok: true, key: 'roms/ps2/demo.iso', size: 1 })
  if (init?.method === 'DELETE') aborts++
  throw new Error(`unexpected request: ${url}`)
}
xhrResponse = (xhr) => ({ status: 200, body: JSON.stringify({ etag: `etag-${new URL(xhr.url).searchParams.get('partNumber')}` }) })
const large = new Blob([new Uint8Array(25 * 1024 * 1024)])
await assert.rejects(uploadRomMultipart(large, 'roms/ps2/demo.iso'), /R2 已完成上传，但对象大小/)
assert.equal(aborts, 0, '完成后的大小不符不能再重试或 abort 已经完成的对象')
console.log('✅ 分片合并后大小不符会阻止绑定，也不会重试 complete')

// 初始分片会话遇到 Worker 明确标记的临时 R2 503 时，应退避重试；其它未知状态不能重发 POST。
{
  const file = new File([new Uint8Array(25 * 1024 * 1024)], 'demo.cso', { lastModified: 456 })
  let starts = 0
  let completes = 0
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (target.endsWith('/roms/psp/demo.cso?uploads')) {
      starts++
      if (starts === 1) return Response.json({ error: '开始分片上传暂时失败，请保留续传信息后重试', code: 'storage_unavailable', retryable: true }, { status: 503 })
      return Response.json({ uploadId: 'up-cso-retry', marker: '_uploads/cso-retry.marker' })
    }
    if (target.includes('uploadId=up-cso-retry') && init?.method === 'POST') {
      completes++
      return Response.json({ ok: true, key: 'roms/psp/demo.cso', size: file.size })
    }
    throw new Error(`unexpected request: ${target}`)
  }
  xhrResponse = (xhr) => ({ status: 200, body: JSON.stringify({ etag: `cso-${new URL(xhr.url).searchParams.get('partNumber')}` }) })
  assert.equal((await uploadRomMultipart(file, 'roms/psp/demo.cso')).size, file.size)
  assert.equal(starts, 2, '明确可重试的 503 应只重试创建会话一次')
  assert.equal(completes, 1, '成功创建后只合并一次')
}
console.log('✅ PSP CSO 创建分片会话遇到临时 503 会退避重试并完成上传')

// 两份镜像的文件名、大小、修改时间完全相同，只有内容不同；旧续传条件会把它们拼错。
const bytes = new Uint8Array(25 * 1024 * 1024)
const firstFile = new File([bytes], 'same.iso', { lastModified: 123 })
bytes[0] = 1
const changedFile = new File([bytes], 'same.iso', { lastModified: 123 })
let creates = 0
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('?uploads')) return Response.json({ uploadId: `up-ident-${++creates}`, marker: `_uploads/ident-${creates}.marker` })
  if (String(url).includes('uploadId=up-ident-') && init?.method === 'POST') return Response.json({ ok: true, key: 'roms/ps2/collision.iso', size: changedFile.size })
  throw new Error(`unexpected request: ${url}`)
}
xhrResponse = (xhr) => {
  const number = Number(new URL(xhr.url).searchParams.get('partNumber'))
  if (creates === 1 && number !== 1) return { status: 0, body: '' }
  return { status: 200, body: JSON.stringify({ etag: `etag-${number}` }) }
}
await assert.rejects(uploadRomMultipart(firstFile, 'roms/ps2/collision.iso'), /重新选同一个文件/)
assert.equal(listPendingUploads().length, 1, '第一次失败后应留下可续传的账本')
await uploadRomMultipart(changedFile, 'roms/ps2/collision.iso')
assert.equal(creates, 2, '内容不同必须新建上传，不能拿旧分片拼进新 ISO')
console.log('✅ 同名同大小同时间戳、内容不同的 ISO 不会错误续传')

// 新 Worker 声明分片号请求头时：分片与合并都走同一个固定 URL（浏览器只预检一次），一开始就两片在途。
{
  const file = new File([new Uint8Array(25 * 1024 * 1024)], 'header.iso', { lastModified: 321 })
  const base = 'https://w.test/roms/ps2/header.iso?uploadId=up-header'
  let completeUrl = ''
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/roms/ps2/header.iso?uploads')) {
      return Response.json({ uploadId: 'up-header', marker: '_uploads/header.marker', partNumberHeader: PART_NUMBER_HEADER })
    }
    if (String(url).includes('uploadId=up-header') && init?.method === 'POST') {
      completeUrl = String(url)
      return Response.json({ ok: true, key: 'roms/ps2/header.iso', size: file.size })
    }
    throw new Error(`unexpected request: ${url}`)
  }
  const urls = new Set()
  const numbers = []
  let inFlight = 0
  let peak = 0
  const releases = []
  xhrResponse = (xhr) => {
    urls.add(xhr.url)
    const number = Number(xhr.headers[PART_NUMBER_HEADER])
    numbers.push(number)
    inFlight++
    peak = Math.max(peak, inFlight)
    return new Promise((resolve) => releases.push(() => {
      inFlight--
      resolve({ status: 200, body: JSON.stringify({ etag: `h-${number}` }) })
    }))
  }
  const upload = uploadRomMultipart(file, 'roms/ps2/header.iso')
  // 让两路都发出去后再放第一片回来：首片单路测速那一套已经去掉
  for (let i = 0; i < 20 && releases.length < 2; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(releases.length, 2, '一开始就应有两片同时在途')
  const pump = setInterval(() => releases.shift()?.(), 1)
  assert.equal((await upload).size, file.size)
  clearInterval(pump)
  assert.deepEqual([...urls], [base], '所有分片共用一个 URL，分片号只在请求头里')
  assert.equal(completeUrl, base, '合并分片复用同一个 URL 的预检缓存')
  assert.deepEqual([...numbers].sort((a, b) => a - b), [1, 2, 3, 4])
  assert.ok(peak >= 2)
  assert.equal(partUploadUrl('https://w.test', { key: 'roms/a b.iso', uploadId: 'u', partNumberHeader: 'X-Evil' }, 3), 'https://w.test/roms/a%20b.iso?uploadId=u&partNumber=3', '只认固定头名')
}
console.log('✅ 新 Worker 下分片走固定 URL + 请求头分片号，整次上传只需一次 CORS 预检，开局两片并发')

// 续传沿用账本里的写法：旧账本（查询串）和新账本（请求头）都能接着传，不会因为升级断掉续传。
for (const workerHeader of [false, true]) {
  const key = `roms/ps2/resume-${workerHeader ? 'header' : 'query'}.iso`
  const file = new File([new Uint8Array(17 * 1024 * 1024)], `resume-${workerHeader}.iso`, { lastModified: 654 })
  let creates = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('?uploads')) {
      creates++
      return Response.json({ uploadId: `up-r-${workerHeader}`, marker: `_uploads/r-${workerHeader}.marker`, ...(workerHeader ? { partNumberHeader: PART_NUMBER_HEADER } : {}) })
    }
    if (init?.method === 'POST') return Response.json({ ok: true, key, size: file.size })
    throw new Error(`unexpected request: ${url}`)
  }
  let phase = 1
  const calls = []
  xhrResponse = (xhr) => {
    const fromQuery = new URL(xhr.url).searchParams.get('partNumber')
    const number = Number(fromQuery ?? xhr.headers[PART_NUMBER_HEADER])
    calls.push({ phase, number, query: fromQuery !== null, header: PART_NUMBER_HEADER in xhr.headers })
    // 口令失效（401）不作废续传账本，正好用来模拟「传了一半，修好后重传」
    if (phase === 1 && number !== 1) return { status: 401, body: JSON.stringify({ error: 'unauthorized' }) }
    return { status: 200, body: JSON.stringify({ etag: `r-${number}` }) }
  }
  await assert.rejects(uploadRomMultipart(file, key), /重新选同一个文件/)
  assert.equal(listPendingUploads().find((p) => p.key === key)?.partNumberHeader, workerHeader ? PART_NUMBER_HEADER : undefined)
  phase = 2
  assert.equal((await uploadRomMultipart(file, key)).size, file.size)
  assert.equal(creates, 1, '应续传原会话')
  const resumedCalls = calls.filter((call) => call.phase === 2)
  assert.deepEqual(resumedCalls.map((call) => call.number).sort(), [2, 3])
  assert.ok(resumedCalls.every((call) => call.query === !workerHeader && call.header === workerHeader))
}
console.log('✅ 续传沿用账本里的分片号写法：旧账本走查询串，新账本走请求头')

// 多文件批量上传：并发与在途字节都有上限，单个超大文件也能独占；失败后不再开新文件、等在途的结束再报。
{
  const { runUploadPool, UploadPoolError } = await import('../src/admin/uploadPool.ts')
  const MB = 1024 * 1024
  const sizes = [1, 1, 1, 1, 1, 40, 30, 70, 1]
  let active = 0
  let activeBytes = 0
  let peak = 0
  let peakBytes = 0
  const started = []
  const results = await runUploadPool(sizes, (n) => n * MB, async (n, i) => {
    started.push(i)
    active++
    activeBytes += n * MB
    peak = Math.max(peak, active)
    peakBytes = Math.max(peakBytes, activeBytes)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    active--
    activeBytes -= n * MB
    return `r${i}`
  }, { maxInFlight: 4, maxBytesInFlight: 64 * MB })
  assert.deepEqual(results, sizes.map((_n, i) => `r${i}`), '结果按原顺序')
  assert.equal(peak, 4, '小文件应四路同时在途')
  assert.ok(peakBytes <= 70 * MB, '在途字节受上限约束，只有单个超限文件可独占')
  assert.deepEqual([...started].sort((a, b) => a - b), sizes.map((_n, i) => i))

  const launched = []
  let finished = 0
  await assert.rejects(runUploadPool([1, 2, 3, 4, 5, 6, 7, 8], () => 1, async (n, i) => {
    launched.push(i)
    await new Promise((resolve) => setImmediate(resolve))
    if (i === 1) throw new Error('boom')
    await new Promise((resolve) => setImmediate(resolve))
    finished++
  }, { maxInFlight: 4, maxBytesInFlight: 64 * MB }), (error) => {
    assert.ok(error instanceof UploadPoolError)
    assert.equal(error.failure.index, 1)
    assert.equal(error.message, 'boom')
    assert.equal(error.failure.done, finished, '报错时在途的已全部结束，成功数是准的')
    return true
  })
  assert.ok(launched.length < 8, '失败后不再开新文件')
}
const swfUploadSource = (await import('node:fs')).readFileSync(new URL('../src/admin/swfUpload.ts', import.meta.url), 'utf8')
assert.match(swfUploadSource, /runUploadPool\(picked,[\s\S]*maxInFlight: 4, maxBytesInFlight: 64 \* 1024 \* 1024/, 'Flash 多 SWF 包必须走有上限的并发池')
console.log('✅ 多文件批量上传四路并发、在途字节有上限；失败后停开新文件并等在途结束再报')

const deleted = []
globalThis.fetch = async (url, init) => {
  if (String(url).includes('/list?')) return Response.json({ objects: [
    { key: 'roms/flash/demo/a.swf', size: 1 },
    { key: 'roms/flash/demo/b.swf', size: 1 },
  ], truncated: false })
  if (String(url).endsWith('/bulk')) {
    const keys = JSON.parse(init.body).keys
    deleted.push(keys)
    return Response.json({ ok: true, deleted: keys })
  }
  throw new Error(`unexpected request: ${url}`)
}
assert.deepEqual(await deleteRomDir('roms/flash/demo'), ['roms/flash/demo/a.swf', 'roms/flash/demo/b.swf'])
assert.equal(deleted.length, 1)
console.log('✅ 多文件包通过一次 R2 批量请求删除')

let oldDeletes = 0
globalThis.fetch = async (url, init) => {
  if (String(url).includes('/list?')) return Response.json({ objects: [
    { key: 'roms/flash/demo/a.swf', size: 1 },
    { key: 'roms/flash/demo/b.swf', size: 1 },
  ], truncated: false })
  if (String(url).endsWith('/bulk')) return Response.json({ error: 'POST 需要 ?uploads（开始）或 ?uploadId=（完成）' }, { status: 400 })
  if (init?.method === 'DELETE') {
    oldDeletes++
    return Response.json({ ok: true })
  }
  throw new Error(`unexpected request: ${url}`)
}
assert.equal((await deleteRomDir('roms/flash/demo')).length, 2)
assert.equal(oldDeletes, 2)
console.log('✅ 旧 Worker 会退回原来的逐文件删除')

globalThis.fetch = async (url) => Response.json({ objects: [], truncated: true, cursor: String(Number(new URL(url).searchParams.get('cursor') || 0) + 1) })
await assert.rejects(listRomObjects('roms/ps2'), /文件过多/)
console.log('✅ R2 列表超过页面上限时明确报错，不会静默遗漏文件')

const pendingSockdrive = {
  sourceKey: 'sockdrive-staging/12345678-1234-1234-1234-123456789abc.zip',
  sourceSize: 123456,
  gameSlug: 'demo',
  lang: 'zh-Hant',
  targetRomKey: 'roms/dos/demo.zh-Hant.zip.8bg',
  expectedRomKey: 'roms/dos/demo.zh-Hant.zip.8bg',
  executable: 'GAME.EXE',
  version: 'v123',
  expectedSockdrive: '',
  encoding: 'br',
}
rememberPendingSockdriveCreation('demo', pendingSockdrive, 'zh-Hant')
assert.deepEqual(rememberedPendingSockdriveCreation('demo', 'zh-Hant'), pendingSockdrive)
clearPendingSockdriveCreation('demo', 'zh-Hant')
assert.equal(rememberedPendingSockdriveCreation('demo', 'zh-Hant'), null)
console.log('✅ 已上传的 Sockdrive staging 请求可跨刷新恢复，成功后能清账')

const completedJob = {
  id: '12345678-1234-1234-1234-123456789abc',
  sourceKey: pendingSockdrive.sourceKey,
  targetPrefix: 'sockdrives/demo-zh-hant-v123',
  status: 'completed',
  progress: 100,
  sourceSize: pendingSockdrive.sourceSize,
  outputBytes: 1,
  outputFiles: 1,
  gameSlug: 'demo',
  lang: 'zh-Hant',
  targetRomKey: pendingSockdrive.targetRomKey,
  executable: 'GAME.EXE',
  bound: true,
  message: '',
  error: '',
}
let createAttempts = 0
globalThis.fetch = async (url, init) => {
  assert.equal(init?.method, 'POST')
  assert.match(String(url), /\/api\/admin\/sockdrive-conversions$/)
  createAttempts++
  if (createAttempts < 3) return Response.json({ error: 'temporary gateway' }, { status: createAttempts === 1 ? 502 : 504 })
  return Response.json(completedJob, { status: 202 })
}
assert.equal((await createSockdriveConversion(pendingSockdrive)).id, completedJob.id)
assert.equal(createAttempts, 3)
assert.equal(preserveSockdriveSourceAfterCreateError(new ApiError('bad gateway', 502, null)), true)
assert.equal(preserveSockdriveSourceAfterCreateError(new ApiError('conflict', 409, null)), false)
console.log('✅ 创建任务遇到 502/504 会幂等重试；不确定结果不会触发 staging 误删')

let polls = 0
const reconnects = []
globalThis.fetch = async (url, init) => {
  assert.equal(init?.method, 'GET')
  assert.match(String(url), /\/api\/admin\/sockdrive-conversions\//)
  polls++
  if (polls < 3) return Response.json({ error: 'temporary gateway' }, { status: polls === 1 ? 502 : 504 })
  return Response.json(completedJob)
}
const polled = await waitForSockdriveConversion(
  completedJob.id,
  undefined,
  undefined,
  (_error, attempt) => reconnects.push(attempt),
)
assert.equal(polled.status, 'completed')
assert.equal(polls, 3)
assert.deepEqual(reconnects, [1, 2])
console.log('✅ 状态查询的瞬时 502/504 只会自动重连，不再把运行中的后台任务误判为失败')
