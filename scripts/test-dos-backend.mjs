import { dosWindowsVersionForSystem } from '../shared/dos-windows-version.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  dosBackendOf,
  dosPc98Of,
  dosboxConfigOf,
  dosLaunchDelayOf,
  dosSaveHintOf,
  dosSockdriveOf,
  dosSystemOf,
  dosWindowsVersionOf,
  gameApiToPartialRow,
  gameApiToRow,
  gameRowToApi,
} from '../server/src/mappers.js'
import { dosGameConfigError, mergeGamePatchForDosValidation } from '../server/src/dos-game-config.js'

assert.equal(dosBackendOf('dosboxX'), 'dosboxX')
assert.equal(dosBackendOf('dosbox'), null)
assert.equal(dosBackendOf('DOSBOX-X'), null)
assert.equal(dosBackendOf(undefined), null)
assert.equal(dosPc98Of(true), 1)
assert.equal(dosPc98Of(false), 0)
assert.equal(dosboxConfigOf(' [gus]\r\ngus=false '), '[gus]\ngus=false')
assert.equal(dosboxConfigOf(undefined), null)
assert.equal(dosboxConfigOf('[dos]\nems=false'), '[dos]\nems=false')
assert.throws(() => dosboxConfigOf('[autoexec]\nmount c .'), /不允许编辑/)
assert.throws(() => dosboxConfigOf('[sdl]\nmouse_emulation=always'), /统一管理/)

const win95 = gameRowToApi({
  slug: 'win95',
  dos_backend: 'dosboxX',
  dos_system: 'systems/win95.jsdos',
  dos_sockdrive: 'sockdrives/game-v1',
  dos_launch_delay: 24,
  dosbox_config_override: '[gus]\ngus=false',
})
assert.equal(win95.dosBackend, 'dosboxX')
assert.equal(win95.dosSystem, 'systems/win95.jsdos')
assert.equal(win95.dosSockdrive, 'sockdrives/game-v1')
assert.equal(win95.dosLaunchDelay, 24)
assert.equal(win95.dosboxConfig, '[gus]\ngus=false')
assert.equal(gameRowToApi({ slug: 'dos', dos_backend: null }).dosBackend, undefined)

const pc98 = gameRowToApi({ slug: 'mtower', dos_backend: 'dosboxX', dos_pc98: 1 })
assert.equal(pc98.dosBackend, 'dosboxX')
assert.equal(pc98.dosPc98, true)

assert.equal(gameApiToRow({ slug: 'win95', dosBackend: 'dosboxX', dosSystem: 'systems/win95.jsdos', dosLaunchDelay: 24 }).dos_backend, 'dosboxX')
assert.equal(gameApiToRow({ slug: 'win95', dosBackend: 'dosboxX', dosSystem: 'systems/win95.jsdos', dosLaunchDelay: 24 }).dos_system, 'systems/win95.jsdos')
assert.equal(gameApiToRow({ slug: 'win95', dosSockdrive: 'sockdrives/game-v1/' }).dos_sockdrive, 'sockdrives/game-v1')
assert.equal(gameApiToRow({ slug: 'win95', dosBackend: 'dosboxX', dosSystem: 'systems/win95.jsdos', dosLaunchDelay: 24 }).dos_launch_delay, 24)
assert.equal(gameApiToRow({ slug: 'dos', dosBackend: 'dosbox' }).dos_backend, null)
assert.equal(gameApiToRow({ slug: 'mtower', dosPc98: true }).dos_backend, 'dosboxX')
assert.equal(gameApiToRow({ slug: 'mtower', dosPc98: true }).dos_pc98, 1)
assert.equal(gameApiToRow({ slug: 'win95', dosboxConfig: '[cpu]\ncycles=20000' }).dosbox_config_override, '[cpu]\ncycles=20000')

assert.deepEqual(gameApiToPartialRow({ dosBackend: 'dosboxX' }), { dos_backend: 'dosboxX' })
assert.deepEqual(gameApiToPartialRow({ dosBackend: undefined }), { dos_backend: null })
assert.deepEqual(gameApiToPartialRow({ dosPc98: true }), { dos_pc98: 1 })
assert.deepEqual(gameApiToPartialRow({ dosboxConfig: '' }), { dosbox_config_override: null })

