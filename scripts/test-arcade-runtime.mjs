/**
 * 街机启动链的高风险边界回归。
 *
 * 这些问题在 UI 上都是“黑屏 / Romset is unknown / 缺文件”，但原因分别是
 * 核心能力用错、某一份注入失败扩散、ZIP 目录套层和发布遗漏核心。
 * 所以把共性决策拆成纯函数后集中守住，避免只测某一款 ROM 的偶然通过。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { canUseFbneoJs, FBNEO_JS_ASSET } from '../src/emulator/fbneoJs.ts'
import { arcadeCoreBuild } from '../src/emulator/arcadeSaveKey.ts'
import { EJS_CORE_VERSIONS } from '../src/emulator/ejsCoreVersionsData.ts'
import { readFile } from 'node:fs/promises'
import { unzipSync, zipSync } from 'fflate'
import { arcadeCoreForRomData, supportsFbneoRomData } from '../src/emulator/arcadeCore.ts'
import {
  emulatorJsDownloadPhase,
  isCriticalEmulatorJsDownload,
  isHttpEmulatorJsRequest,
} from '../src/emulator/emulatorjsDownload.ts'
import { writeFsInjections } from '../src/emulator/fsInjection.ts'
import { arcadeArchiveLayoutProblem, prepareArcadeArchive } from '../src/lib/arcadeArchive.ts'
import { assertValidZipBlob } from '../src/lib/unzip.ts'
import { selectArcadeSetItems, repairKnownArcadeSet } from '../src/lib/arcadeKnownSetRepair.ts'
import { arcadeLegacyCore, arcadeLegacyFingerprint, prepareLegacyArcadeArchive } from '../src/lib/arcadeLegacyCore.ts'
import { matchLocalArcadeHack } from '../src/emulator/arcadeHack.ts'
import { REQUIRED_SELF_BUILT_CORES } from '../src/config/emulators.ts'
import { readdir } from 'node:fs/promises'
import { EJS_WEBGL2_DEFAULT_CORES, emulatorJsCoreDataFile } from '../src/emulator/paths.ts'
import {
  ejsCachedUrls,
  emulatorJsCoreDataKey,
  emulatorJsCoreRoute,
  observeEjsCoreLoadEvent,
  observeEjsCoreWarmEvent,
  warmEmulatorJsStart,
} from '../src/emulator/ejsStartWarm.ts'
import { dipNameOf } from '../src/emulator/dipPlan.ts'
import { matchRomset } from '../src/lib/arcadeRomset.ts'
import { canonicalMameRomset } from '../src/emulator/mameRomset.ts'
import { ejsCoreForExplicitStart } from '../src/emulator/prewarm.ts'

let failed = 0
const check = async (name, fn) => {
  try {
    await fn()
    console.log(`  ✅ ${name}`)
  } catch (error) {
    failed++
    console.error(`  ❌ ${name}\n     ${error instanceof Error ? error.message : error}`)
  }
}

console.log('\n街机启动链体检')

const emulatorjsAdapter = await readFile(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
const emulatorPlayer = await readFile(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
await check('合包按 CRC 和长度提取完整集，缺件时保留原包', async () => {
  const entries = [
    { name: 'a/rom', crc32: 12, uncompressedSize: 8 },
    { name: 'b/rom', crc32: 34, uncompressedSize: 16 },
    { name: 'wrong', crc32: 12, uncompressedSize: 9 },
  ]
  assert.deepEqual(selectArcadeSetItems(entries, [['first', 8, 12], ['second', 16, 34]]), [
    { entry: entries[0], name: 'first' }, { entry: entries[1], name: 'second' },
  ])
  assert.equal(selectArcadeSetItems(entries, [['missing', 8, 34]]), null)
  assert.equal(await repairKnownArcadeSet(new Blob(), entries, 'kingball.zip'), null)
})


await check('历史街机包按完整目录匹配兼容核心并重写旧名称', async () => {
  // 只构造测试目录与空白数据，避免把游戏程序提交到仓库。
  const metadata = [{"name":"if-a-a0.bin","crc32":888024439,"uncompressedSize":65536},{"name":"if-a-a1.bin","crc32":1808958555,"uncompressedSize":65536},{"name":"if-a-a2.bin","crc32":151867621,"uncompressedSize":65536},{"name":"if-a-a3.bin","crc32":982397059,"uncompressedSize":65536},{"name":"if-a-b0.bin","crc32":3022374953,"uncompressedSize":65536},{"name":"if-a-b1.bin","crc32":3921666622,"uncompressedSize":65536},{"name":"if-a-b2.bin","crc32":627986674,"uncompressedSize":65536},{"name":"if-a-b3.bin","crc32":1281894277,"uncompressedSize":65536},{"name":"if-c-00.bin","crc32":1952343608,"uncompressedSize":131072},{"name":"if-c-10.bin","crc32":3071312969,"uncompressedSize":131072},{"name":"if-c-20.bin","crc32":2935176378,"uncompressedSize":131072},{"name":"if-c-30.bin","crc32":530114197,"uncompressedSize":131072},{"name":"if-c-h0-a.bin","crc32":4123608164,"uncompressedSize":65536},{"name":"if-c-h3.bin","crc32":3926066497,"uncompressedSize":131072},{"name":"if-c-l0-a.bin","crc32":2277848318,"uncompressedSize":65536},{"name":"if-c-l3.bin","crc32":3328893768,"uncompressedSize":131072},{"name":"if-c-v0.bin","crc32":3412369812,"uncompressedSize":65536},{"name":"if-c-v1.bin","crc32":1169591285,"uncompressedSize":65536},{"name":"imgfight_i8751h.bin","crc32":4010627224,"uncompressedSize":4096}]
  assert.equal(arcadeLegacyCore('imgfight.zip', metadata), 'mame2003_plus')
  assert.equal(arcadeLegacyCore('other.zip', metadata), undefined)
  assert.equal(arcadeLegacyCore('imgfight.zip', metadata.slice(1)), undefined)
  assert.equal(arcadeLegacyFingerprint(metadata), arcadeLegacyFingerprint([...metadata].reverse()))
  const bytes = Uint8Array.from(zipSync(Object.fromEntries(
    metadata.map((e) => [e.name, new Uint8Array(e.uncompressedSize)]),
  ), { level: 0 }))
  const view = new DataView(bytes.buffer)
  const initial = await assertValidZipBlob(new Blob([bytes.buffer]))
  const crcByName = new Map(metadata.map((e) => [e.name, e.crc32]))
  for (const entry of initial) view.setUint32(entry.offset + 14, crcByName.get(entry.name), true)
  let central = view.getUint32(bytes.length - 22 + 16, true)
  for (const entry of initial) {
    view.setUint32(central + 16, crcByName.get(entry.name), true)
    central += 46 + view.getUint16(central + 28, true) + view.getUint16(central + 30, true) + view.getUint16(central + 32, true)
  }
  const blob = new Blob([bytes.buffer])
  const entries = await assertValidZipBlob(blob)
  const prepared = await prepareLegacyArcadeArchive(blob, entries, 'imgfight.zip')
  assert.ok(prepared.entries.some((e) => e.name === 'if-c-h0.bin' && e.crc32 === 0xf5c94464))
  assert.equal(arcadeLegacyCore('imgfight.zip', prepared.entries), 'mame2003_plus')
  const untouched = await prepareLegacyArcadeArchive(blob, entries.slice(1), 'imgfight.zip')
  assert.equal(untouched.blob, blob)
})

await check('Captain Silver 仅为已验证的缺 MCU 旧包选择独立核心', () => {
  const entries = [{"name":"dx00.3d","crc32":4028561797,"uncompressedSize":32768},{"name":"dx01.12d","crc32":1460647180,"uncompressedSize":65536},{"name":"dx02.13d","crc32":1482840208,"uncompressedSize":65536},{"name":"dx03-12.18d","crc32":764571260,"uncompressedSize":32768},{"name":"dx04-1.19d","crc32":692266641,"uncompressedSize":65536},{"name":"dx05.3f","crc32":3945975589,"uncompressedSize":65536},{"name":"dx06.5f","crc32":3069911180,"uncompressedSize":65536},{"name":"dx07.7f","crc32":3997046807,"uncompressedSize":65536},{"name":"dx08.8f","crc32":1884881150,"uncompressedSize":65536},{"name":"dx09.10f","crc32":831674141,"uncompressedSize":65536},{"name":"dx10.12f","crc32":1056406066,"uncompressedSize":65536},{"name":"dx11.13f","crc32":2633225656,"uncompressedSize":65536},{"name":"dx12.10k","crc32":2893592427,"uncompressedSize":65536},{"name":"dx13.13k","crc32":3542876903,"uncompressedSize":65536},{"name":"dx14.15k","crc32":2163243285,"uncompressedSize":65536}]
  assert.equal(arcadeLegacyCore('csilver.zip', entries), 'fbneo-csilver')
  assert.equal(arcadeLegacyCore('csilver.zip', entries.slice(1)), undefined)
  assert.equal(arcadeLegacyCore('other.zip', entries), undefined)
  assert.equal(arcadeLegacyCore('csilver.zip', [...entries, { name: 'dx-8.19a', crc32: 0xc0266263, uncompressedSize: 4096 }]), undefined)
})

await check('Diamond Run 的归档别名只在全部成员匹配时重组', () => {
  const metadata = [{"name":"d1","crc32":975496452,"uncompressedSize":16384},{"name":"d10","crc32":1966206413,"uncompressedSize":16384},{"name":"d11","crc32":1967347671,"uncompressedSize":16384},{"name":"d14","crc32":1863524707,"uncompressedSize":16384},{"name":"d17","crc32":2170859525,"uncompressedSize":16384},{"name":"d2","crc32":1633639279,"uncompressedSize":32768},{"name":"d3","crc32":4097234682,"uncompressedSize":32768},{"name":"d3o","crc32":3125541361,"uncompressedSize":16384},{"name":"d5","crc32":1161772958,"uncompressedSize":32768},{"name":"d5o","crc32":2925051194,"uncompressedSize":32768},{"name":"d6","crc32":2136071378,"uncompressedSize":16384},{"name":"d7","crc32":4250489460,"uncompressedSize":16384},{"name":"d8","crc32":1801567840,"uncompressedSize":16384},{"name":"d9","crc32":586074632,"uncompressedSize":16384},{"name":"prom1","crc32":246370648,"uncompressedSize":256},{"name":"prom2","crc32":1242727844,"uncompressedSize":256}]
  assert.equal(arcadeLegacyCore('diamond.zip', metadata), undefined)
  assert.equal(arcadeLegacyCore('imgfight.zip', metadata), undefined)
  assert.ok(metadata.some((e) => e.crc32 === 0x3a24e504 && e.uncompressedSize === 0x4000))
})

await check('Catacomb 只在六个程序与图形指纹齐全时补共享颜色 PROM', async () => {
  // 用模拟中央目录测试重组分支，不把游戏程序放进测试仓库。
  const fingerprints = new Map([
    ['catacomb.u', 0x35cc28d2], ['catacomb.v', 0x1d1ce133],
    ['catacomb.w', 0x479bbde7], ['catacomb.y', 0x5e3da534],
    ['cat-gfx1', 0xe871e65c], ['cat-gfx2', 0xb14dafaa],
  ])
  const bytes = Uint8Array.from(zipSync(Object.fromEntries(
    [...fingerprints.keys()].map((name) => [name, new Uint8Array(0x800)]),
  ), { level: 0 }))
  const view = new DataView(bytes.buffer)
  const initial = await assertValidZipBlob(new Blob([bytes.buffer]))
  for (const entry of initial) view.setUint32(entry.offset + 14, fingerprints.get(entry.name), true)
  let central = view.getUint32(bytes.length - 22 + 16, true)
  for (const entry of initial) {
    view.setUint32(central + 16, fingerprints.get(entry.name), true)
    central += 46 + view.getUint16(central + 28, true) + view.getUint16(central + 30, true) + view.getUint16(central + 32, true)
  }
  const blob = new Blob([bytes.buffer])
  const entries = await assertValidZipBlob(blob)
  assert.equal(await repairKnownArcadeSet(blob, entries.slice(1), 'catacomb.zip'), null)
  const repaired = await repairKnownArcadeSet(blob, entries, 'catacomb.zip')
  assert.ok(repaired)
  assert.equal(repaired.entries.find((entry) => entry.name === '74s288.bin')?.crc32, 0x7e0b79cb)
  const prom = unzipSync(new Uint8Array(await repaired.blob.arrayBuffer()))['74s288.bin']
  assert.equal(prom.length, 32)
  let crc = 0xffffffff
  for (const byte of prom) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  assert.equal((crc ^ 0xffffffff) >>> 0, 0x7e0b79cb)
})

await check('EmulatorJS 在 ROM 请求发出前报告阶段开始', () => {
  const fetchAt = emulatorjsAdapter.indexOf('win.fetch = async function')
  const fetchStart = emulatorjsAdapter.indexOf('const phase = phaseOf(url)', fetchAt)
  const fetchCall = emulatorjsAdapter.indexOf('res = await fetchRomWithFailover(input, url, init, coreDataKey)', fetchStart)
  assert.ok(fetchAt >= 0 && fetchStart > fetchAt && fetchCall > fetchStart, '引擎 fetch 探针位置缺失')
  assert.match(emulatorjsAdapter.slice(fetchStart, fetchCall), /phase === 'rom' && ctx\.live\(\)[\s\S]*ctx\.onRomLoadStart\?\.\(\)/,
    'ROM 计时必须早于原始 fetch，包含首字节等待')
  assert.match(emulatorjsAdapter.slice(fetchStart, fetchCall), /reportRomNetworkStage\(url, 'start'\)/,
    'EmulatorJS 自己下载的远端 ROM 必须计入网络请求开始')
  const firstByteTap = emulatorjsAdapter.indexOf("reportRomNetworkStage(url, 'first-byte')", fetchCall)
  const integrityCheck = emulatorjsAdapter.indexOf('res = await verifyRomResponse(url, res, undefined, requiredIntegrityTask)', fetchCall)
  assert.ok(firstByteTap > fetchCall && firstByteTap < integrityCheck,
    'ROM 首字节要在完整性校验读取原始流时计时，不能等校验结束后才误报')
  assert.match(emulatorjsAdapter, /isHttpEmulatorJsRequest\(url, \[win\.document\.baseURI, ctx\.gameUrl\]\)/,
    'srcdoc 的 null origin 应回退到文档或 ROM 基址，同时保留本机 blob 排除')
  assert.match(emulatorjsAdapter, /if \(phase === 'rom'\) reportRomNetworkStage\(url, 'complete', responseUrl, romCacheStatusFromHeaders\(res\.headers\)\)/,
    'EmulatorJS 必须等 ROM 响应流读完，并用最终响应头标记匿名线路与缓存类别')
})

await check('街机 BIOS 预检复用注入规划，默认 neogeo.zip 不再误报缺 bios:neogeo', () => {
  assert.match(emulatorPlayer, /planBiosFiles\(platformBiosUrlSync\('arcade'\),\s*\{\s*name:\s*biosName,\s*url:\s*biosSetUrlSync\(biosName\)/,
    '启动预检必须同时检查平台级 arcade BIOS 与 bios:<系统名> 专属绑定')
  assert.match(emulatorPlayer, /if \(biosPlan\.warning\) diagLog\('adapter', 'warn', biosPlan\.warning\)/,
    '仅当实际注入规划也无法提供 BIOS 时才告警')
})

await check('自动换核后的失败恢复会收到真实核心身份', () => {
  assert.match(emulatorjsAdapter, /options\.onCoreResolved\?\.\(core, saveSuffix, manualFallbackAllowed\)/)
  assert.match(emulatorjsAdapter, /core = replacement\s*\n\s*reportResolvedCore\(\)/)
  assert.equal((emulatorjsAdapter.match(/core = 'mame-current'[\s\S]{0,250}reportResolvedCore\(undefined, false\)/g) ?? []).length, 2)
  assert.match(emulatorjsAdapter, /core = discCore\s*\n\s*reportResolvedCore\(\)/)
  assert.match(emulatorjsAdapter, /reportResolvedCore\(':fbneo-wofcn'\)/)
})

await check('核心遥测只报告 EdgeOne、同源或外部线路类别', () => {
  const origin = 'https://8bitgo.com'
  assert.equal(emulatorJsCoreRoute('/emulatorjs/cores/fbneo-wasm.data?v=abc', origin), 'same-origin')
  assert.equal(emulatorJsCoreRoute('/emulatorjs/cores/fbneo-wasm.data?v=abc', origin, true), 'edge',
    '大陆 DNS 直连 EdgeOne 时，本站同源核心也必须归到 EdgeOne')
  assert.equal(emulatorJsCoreRoute('https://cn.8bitgo.com/_cn/emulatorjs/cores/fbneo-wasm.data?v=abc', origin), 'edge')
  assert.equal(emulatorJsCoreRoute('https://cdn.example/cores/fbneo-wasm.data?v=abc', origin), 'remote')
  assert.equal(emulatorJsCoreRoute('http://[', origin), 'unknown')
})

await check('CRC 确认的 MAME 专属街机不会推荐必然无驱动的替代核心', () => {
  assert.equal((emulatorjsAdapter.match(/reportResolvedCore\(undefined, false\)/g) ?? []).length, 3)
  assert.match(emulatorjsAdapter, /core = legacyCore\s*\n\s*reportResolvedCore\(undefined, false\)/)
})

await check('RomData 只对实际包含该实现的 FBNeo 开放', () => {
  assert.equal(supportsFbneoRomData('fbneo'), true)
  assert.equal(supportsFbneoRomData('fbneo-lowmem'), true)
  assert.equal(supportsFbneoRomData('fbneo-wofcn'), true)
  for (const core of ['mame2003', 'mame2003_plus', 'mame-current', 'fbalpha2012_cps1']) {
    assert.equal(supportsFbneoRomData(core), false, `${core} 被误判为支持 RomData`)
  }
})

await check('已配 RomData 时自动纠正到 FBNeo，空值不干预选核', () => {
  assert.equal(arcadeCoreForRomData('mame2003', 'ZipName wofcn'), 'fbneo')
  assert.equal(arcadeCoreForRomData('fbneo-lowmem', 'ZipName wofcn'), 'fbneo-lowmem')
  assert.equal(arcadeCoreForRomData('fbneo-wofcn', 'ZipName wofcn'), 'fbneo-wofcn')
  assert.equal(arcadeCoreForRomData('mame-current', '  \n'), 'mame-current')
})

await check('一份注入写失败后，后面的 BIOS 仍然会写入', async () => {
  const written = []
  const failures = []
  await writeFsInjections(
    {
      mkdir: () => {},
      writeFile: (path) => {
        if (path === '/bad.dat') throw new Error('EIO')
        written.push(path)
      },
    },
    [
      { path: '/bad.dat', bytes: 'broken' },
      { path: '/pgm.zip', bytes: Promise.resolve(new Uint8Array([1])) },
    ],
    (path, message) => failures.push([path, message]),
  )
  assert.deepEqual(written, ['/pgm.zip'])
  assert.deepEqual(failures, [['/bad.dat', 'EIO']])
})

await check('一份下载 promise 失败后也不会中断后续注入', async () => {
  const written = []
  await writeFsInjections(
    { writeFile: (path) => written.push(path) },
    [
      { path: '/missing.zip', bytes: Promise.reject(new Error('network')) },
      { path: '/neogeo.zip', bytes: Promise.resolve(new Uint8Array([2])) },
      { path: '/skip.zip', bytes: Promise.resolve(null) },
    ],
    () => {},
  )
  assert.deepEqual(written, ['/neogeo.zip'])
})

await check('街机 ZIP 目录规则仍能识别必须拍平的成员', () => {
  assert.equal(arcadeArchiveLayoutProblem([{ name: 'v-102tw.u39' }]), null)
  assert.match(arcadeArchiveLayoutProblem([{ name: 'mxsqy102tw/v-102tw.u39' }]) ?? '', /只读取 ZIP 根目录/)
})

await check('本地与旧远端街机 ZIP 会安全拍平后再交给核心', async () => {
  const source = new Uint8Array([1, 2, 3, 4])
  const input = new Blob([zipSync({ 'folder/kof97.rom': source })])
  const prepared = await prepareArcadeArchive(input)
  assert.equal(prepared.flattenedCount, 1)
  assert.deepEqual(prepared.entries.map((entry) => entry.name), ['kof97.rom'])
  assert.deepEqual(unzipSync(new Uint8Array(await prepared.blob.arrayBuffer()))['kof97.rom'], source)
})

await check('本地 arcade 入口会拍平安全目录并拒绝路径穿越 ZIP', async () => {
  const nested = new File([zipSync({ 'folder/kof97.rom': new Uint8Array([1]) })], 'kof97.zip')
  const prepared = await matchLocalArcadeHack(nested)
  assert.ok(prepared)
  assert.equal(prepared.hack, null)
  assert.deepEqual(Object.keys(unzipSync(new Uint8Array(await prepared.file.arrayBuffer()))), ['kof97.rom'])
  const unsafe = new File([zipSync({ '../outside.rom': new Uint8Array([1]) })], 'unsafe.zip')
  await assert.rejects(matchLocalArcadeHack(unsafe), /不安全路径/)
})

await check('拍平时发生文件名冲突会拒绝，避免覆盖 ROM 成员', async () => {
  const input = new Blob([zipSync({
    'parent/tiles.rom': new Uint8Array([1]),
    'clone/tiles.rom': new Uint8Array([2]),
  })])
  await assert.rejects(prepareArcadeArchive(input), /重名/)
})

await check('街机 ZIP 的路径穿越成员在本地和远端加载前拒绝', async () => {
  const input = new Blob([zipSync({ '../outside.rom': new Uint8Array([1]) })])
  await assert.rejects(prepareArcadeArchive(input), /不安全路径/)
})

await check('mame-current 产物缺失会阻断发布', () => {
  assert.equal(REQUIRED_SELF_BUILT_CORES.has('mame-current'), true)
})

await check('后台校验不再把整个大 ZIP 读成 ArrayBuffer', async () => {
  const source = await readFile(new URL('../src/admin/GameForm.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('const sniffArcade =')
  const end = source.indexOf('\n  const onFile =', start)
  const body = source.slice(start, end)
  assert.match(body, /assertValidZipBlob\(file/)
  assert.doesNotMatch(body, /file\.arrayBuffer\(\)/)
  assert.match(body, /arcadeArchiveLayoutProblem/)
})

await check('本地街机包只有真需要合成 ROM 时才读全份字节', async () => {
  const source = await readFile(new URL('../src/emulator/arcadeHack.ts', import.meta.url), 'utf8')
  const inspectAt = source.indexOf('prepareArcadeArchive(file)')
  const deriveAt = source.indexOf('const buf = await prepared.blob.arrayBuffer()', inspectAt)
  assert.ok(inspectAt >= 0, '本地包没有走统一 ZIP 校验与目录拍平')
  assert.ok(deriveAt > inspectAt && /if \(!hack\) return prepared\.flattenedCount/.test(source), '普通包只读 ZIP 元数据；只有需合成的改版包才读取整份文件')
})

await check('轻量启动壳只预热已确定且当前浏览器可用的 EJS 核心', () => {
  const common = {
    platform: 'arcade', runtime: 'emulatorjs', platformRuntime: 'emulatorjs',
    platformCore: 'arcade', hasWebAssembly: true, modernSyntax: true, hasWebgl: true,
  }
  assert.equal(ejsCoreForExplicitStart(common), 'fbneo', '街机平台别名应解析为正式 FBNeo 核心')
  assert.equal(ejsCoreForExplicitStart({ ...common, core: 'mame2003', arcadeRomData: 'ZipName custom-cn' }), undefined,
    '轻量壳无法知道 RomData 是否属于当前 ROM 时不能猜核心')
  assert.equal(ejsCoreForExplicitStart({ ...common, runtime: 'play' }), undefined, '实际走 Play! 的游戏不能误预热 EJS')
  assert.equal(ejsCoreForExplicitStart({ ...common, platform: 'nes' }), undefined, 'NES 核心取决于尚未探测的 ROM mapper')
  assert.equal(ejsCoreForExplicitStart({ ...common, platform: 'nds' }), undefined, 'NDS 核心要等 WebGL2 与性能偏好确定')
  assert.equal(ejsCoreForExplicitStart({ ...common, hasWebAssembly: false }), undefined, '无 WebAssembly 时不能预热 EJS')
  assert.equal(ejsCoreForExplicitStart({ ...common, hasWebgl: false, core: 'mame2003' }), undefined,
    '无 WebGL 时只有有软件画面后备的 FBNeo / GBA 核心可预热')
  assert.equal(ejsCoreForExplicitStart({ ...common, platform: 'gba', platformCore: 'gba', hasWebgl: false }), 'mgba',
    'GBA 的 mGBA 软件画面后备可以安全预热')
})

await check('大核心只在鼠标悬停或明确点击开始时预拉', async () => {
  const source = await readFile(new URL('../src/emulator/prewarm.ts', import.meta.url), 'utf8')
  const player = await readFile(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
  assert.match(source, /core && \(\(aggressive && hasHoverIntent\(\)\) \|\| options\.userInitiated\) && allowsLargePlayerPreload\(\)/)
  assert.match(player, /prewarmPrimaryAction\(true, clickAttempt, warmController\.signal\)/,
    '触屏没有 hover，点击开始后仍应提前预热本局确定的核心')
  const clickPathAt = player.indexOf('const clickAttempt = { startupAttemptId: newStartupId(), startedAt: Date.now() }')
  const startAt = player.indexOf('void start(null, false, clickAttempt)', clickPathAt)
  const warmAt = player.indexOf('prewarmPrimaryAction(true, clickAttempt, warmController.signal)', startAt)
  assert.ok(clickPathAt >= 0 && startAt > clickPathAt && warmAt > startAt,
    '先进入真实开局，再异步预热；不能让玩家等待核心预热结束才开始 ROM')
  assert.match(player, /waitForCoreWarm: Boolean\(clickAttempt\)[\s\S]*core_warm_start[\s\S]*recordStartupEvents\(clickWarmSlug, clickWarmEvents\)/,
    '播放器内的点击期预热必须关联启动 attempt 并保留阶段时间')
  const launcher = await readFile(new URL('../src/emulator/PlayerChunk.tsx', import.meta.url), 'utf8')
  assert.match(launcher, /setDeferredAction\('start'\)[\s\S]*import\('\.\/prewarm'\)[\s\S]*prewarmEjsCoreAfterExplicitStart/,
    '轻量启动壳应在懒加载播放器期间并行启动核心预热')
  assert.match(launcher, /const clickWarmController = new AbortController\(\)[\s\S]*prewarmEjsCoreAfterExplicitStart[\s\S]*clickWarmController\.signal/,
    '轻量启动壳销毁时必须能取消点击期核心预热')
  assert.match(player, /sessionPrewarm && promotedPrewarmRef\.current === sessionPrewarm[\s\S]*sessionPrewarm\.abort\(\)/,
    '会话重试或停止时要释放父播放器持有的核心预热租约')
})

await check('RomData 游戏预热最终的 FBNeo，不白下错误的 MAME 大核心', async () => {
  const source = await readFile(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
  assert.match(source, /const prewarmRomData = romScopedHackForData\(arcadeRomDataRef\.current\) \? undefined : arcadeRomDataRef\.current/)
  assert.match(source, /arcadeCoreForRomData\(requestedPrewarmCore, prewarmRomData\)/)
})

await check('wofcn 的运行配置只跟随 CRC 命中的 ROM，不污染其他语言槽', async () => {
  const adapter = await readFile(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  const form = await readFile(new URL('../src/admin/GameForm.tsx', import.meta.url), 'utf8')
  const hacks = await readFile(new URL('../src/data/arcadeHacks.ts', import.meta.url), 'utf8')
  assert.match(adapter, /prepared\.hack\.romDataScope === 'rom'/)
  assert.match(adapter, /prepared\.hack\?\.romDataScope === 'rom' && !prepared\.hack\.romData[\s\S]{0,220}failLoad\(fmt\(getT\(\)\.player\.arcadeHackNoPlan/)
  assert.match(adapter, /romScopedHackForName\(selectedRomset\)/)
  assert.match(adapter, /romScopedHackForData\(configuredRomData\)/)
  assert.match(adapter, /preparedArcadeHack === configuredScopedHack/)
  assert.match(adapter, /当前 ROM 指纹不匹配/)
  assert.match(hacks, /experimentalPlan: \{ romData: WOFCN_ROMDATA, derive: WOFCN_DERIVE \}/)
  const entry = hacks.slice(hacks.indexOf("zipName: 'wofcn'"), hacks.indexOf('\n  },', hacks.indexOf("zipName: 'wofcn'")))
  assert.doesNotMatch(entry, /^\s*(?:romData|derive):/m, '不可验证方案不能进入播放器使用的 romData / derive 字段')
  assert.match(form, /if \(hack\.romDataScope !== 'rom'\) applyHack\(hack, true\)/)
  assert.match(form, /不要把 FBNeo 写进整款游戏的 core 字段/)
})

await check('自托管核心下载失败会立即终止，不回落到已知损坏的 CDN', () => {
  const game = 'blob:https://8bitgo.com/rom'
  const bios = 'https://assets.8bitgo.com/bios/neogeo.zip'
  const core = '/emulatorjs/cores/mame-current-wasm.data'
  assert.equal(emulatorJsDownloadPhase(core, game), 'engine')
  assert.equal(isCriticalEmulatorJsDownload(core, game, bios), true)
  assert.equal(isCriticalEmulatorJsDownload(game, game, bios), true)
  assert.equal(isCriticalEmulatorJsDownload(bios, game, bios), true)
  assert.equal(isCriticalEmulatorJsDownload('/socket.io/socket.io.js', game, bios), false)
  const relativeGame = '/roms/gba/pokemon-sapphire.en.gba'
  const preferredRomHost = 'https://rom.8bitgo.com/roms/gba/pokemon-sapphire.en.gba?romv=v1'
  assert.equal(emulatorJsDownloadPhase(preferredRomHost, relativeGame), 'rom')
  assert.equal(isCriticalEmulatorJsDownload(preferredRomHost, relativeGame), true)
  assert.equal(emulatorJsDownloadPhase('https://rom.8bitgo.com/roms/gba/other-game.gba', relativeGame), 'assets')
  assert.equal(isHttpEmulatorJsRequest(relativeGame, ['null', 'about:srcdoc', preferredRomHost]), true)
  assert.equal(isHttpEmulatorJsRequest('blob:https://8bitgo.com/local-rom', ['about:srcdoc', preferredRomHost]), false)
})

await check('MAME 路径解析失败不会被误判为成功启动', async () => {
  const source = await readFile(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  for (const phrase of ['error parsing system name', 'error parsing parent path', 'no driver loaded']) {
    assert.match(source, new RegExp(`['\"]${phrase}['\"]`), `致命短语缺失：${phrase}`)
  }
})

await check('街机核心冷初始化有独立的空闲上限，不因下载后编译慢而整局重启', async () => {
  const source = await readFile(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  assert.match(source, /const ARCADE_CORE_START_STALL_MS = 120_000/)
  assert.match(source, /options\.platform === 'arcade' \? ARCADE_CORE_START_STALL_MS : STALL_MS/)
})

await check('同一根因的多条核心错误只会上报一次终止事件', async () => {
  const source = await readFile(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  assert.match(source, /let loadFailed = false/)
  assert.match(source, /destroyed \|\| started \|\| loadFailed/)
  assert.match(source, /loadFailed = true/)
  assert.match(source, /failLoad\(fmt\(rt\.ejsEngineError/)
})

await check('退出等 BIOS 的会话后不再启动已移除 iframe 里的 WASM', async () => {
  const source = await readFile(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  const guardAt = source.indexOf('if (!shouldContinue()) return')
  const startAt = source.indexOf('return original.call(this)', guardAt)
  assert.ok(guardAt >= 0 && startAt > guardAt, '会话销毁判定没有守在真正启动核心之前')
  assert.match(source, /\(\) => !destroyed(?:,|\))/)
})

await check('ROM、额外 BIOS、缓存清理与联机资源并行预取且不阻塞首帧', async () => {
  const source = await readFile(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  const loadAt = source.indexOf("iframe.addEventListener('load'")
  const parallelAt = source.indexOf('const biosDownloads = new Map', loadAt)
  const arcadeAt = source.indexOf('await prepareRemoteArcadeRom(', loadAt)
  assert.ok(loadAt >= 0 && parallelAt > loadAt && parallelAt < arcadeAt, 'BIOS 仍在 ROM 下载后才开始')
  assert.match(source.slice(parallelAt, arcadeAt), /if \(!biosDownloads\.has\(file\.url\)\)/, '相同 BIOS URL 会被重复下载')
  assert.ok(source.indexOf('const cachePurgeTask = purgePoisonedEngineCache()', loadAt) < arcadeAt, '缓存清理没有与 ROM 并行')
  const preloadAt = source.indexOf('void ensureSocketIo(doc)', loadAt)
  assert.ok(preloadAt > loadAt && preloadAt < arcadeAt, '邀请局没有提前并行预取联机脚本')
  assert.ok(source.indexOf('void fetchIceConfig()', preloadAt) < arcadeAt, '邀请局没有提前并行预取 ICE')

  const netplayBootAt = source.indexOf('// 联机资源在上面并行预取，但无论单人还是邀请局都不在首帧前等它们。', loadAt)
  const loaderAt = source.indexOf("await injectScript(doc, ejsRuntimeAsset('loader.js'))", netplayBootAt)
  const netplayBoot = source.slice(netplayBootAt, loaderAt)
  assert.ok(loaderAt > netplayBootAt, '找不到 EmulatorJS loader 注入位置')
  assert.doesNotMatch(netplayBoot, /await (?:ensureSocketIo|fetchIceConfig|socketIoTask)/, '联机资源阻塞了游戏首帧')
  assert.ok(netplayBoot.indexOf('hookRoomToken(win)') >= 0, '联机令牌钩子必须赶在 loader 之前安装')
  assert.ok(netplayBoot.indexOf('instrumentRtc(win') >= 0, 'WebRTC 钩子必须赶在 loader 之前安装')

  const startNetplayAt = source.indexOf('const startNetplay = async')
  const finishStartAt = source.indexOf('const finishStart =', startNetplayAt)
  const startNetplay = source.slice(startNetplayAt, finishStartAt)
  const socketWaitAt = startNetplay.indexOf('await ensureSocketIo(win.document)')
  const iceWaitAt = startNetplay.indexOf('const ice = await fetchIceConfig()')
  const roomAt = Math.min(startNetplay.indexOf('np.openRoom('), startNetplay.indexOf('np.joinRoom('))
  assert.ok(socketWaitAt >= 0 && iceWaitAt > socketWaitAt && roomAt > iceWaitAt, '开 / 加入房间前没有等联机脚本与 ICE')
})

await check('预热的核心文件就是引擎真正下载的那个变体（legacy / WebGL2）', async () => {
  const metaDir = new URL('../public/emulatorjs/cores/metadata/', import.meta.url)
  const engine = await readFile(new URL('../public/emulatorjs/emulator.min.js', import.meta.url), 'utf8')
  const required = /requiresWebGL2\(t\)\{return (\w+)\.includes\(t\)\}/.exec(engine)
  assert.ok(required, '引擎里找不到 requiresWebGL2：选核逻辑变了，重新取证')
  const list = new RegExp(`\\b${required[1]}=(\\[[^\\]]*\\])`).exec(engine)
  assert.ok(list, '找不到 requiresWebGL2 名单')
  for (const core of JSON.parse(list[1])) assert.ok(EJS_WEBGL2_DEFAULT_CORES.has(core), `${core} 在引擎强制 WebGL2 名单里`)
  assert.match(engine, /webgl2Enabled=!!i\.options&&i\.options\.defaultWebGL2/, '引擎不再按核心报告的 defaultWebGL2 选核，重新取证')
  for (const name of await readdir(metaDir)) {
    if (!name.endsWith('.json')) continue
    const meta = JSON.parse(await readFile(new URL(name, metaDir), 'utf8'))
    const core = name.replace(/\.json$/, '')
    const webgl2 = Boolean(meta.options?.defaultWebGL2)
    if (webgl2) assert.ok(EJS_WEBGL2_DEFAULT_CORES.has(core), `${core} 报告 defaultWebGL2，但预热会去拉 legacy`)
    else if (!JSON.parse(list[1]).includes(core)) assert.ok(!EJS_WEBGL2_DEFAULT_CORES.has(core), `${core} 实际走 legacy，预热表却当成 WebGL2`)
    const file = emulatorJsCoreDataFile(core)
    await readFile(new URL(`../public/emulatorjs/cores/${file}`, import.meta.url)).catch(() => {
      throw new Error(`${core} 预热的 ${file} 没有发布`)
    })
  }
  assert.equal(emulatorJsCoreDataFile('arcade'), 'fbneo-legacy-wasm.data')
  assert.equal(emulatorJsCoreDataFile('fbneo'), 'fbneo-legacy-wasm.data')
  assert.equal(emulatorJsCoreDataFile('fbneo-wofcn'), 'fbneo-wofcn-legacy-wasm.data')
  assert.equal(emulatorJsCoreDataFile('nds'), 'melondsds-wasm.data')
})

/** 只实现 ejsCachedUrls 用到的那点 IndexedDB：open / onupgradeneeded / index('url').count */
function fakeIdb({ exists, urls = [], countMode = 'normal' }) {
  const state = { aborted: false, created: false, closed: false, openCalls: 0 }
  return {
    state,
    open() {
      state.openCalls++
      const request = { result: null, transaction: { abort: () => { state.aborted = true } } }
      setTimeout(() => {
        if (!exists) {
          request.onupgradeneeded?.()
          if (state.aborted) return request.onerror?.()
          state.created = true
        }
        request.result = {
          objectStoreNames: { contains: (n) => exists && n === 'cache' },
          close() { state.closed = true },
          transaction: () => ({
            objectStore: () => ({
              indexNames: { contains: (n) => n === 'url' },
              index: () => ({
                count(url) {
                  if (countMode === 'throw') throw new Error('坏掉的索引')
                  const q = {}
                  if (countMode === 'pending') return q
                  setTimeout(() => { q.result = urls.includes(url) ? 1 : 0; q.onsuccess?.() }, 0)
                  return q
                },
              }),
            }),
          }),
        }
        request.onsuccess?.()
      }, 0)
      return request
    },
  }
}

