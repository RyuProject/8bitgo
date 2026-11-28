/** 大型 DOS bundle：分片、缓存与坏缓存自愈的接线回归。 */
import assert from 'node:assert/strict'
import { build } from 'esbuild'

globalThis.__dosBlobCache = new Map()
globalThis.__dosBlobFetches = []
globalThis.__dosBlobResumeClears = []
globalThis.__dosBlobDeletes = []
globalThis.__dosBlobCachePuts = []
globalThis.__dosBlobCacheMeta = new Map()
globalThis.__dosBlobIntegrityManifests = new Map()
globalThis.__dosBlobIntegrityVerifiedTags = new WeakMap()
globalThis.__dosBlobIntegrityVerifies = []
globalThis.__dosBlobIntegrityMarks = []
globalThis.__dosBlobIntegrityBadBlobs = new WeakSet()
globalThis.__dosBlobAbortVerify = false
globalThis.__dosBlobVerifyStarted = false
globalThis.__dosBlobFailDecode = false
globalThis.__dosBlobAbortDecode = false
globalThis.__dosBlobDecodeStarted = false
globalThis.__dosBlobAbortReady = false
globalThis.__dosBlobReadyStarted = false
globalThis.__dosBlobUnreadable = false
globalThis.__dosBlobProbeUnreadable = false
globalThis.__dosBlobPrewarms = []
globalThis.__dosBlobReadyCalls = []
globalThis.__dosBlobPackLimits = []
globalThis.__dosBlobRemoteHeaders = new Map()
globalThis.__dosBlobRemoteHeaderChecks = []
globalThis.__dosBlobReady = true
globalThis.__dosBlobStored = new Blob([new Uint8Array([0x38, 0x42, 0x47, 0x31, 1, 2, 3])])
globalThis.__dosBlobPlain = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7])])