// 普通 DOS 也必须能在后台填写性能 / 内存兼容配置；以前表单只在 dosboxX 分支保存，输入会静默消失。
const gameForm = readFileSync(new URL('../src/admin/GameForm.tsx', import.meta.url), 'utf8')
const gameStore = readFileSync(new URL('../src/services/store.ts', import.meta.url), 'utf8')
const runtimeMeta = readFileSync(new URL('../src/emulator/runtimeMeta.ts', import.meta.url), 'utf8')
assert.match(runtimeMeta, /id: 'jsdos',[\s\S]*?extensions: \['jsdos', 'zip', 'exe', 'com', 'fdi', 'hdi'\]/,
  'PC-98 镜像必须由 js-dos 处理，不能误交给 EmulatorJS 的通用 DOS 核心')
// 运行区只有两列；子项 span 4 会创建隐式轨道，把 col-span-full 压成一条窄列。
assert.match(gameForm, /<div className="grid w-full min-w-0 gap-3 sm:grid-cols-2">/)
assert.match(gameForm, /<Field label="附加文件（资料片 \/ 补丁）" className="col-span-full min-w-0">/)
assert.match(gameForm, /<Field label="共享 Windows 系统镜像" className="col-span-full min-w-0">/)
assert.match(gameForm, /if \(form\.platform === 'dos'\) \{\s*\n\s*try \{\s*\n\s*dosboxConfig = normalizeDosboxConfigOverride/)
assert.doesNotMatch(gameForm, /if \(form\.platform === 'dos' && form\.dosBackend === 'dosboxX'\) \{\s*\n\s*try \{\s*\n\s*dosboxConfig/)
assert.match(gameForm, /form\.dosBackend === 'dosboxX' \? 'DOSBox-X' : 'DOSBox'/)
assert.match(gameForm, /PC-98 镜像模式（\.fdi \/ \.hdi）/)
assert.match(gameForm, /dosPc98: form\.platform === 'dos' \? pc98 : false/)
assert.doesNotMatch(gameForm, /<Field label="运行环境">[\s\S]*?<\/Field>/, '运行环境不能用 label 包住内部的复选框 label')
assert.match(gameForm, /<div className="col-span-full min-w-0">\s*<span className="mb-1 block text-xs font-medium text-muted">运行环境<\/span>/)
assert.match(gameForm, /<div className="grid w-full min-w-0 gap-3 sm:grid-cols-2">/)
// 纯 DOSBox-X 不必配置 Windows 镜像或 Sockdrive；服务端若静默丢掉这个开关，
// 后台必须留住表单并报错，不能显示“已保存”。
assert.match(gameStore, /const requestedDosBackend = game\.dosBackend === 'dosboxX' \? 'dosboxX' : undefined/)
assert.match(gameStore, /const persistedDosBackend = saved\.dosBackend === 'dosboxX' \? 'dosboxX' : undefined/)
assert.match(gameStore, /服务端没有保存 DOSBox-X 运行环境/)

assert.equal(dosSystemOf(' systems/win98.jsdos '), 'systems/win98.jsdos')
assert.equal(dosSystemOf('bad\nvalue'), null)
assert.equal(dosSockdriveOf(' sockdrives/game-v1/ '), 'sockdrives/game-v1')
assert.equal(dosSockdriveOf('bad value'), null)
assert.equal(dosSockdriveOf('//evil.example/game-v1'), null)
assert.equal(dosSockdriveOf('javascript:alert(1)'), null)
assert.equal(dosSockdriveOf('https://user:pass@assets.test/game-v1'), null)
assert.equal(dosSockdriveOf('https://assets.test/game-v1?old=1'), null)
assert.equal(dosSockdriveOf('https://assets.test/game%20v1'), null)
assert.equal(dosSockdriveOf('https://assets.test/game-v1'), 'https://assets.test/game-v1')
assert.equal(dosWindowsVersionOf('3x'), '3x')
assert.equal(dosWindowsVersionOf('9x'), '9x')
assert.equal(dosWindowsVersionOf('win31'), null)
assert.equal(dosLaunchDelayOf(2), 5)
assert.equal(dosLaunchDelayOf(999), 120)
assert.deepEqual(gameApiToPartialRow({ dosSystem: '', dosLaunchDelay: undefined }), {
  dos_system: null,
  dos_launch_delay: null,
})
assert.deepEqual(gameApiToPartialRow({ dosSockdrive: 'sockdrives/game-v2/' }), {
  dos_sockdrive: 'sockdrives/game-v2',
})

const win31 = gameRowToApi({
  slug: 'win31',
  dos_backend: 'dosboxX',
  dos_system: 'systems/win31.jsdos',
  dos_windows_version: '3x',
})
assert.equal(win31.dosWindowsVersion, '3x')
assert.equal(gameApiToRow({ slug: 'win31', dosWindowsVersion: '3x' }).dos_windows_version, '3x')
assert.deepEqual(gameApiToPartialRow({ dosWindowsVersion: '9x' }), { dos_windows_version: '9x' })

// 系统盘文件名说了算：2027-01-02《Zeek The Geek Part Two》用 Win3.11 盘却存成 9x，遮罩干等几分钟
for (const [system, configured, expected] of [
  ['systems/dos/system-win311-vga-v1.jsdos', '9x', '3x'],
  ['systems/dos/system-win311-v1.jsdos', undefined, '3x'],
  ['https://cn-assets.test/systems/dos/system-win311-vga-v1.jsdos?romv=abc', '9x', '3x'],
  ['systems/dos/windows-3.1.jsdos', '9x', '3x'],
  ['systems/dos/system-win95-v1.jsdos', '3x', '9x'],
  ['systems/dos/system-win98-v1.jsdos', undefined, '9x'],
  ['systems/dos/Windows95_Traditional-Chinese-DirectX7a-UltraLite-v2.jsdos', '3x', '9x'],
  // 看不出来的镜像听后台的
  ['systems/custom.jsdos', '3x', '3x'],
  ['systems/custom.jsdos', undefined, undefined],
  ['systems/darwin3.jsdos', '9x', '9x'],
  ['', '9x', '9x'],
  [null, 'bad', undefined],
]) assert.equal(dosWindowsVersionForSystem(system, configured), expected, `${system} / ${configured}`)
assert.equal(
  gameRowToApi({ slug: 'z', dos_system: 'systems/dos/system-win311-vga-v1.jsdos', dos_windows_version: '9x' }).dosWindowsVersion,
  '3x', '存量配错的行读出来必须已纠正',
)
assert.equal(gameApiToRow({ slug: 'z', dosSystem: 'systems/dos/system-win311-vga-v1.jsdos', dosWindowsVersion: '9x' }).dos_windows_version, '3x')
{
  const adapter = readFileSync(new URL('../src/emulator/adapters/jsdos.ts', import.meta.url), 'utf8')
  assert.equal(adapter.match(/options\.dosWindowsVersion/g)?.length, 1, '适配器只能经 dosWindowsVersionForSystem 读 Windows 版本')
}

// 存档提示：只是一句给玩家看的话，但它会被塞进播放器面板，
// 换行和控制字符会把排版撑坏，过长的文案会盖住按钮 —— 两条都要在入库前拦掉。
assert.equal(dosSaveHintOf('  按 F2 存档、F3 读档  '), '按 F2 存档、F3 读档')
assert.equal(dosSaveHintOf('第一行\n第二行'), '第一行 第二行')
assert.equal(dosSaveHintOf('   '), null)
assert.equal(dosSaveHintOf(undefined), null)
assert.equal(dosSaveHintOf('存'.repeat(200)).length, 120)
assert.equal(gameRowToApi({ slug: 'doom', dos_save_hint: '按 F2 存档' }).dosSaveHint, '按 F2 存档')
assert.equal(gameRowToApi({ slug: 'doom' }).dosSaveHint, undefined)
assert.equal(gameApiToRow({ slug: 'doom', dosSaveHint: '按 F2 存档' }).dos_save_hint, '按 F2 存档')
assert.deepEqual(gameApiToPartialRow({ dosSaveHint: '' }), { dos_save_hint: null })

// 后台页面不是安全边界：批量导入和直接 API 写入也必须拦住「系统镜像下载完才发现没有 EXE」。
const winGuest = {
  platform: 'dos',
  dosBackend: 'dosboxX',
  dosSystem: 'systems/win95.jsdos',
  roms: { en: 'roms/game.en.zip.8bg' },
}
assert.match(dosGameConfigError(winGuest), /缺少自启动 EXE/)
assert.equal(dosGameConfigError({ ...winGuest, dosExecutables: { en: 'GAME.EXE' } }), null)
assert.equal(dosGameConfigError({ ...winGuest, dosExecutable: 'GAME.EXE' }), null)
assert.match(dosGameConfigError({ ...winGuest, dosSystem: 'systems/win95.zip' }), /必须是 \.jsdos/)
assert.match(dosGameConfigError({ ...winGuest, dosSystem: 'systems/win95.jsdos\nignored' }), /必须是 \.jsdos/)
assert.match(dosGameConfigError({ ...winGuest, roms: {} }), /必须绑定游戏 ZIP/)
assert.match(dosGameConfigError({ ...winGuest, roms: undefined, rom: 'roms/game.zip.8bg' }), /通用 ROM 必须填写默认/)
const streamedGuest = { ...winGuest, dosExecutable: 'BIN/GAME.EXE', dosSockdrive: 'sockdrives/game-v1' }
assert.equal(dosGameConfigError(streamedGuest), null)
const languageStreamedGuest = {
  ...winGuest,
  dosExecutables: { en: 'BIN/GAME.EXE' },
  dosSockdrives: { en: 'sockdrives/game-en-v1' },
}
assert.equal(dosGameConfigError(languageStreamedGuest), null)
assert.match(dosGameConfigError({ ...languageStreamedGuest, dosSockdrives: { ja: 'sockdrives/game-ja-v1' } }), /没有对应语言的 ROM/)
assert.match(dosGameConfigError({ ...languageStreamedGuest, dosExecutables: { en: 'RUN.BAT' } }), /安全的 \.exe/)
assert.match(dosGameConfigError({ ...languageStreamedGuest, dosExtras: ['extras/patch.dat'] }), /不能现场合并/)
assert.match(dosGameConfigError({ ...streamedGuest, dosSockdrive: 'sockdrives/game-v1/sockdrive.metaj' }), /必须填写.*目录/)
assert.match(dosGameConfigError({ ...streamedGuest, dosSockdrive: 'https://assets.test/game?v=1' }), /查询参数/)
assert.match(dosGameConfigError({ ...streamedGuest, dosSockdrive: 'sockdrives/game' }), /版本号|内容哈希/)
assert.match(dosGameConfigError({ ...streamedGuest, dosSockdrive: 'sockdrives/v2/game' }), /版本号|内容哈希/)
assert.match(dosGameConfigError({ ...streamedGuest, dosExtras: ['extras/patch.dat'] }), /不能现场合并/)
assert.match(dosGameConfigError({ ...streamedGuest, dosExecutable: 'RUN.BAT' }), /安全的 \.exe/)
assert.match(dosGameConfigError({ ...streamedGuest, dosExecutable: 'BIN/BAD?.EXE' }), /安全的 \.exe/)
assert.match(
  dosGameConfigError({ platform: 'dos', dosBackend: 'dosboxX', dosSockdrive: 'sockdrives/game-v1' }),
  /完整 ZIP 回退包/,
)
const pureDosStreamed = {
  platform: 'dos',
  dosBackend: 'dosboxX',
  roms: { en: 'roms/dos/fallout.en.zip.8bg' },
  dosExecutables: { en: 'FALLOUT.EXE' },
  dosSockdrives: { en: 'sockdrives/fallout-en-v1' },
}
assert.equal(dosGameConfigError(pureDosStreamed), null, '纯 DOS 的 DOSBox-X Sockdrive 不需要伪装成 Windows 客体')
assert.match(
  dosGameConfigError({ ...pureDosStreamed, dosBackend: undefined }),
  /普通 DOSBox 不支持/,
  '普通 DOSBox 不得保存一份运行时必然无法挂载的 Sockdrive',
)

// PC-98 沿用 DOS 分类，但它的启动介质不是 ZIP + EXE：必须在保存时挡住所有混搭，
// 否则玩家会等下载完才看到 DOSBox-X 黑屏，且根本不知道后台哪一项填错。
const pc98Game = {
  platform: 'dos',
  dosBackend: 'dosboxX',
  dosPc98: true,
  roms: { ja: 'roms/dos/mtower.ja.fdi.8bg' },
}
assert.equal(dosGameConfigError(pc98Game), null, 'PC-98 接受加密容器内的 .fdi 镜像')
assert.equal(dosGameConfigError({ ...pc98Game, roms: { ja: 'roms/dos/game.ja.hdi.8bg' } }), null, 'PC-98 接受加密容器内的 .hdi 镜像')
assert.equal(dosGameConfigError({ ...pc98Game, roms: { ja: 'roms/dos/game.ja.HDI' } }), null, 'HDI 扩展名不区分大小写')
assert.match(dosGameConfigError({ ...pc98Game, dosBackend: undefined }), /需要 DOSBox-X/)
assert.match(dosGameConfigError({ ...pc98Game, dosSystem: 'systems/win95.jsdos' }), /不能配置 Windows 系统镜像/)
assert.match(dosGameConfigError({ ...pc98Game, dosSockdrive: 'sockdrives/mtower-v1' }), /不能配置 Sockdrive/)
assert.match(dosGameConfigError({ ...pc98Game, dosExecutable: 'GAME.EXE' }), /不能填写 DOS 自启动程序/)
assert.match(dosGameConfigError({ ...pc98Game, dosStartupCommands: { ja: 'mount c .' } }), /不能填写 DOS 启动前命令/)
assert.match(dosGameConfigError({ ...pc98Game, roms: { ja: 'roms/dos/mtower.ja.zip.8bg' } }), /只接受 \.fdi/)
assert.match(dosGameConfigError({ ...pc98Game, dosboxConfig: '[dosbox]\nmachine=svga_s3' }), /固定为 pc98/)
assert.equal(dosGameConfigError({ platform: 'dos', dosBackend: 'dosboxX', dosPc98: true }), null, '可先创建 PC-98 条目再上传 FDI')
assert.match(gameForm, /dosSockdrive/)
assert.match(gameForm, /dosSockdrive\.startsWith\('\/\/'\)/)
assert.match(gameForm, /本地磁盘缓存冲突/)
assert.match(gameForm, /isVersionedSockdriveDirectory\(dosSockdrive\)/)

// 发布器是不可逆写入 R2 的最后一道闸：禁止“网络预检失败仍继续”和覆盖旧版本目录。
const sockdriveUploader = readFileSync(new URL('./upload-sockdrive-r2.mjs', import.meta.url), 'utf8')
const sockdrivePreparer = readFileSync(new URL('./prepare-sockdrive.mjs', import.meta.url), 'utf8')
assert.doesNotMatch(sockdrivePreparer, /compressionFlag/)
assert.doesNotMatch(sockdrivePreparer, /requireTool\('brotli'/)
assert.match(sockdrivePreparer, /compressSockdriveDirectory\(publishDir, encoding/)
assert.match(sockdrivePreparer, /createSockdriveExecutableMatcher\(executable\)/)
assert.match(sockdrivePreparer, /已在 ZIP 子目录中唯一定位启动程序/)
assert.match(sockdrivePreparer, /flag\('dos83-exe'\)/)
assert.doesNotMatch(sockdriveUploader, /allow-overwrite/)
assert.match(sockdriveUploader, /existing\.status !== 404/)
assert.match(sockdriveUploader, /无法确认公开目录是否已存在，已停止发布/)
assert.match(sockdriveUploader, /brotliDecompressSync/)
assert.match(sockdriveUploader, /const encoded = encoding !== 'identity'/)
assert.match(sockdriveUploader, /small\.size \* metadata\.ahead_read/)
assert.match(sockdriveUploader, /mapConcurrent\(dataFiles, uploadConcurrency/)
assert.match(sockdriveUploader, /玩家路径第 \$\{pass\} 次读取得到的不是 JSON/)
assert.match(sockdriveUploader, /for \(let pass = 1; pass <= 2; pass\+\+\)/)
assert.match(sockdriveUploader, /method: readsBody \? 'GET' : 'HEAD'/)
assert.match(sockdriveUploader, /公开分块 \$\{sample\} 解码后是/)
assert.match(sockdriveUploader, /AbortSignal\.timeout\(WORKER_REQUEST_TIMEOUT_MS\)/)
assert.match(sockdriveUploader, /AbortSignal\.timeout\(PUBLIC_REQUEST_TIMEOUT_MS\)/)
assert.match(sockdriveUploader, /const dataFiles = ordered\.filter\(\(name\) => name !== 'sockdrive\.metaj'\)/)
assert.ok(
  sockdriveUploader.indexOf('mapConcurrent(dataFiles, uploadConcurrency') <
    sockdriveUploader.indexOf("await uploadOne('sockdrive.metaj')"),
  '并发上传必须先等所有数据文件完成，再单独提交 sockdrive.metaj',
)

const current = { ...winGuest, dosExecutables: { en: 'OLD.EXE' } }
assert.equal(
  dosGameConfigError(mergeGamePatchForDosValidation(current, { roms: { en: 'roms/game.en.zip.8bg' } })),
  null,
  '对象 key 没变时仓储层会保留旧 EXE，校验也要保留',
)
assert.match(
  dosGameConfigError(mergeGamePatchForDosValidation(current, { roms: { en: 'roms/new.en.zip.8bg' } })),
  /缺少自启动 EXE/,
  '换包会清掉旧 EXE，不能拿旧对象误判配置完整',
)
assert.match(
  dosGameConfigError(mergeGamePatchForDosValidation(current, { dosExecutables: {} })),
  /缺少自启动 EXE/,
  '显式清空逐语言 EXE 必须被服务端拒绝',
)

console.log('DOS / Windows 客体核心映射测试通过')