await check('开局预热：引擎缓存里已有的核心不再下载，库不存在时不会替引擎建空库', async () => {
  const core = '/emulatorjs/cores/fbneo-legacy-wasm.data?v=1'
  const bios = 'https://assets.example/roms/bios/neogeo.zip'
  const warmed = []
  const cachedIdb = fakeIdb({ exists: true, urls: [core] })
  await warmEmulatorJsStart({ always: ['/emulatorjs/emulator.min.js?v=1'], large: [core, bios] }, { idb: cachedIdb, warm: (u) => warmed.push(u) })
  assert.deepEqual(warmed, ['/emulatorjs/emulator.min.js?v=1', bios])

  const absent = fakeIdb({ exists: false })
  const found = await ejsCachedUrls([core], absent)
  assert.equal(found.size, 0)
  assert.equal(absent.state.aborted, true, '库不存在时必须 abort 升级')
  assert.equal(absent.state.created, false, '不能留下一个没有 cache 表的空库')

  const warmed2 = []
  await warmEmulatorJsStart({ always: [], large: [core] }, { idb: undefined, warm: (u) => warmed2.push(u) })
  assert.deepEqual(warmed2, [core], '没有 IndexedDB 时照常预热')
})

await check('悬停与点击重叠时共享核心缓存查询，但不缓存已完成结果', async () => {
  const core = '/emulatorjs/cores/fbneo-legacy-wasm.data?v=1'
  const idb = fakeIdb({ exists: true, urls: [core] })
  const [first, second] = await Promise.all([
    ejsCachedUrls([core], idb),
    ejsCachedUrls([core], idb),
  ])
  assert.equal(idb.state.openCalls, 1, '同一 IndexedDB 与 URL 的在途查询只打开一次')
  assert.deepEqual([...first], [core])
  assert.deepEqual([...second], [core])
  first.clear()
  assert.deepEqual([...second], [core], '并发调用方不能互相修改缓存命中结果')

  await ejsCachedUrls([core], idb)
  assert.equal(idb.state.openCalls, 2, '查询完成后不缓存命中，下一局重新读取最新 IndexedDB 状态')
})