const built = await build({
  stdin: {
    contents: "export { prepareRemoteDosBundle } from './src/emulator/dosBundleSource.ts'",
    resolveDir: process.cwd(),
    sourcefile: 'dos-blob-source-test-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  logLevel: 'silent',
  plugins: [{
    name: 'dos-blob-fakes',
    setup(api) {
      const fake = (filter, name) => api.onResolve({ filter }, () => ({ path: name, namespace: 'dos-blob-test' }))
      fake(/^\.\/downloadResume$/, 'resume')
      fake(/^\.\/loadProgress$/, 'progress')
      fake(/^\.\/romCache$/, 'cache')
      fake(/^@\/lib\/jsdosBundle$/, 'bundle')
      fake(/^@\/services\/romPack$/, 'pack')
      fake(/^@\/services\/romIntegrity$/, 'integrity')
      // 换线路（assets ↔ cn-assets）由 romHosts 决定；这里只验证下载器确实拿到了备用地址。
      fake(/^@\/services\/romHosts$/, 'hosts')
      api.onLoad({ filter: /.*/, namespace: 'dos-blob-test' }, (args) => ({
        loader: 'js',
        contents: args.path === 'resume'
          ? `export const downloadResumeStore = { clear: async k => { globalThis.__dosBlobResumeClears.push(k) } }`
          : args.path === 'progress'
          ? `export const fetchBlobWithProgress = async (u, o) => { globalThis.__dosBlobFetches.push({ u, resumeKey: o.resumeKey, alternateUrls: o.alternateUrls, maxBytes: o.maxBytes }); const manifest = globalThis.__dosBlobIntegrityManifests.get(u); if (manifest) globalThis.__dosBlobIntegrityVerifiedTags.set(globalThis.__dosBlobStored, manifest.tag); return globalThis.__dosBlobStored };
               export const withResumeTimeout = async (task) => task;`
            : args.path === 'hosts'
              ? `export const alternateRomUrls = u => [u.replace('https://assets.example/', 'https://cn-assets.example/')]`
            : args.path === 'cache'
              ? `export const romCacheKey = u => /[?&]romv=/.test(u) ? u : '';
                 export const romCacheGetBlobRecord = async k => { const blob = globalThis.__dosBlobCache.get(k); return blob ? { blob, ...(globalThis.__dosBlobCacheMeta.get(k) ?? {}) } : null };
                 export const romCacheIntegrityIsFresh = (record, tag) => record?.integrityTag === tag && Number.isSafeInteger(record.integrityCheckedAt) && Date.now() - record.integrityCheckedAt <= 7 * 24 * 60 * 60 * 1000;
                 export const romCacheMarkIntegrityVerified = async (k, tag, size, identity) => { globalThis.__dosBlobIntegrityMarks.push({ k, tag, size, identity }); globalThis.__dosBlobCacheMeta.set(k, { ...identity, integrityTag: tag, integrityCheckedAt: Date.now() }) };
                 export const romCachePutBlob = async (k, b, tag) => { globalThis.__dosBlobCache.set(k, b); globalThis.__dosBlobCacheMeta.set(k, { recordId: 'written', storedAt: Date.now(), ...(tag ? { integrityTag: tag, integrityCheckedAt: Date.now() } : {}) }); globalThis.__dosBlobCachePuts.push({ k, b, tag }) };
                 export const romCacheDelete = async k => { globalThis.__dosBlobDeletes.push(k); globalThis.__dosBlobCache.delete(k); globalThis.__dosBlobCacheMeta.delete(k) };`
            : args.path === 'integrity'
              ? `export const fetchRomIntegrityManifest = async (u, signal) => { if (signal?.aborted) throw signal.reason; return globalThis.__dosBlobIntegrityManifests.get(u) ?? null };
                 export const romIntegrityManifestTag = async manifest => manifest.tag;
                 export const romBlobIntegrityTag = blob => globalThis.__dosBlobIntegrityVerifiedTags.get(blob);
                 export const verifyRomBlob = async (blob, manifest, signal) => {
                   globalThis.__dosBlobIntegrityVerifies.push({ blob, manifest });
                   if (globalThis.__dosBlobAbortVerify) {
                     globalThis.__dosBlobAbortVerify = false; globalThis.__dosBlobVerifyStarted = true;
                     await new Promise(resolve => { if (signal?.aborted) resolve(); else signal?.addEventListener('abort', resolve, { once: true }) });
                     throw signal?.reason ?? new DOMException('已取消', 'AbortError');
                   }
                   if (blob.size !== manifest.size || globalThis.__dosBlobIntegrityBadBlobs.has(blob)) throw new Error('DOS 缓存完整性校验失败');
                 }`
              : args.path === 'bundle'
                ? `export const isReadyJsdosBundleBlob = async (blob, timeout, signal, maxUnpackedBytes) => {
                     globalThis.__dosBlobReadyCalls.push({ maxUnpackedBytes })
                     if (globalThis.__dosBlobAbortReady) {
                       globalThis.__dosBlobAbortReady = false
                       globalThis.__dosBlobReadyStarted = true
                       if (!signal) throw new Error('ZIP 校验必须收到启动取消信号')
                       await new Promise(resolve => {
                         if (signal.aborted) resolve()
                         else signal.addEventListener('abort', resolve, { once: true })
                       })
                       throw signal.reason ?? new DOMException('已取消', 'AbortError')
                     }
                     return globalThis.__dosBlobReady
                   }`
              : `export const inspectRemoteRomPack = async (u, signal) => { globalThis.__dosBlobRemoteHeaderChecks.push(u); if (signal?.aborted) throw signal.reason; return globalThis.__dosBlobRemoteHeaders.get(u) ?? null };
                   export const isRomPackBytes = b => b[0] === 0x38 && b[1] === 0x42 && b[2] === 0x47 && b[3] === 0x31;
                   export const readBlobRange = async (blob, start, end) => {
                     if (globalThis.__dosBlobProbeUnreadable) {
                       globalThis.__dosBlobProbeUnreadable = false
                       const e = new Error('blob probe stuck'); e.name = 'NotReadableError'; throw e
                     }
                     return blob.slice(start, end).arrayBuffer()
                   };
                   export const isRomPackUrl = u => /\\.8bg(?:[?#]|$)/i.test(u);
                   export const prewarmRomPackDecoder = u => { globalThis.__dosBlobPrewarms.push(u) };
                   export const isBlobReadError = e => Boolean(e && e.name === 'NotReadableError');
                   export const unpackRomPackBlob = async (stored, onChunk, signal, maxUnpackedBytes) => {
                     globalThis.__dosBlobPackLimits.push(maxUnpackedBytes)
                     if (globalThis.__dosBlobAbortDecode) {
                       globalThis.__dosBlobAbortDecode = false
                       globalThis.__dosBlobDecodeStarted = true
                       if (!signal) throw new Error('解包必须收到启动取消信号')
                       await new Promise(resolve => {
                         if (signal.aborted) resolve()
                         else signal.addEventListener('abort', resolve, { once: true })
                       })
                       throw signal.reason ?? new DOMException('已取消', 'AbortError')
                     }
                     if (globalThis.__dosBlobUnreadable) {
                       globalThis.__dosBlobUnreadable = false
                       const e = new Error('blob store broken'); e.name = 'NotReadableError'; throw e
                     }
                     if (globalThis.__dosBlobFailDecode) { globalThis.__dosBlobFailDecode = false; throw new Error('bad cached key') }
                     onChunk?.()
                     return { name: 'fallout.en.zip', blob: globalThis.__dosBlobPlain, header: {} }
                   };`,
      }))
    },
  }],
})

const { prepareRemoteDosBundle } = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`
)

const url = 'https://assets.example/roms/dos/fallout.en.zip.8bg?romv=v1'
const progress = []
const first = await prepareRemoteDosBundle(url, (value) => progress.push(value), new AbortController().signal)
assert.equal(first.name, 'fallout.en.zip')
assert.equal(first.ready, true)
assert.equal(first.fromCache, false)
assert.equal(globalThis.__dosBlobFetches.length, 1)
assert.equal(globalThis.__dosBlobFetches[0].resumeKey, url, '版本化 URL 必须启用跨刷新分片续传')
assert.deepEqual(
  globalThis.__dosBlobFetches[0].alternateUrls,
  ['https://cn-assets.example/roms/dos/fallout.en.zip.8bg?romv=v1'],
  '当前线路重试用光后必须能换另一条 CDN 线路（AGENTS §2.12）',
)
assert.equal(globalThis.__dosBlobFetches[0].maxBytes, 2 * 1024 * 1024 * 1024 + 16 * 1024 * 1024, '8BG 下载上限应给容器头留空间，同时限制整个响应体')
assert.equal(globalThis.__dosBlobPackLimits.at(-1), 2 * 1024 * 1024 * 1024, '8BG 原始 ZIP 解包应使用 bundle 文件预算')
assert.equal(globalThis.__dosBlobReadyCalls.at(-1).maxUnpackedBytes, 2 * 1024 * 1024 * 1024, '预制 ZIP 的目录展开总量应使用独立硬上限')
assert.deepEqual(globalThis.__dosBlobPrewarms, [url], '8BG 包的解码器与密钥必须和下载并行预热（AGENTS §2.24.0c）')
assert.ok(progress.some((value) => value.detail === 'rom-pack'), '下载完成后的解密/解包必须显示真实状态')
const unpackStart = progress.findIndex((value) => value.detail === 'rom-pack-unpack-start')
const unpackComplete = progress.findIndex((value) => value.detail === 'rom-pack-unpack-complete')
assert.ok(unpackStart >= 0 && unpackComplete > unpackStart, 'DOS 8BG 解包应报告真实起止，且成功完成标记不能早于开始')
assert.equal(progress.at(-1).phase, 'rom', '解包与 ZIP 校验成功后才结束 ROM 准备阶段')
await Promise.resolve()
assert.equal(globalThis.__dosBlobCache.get(url), globalThis.__dosBlobStored, '缓存保持 8BG 密文，不落明文游戏包')

const oversized8bgUrl = 'https://assets.example/roms/dos/too-large.zip.8bg?romv=over-limit'
globalThis.__dosBlobRemoteHeaders.set(oversized8bgUrl, { originalSize: 769 * 1024 * 1024 })
const oversized8bgFetchesBefore = globalThis.__dosBlobFetches.length
await assert.rejects(
  prepareRemoteDosBundle(oversized8bgUrl, undefined, new AbortController().signal, 768 * 1024 * 1024, 512 * 1024 * 1024),
  (error) => error?.name === 'DosBundleSizeLimitError',
  '8BG 文件头已能证明游戏包过大时应在整包下载前停止',
)
assert.equal(globalThis.__dosBlobFetches.length, oversized8bgFetchesBefore, '超限 8BG 不能先消耗整包流量再拒绝')

const second = await prepareRemoteDosBundle(url, (value) => progress.push(value), new AbortController().signal)
assert.equal(second.fromCache, true)
assert.equal(globalThis.__dosBlobFetches.length, 1, '第二次开局不应重新下载 503MB')
assert.ok(progress.some((value) => value.cached === true && value.ratio === 1), '缓存命中必须告诉加载界面“无需下载”')
assert.ok(globalThis.__dosBlobResumeClears.includes(url), '完整缓存命中时清掉并发遗留的临时分片')

// DOS 的大包路径不能像普通解包那样只看 ZIP 目录；缓存密文也必须过本站 SHA-256 分块清单。
const integrityTag = `sha256:${'a'.repeat(64)}`
const integrityUrl = 'https://assets.example/roms/dos/verified.zip?romv=integrity-v1'
const integrityManifest = { size: globalThis.__dosBlobPlain.size, tag: integrityTag }
const integrityCachedBlob = globalThis.__dosBlobPlain
globalThis.__dosBlobIntegrityManifests.set(integrityUrl, integrityManifest)
globalThis.__dosBlobCache.set(integrityUrl, integrityCachedBlob)
globalThis.__dosBlobCacheMeta.set(integrityUrl, {
  recordId: 'stale-dos-cache', storedAt: Date.now() - 9 * 24 * 60 * 60 * 1000,
  integrityTag: 'sha256:old', integrityCheckedAt: Date.now() - 9 * 24 * 60 * 60 * 1000,
})
const verifiesBeforeCacheCheck = globalThis.__dosBlobIntegrityVerifies.length
const verifiedCachedDos = await prepareRemoteDosBundle(integrityUrl, undefined, new AbortController().signal)
assert.equal(verifiedCachedDos.fromCache, true)
assert.equal(globalThis.__dosBlobIntegrityVerifies.length, verifiesBeforeCacheCheck + 1,
  '旧 DOS 缓存必须按 SHA-256 清单完整复验')
assert.ok(globalThis.__dosBlobIntegrityMarks.some((entry) => entry.k === integrityUrl && entry.tag === integrityTag),
  '成功复验后给当前缓存记录写入清单印记')
const verifiesBeforeFreshHit = globalThis.__dosBlobIntegrityVerifies.length
await prepareRemoteDosBundle(integrityUrl, undefined, new AbortController().signal)
assert.equal(globalThis.__dosBlobIntegrityVerifies.length, verifiesBeforeFreshHit,
  '同一清单下的一周内命中不重复读取大型 DOS Blob')

// 被动改过但 ZIP 结构仍完整的数据必须丢弃；不能把解包成功误当成内容完整性证明。
const corruptUrl = 'https://assets.example/roms/dos/corrupt.zip?romv=integrity-v2'
const corruptCachedBlob = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 1, 1])])
globalThis.__dosBlobIntegrityManifests.set(corruptUrl, integrityManifest)
globalThis.__dosBlobCache.set(corruptUrl, corruptCachedBlob)
globalThis.__dosBlobCacheMeta.set(corruptUrl, { recordId: 'corrupt', storedAt: Date.now() - 9 * 86400000 })
globalThis.__dosBlobIntegrityBadBlobs.add(corruptCachedBlob)
const corruptDeletesBefore = globalThis.__dosBlobDeletes.length
const corruptFetchesBefore = globalThis.__dosBlobFetches.length
const originalWarn = console.warn
let recoveredCorruptDos
try {
  console.warn = () => {}
  recoveredCorruptDos = await prepareRemoteDosBundle(corruptUrl, undefined, new AbortController().signal)
} finally {
  console.warn = originalWarn
}
assert.equal(recoveredCorruptDos.fromCache, false)
assert.ok(globalThis.__dosBlobDeletes.slice(corruptDeletesBefore).includes(corruptUrl), '完整性失败的 DOS 缓存必须删除')
assert.equal(globalThis.__dosBlobFetches.length, corruptFetchesBefore + 1, '坏缓存应只触发一次网络自愈')
assert.equal(globalThis.__dosBlobCachePuts.findLast((entry) => entry.k === corruptUrl)?.tag, integrityTag,
  '下载器已验证的 DOS 密文应把完整性印记一并写入缓存')
const verifiesBeforeRedownloadHit = globalThis.__dosBlobIntegrityVerifies.length
await prepareRemoteDosBundle(corruptUrl, undefined, new AbortController().signal)
assert.equal(globalThis.__dosBlobIntegrityVerifies.length, verifiesBeforeRedownloadHit,
  '已验证的新下载在清单未变时可直接命中缓存')

// 切换游戏中止大 Blob 复验时，不能把正确缓存误判坏包并清掉。
const abortIntegrityUrl = 'https://assets.example/roms/dos/abort-integrity.zip?romv=integrity-v3'
globalThis.__dosBlobIntegrityManifests.set(abortIntegrityUrl, integrityManifest)
globalThis.__dosBlobCache.set(abortIntegrityUrl, integrityCachedBlob)
globalThis.__dosBlobCacheMeta.set(abortIntegrityUrl, { recordId: 'abort-integrity', storedAt: Date.now() - 9 * 86400000 })
globalThis.__dosBlobAbortVerify = true
globalThis.__dosBlobVerifyStarted = false
const abortIntegrityController = new AbortController()
const abortIntegrityFetchesBefore = globalThis.__dosBlobFetches.length
const pendingIntegrityAbort = prepareRemoteDosBundle(abortIntegrityUrl, undefined, abortIntegrityController.signal)
for (let attempt = 0; attempt < 20 && !globalThis.__dosBlobVerifyStarted; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 0))
}
assert.equal(globalThis.__dosBlobVerifyStarted, true, '测试需等到本地 DOS Blob 完整性复验开始再取消')
abortIntegrityController.abort(new DOMException('game changed', 'AbortError'))
await assert.rejects(pendingIntegrityAbort, (error) => error?.name === 'AbortError')
assert.equal(globalThis.__dosBlobCache.get(abortIntegrityUrl), integrityCachedBlob, '取消复验不能删除有效 DOS 缓存')
assert.ok(!globalThis.__dosBlobDeletes.includes(abortIntegrityUrl), '取消复验不能走坏缓存自愈')
assert.equal(globalThis.__dosBlobFetches.length, abortIntegrityFetchesBefore, '取消复验后不应额外下载 ROM')

const url2FetchesBefore = globalThis.__dosBlobFetches.length
const url2 = 'https://assets.example/roms/dos/fallout.en.zip.8bg?romv=v2'
globalThis.__dosBlobCache.set(url2, globalThis.__dosBlobStored)
globalThis.__dosBlobFailDecode = true
let recovered
try {
  console.warn = () => {}
  recovered = await prepareRemoteDosBundle(url2, undefined, new AbortController().signal)
} finally {
  console.warn = originalWarn
}
assert.equal(recovered.fromCache, false)
assert.ok(globalThis.__dosBlobDeletes.includes(url2), '旧密钥/截断缓存必须删除后回网络自愈')
assert.equal(globalThis.__dosBlobFetches.length, url2FetchesBefore + 1)

// 玩家离开页面时，缓存解包必须中止，且不能把有效密文缓存当成坏包删除。
const abortUrl = 'https://assets.example/roms/dos/fallout.en.zip.8bg?romv=abort'
globalThis.__dosBlobCache.set(abortUrl, globalThis.__dosBlobStored)
globalThis.__dosBlobAbortDecode = true
globalThis.__dosBlobDecodeStarted = false
const abortController = new AbortController()
const abortFetchesBefore = globalThis.__dosBlobFetches.length
const pendingAbort = prepareRemoteDosBundle(abortUrl, undefined, abortController.signal)
for (let attempt = 0; attempt < 20 && !globalThis.__dosBlobDecodeStarted; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 0))
}
assert.equal(globalThis.__dosBlobDecodeStarted, true, '测试需等到缓存包体解码已开始再取消')
abortController.abort(new DOMException('game changed', 'AbortError'))
await assert.rejects(pendingAbort, (error) => error?.name === 'AbortError')
assert.equal(globalThis.__dosBlobCache.get(abortUrl), globalThis.__dosBlobStored, '取消解包不能清除有效 ROM 缓存')
assert.ok(!globalThis.__dosBlobDeletes.includes(abortUrl), '用户取消不能进入坏缓存自愈')
assert.equal(globalThis.__dosBlobFetches.length, abortFetchesBefore, '缓存解包取消后不应额外下载游戏包')

// 普通 ZIP 的目录检查也必须听从本局取消信号，不能在切换游戏后继续扫 Blob。
const abortZipUrl = 'https://assets.example/roms/dos/fallout.en.zip?romv=abort-zip'
globalThis.__dosBlobCache.set(abortZipUrl, globalThis.__dosBlobPlain)
globalThis.__dosBlobAbortReady = true
globalThis.__dosBlobReadyStarted = false
const zipAbortController = new AbortController()
const zipAbortFetchesBefore = globalThis.__dosBlobFetches.length
const pendingZipAbort = prepareRemoteDosBundle(abortZipUrl, undefined, zipAbortController.signal)
for (let attempt = 0; attempt < 20 && !globalThis.__dosBlobReadyStarted; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 0))
}
assert.equal(globalThis.__dosBlobReadyStarted, true, '测试需等到缓存 ZIP 目录检查已开始再取消')
zipAbortController.abort(new DOMException('game changed', 'AbortError'))
await assert.rejects(pendingZipAbort, (error) => error?.name === 'AbortError')
assert.equal(globalThis.__dosBlobCache.get(abortZipUrl), globalThis.__dosBlobPlain, '取消 ZIP 校验不能清除有效缓存')
assert.ok(!globalThis.__dosBlobDeletes.includes(abortZipUrl), '取消 ZIP 校验不能触发坏缓存自愈')
assert.equal(globalThis.__dosBlobFetches.length, zipAbortFetchesBefore, '取消 ZIP 校验后不应发起重新下载')

const unversioned = 'https://assets.example/roms/dos/fallout.en.zip.8bg'
const unversionedFetchesBefore = globalThis.__dosBlobFetches.length
await prepareRemoteDosBundle(unversioned, undefined, new AbortController().signal)
await prepareRemoteDosBundle(unversioned, undefined, new AbortController().signal)
assert.equal(globalThis.__dosBlobFetches.length, unversionedFetchesBefore + 2, '无版本 URL 不得缓存或续传，避免两代 ROM 拼包')
assert.equal(globalThis.__dosBlobFetches.at(-1).resumeKey, undefined)

// 续传片拼出的包读不出来（NotReadableError）：作废续传片，不带续传整包重下一次（AGENTS §2.8.4）。
const url3 = 'https://assets.example/roms/dos/fallout.en.zip.8bg?romv=v3'
globalThis.__dosBlobUnreadable = true
const fetchesBefore = globalThis.__dosBlobFetches.length
const clearsBefore = globalThis.__dosBlobResumeClears.length
let reread
try {
  console.warn = () => {}
  reread = await prepareRemoteDosBundle(url3, undefined, new AbortController().signal)
} finally {
  console.warn = originalWarn
}
assert.equal(reread.name, 'fallout.en.zip')
assert.equal(globalThis.__dosBlobFetches.length, fetchesBefore + 2, '读不出来时必须重下一次')
assert.equal(globalThis.__dosBlobFetches.at(-2).resumeKey, url3, '第一次仍带续传')
assert.equal(globalThis.__dosBlobFetches.at(-1).resumeKey, undefined, '重下那次不能再拼旧续传片')
assert.ok(globalThis.__dosBlobResumeClears.slice(clearsBefore).includes(url3), '重下前必须作废这组续传片')

// 解密前的四字节魔数探测本身也可能遇到坏 Blob；它必须走同一条有界读取 / 续传作废恢复。
const url4 = 'https://assets.example/roms/dos/fallout.en.zip.8bg?romv=v4'
globalThis.__dosBlobProbeUnreadable = true
const probeFetchesBefore = globalThis.__dosBlobFetches.length
const probeClearsBefore = globalThis.__dosBlobResumeClears.length
let probeRecovered
try {
  console.warn = () => {}
  probeRecovered = await prepareRemoteDosBundle(url4, undefined, new AbortController().signal)
} finally {
  console.warn = originalWarn
}
assert.equal(probeRecovered.name, 'fallout.en.zip')
assert.equal(globalThis.__dosBlobFetches.length, probeFetchesBefore + 2, '魔数读取失败后必须重下而不是停在 100%')
assert.ok(globalThis.__dosBlobResumeClears.slice(probeClearsBefore).includes(url4), '魔数读取失败时必须作废续传片')

globalThis.__dosBlobStored = globalThis.__dosBlobPlain
globalThis.__dosBlobReady = false
const plain = await prepareRemoteDosBundle('https://assets.example/game.zip?romv=plain', undefined, new AbortController().signal)
assert.equal(plain.name, 'game.zip')
assert.equal(plain.ready, false, '没有 dosbox.conf 的普通 ZIP 必须回旧逻辑补配置')
const limitedPlain = await prepareRemoteDosBundle('https://assets.example/small.zip?romv=limited', undefined, new AbortController().signal, 64 * 1024, 32 * 1024)
assert.equal(limitedPlain.ready, false)
assert.equal(globalThis.__dosBlobFetches.at(-1).maxBytes, 64 * 1024, '普通 ZIP 下载应在完整读入前受设备预算限制')
assert.equal(globalThis.__dosBlobReadyCalls.at(-1).maxUnpackedBytes, 32 * 1024, '普通 ZIP 目录检查必须带上设备展开上限')

const tooLargeCacheUrl = 'https://assets.example/oversized.zip?romv=oversized'
const oversizedCachedBlob = new Blob([new Uint8Array([1])])
Object.defineProperty(oversizedCachedBlob, 'size', { value: 1024 })
globalThis.__dosBlobCache.set(tooLargeCacheUrl, oversizedCachedBlob)
const oversizedDeletesBefore = globalThis.__dosBlobDeletes.length
await assert.rejects(
  prepareRemoteDosBundle(tooLargeCacheUrl, undefined, new AbortController().signal, 512, 512),
  (error) => error?.name === 'DosBundleSizeLimitError',
  '超过设备包体上限的缓存必须在解码前失败',
)
assert.equal(globalThis.__dosBlobDeletes.length, oversizedDeletesBefore, '容量限制不是缓存损坏，不能删掉玩家的有效缓存')

console.log('DOS Blob：分片续传、完整性清单复验、坏缓存与读不出包自愈、取消保护、普通 ZIP 回退通过')
