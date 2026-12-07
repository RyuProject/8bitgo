/** ROM 双层校验的纯函数回归测试：重点覆盖“开头正确、末尾被截断”这种线上真实故障。 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { assertJarBuffer } from '../server/src/jar-validation.js'

function arrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
}

/** 测试只需 stored ZIP；CRC 不参与结构校验，写 0 即可。 */
function zip(files) {
  const local = []
  const central = []
  let offset = 0
  for (const [name, body] of files) {
    const n = Buffer.from(name)
    const data = Buffer.from(body)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(n.length, 26)
    local.push(header, n, data)

    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(20, 4)
    c.writeUInt16LE(20, 6)
    c.writeUInt32LE(data.length, 20)
    c.writeUInt32LE(data.length, 24)
    c.writeUInt16LE(n.length, 28)
    c.writeUInt32LE(offset, 42)
    central.push(c, n)
    offset += header.length + n.length + data.length
  }
  const centralBytes = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, centralBytes, end])
}

const temp = await mkdtemp(path.join(tmpdir(), '8bitgo-rom-validation-'))
try {
  const outfile = path.join(temp, 'validators.mjs')
  await build({
    stdin: {
      contents: [
        "export * from './src/lib/romValidation.ts'",
        "export { assertValidZip, assertValidZipBlob, listZipEntries, extractZipEntry } from './src/lib/unzip.ts'",
        "export { makeJsdosBundle, makeJsdosConfigBundle, isReadyJsdosBundleBlob } from './src/lib/jsdosBundle.ts'",
        "export { buildSockdriveWindowsGuestConfig, buildWindowsGuestConfig, sockdriveVersionedSaveKey, windowsGuestLaunchCommand, windowsSockdriveExecutableCommand, windowsSockdriveLauncherFile, windowsSockdriveRegistryCommand } from './src/lib/windowsGuest.ts'",
        "export { normalizeDosboxConfigOverride, mergeDosboxConfigOverride } from './shared/dosbox-config.js'",
        "export { createOverallRatio, fetchWithProgress, windowsGuestStartupBudgetMs } from './src/emulator/loadProgress.ts'",
        "export { shouldCaptureMouse } from './src/emulator/mouseCapture.ts'",
        "export { dosMouseSpeedMultiplier, normalizeDosMouseSensitivity } from './src/emulator/dosMouse.ts'",
        "export { isWindowsGraphicsMode, scheduleWindowsLaunch, windows3xLaunchCommands, windowsLaunchDelayMs, WINDOWS_CHORD_STEP_MS, WINDOWS_RUN_DIALOG_READY_MS, WINDOWS_START_MENU_READY_MS } from './src/emulator/windowsLaunch.ts'",
      ].join('\n'),
      resolveDir: process.cwd(),
      sourcefile: 'rom-validation-test-entry.ts',
      loader: 'ts',
    },
    // loadProgress.ts 经 @/ 别名引用浏览器地址配置；显式给 app tsconfig 和空环境，避免本机 .env 影响测试。
    tsconfig: 'tsconfig.app.json',
    define: { 'import.meta.env': '{}' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'silent',
    plugins: [{
      name: 'rom-validation-test-dependencies',
      setup(api) {
        api.onResolve({ filter: /^@\/services\/(startupDiagnostics|memoryRom|romHosts|romRouteHealth)$/ }, (args) => ({
          path: args.path.split('/').at(-1),
          namespace: 'rom-validation-test',
        }))
        api.onLoad({ filter: /.*/, namespace: 'rom-validation-test' }, (args) => ({
          loader: 'js',
          contents: args.path === 'startupDiagnostics'
            ? 'export const diagLog = () => {}'
            : args.path === 'memoryRom'
              ? 'export const memoryRomBlob = (parts, type = "") => new Blob(parts, { type }); export const memoryRomOf = () => undefined'
              : args.path === 'romHosts'
                ? 'export const rememberRomHostForUrl = () => {}'
                : 'export const isRomRouteOpen = () => false; export const rankRomRoutes = (routes) => routes; export const recordRomRouteFailure = () => {}; export const recordRomRouteTransfer = () => {}; export const romRouteHealthSummary = () => ""; export const romRouteOrigin = (url) => url; export const romRouteRate = () => 0; export const romRouteSampleMbps = () => null; export const romRouteEffectiveRate = () => 0; export const ROUTE_MIN_SAMPLE_BYTES = 65536',
        }))
      },
    }],
  })
  const {
    assertValidZip,
    assertValidZipBlob,
    assertNesRom,
    assertSwf,
    assertJar,
    assertNdsRomBlob,
    prepareNdsRom,
    makeJsdosBundle,
    makeJsdosConfigBundle,
    isReadyJsdosBundleBlob,
    listZipEntries,
    extractZipEntry,
    buildWindowsGuestConfig,
    buildSockdriveWindowsGuestConfig,
    sockdriveVersionedSaveKey,
    windowsGuestLaunchCommand,
    windowsSockdriveExecutableCommand,
    windowsSockdriveRegistryCommand,
    windowsSockdriveLauncherFile,
    normalizeDosboxConfigOverride,
    mergeDosboxConfigOverride,
    createOverallRatio,
    fetchWithProgress,
    shouldCaptureMouse,
    dosMouseSpeedMultiplier,
    normalizeDosMouseSensitivity,
    isWindowsGraphicsMode,
    scheduleWindowsLaunch,
    windows3xLaunchCommands,
    windowsLaunchDelayMs,
    WINDOWS_CHORD_STEP_MS,
    WINDOWS_RUN_DIALOG_READY_MS,
    WINDOWS_START_MENU_READY_MS,
    windowsGuestStartupBudgetMs,
  } = await import(
    `${pathToFileURL(outfile).href}?${Date.now()}`
  )

  const nes = Buffer.alloc(16)
  nes.set(Buffer.from([0x4e, 0x45, 0x53, 0x1a]))
  assert.doesNotThrow(() => assertNesRom(arrayBuffer(nes)))
  assert.throws(() => assertNesRom(arrayBuffer(Buffer.from('<html>not a rom'))), /网页|NES ROM/)
  const shortNes = Buffer.from(nes)
  shortNes[4] = 1
  assert.throws(() => assertNesRom(arrayBuffer(shortNes)), /不完整/)

  const complete = zip([['game.nes', nes]])
  assert.equal(assertValidZip(arrayBuffer(complete)).length, 1)
  assert.equal((await assertValidZipBlob(new Blob([complete]))).length, 1)
  const stalledBlob = new Blob([complete])
  Object.defineProperty(stalledBlob, 'slice', { value: () => ({ arrayBuffer: () => new Promise(() => {}) }) })
  await assert.rejects(() => assertValidZipBlob(stalledBlob, '卡住的测试 ZIP', 5), (error) => error?.name === 'NotReadableError')
  const zipAbort = new AbortController()
  const pendingZipCheck = isReadyJsdosBundleBlob(stalledBlob, 30_000, zipAbort.signal)
  zipAbort.abort(new DOMException('game changed', 'AbortError'))
  await assert.rejects(pendingZipCheck, (error) => error?.name === 'AbortError', '离页应中止 DOS ZIP 的 Blob 目录读取')
  const withEmptyMember = arrayBuffer(zip([
    ['_offline/empty.txt', Buffer.alloc(0)],
    ['after.bin', Buffer.from([1, 2, 3])],
  ]))
  const emptyEntry = listZipEntries(withEmptyMember).find((entry) => entry.name === '_offline/empty.txt')
  assert.ok(emptyEntry)
  assert.equal((await extractZipEntry(withEmptyMember, emptyEntry)).byteLength, 0,
    '0 字节成员必须仍是空文件，不能把后续数据和中央目录一起泄漏出去')
  const truncated = complete.subarray(0, complete.length - 10)
  assert.throws(() => assertValidZip(arrayBuffer(truncated)), /损坏|不完整/)
  await assert.rejects(() => assertValidZipBlob(new Blob([truncated])), /损坏|不完整/)

  const swf = Buffer.alloc(8)
  swf.write('FWS', 0, 'ascii')
  swf.writeUInt32LE(8, 4)
  assert.doesNotThrow(() => assertSwf(arrayBuffer(swf)))
  swf.writeUInt32LE(20, 4)
  assert.throws(() => assertSwf(arrayBuffer(swf)), /不完整/)

  const nds = Buffer.alloc(0x200)
  nds.set([0x24, 0xff, 0xae, 0x51], 0xc0)
  const ndsZip = zip([['folder/game.nds', nds]])
  const prepared = await prepareNdsRom(arrayBuffer(ndsZip), 'wrapper.zip')
  assert.equal(prepared.name, 'folder/game.nds')
  assert.equal(prepared.data.byteLength, nds.length)
  assert.deepEqual(await assertNdsRomBlob(new Blob([nds])), {})
  const selectedNds = await assertNdsRomBlob(new Blob([zip([['README.txt', 'help'], ['folder/game.srl', nds]])]))
  assert.equal(selectedNds.archiveEntry, 'folder/game.srl', 'ZIP 里 README 排在 .srl 前面时也必须点名真正的 ROM')
  assert.equal(selectedNds.archive?.name, 'folder/game.srl', '返回目录项以便解压时复用已核验条目')
  assert.deepEqual(
    {
      name: selectedNds.archive?.name,
      method: selectedNds.archive?.method,
      offset: selectedNds.archive?.offset,
      uncompressedSize: selectedNds.archive?.uncompressedSize,
    },
    { name: 'folder/game.srl', method: 0, offset: 44, uncompressedSize: nds.length },
    '外层解包用的中央目录项必须就是被点名的 ROM',
  )
  await assert.rejects(
    () => assertNdsRomBlob(new Blob([zip([['a.nds', nds], ['b.nds', nds]])])),
    /多个 ROM/,
  )
  await assert.rejects(
    () => assertNdsRomBlob(new Blob([zip([['../escape.nds', nds]])])),
    /不安全路径/,
  )
  await assert.rejects(
    () => assertNdsRomBlob(new Blob([Buffer.from('{"error":"expired"}')])),
    /不是有效的 NDS ROM/,
    '200 + JSON 错误体不能进入正式 ROM 缓存',
  )
  const shortNds = Buffer.from(nds)
  shortNds.writeUInt32LE(0x200, 0x20)
  shortNds.writeUInt32LE(1, 0x2c)
  await assert.rejects(() => prepareNdsRom(arrayBuffer(shortNds), 'short.nds'), /不完整/)
  await assert.rejects(() => assertNdsRomBlob(new Blob([shortNds])), /不完整/)

  const detectSource = await readFile(new URL('../src/emulator/detect.ts', import.meta.url), 'utf8')
  assert.match(detectSource, /\bsrl:\s*'nds'/, '.srl 本地文件与 ZIP 必须能在检测层识别成 NDS')

  const jar = zip([
    ['META-INF/MANIFEST.MF', Buffer.from('Manifest-Version: 1.0\nMIDlet-1: Game,,Main\n')],
    ['Main.class', Buffer.from([0xca, 0xfe, 0xba, 0xbe])],
  ])
  assert.equal(assertJar(arrayBuffer(jar)).length, 2)
  assert.equal(assertJarBuffer(jar).length, 2)
  const noManifest = zip([['Main.class', Buffer.from([0xca, 0xfe, 0xba, 0xbe])]])
  assert.throws(() => assertJar(arrayBuffer(noManifest)), /MANIFEST/)
  assert.throws(() => assertJarBuffer(noManifest), /MANIFEST/)

  await assert.rejects(() => makeJsdosBundle('broken.zip', arrayBuffer(truncated)), /损坏|不完整/)
  await assert.rejects(() => makeJsdosBundle('data.zip', arrayBuffer(zip([['README.TXT', 'x']]))), /没有可运行/)
  const dos = await makeJsdosBundle('game.zip', arrayBuffer(zip([['GAME.EXE', Buffer.from('MZ')]])))
  assert.equal(dos.executable, 'GAME.EXE')

  // 高级配置只允许硬件 / 性能段；启动命令和鼠标捕获策略不能借 INI 覆盖绕过去。
  assert.equal(normalizeDosboxConfigOverride('  [gus]\r\ngus=false  '), '[gus]\ngus=false')
  assert.throws(() => normalizeDosboxConfigOverride('[autoexec]\nformat c:'), /不允许编辑/)
  assert.throws(() => normalizeDosboxConfigOverride('[sdl]\nautolock=true'), /统一管理/)
  assert.throws(() => normalizeDosboxConfigOverride('[gus]\ngus=false\n[gus]\ngus=true'), /重复出现/)
  const mergedConfig = mergeDosboxConfigOverride('[cpu]\ncycles=auto\n\n[gus]\ngus=true\n', '[cpu]\ncycles=20000\n\n[gus]\ngus=false')
  assert.match(mergedConfig, /\[cpu\]\ncycles=20000/)
  assert.match(mergedConfig, /\[gus\]\ngus=false/)

  // 共享系统镜像：覆盖在站点补完游戏盘与 boot 后应用，受保护的 autoexec 仍完整存在。
  const guestConfig = buildWindowsGuestConfig(
    '[dosbox]\nmemsize=64\n\n[autoexec]\nimgmount c system.img\nboot c:\n',
    '[gus]\ngus=false',
  )
  assert.match(guestConfig.dosboxConf, /mount d GAME -freesize 16/)
  assert.match(guestConfig.dosboxConf, /boot c: -convertfat/)
  assert.match(guestConfig.dosboxConf, /\[ipx\]\nipx=true/, 'Windows 客体的 DOSBox-X IPX 栈默认可用')
  assert.match(guestConfig.dosboxConf, /\[gus\]\ngus=false/)
  const guestWithIpxDisabled = buildWindowsGuestConfig(
    '[ipx]\nipx=false\n\n[autoexec]\nimgmount c system.img\nboot c:\n',
  )
  assert.match(guestWithIpxDisabled.dosboxConf, /\[ipx\]\nipx=true/, '系统镜像内保存的 DOSBox-X 关闭默认值不会屏蔽 IPX 功能')
  assert.match(
    buildWindowsGuestConfig(
      '[autoexec]\nimgmount c system.img\nboot c:\n',
      '[ipx]\nipx=false',
    ).dosboxConf,
    /\[ipx\]\nipx=false/,
    '逐游戏高级配置仍可关闭 Windows 客体 IPX',
  )
  assert.equal(windowsGuestLaunchCommand(guestConfig, 'zeek1.exe', '3x'), 'D:\\zeek1.exe')
  assert.equal(windowsGuestLaunchCommand(guestConfig, 'BIN/GAME.EXE', '3x'), 'D:\\GAME.EXE')
  assert.equal(windowsGuestLaunchCommand(guestConfig, 'BIN/GAME.EXE', '9x'), 'D:\\8BITGO\\RUN.BAT')
  assert.match(
    buildWindowsGuestConfig('[autoexec]\nimgmount c system.img\nboot c:\n', undefined, 'GAME/BIN').dosboxConf,
    /mount d GAME\/BIN -freesize 16/,
  )
  assert.throws(
    () => buildWindowsGuestConfig('[autoexec]\nimgmount c system.img\nboot c:\n', undefined, 'GAME/../WINDOWS'),
    /安全的 DOS 路径/,
  )

  // 大型 Windows 游戏：系统盘保持原样，游戏盘用静态 Sockdrive，启动批处理另占一个极小本地盘。
  const streamedGuest = buildSockdriveWindowsGuestConfig(
    '[autoexec]\nimgmount 2 system.img\nboot c:\n',
    'https://assets.example.test/sockdrives/game-v1/',
  )
  assert.equal(streamedGuest.gameDrive, 'D')
  assert.equal(streamedGuest.gameDriveIndex, 3)
  assert.equal(streamedGuest.sockdriveUrl, 'https://assets.example.test/sockdrives/game-v1')
  assert.match(streamedGuest.dosboxConf, /imgmount 3 sockdrive https:\/\/assets\.example\.test\/sockdrives\/game-v1/)
  assert.doesNotMatch(streamedGuest.dosboxConf, /mount e 8BITGO/, '宿主目录盘不会进入 Win95，不应白挂一块假 E:')
  assert.match(streamedGuest.dosboxConf, /boot c: -convertfat/)
  assert.match(streamedGuest.dosboxConf, /\[ipx\]\nipx=true/, 'DOSBox-X Sockdrive 默认也开放 IPX 栈')
  assert.throws(
    () => windowsGuestLaunchCommand(streamedGuest, 'BIN/GAME.EXE', '9x', false),
    /没有可用的本地启动批处理/,
  )
  assert.equal(windowsGuestLaunchCommand(streamedGuest, 'BIN/GAME.EXE', '3x', false), 'D:\\BIN\\GAME.EXE')
  assert.equal(windowsSockdriveExecutableCommand('BIN/GAME.EXE', streamedGuest.gameDrive), 'D:\\BIN\\GAME.EXE')
  assert.equal(
    windowsSockdriveExecutableCommand('Age Of Empires 2 The Age Of Kings/empires2.exe', streamedGuest.gameDrive),
    '"D:\\Age Of Empires 2 The Age Of Kings\\empires2.exe"',
  )
  assert.equal(windowsSockdriveRegistryCommand('STAR.REG', streamedGuest.gameDrive), 'regedit /s "D:\\STAR.REG"')
  assert.throws(() => windowsSockdriveRegistryCommand('../STAR.REG', 'D'), /安全的 \.reg/)
  assert.throws(() => windowsSockdriveExecutableCommand('../BAD.EXE', 'D'), /安全的 \.exe/)
  const launcherFile = windowsSockdriveLauncherFile('BIN/GAME.EXE', streamedGuest.gameDrive)
  assert.equal(launcherFile.path, '8BITGO/RUN.BAT')
  assert.match(new TextDecoder().decode(launcherFile.contents), /d:\r\ncd "\\BIN"\r\n"GAME\.EXE"/)
  const escapedLauncher = new TextDecoder().decode(windowsSockdriveLauncherFile('BIN/100%&FUN.EXE', 'D').contents)
  assert.match(escapedLauncher, /"100%%&FUN\.EXE"/)
  const registryLauncher = new TextDecoder().decode(
    windowsSockdriveLauncherFile('StarCraft.exe', 'D', 'STAR.REG').contents,
  )
  assert.match(registryLauncher, /regedit \/s "D:\\STAR\.REG"\r\nd:/)
  assert.throws(() => windowsSockdriveLauncherFile('StarCraft.exe', 'D', '../STAR.REG'), /安全的 \.reg/)
  assert.throws(() => windowsSockdriveLauncherFile('BIN/BAD?.EXE', 'D'), /安全的 \.exe/)
  const occupiedD = buildSockdriveWindowsGuestConfig(
    '[autoexec]\nimgmount 2 system.img\nimgmount 3 tools.img\nboot c:\n',
    'https://assets.example.test/sockdrives/game-v2',
  )
  assert.equal(occupiedD.gameDrive, 'E', '数字式 imgmount 3 已占 D:，流式盘不能重复使用')
  assert.match(occupiedD.dosboxConf, /imgmount 4 sockdrive/)
  assert.throws(
    () => buildSockdriveWindowsGuestConfig('[autoexec]\nimgmount 2 system.img\nboot c:\n', 'https://assets.test/game?v=1'),
    /查询参数/,
  )
  assert.throws(
    () => buildSockdriveWindowsGuestConfig('[autoexec]\nimgmount 2 system.img\nboot c:\n', 'https://assets.test/sockdrives/game'),
    /版本号|内容哈希/,
  )
  assert.throws(
    () => buildSockdriveWindowsGuestConfig('[autoexec]\nimgmount 2 system.img\nboot c:\n', 'https://assets.test/game%20v1'),
    /批处理/,
  )
  assert.throws(
    () => buildSockdriveWindowsGuestConfig(
      '[autoexec]\nimgmount 2 system.img\nboot c:\n',
      `https://assets.test/sockdrives/${'a'.repeat(210)}-v2`,
    ),
    /URL 过长|缓存/,
  )
  const saveV1 = sockdriveVersionedSaveKey('game', 'https://assets.test/sockdrives/game-v1')
  assert.equal(saveV1, sockdriveVersionedSaveKey('game', 'https://assets.test/sockdrives/game-v1/'))
  assert.notEqual(saveV1, sockdriveVersionedSaveKey('game', 'https://assets.test/sockdrives/game-v2'))
  assert.ok(sockdriveVersionedSaveKey('g'.repeat(200), 'https://assets.test/sockdrives/game-v1').length <= 160)
  assert.notEqual(
    sockdriveVersionedSaveKey(`${'g'.repeat(150)}~rom-en`, 'https://assets.test/sockdrives/game-v1'),
    sockdriveVersionedSaveKey(`${'g'.repeat(150)}~rom-ja`, 'https://assets.test/sockdrives/game-v1'),
    '截短的流式盘存档仍要保留完整游戏键的差异，不能把语言变体合并',
  )
  const bootstrapBytes = await makeJsdosConfigBundle(streamedGuest.dosboxConf).arrayBuffer()
  const bootstrapConfigEntry = listZipEntries(bootstrapBytes).find((entry) => entry.name === '.jsdos/dosbox.conf')
  assert.ok(bootstrapConfigEntry, '流式引导包必须是能走 js-dos URL 加载入口的标准 bundle')
  const bootstrapConfig = new TextDecoder().decode(await extractZipEntry(bootstrapBytes, bootstrapConfigEntry))
  assert.match(bootstrapConfig, /imgmount 3 sockdrive/, 'URL 主 bundle 必须携带最终 Sockdrive 配置')
  assert.match(bootstrapConfig, /boot c: -convertfat/)
  const jsdosAdapter = await readFile(new URL('../src/emulator/adapters/jsdos.ts', import.meta.url), 'utf8')
  assert.match(
    jsdosAdapter,
    /makeJsdosConfigBundle\(guest\.dosboxConf\)/,
    'Windows Sockdrive 不能再用占位 autoexec；js-dos 只执行 URL 主 bundle 的配置',
  )

  // 旧式完整 .jsdos 也要替换包内配置；不能只让共享系统模式生效。
  const legacyBytes = arrayBuffer(zip([
    ['.jsdos/dosbox.conf', Buffer.from('[gus]\ngus=true\n\n[autoexec]\nmount c .\nc:\nGAME.EXE\n')],
    ['GAME.EXE', Buffer.from('MZ')],
  ]))
  const customized = await makeJsdosBundle('legacy.jsdos', legacyBytes, undefined, '[gus]\ngus=false')
  assert.equal(customized.passthrough, false)
  const customizedBytes = await customized.blob.arrayBuffer()
  const configEntry = listZipEntries(customizedBytes).find((entry) => entry.name === '.jsdos/dosbox.conf')
  assert.ok(configEntry)
  const customizedConfig = new TextDecoder().decode(await extractZipEntry(customizedBytes, configEntry))
  assert.match(customizedConfig, /\[gus\]\ngus=false/)
  assert.match(customizedConfig, /\[autoexec\]\nmount c \./)

  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2]), { headers: { 'content-length': '3' } })
  await assert.rejects(() => fetchWithProgress('https://example.test/short.rom'), /下载不完整/)
  const NativeUint8Array = globalThis.Uint8Array
  const allocatedBytes = []
  const CountingUint8Array = function (value, ...args) {
    if (typeof value === 'number') allocatedBytes.push(value)
    return new NativeUint8Array(value, ...args)
  }
  Object.setPrototypeOf(CountingUint8Array, NativeUint8Array)
  CountingUint8Array.prototype = NativeUint8Array.prototype
  let preallocated
  try {
    globalThis.Uint8Array = CountingUint8Array
    globalThis.fetch = async () => new Response(new NativeUint8Array([7, 8, 9]), { headers: { 'content-length': '3' } })
    preallocated = await fetchWithProgress('https://example.test/known-length.bin', {
      maxBytes: 3,
      preallocateKnownLength: true,
    })
  } finally {
    globalThis.Uint8Array = NativeUint8Array
    globalThis.fetch = originalFetch
  }
  assert.deepEqual([...new NativeUint8Array(preallocated)], [7, 8, 9])
  assert.deepEqual(allocatedBytes, [3], '已知长度时只申请目标缓冲，不另存分片再复制整份')

  let overreportedLengthFallback
  try {
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new NativeUint8Array([4, 5, 6]))
        controller.enqueue(new NativeUint8Array([7, 8]))
        controller.close()
      },
    }), { headers: { 'content-length': '4' } })
    overreportedLengthFallback = await fetchWithProgress('https://example.test/longer-than-header.bin', {
      preallocateKnownLength: true,
      preallocateMaxBytes: 8,
    })
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.deepEqual(
    [...new NativeUint8Array(overreportedLengthFallback)],
    [4, 5, 6, 7, 8],
    '正文超过 Content-Length 时必须回退拼块并保留全部字节',
  )

  const overall = createOverallRatio()
  assert.equal(overall({ phase: 'engine', ratio: 0.5 }), 0.1)
  assert.equal(overall({ phase: 'assets', ratio: 1 }), 0.4)
  assert.ok(Math.abs(overall({ phase: 'rom', ratio: 0.5 }) - 0.6) < Number.EPSILON)
  // starting=1 只表示开始启动，80% 之后必须留给超时计时和真正的 onReady。
  assert.equal(overall({ phase: 'starting', ratio: 1 }), 0.8)
  // 并行请求的旧阶段晚到时，总进度不能倒退。
  assert.equal(overall({ phase: 'assets', ratio: 0.1 }), 0.8)
  // Windows 客体不能再沿用旧的“开机等待 + 45 秒”；慢设备挂 qcow2 本身就可能超过一分钟。
  // 建盘的四分钟必须独立于图形信号、敲键和启动画面确认；旧断言漏了整条按键链。
  assert.equal(windowsGuestStartupBudgetMs(24), 389_000)
  assert.equal(windowsGuestStartupBudgetMs(2), 370_000)
  assert.equal(windowsGuestStartupBudgetMs(999), 485_000)

  // 所有 DOS 游戏都捕获桌面鼠标；否则系统指针出画面后，客体光标也会停住。
  assert.equal(shouldCaptureMouse('dos', ['action', 'shooter']), true)
  assert.equal(shouldCaptureMouse('dos', ['strategy']), true)
  assert.equal(shouldCaptureMouse('dos'), true)
  assert.equal(shouldCaptureMouse('nes', ['shooter']), false)
  assert.equal(normalizeDosMouseSensitivity(null), 0.5)
  assert.equal(normalizeDosMouseSensitivity(-1), 0)
  assert.equal(normalizeDosMouseSensitivity(2), 1)
  assert.equal(dosMouseSpeedMultiplier(0.5), 1)

  // ci-ready 时的 720×400 仍是 DOSBox 文本画面，不能从这里开始自启动倒计时。
  assert.equal(isWindowsGraphicsMode(720, 400), false)
  assert.equal(isWindowsGraphicsMode(640, 480), true)
  assert.equal(isWindowsGraphicsMode(800, 600), true)
  assert.equal(windowsLaunchDelayMs(2), 5_000)
  assert.equal(windowsLaunchDelayMs(999), 120_000)
  assert.deepEqual(windows3xLaunchCommands('D:\\ZEEK1.EXE'), {
    fileManager: 'WINFILE.EXE',
    drive: 'D',
    executable: 'ZEEK1.EXE',
  })
  assert.deepEqual(windows3xLaunchCommands('D:\\BIN\\GAME.EXE'), {
    fileManager: 'WINFILE.EXE',
    drive: 'D',
    executable: 'GAME.EXE',
  })

  // 自启动必须等 Windows 报告图形模式；这条回归测试专门防止以后又退回 ci-ready 一到就计时。
  const originalWindow = globalThis.window
  const scheduled = []
  let frameSizeConsumer
  globalThis.window = {
    setTimeout(fn, ms) {
      scheduled.push({ fn, ms, cleared: false, ran: false })
      return scheduled.length
    },
    clearTimeout(id) {
      if (scheduled[id - 1]) scheduled[id - 1].cleared = true
    },
  }
  const runNextTimer = (ms) => {
    const timer = scheduled.find((item) => item.ms === ms && !item.cleared && !item.ran)
    assert.ok(timer, `没有找到 ${ms}ms 定时器`)
    timer.ran = true
    timer.fn()
  }
  const drainTypingTimers = () => {
    let count = 0
    while (scheduled.some((item) => item.ms === 35 && !item.cleared && !item.ran)) {
      runNextTimer(35)
      assert.ok(++count < 200, 'Windows 自动输入没有结束')
    }
  }
  const drainChordTimers = () => {
    // modifier down 已同步发出；其余三段必须跨过客体键盘轮询后才能继续菜单操作。
    for (let step = 0; step < 3; step += 1) runNextTimer(WINDOWS_CHORD_STEP_MS)
  }
  const cancelLaunch = scheduleWindowsLaunch(
    {
      sendKeyEvent() {},
      events: () => ({ onFrameSize: (consumer) => { frameSizeConsumer = consumer } }),
    },
    'D:\\8BITGO\\RUN.BAT',
    24,
    () => false,
    () => {},
  )
  // 图形模式兜底按前台时间分段计数；后台标签页不能耗尽 90 秒预算。
  assert.deepEqual(scheduled.map(({ ms }) => ms), [1_000])
  frameSizeConsumer(720, 400)
  assert.deepEqual(scheduled.map(({ ms }) => ms), [1_000])
  frameSizeConsumer(640, 480)
  assert.deepEqual(scheduled.map(({ ms }) => ms), [1_000, 24_000])
  cancelLaunch()
  assert.ok(scheduled.every(({ cleared }) => cleared))

  // 流式 StarCraft 的注册表在远程 D: 盘；先静默导入，再重新打开 Run 启动主程序。
  scheduled.length = 0
  const preparedKeys = []
  frameSizeConsumer = undefined
  const cancelPreparedLaunch = scheduleWindowsLaunch(
    {
      sendKeyEvent(keyCode, pressed) { preparedKeys.push([keyCode, pressed]) },
      events: () => ({ onFrameSize: (consumer) => { frameSizeConsumer = consumer } }),
    },
    'D:\\StarCraft.exe',
    5,
    () => false,
    () => {},
    '9x',
    undefined,
    undefined,
    'regedit /s "D:\\STAR.REG"',
  )
  frameSizeConsumer(720, 400)
  frameSizeConsumer(640, 480)
  runNextTimer(5_000)
  drainChordTimers()
  runNextTimer(WINDOWS_START_MENU_READY_MS)
  runNextTimer(WINDOWS_RUN_DIALOG_READY_MS)
  drainTypingTimers()
  assert.ok(preparedKeys.some(([keyCode, pressed]) => keyCode === 47 && pressed), '注册表命令没有输入 /s')
  assert.ok(preparedKeys.some(([keyCode, pressed]) => keyCode === 39 && pressed), '注册表路径没有输入引号')
  assert.equal(preparedKeys.filter(([keyCode, pressed]) => keyCode === 257 && pressed).length, 1)
  runNextTimer(2_000)
  drainChordTimers()
  runNextTimer(WINDOWS_START_MENU_READY_MS)
  runNextTimer(WINDOWS_RUN_DIALOG_READY_MS)
  drainTypingTimers()
  assert.equal(preparedKeys.filter(([keyCode, pressed]) => keyCode === 257 && pressed).length, 2)
  cancelPreparedLaunch()

  // Windows 3.x 没有开始菜单：必须走 Program Manager 的 Alt+F、R，不能再发 Ctrl+Esc。
  scheduled.length = 0
  const keyEvents = []
  let win31Launched = false
  frameSizeConsumer = undefined
  const cancelWin31Launch = scheduleWindowsLaunch(
    {
      sendKeyEvent(keyCode, pressed) { keyEvents.push([keyCode, pressed]) },
      events: () => ({ onFrameSize: (consumer) => { frameSizeConsumer = consumer } }),
    },
    'D:\\ZEEK1.EXE',
    5,
    () => false,
    () => { win31Launched = true },
    '3x',
  )
  // 先见到 DOS 文本模式，随后收到图形尺寸才可信；首帧就报 640×480 可能只是引擎启动画面。
  frameSizeConsumer(720, 400)
  frameSizeConsumer(640, 480)
  runNextTimer(5_000)
  drainChordTimers()
  assert.deepEqual(keyEvents, [
    [342, true],
    [70, true],
    [70, false],
    [342, false],
  ])
  runNextTimer(WINDOWS_START_MENU_READY_MS)
  runNextTimer(WINDOWS_START_MENU_READY_MS + WINDOWS_RUN_DIALOG_READY_MS)
  drainTypingTimers()
  assert.equal(keyEvents.filter(([keyCode, pressed]) => keyCode === 257 && pressed).length, 1)

  // File Manager 通过 Disk > Select Drive 切到 D:，这样 Run 才会继承游戏工作目录。
  runNextTimer(4_000)
  assert.equal(keyEvents.filter(([keyCode, pressed]) => keyCode === 342 && pressed).length, 2)
  runNextTimer(350)
  runNextTimer(800)
  assert.ok(keyEvents.some(([keyCode, pressed]) => keyCode === 68 && pressed), '没有选择游戏盘 D:')
  runNextTimer(350)
  runNextTimer(1_500)
  assert.equal(keyEvents.filter(([keyCode, pressed]) => keyCode === 342 && pressed).length, 3)
  drainChordTimers()
  runNextTimer(WINDOWS_START_MENU_READY_MS)
  runNextTimer(WINDOWS_START_MENU_READY_MS + WINDOWS_RUN_DIALOG_READY_MS)
  drainTypingTimers()
  assert.equal(keyEvents.filter(([keyCode, pressed]) => keyCode === 257 && pressed).length, 3)
  assert.equal(win31Launched, false)
  runNextTimer(5_000)
  assert.equal(win31Launched, true)
  cancelWin31Launch()
  globalThis.window = originalWindow

  console.log('ROM 校验测试通过：下载长度 / 分段进度 / Windows 自启动 / DOS 鼠标 / NES / ZIP 截断 / SWF / NDS / J2ME / DOS')
} finally {
  await rm(temp, { recursive: true, force: true })
}