await check('核心缓存命中时跳过解压器预热，冷核心仍与解压器并行预热', async () => {
  const core = '/emulatorjs/cores/fbneo-legacy-wasm.data?v=1'
  const extractor = '/emulatorjs/compression/extract7z.js?v=1'
  const warmedHit = []
  await warmEmulatorJsStart({ always: [], large: [core], coreMiss: [extractor] }, {
    idb: fakeIdb({ exists: true, urls: [core] }),
    warm: (url) => warmedHit.push(url),
    coreDataUrl: core,
  })
  assert.deepEqual(warmedHit, [], '核心在引擎缓存中时解压器没有启动路径')

  const warmedCold = []
  await warmEmulatorJsStart({ always: [], large: [core], coreMiss: [extractor] }, {
    idb: fakeIdb({ exists: true, urls: [] }),
    warm: (url) => warmedCold.push(url),
    coreDataUrl: core,
  })
  assert.deepEqual(warmedCold, [core, extractor], '核心未命中时仍预热核心与解压器')
})

await check('IndexedDB 查询同步抛错或卡住时会关闭连接，不阻塞引擎升级', async () => {
  const core = '/emulatorjs/cores/fbneo-legacy-wasm.data?v=1'
  const broken = fakeIdb({ exists: true, countMode: 'throw' })
  assert.equal((await ejsCachedUrls([core], broken)).size, 0, '索引异常按未命中处理')
  assert.equal(broken.state.closed, true, '同步查询异常后关闭数据库')

  const stuck = fakeIdb({ exists: true, countMode: 'pending' })
  assert.equal((await ejsCachedUrls([core], stuck)).size, 0, '卡住的查询在时限后按未命中处理')
  assert.equal(stuck.state.closed, true, '时限触发后关闭仍未完成查询的数据库连接')
})

await check('核心切换重试不会把不同核心的预热时间配成一段', () => {
  let state = null
  let result = observeEjsCoreWarmEvent(state, 'attempt-0', 'fbneo', 'complete')
  assert.equal(result.observation, null, '孤立的完成事件不能预先占住启动 ID')

  result = observeEjsCoreWarmEvent(state, 'attempt-1', 'fbneo', 'start')
  assert.equal(result.metric, 'core_warm_start')
  state = result.observation

  result = observeEjsCoreWarmEvent(state, 'attempt-1', 'mame2003', 'first-byte')
  assert.equal(result.metric, undefined, '回退核心首字节不能接到初始核心的开始事件上')
  result = observeEjsCoreWarmEvent(state, 'attempt-1', 'fbneo', 'first-byte')
  assert.equal(result.metric, 'core_warm_first_byte', '首字节必须和同一核心的预热开始配对')
  state = result.observation
  result = observeEjsCoreWarmEvent(state, 'attempt-1', 'fbneo', 'first-byte')
  assert.equal(result.metric, undefined, '同一核心首字节只计一次')
  state = result.observation

  result = observeEjsCoreWarmEvent(state, 'attempt-1', 'mame2003', 'complete')
  assert.equal(result.metric, undefined, '回退核心完成不能接到初始核心的开始事件上')
  assert.equal(result.observation.coreKey, 'fbneo')
  state = result.observation

  result = observeEjsCoreWarmEvent(state, 'attempt-1', 'fbneo', 'complete')
  assert.equal(result.metric, 'core_warm_complete', '同一核心完成后才结束预热样本')
  state = result.observation
  result = observeEjsCoreWarmEvent(state, 'attempt-1', 'fbneo', 'complete')
  assert.equal(result.metric, undefined, '重复完成事件不得生成重复阶段')

  result = observeEjsCoreWarmEvent(state, 'attempt-2', 'mame2003', 'cached')
  assert.equal(result.metric, 'core_cache_hit', '新开局仍可独立记录核心缓存命中')
})

await check('核心实际读取只记录自托管核心数据文件且不同核心不串段', () => {
  assert.equal(
    emulatorJsCoreDataKey('https://assets.8bitgo.com/emulatorjs/cores/fbneo-legacy-wasm.data?v=abc'),
    'fbneo-legacy-wasm.data',
  )
  assert.equal(emulatorJsCoreDataKey('/emulatorjs/cores/%2e%2e%2fprivate.data'), null)
  assert.equal(emulatorJsCoreDataKey('/emulatorjs/metadata/fbneo.json'), null)

  let state = null
  let result = observeEjsCoreLoadEvent(state, 'attempt-1', 'fbneo-legacy-wasm.data', 'start')
  assert.equal(result.metric, 'core_load_start')
  state = result.observation
  result = observeEjsCoreLoadEvent(state, 'attempt-1', 'mame2003.data', 'first-byte')
  assert.equal(result.metric, undefined, '换核下载的首字节不能配到旧核心开始上')
  result = observeEjsCoreLoadEvent(state, 'attempt-1', 'fbneo-legacy-wasm.data', 'first-byte')
  assert.equal(result.metric, 'core_load_first_byte')
  state = result.observation
  result = observeEjsCoreLoadEvent(state, 'attempt-1', 'fbneo-legacy-wasm.data', 'complete')
  assert.equal(result.metric, 'core_load_complete')
  state = result.observation
  assert.equal(observeEjsCoreLoadEvent(state, 'attempt-1', 'fbneo-legacy-wasm.data', 'complete').metric, undefined)
})

await check('EmulatorJS 核心实际读取复用原 fetch 流，不复制或额外请求正文', () => {
  const fetchAt = emulatorjsAdapter.indexOf('win.fetch = async function')
  const fetchStart = emulatorjsAdapter.indexOf('const phase = phaseOf(url)', fetchAt)
  const fetchCall = emulatorjsAdapter.indexOf('res = await fetchRomWithFailover(input, url, init, coreDataKey)', fetchStart)
  const firstByte = emulatorjsAdapter.indexOf("ctx.onCoreLoadEvent?.('first-byte', coreDataKey)", fetchCall)
  const complete = emulatorjsAdapter.indexOf("ctx.onCoreLoadEvent?.('complete', coreDataKey)", firstByte)
  assert.ok(fetchAt >= 0 && fetchStart > fetchAt && fetchCall > fetchStart, '核心下载必须走现有 fetch 探针')
  assert.ok(firstByte > fetchCall && complete > firstByte, '首字节与结束需在同一响应流中报告')
  assert.match(emulatorjsAdapter.slice(fetchCall, complete), /pipeThrough\([\s\S]*TransformStream/,
    '阶段观测必须复用已有直通流，不能 tee 或缓冲复制核心正文')
})

await check('核心预热事件携带仅供内存配对的核心标识', async () => {
  const coreKey = emulatorJsCoreDataFile('fbneo')
  const core = `/emulatorjs/cores/${coreKey}?v=1`
  assert.equal(emulatorJsCoreDataKey(core), coreKey, '预热预计文件名必须与实际 fetch 提取的标识同格式')
  assert.match(emulatorjsAdapter, /coreKey: emulatorJsCoreDataFile\(warmCore\)/,
    '播放器预热事件必须使用核心 data 文件名，不能只传核心短名')
  const events = []
  await warmEmulatorJsStart({ always: [], large: [core] }, {
    idb: undefined,
    coreDataUrl: core,
    coreKey,
    warm: () => Promise.resolve(true),
    onCoreWarmEvent: (event, key) => events.push([event, key]),
  })
  assert.deepEqual(events, [['start', coreKey], ['complete', coreKey]])
})

await check('核心首字节与完整核心下载分开计时，事件不携带响应正文', async () => {
  const core = '/emulatorjs/cores/first-byte-probe-wasm.data?v=first-byte-test'
  const events = []
  const originalFetch = globalThis.fetch
  let completeWarm
  let timeout
  const warmCompleted = new Promise((resolve) => { completeWarm = resolve })
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([0x45, 0x4a, 0x53]))
      controller.close()
    },
  }))
  try {
    await warmEmulatorJsStart({ always: [], large: [core] }, {
      idb: undefined,
      coreDataUrl: core,
      coreKey: 'fbneo',
      onCoreWarmEvent: (event, key) => {
        events.push([event, key])
        if (event === 'complete') completeWarm()
      },
    })
    await Promise.race([
      warmCompleted,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('核心预热事件未完成')), 1_000) }),
    ])
  } finally {
    clearTimeout(timeout)
    globalThis.fetch = originalFetch
  }
  assert.deepEqual(events, [
    ['start', 'fbneo'],
    ['first-byte', 'fbneo'],
    ['complete', 'fbneo'],
  ])
})

await check('点击期核心预热等待真实下载完成，适配器阶段可正确归属', async () => {
  const core = '/emulatorjs/cores/fbneo-wasm.data?v=click-warm-test'
  let finishWarm
  const pendingWarm = new Promise((resolve) => { finishWarm = resolve })
  const events = []
  let settled = false
  const task = warmEmulatorJsStart({ always: [], large: [core] }, {
    idb: undefined,
    warm: () => pendingWarm,
    coreDataUrl: core,
    coreKey: 'fbneo-wasm.data',
    onCoreWarmEvent: (event) => events.push(event),
    waitForCoreWarm: true,
  }).then(() => { settled = true })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(settled, false, '点击期预热必须等到底层核心下载 Promise settle')
  assert.deepEqual(events, ['start'])
  finishWarm(true)
  await task
  assert.equal(settled, true)
  assert.deepEqual(events, ['start', 'complete'])
})

await check('悬停离开时，迟到的 IndexedDB 查询不能再启动核心下载', async () => {
  const core = '/emulatorjs/cores/fbneo-wasm.data?v=cancelled-hover-test'
  const signalController = new AbortController()
  let warmCalls = 0
  const idb = {
    open: () => {
      const request = {}
      setTimeout(() => {
        request.result = { objectStoreNames: { contains: () => false }, close() {} }
        request.onsuccess?.()
      }, 25)
      return request
    },
  }
  const task = warmEmulatorJsStart({ always: [], large: [core] }, {
    idb,
    signal: signalController.signal,
    warm: (_url, signal) => {
      warmCalls++
      assert.equal(signal, signalController.signal, '可撤销信号必须传到共享 HTTP 预热层')
    },
  })
  signalController.abort()
  await task
  assert.equal(warmCalls, 0, '缓存查询迟到时不能在鼠标离开后才开始下载大核心')
})

await check('BIOS 线路探测与核心预热、ROM 首个请求并行，且平台 BIOS 判定只算一次', async () => {
  const source = await readFile(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  const loadAt = source.indexOf("iframe.addEventListener('load'")
  const biosRouteAt = source.indexOf('const engineBiosUrlTask =', loadAt)
  const warmAt = source.indexOf('const coreWarmTask = warmEmulatorJsStart(', loadAt)
  const arcadeAt = source.indexOf('await prepareRemoteArcadeRom(', loadAt)
  const biosWarmTaskAt = source.indexOf('void Promise.all([coreWarmTask, engineBiosUrlTask])', warmAt)
  const biosWarmAt = source.indexOf('await warmEmulatorJsStart({ always: [], large: [biosUrl] }', warmAt)
  const arcadeResolveAt = source.indexOf('await resolveEngineBiosUrl()', arcadeAt)
  const commonResolveAt = source.lastIndexOf('await resolveEngineBiosUrl()')
  const commonResolveCommentAt = source.lastIndexOf('// 非街机不经过上面的 BIOS 判断', commonResolveAt)
  assert.ok(biosRouteAt > loadAt && biosRouteAt < warmAt, 'BIOS 线路探测应先启动，但不能 await 阻塞核心预热')
  assert.match(source.slice(biosRouteAt, warmAt), /catch\(\(\) => prepareAbort\.signal\.aborted \|\| destroyed \? '' : configuredEngineBiosUrl\)/, '离开游戏后，取消的 BIOS 探测不能回退并预热原地址')
  assert.ok(warmAt < arcadeAt, '核心预热没有排在 ROM 下载之前')
  assert.ok(arcadeResolveAt > arcadeAt, '街机 BIOS 线路只能在 ROM 准备后收口')
  assert.ok(commonResolveCommentAt > arcadeAt && commonResolveAt > commonResolveCommentAt, '其它平台 BIOS 线路只能在 ROM 准备后收口')
  assert.ok(biosWarmAt > warmAt, 'BIOS 应在路线选定后单独预热，不能用未确认的旧域名')
  assert.ok(source.slice(biosWarmTaskAt, biosWarmAt).includes('if (destroyed || prepareAbort.signal.aborted || !'), '后台预热开始前必须再次检查会话是否取消')
  assert.match(source.slice(warmAt, biosWarmTaskAt), /signal:\s*prepareAbort\.signal/, '核心预热必须绑定当前 EJS 会话生命周期')
  assert.match(source.slice(biosWarmAt, arcadeAt), /assumeUncached,\s*signal:\s*prepareAbort\.signal/, 'BIOS 预热必须绑定当前 EJS 会话生命周期')
  assert.match(source.slice(warmAt, biosWarmAt), /Promise\.all\(\[coreWarmTask, engineBiosUrlTask\]\)/, 'BIOS 预热应等待核心缓存查询结束，避免并发打开同一个引擎库')
  assert.match(source.slice(warmAt, arcadeAt), /large: \[warmCoreDataUrl\],[\s\S]*coreMiss: \[warmPaths\[EJS_EXTRACT_7Z_FILE\]\]/,
    '7z 解压器只在核心未命中时预热')
  assert.equal(source.split(/(?:const|let) engineBiosUrl =/).length - 1, 1, 'engineBiosUrl 被算了两遍，预热和真正开局可能不一致')
  assert.ok(source.search(/(?:const|let) engineBiosUrl =/) < warmAt, '预热时还不知道要不要下平台 BIOS')
  assert.equal((source.match(/await resolveEngineBiosUrl\(\)/g) ?? []).length, 2, '街机 BIOS 判断和其它平台模拟器配置都必须在 ROM 准备后收口线路')
  assert.equal((source.match(/if \(!\(await resolveEngineBiosUrl\(\)\)\) return/g) ?? []).length, 2, '退出游戏后不得继续构造旧会话的模拟器配置')
  // ROM 准备后收口线路；街机 romset 若不需要平台 BIOS，仍允许把地址清空。
  const later = [...source.matchAll(/\n\s*engineBiosUrl = ([^\n]+)/g)].map((m) => m[1].trim())
  assert.deepEqual(later, ['resolvedUrl', "''"], 'BIOS 只可采用探测结果，或在确认不需要时清空')
})

await check('DIP 组名带连字符时保留完整组名', () => {
  assert.equal(dipNameOf('fbneo-dipswitch-kov-Controls'), 'Controls')
  assert.equal(dipNameOf('fbneo-dipswitch-dino-Power-Up_Test'), 'Power-Up_Test')
  assert.equal(dipNameOf('something-Odd'), 'Odd')
})

await check('同 CRC 的双份 ROM 不会把完整包的覆盖率算成 200%', () => {
  const index = {
    sets: [{ name: 'dupset', parent: '', bios: '' }, { name: 'other', parent: '', bios: '' }],
    totals: new Uint16Array([2, 3]),
    byCrc: new Map([[0x11111111, [0, 0]], [0x22222222, [1]]]),
  }
  const result = matchRomset(index, [0x11111111, 0x11111111])
  assert.equal(result.candidates[0].name, 'dupset')
  assert.equal(result.candidates[0].coverage, 1)
  assert.equal(result.confident?.name, 'dupset')
})

await check('mame-current 内容名：不可能是驱动名的上传名要纠正成合法短名', () => {
  // 线上《铁拳》：对象存储里是 tekken-root-flat.zip，MAME 找不到驱动只剩 RetroArch 空菜单
  assert.equal(canonicalMameRomset('tekken-root-flat.zip'), 'tekken.zip')
  assert.equal(canonicalMameRomset('Tekken (World).zip'), 'tekken.zip')
  assert.equal(canonicalMameRomset('TEKKEN.ZIP'), 'tekken.zip')
  // 合法短名（含克隆集、带数字和下划线）原样保留，别被「纠正」成父集
  assert.equal(canonicalMameRomset('tekkenac.zip'), 'tekkenac.zip')
  assert.equal(canonicalMameRomset('sf2_ce.zip'), 'sf2_ce.zip')
  assert.equal(canonicalMameRomset('mxsqy102tw.zip'), 'mxsqy102tw.zip')
  // 别名表优先
  assert.equal(canonicalMameRomset('mxsqy.zip'), 'mxsqy102tw.zip')
  // 实在拆不出合法片段时保持原样，交给核心报错，不瞎猜
  assert.equal(canonicalMameRomset('铁拳.zip'), '铁拳.zip')
})

console.log(failed === 0 ? '\n街机启动链体检通过\n' : `\n街机启动链体检失败：${failed} 项\n`)
await check('纯 JS 街机后备只接默认 FBNeo 且资源版本匹配', async () => {
  assert.equal(canUseFbneoJs('arcade', 'fbneo'), true)
  assert.equal(canUseFbneoJs('arcade', 'arcade'), true)
  assert.equal(canUseFbneoJs('arcade', 'mame-current'), false)
  assert.equal(canUseFbneoJs('arcade', 'fbneo-lowmem'), false)
  assert.equal(canUseFbneoJs('gba', 'fbneo'), false)
  const bytes = await readFile(new URL(`../public/emulatorjs/cores/${FBNEO_JS_ASSET}`, import.meta.url))
  assert.equal(bytes.subarray(0, 6).toString('hex'), '377abcaf271c', '核心须为 7z 包')
  assert.equal(createHash('sha256').update(bytes).digest('hex').slice(0, 16), EJS_CORE_VERSIONS[`cores/${FBNEO_JS_ASSET}`])
  assert.ok(arcadeCoreBuild(FBNEO_JS_ASSET, EJS_CORE_VERSIONS), '纯 JS 房主也要有明确的存档构建身份')
})

await check('纯 JS 街机保留联机入口并把信令地址交给引擎', () => {
  const loader = readFileSync(new URL('../public/emulatorjs/loader.js', import.meta.url), 'utf8')
  assert.match(loader, /netplayUrl:\s*window\.EJS_netplayServer/)
  assert.match(emulatorjsAdapter, /EJS_netplayServer:\s*netplayUrlForFrame\(\)/)
  assert.match(emulatorjsAdapter, /let netplay = options\.netplay/)
  assert.match(emulatorjsAdapter, /openNetplay\(session: NetplaySession\): boolean \{\s*if \(destroyed \|\| !started \|\| netplay\) return false/)
  assert.doesNotMatch(emulatorjsAdapter, /NETPLAY_URL && !fbneoJs/, '软件核心也需要安装联机连接钩子')
})

process.exit(failed === 0 ? 0 : 1)
