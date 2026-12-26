/**
 * 守一条规矩：**后台下拉里出现的核心，必须真的发出去了。**
 *
 *   npm run test:ejs-cores      （也挂在 prebuild 上，构建时会跑）
 *
 * ── 为什么要这道闸 ──────────────────────────────────────────
 * 这条以前真的破了，而且破了很久：`config/emulators.ts` 的 CORE_OPTIONS 里挂着
 * `mame2003_plus` / `mame2003` / `mednafen_psx_hw` 三个选项，而
 * `public/emulatorjs/cores/` 里这三个核心的 .data **一个都没有**（2026-09-07 查出）。
 *
 * 后果是静默且指错方向的：本地找不到核心时 EmulatorJS 会回落到
 * `cdn.emulatorjs.org/<版本>/` 去拉 —— 引擎自己都在控制台喊那是 failsafe、
 * 不受支持，实测拉回来的东西初始化不出 EJS_Runtime。管理员看到的是某一款游戏
 * 「Error loading EmulatorJS runtime」，**完全看不出跟他刚选的核心有关**。
 *
 * 靠人记得「加下拉选项时别忘了 npm run ejscores」是不行的 —— 已经忘过一次。
 *
 * ── 核心别名表从引擎里现读，不在这儿抄一份 ──────────────────
 * EJS_core 收的可能是**平台别名**（引擎原生 `psx` → pcsx_rearmed、
 * `nds` → 旧 melonds、`arcade` → fbneo），也可能是具体核心名（`mednafen_psx_hw`）。这张对应表是
 * EmulatorJS 自己的（emulator.min.js 里那个 `const u={atari5200:["a5200"],…}`），
 * 我们**解析那个文件**而不是照抄一份：抄一份就多了一处会悄悄和引擎对不上的地方，
 * 而这个脚本存在的全部意义就是消灭「两处对不上还没人发现」。
 * 引擎是自托管、提交在仓库里的，所以这一步是离线、确定的。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertGrowableGlue, inspectWasm } from './build-pcsx-lowmem-core.mjs'
import { CORE_OPTIONS, MELONDSDS_VERSION, REQUIRED_SELF_BUILT_CORES, SELF_BUILT_CORES } from '../src/config/emulators.ts'
import { platforms } from '../src/data/platforms.ts'
import {
  EJS_PATH,
  EJS_RUNTIME_GENERATION,
  EJS_ENGINE_URL_EPOCH,
  EJS_CORE_URL_EPOCH,
  ejsCoreAsset,
  ejsRuntimeAsset,
  emulatorJsCoreFileFor,
  emulatorJsCoreForGame,
  emulatorJsRuntimePaths,
  webretroCoreFor,
} from '../src/emulator/paths.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const coresDir = join(root, 'public', 'emulatorjs', 'cores')
const enginePath = join(root, 'public', 'emulatorjs', 'emulator.min.js')

let failed = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`  ✅ ${name}`)
  } catch (e) {
    failed++
    console.error(`  ❌ ${name}\n     ${e.message}`)
  }
}

/**
 * 从引擎里读出「平台别名 → 核心列表」。
 *
 * 认的是那个对象字面量的**形状**（十条以上 `key:["a","b"]`），不认变量名 ——
 * 压缩后的变量名每次构建都会变，而这个形状在整个 bundle 里是独一份的。
 */
function engineCoreTable() {
  const src = readFileSync(enginePath, 'utf8')
  const shape = /\{(?:"?[A-Za-z0-9_.]+"?:\[(?:"[A-Za-z0-9_.]+",?)+\],?){10,}\}/
  const m = shape.exec(src)
  assert.ok(
    m,
    '在 public/emulatorjs/emulator.min.js 里找不到核心别名表。' +
      '引擎升级后压缩结果变了 —— 去 emulator.min.js 里搜 `nds:["melonds"`，' +
      '确认那张表还在、然后更新这里的形状正则。别把这个脚本改成跳过。',
  )
  const table = {}
  for (const entry of m[0].matchAll(/"?([A-Za-z0-9_.]+)"?:\[([^\]]+)\]/g)) {
    table[entry[1]] = entry[2].split(',').map((v) => v.replace(/"/g, '').trim()).filter(Boolean)
  }
  return table
}

const TABLE = engineCoreTable()
/** 引擎认识的全部核心名（别名的取值合起来） */
const KNOWN = new Set(Object.values(TABLE).flat())

/** EJS_core 的值 → 真正会去下载的核心文件名。照 EmulatorJS 的 getCore() */
const resolve = (id) => (TABLE[id] ? TABLE[id][0] : id)

/** 已经发出去的核心（按 <core>-wasm.data 认） */
const shipped = new Set(
  readdirSync(coresDir)
    .filter((f) => f.endsWith('-wasm.data') && !f.includes('-thread-'))
    .map((f) => f.replace(/-legacy-wasm\.data$|-wasm\.data$/, '')),
)

console.log('一、引擎的核心别名表读出来了')

check(`解析出 ${Object.keys(TABLE).length} 个平台别名`, () => {
  assert.ok(Object.keys(TABLE).length >= 20, `只读出 ${Object.keys(TABLE).length} 个，太少了，正则多半没匹配对`)
})
check('几个我们真用得上的别名对得上', () => {
  // 这是引擎内建的历史表；站点在 paths.ts 另行硬切新核心。
  assert.deepEqual(TABLE.nds, ['melonds', 'desmume', 'desmume2015'])
  assert.equal(resolve('nds'), 'melonds')
  assert.equal(resolve('psx'), 'pcsx_rearmed')
  assert.equal(resolve('arcade'), 'fbneo')
  // ⚠️ mame2003_plus 挂在 `mame` 别名底下，**不在** arcade 里；
  // 但它本身不是别名，所以原样透传 —— 这正是它能作为街机备选的原因
  assert.equal(resolve('mame2003_plus'), 'mame2003_plus')
  assert.ok(!TABLE.arcade.includes('mame2003_plus'))
})

check('NDS 的默认值和历史值都硬切 melonDS DS，webretro 不再抢路由', () => {
  assert.equal(emulatorJsCoreFileFor('nds'), 'melondsds')
  assert.equal(emulatorJsCoreForGame('nds', 'nds'), 'melondsds')
  assert.equal(emulatorJsCoreForGame('nds', 'melonds'), 'melondsds')
  assert.equal(emulatorJsCoreForGame('nds', 'melonds-compat'), 'melonds')
  assert.equal(emulatorJsCoreForGame('nds', 'desmume'), 'desmume')
  assert.equal(webretroCoreFor('nds'), undefined)
})

check('melonDS DS 即使核心报告暂时 404，也不会误选已删除的 legacy 产物', () => {
  const engine = readFileSync(enginePath, 'utf8')
  assert.match(engine, /m=\[[^\]]*"melondsds"[^\]]*\]/)
})

check('核心报告缺少 minimumEJSVersion 时安全跳过比较，明确声明的版本仍会校验', () => {
  const engine = readFileSync(enginePath, 'utf8')
  const psxReport = JSON.parse(readFileSync(join(coresDir, 'metadata', 'mednafen_psx.json'), 'utf8'))
  assert.equal(psxReport.minimumEJSVersion, undefined, '该回归必须覆盖线上 PS1 报告的真实字段缺失')
  const start = engine.indexOf('checkCoreCompatibility(t){')
  const end = engine.indexOf('startGameError(t){', start)
  assert.ok(start >= 0 && end > start, '找不到引擎核心兼容性检查方法')
  const method = engine.slice(start, end).trim()
  const compatibility = new Function(`return ({${method}})`)()

  const absentCalls = []
  const absentReceiver = {
    ejs_version: '4.3.0-pre',
    versionAsInt(version) {
      absentCalls.push(version)
      return 0
    },
  }
  assert.doesNotThrow(() => compatibility.checkCoreCompatibility.call(absentReceiver, psxReport))
  assert.deepEqual(absentCalls, [], '字段缺省时不应把 undefined 交给版本解析器')

  const declaredCalls = []
  const declaredReceiver = {
    ejs_version: '4.3.0-pre',
    versionAsInt(version) {
      declaredCalls.push(version)
      return version === '9.0' ? 900 : 400
    },
    localization: () => 'outdated',
    startGameError: () => new Error('outdated'),
  }
  assert.throws(
    () => compatibility.checkCoreCompatibility.call(declaredReceiver, { minimumEJSVersion: '9.0' }),
    /Core requires minimum EmulatorJS version of 9\.0/,
  )
  assert.deepEqual(declaredCalls, ['9.0', '4.3.0-pre'])
})

check('悬停预热使用真实核心文件名，不会请求平台别名 404', () => {
  for (const platform of platforms) {
    if (platform.runtime !== 'emulatorjs' || !platform.core) continue
    assert.equal(
      emulatorJsCoreFileFor(platform.core),
      resolve(platform.core),
      `${platform.id} 的预热映射与 EmulatorJS 别名表不一致`,
    )
  }
})

check('最高 / 高 / 中优先级平台固定到已发布的核心', () => {
  const expected = {
    segaMS: 'genesis_plus_gx',
    segaGG: 'genesis_plus_gx',
    segaCD: 'genesis_plus_gx',
    pce: 'mednafen_pce',
    ngp: 'mednafen_ngp',
    atari2600: 'stella2014',
    atari5200: 'a5200',
    atari7800: 'prosystem',
    lynx: 'handy',
    sega32x: 'picodrive',
    c64: 'vice_x64sc',
    amiga: 'puae',
  }
  for (const [id, core] of Object.entries(expected)) {
    const platform = platforms.find((p) => p.id === id)
    assert.ok(platform, `${id} 平台没有接入`)
    assert.equal(platform.runtime, 'emulatorjs', `${id} 没走 EmulatorJS`)
    assert.equal(platform.core, core, `${id} 的默认核心不对`)
  }
})

check('固定名核心与悬停预热共用版本化 URL，不会把两代核心拼进同一缓存', () => {
  // 核心按内容取版本（ejsCoreVersionsData.ts）：URL 一定带 ?v=，且与文件当前内容一一对应
  const melon = ejsCoreAsset('cores/melondsds-wasm.data')
  assert.ok(melon.startsWith(`${EJS_PATH}cores/melondsds-wasm.data?v=`), melon)
  const file = join(coresDir, 'melondsds-wasm.data')
  if (existsSync(file)) {
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16)
    assert.ok(melon.endsWith(`?v=${hash}.${EJS_CORE_URL_EPOCH}`) || melon.endsWith(`?v=${encodeURIComponent(EJS_RUNTIME_GENERATION)}`), '核心版本必须是内容哈希与续传缓存代次（或未生成表时的全局代号）')
  }
  const metadata = ejsCoreAsset('cores/metadata/fbneo.json')
  assert.ok(!metadata.includes(EJS_CORE_URL_EPOCH), '元数据不参与 Range 续传，不应随核心 URL 缓存代次换代')
  const fbneoPaths = emulatorJsRuntimePaths('fbneo')
  assert.equal(
    fbneoPaths['fbneo-legacy-wasm.data'],
    ejsCoreAsset('cores/fbneo-legacy-wasm.data'),
    'KOF97 实际选到 legacy 核心时也必须走版本化 URL',
  )
  assert.equal(fbneoPaths['emulator.min.js'], ejsRuntimeAsset('emulator.min.js'))
  const emulatorJsPlatforms = platforms.filter((platform) => platform.runtime === 'emulatorjs')
  assert.ok(emulatorJsPlatforms.length > 0, '必须有 EmulatorJS 平台参与共享入口校验')
  for (const platform of emulatorJsPlatforms) {
    const runtimePaths = emulatorJsRuntimePaths(platform.core)
    assert.equal(
      runtimePaths['emulator.min.js'],
      ejsRuntimeAsset('emulator.min.js'),
      `${platform.id} 必须使用统一、内容版本化的 EmulatorJS 引擎入口`,
    )
  }
  const adapterSource = readFileSync(join(root, 'src/emulator/adapters/emulatorjs.ts'), 'utf8')
  assert.match(
    adapterSource,
    /injectScript\(doc, ejsRuntimeAsset\('loader\.js'\)\)/,
    '所有 EmulatorJS 平台必须由同一适配器加载内容版本化的共享 loader',
  )
  // 2026-11-15：引擎入口也按内容取版本，不再靠手换 EJS_RUNTIME_GENERATION
  for (const name of ['emulator.min.js', 'emulator.min.css', 'loader.js', 'compression/extract7z.js', 'localization/zh.json']) {
    const engineFile = join(root, 'public/emulatorjs', name)
    if (!existsSync(engineFile)) continue
    const hash = createHash('sha256').update(readFileSync(engineFile)).digest('hex').slice(0, 16)
    assert.ok(ejsRuntimeAsset(name).endsWith(`?v=${hash}.${EJS_ENGINE_URL_EPOCH}`), `${name} 的 URL 必须带内容哈希：${ejsRuntimeAsset(name)}`)
  }
  assert.ok(!ejsRuntimeAsset('emulator.min.css').includes(EJS_RUNTIME_GENERATION), '引擎入口不再跟手写代号走')
  // ejspatch 打完补丁必须自动重生成版本表，否则「忘了重跑」只能靠构建失败才发现
  const patcher = readFileSync(join(root, 'scripts/patch-emulatorjs.mjs'), 'utf8')
  assert.match(patcher, /gen-ejs-core-versions\.mjs/, 'npm run ejspatch 会自动重跑 gen-ejs-core-versions')
  const adapter = readFileSync(join(root, 'src/emulator/adapters/emulatorjs.ts'), 'utf8')
  const prewarm = readFileSync(join(root, 'src/emulator/prewarm.ts'), 'utf8')
  assert.match(adapter, /EJS_paths: \{\s*\.\.\.emulatorJsRuntimePaths\(core, EJS_LANG\[getLang\(\)\]\)/)
  // 语言包走版本化 URL（引擎等它回来才起核心，不带 ?v 只有 5 分钟缓存）
  const zhPaths = emulatorJsRuntimePaths('mame-current', 'zh')
  assert.equal(zhPaths.zh, ejsRuntimeAsset('localization/zh.json'))
  assert.ok(existsSync(join(root, 'public/emulatorjs/localization/zh.json')), '语言包文件真的在')
  assert.equal(emulatorJsRuntimePaths('fbneo', 'en').en, undefined, '英文不加载语言包')
  assert.equal(emulatorJsRuntimePaths('fbneo', '../x').zh, undefined)
  assert.equal(Object.keys(emulatorJsRuntimePaths('fbneo', '../x')).some((k) => k.includes('..')), false, '畸形语言码不进路径')
  // 7z 解压脚本也走版本化地址，并在点开始时与 ROM 并行预热（2026-11-11 圆桌骑士串行 1 秒）
  assert.equal(fbneoPaths['extract7z.js'], ejsRuntimeAsset('compression/extract7z.js'))
  assert.ok(existsSync(join(root, 'public/emulatorjs/compression/extract7z.js')), '解压脚本文件真的在')
  const engine = readFileSync(join(root, 'public/emulatorjs/emulator.min.js'), 'utf8')
  assert.ok(engine.includes('n="compression/extract7z.js"') && engine.includes('this.config.filePaths[p]'), '引擎仍按末段文件名查 EJS_paths（升级引擎后这条红了就重新取证）')
  assert.match(adapter, /warmPaths\[EJS_EXTRACT_7Z_FILE\]/, '解压脚本进预热清单')
  assert.match(adapter, /\.\.\.\(warmLanguage \? \[warmLanguage\] : \[\]\)/, '语言包进预热清单')
  // css 由 loader 用不带 crossorigin 的 <link> 加载：fetch 预热在 Firefox 跨源时用不上，改在 iframe 里 preload
  assert.match(adapter, /preloadEjsStyle\(doc, ejsRuntimeAsset\('emulator\.min\.css'\)\)/)
  assert.doesNotMatch(adapter, /always: \[[^\]]*emulator\.min\.css/, 'css 不再走匿名 fetch 预热')
  assert.match(adapter, /if \(isRomPackUrl\(url\)\) prewarmRomPackDecoder\(url\)/, '街机 / 光盘 8BG 的解码器与 ROM 并行取')
  assert.match(prewarm, /const file = emulatorJsCoreFileFor\(core\)/)
  assert.match(prewarm, /file === PSX_CHD_CORE \? PSX_CHD_ARCHIVE : encodeURIComponent\(emulatorJsCoreDataFile\(file\)\)/)
})

check('核心构建报告改走 metadata 别名，浏览器拦截 /reports/ 时仍能启用缓存', () => {
  // 同时盯住轻核心和 KOF97 实际使用的街机核心，避免修复只在单个平台上成立。
  for (const core of ['fceumm', 'fbneo']) {
    const paths = emulatorJsRuntimePaths(core)
    assert.equal(paths[`${core}.json`], ejsCoreAsset(`cores/metadata/${core}.json`))
    assert.doesNotMatch(paths[`${core}.json`], /\/reports\//)
    const source = readFileSync(join(coresDir, 'reports', `${core}.json`))
    const alias = readFileSync(join(coresDir, 'metadata', `${core}.json`))
    assert.ok(source.equals(alias), `${core} 的 metadata 别名必须与上游报告逐字节相同`)
  }
})

check('GBA 与 NDS 核心将 128 MiB 固定起步改为 32 MiB 并保留按需增长', () => {
  const sevenZip = existsSync('/opt/homebrew/bin/7zz') || existsSync('/usr/local/bin/7zz') ? '7zz' : '7z'
  const variants = [
    ['mgba', 'mgba-wasm.data'],
    ['mgba', 'mgba-legacy-wasm.data'],
    ['melondsds', 'melondsds-wasm.data'],
  ]
  for (const [core, archiveName] of variants) {
    const archive = join(coresDir, archiveName)
    const member = `${core}_libretro.wasm`
    const wasm = execFileSync(sevenZip, ['x', '-so', archive, member], { maxBuffer: 16 * 1024 * 1024 })
    const js = execFileSync(sevenZip, ['x', '-so', archive, `${core}_libretro.js`], { maxBuffer: 2 * 1024 * 1024 }).toString('utf8')
    const info = inspectWasm(wasm)
    assert.equal(info.memory.minPages, 512, `${archiveName} 初始页数必须是 32 MiB`)
    assert.equal(info.memory.maxPages, 32768, `${archiveName} 最大页数必须保留 2 GiB`)
    assert.ok(info.memory.minPages * 65536 >= Math.max(info.dataEnd, info.stackPointer) + 16 * 1024 * 1024,
      `${archiveName} 静态数据、栈和 16 MiB 起步堆必须放得下`)
    assertGrowableGlue(js)
  }
  for (const core of ['mgba', 'melondsds']) {
    const report = JSON.parse(readFileSync(join(coresDir, 'reports', `${core}.json`), 'utf8'))
    const alias = readFileSync(join(coresDir, 'metadata', `${core}.json`))
    assert.equal(report.memory?.initialBytes, 32 * 1024 * 1024, `${core} 报告要记录新的起步内存`)
    assert.equal(report.memory?.maximumBytes, 2 * 1024 * 1024 * 1024, `${core} 报告保留 2 GiB 上限`)
    assert.ok(alias.equals(readFileSync(join(coresDir, 'reports', `${core}.json`))), `${core} metadata 必须与核心报告同步`)
  }
})

console.log('\n二、我们会交给引擎的每一个核心，都得真的发了')

/** 所有可能出现在 EJS_core 上的值：平台默认 + 后台下拉的每一项 */
const wanted = []
for (const p of platforms) {
  if (p.runtime === 'emulatorjs' && p.core) wanted.push({ id: p.core, from: `platforms.ts / ${p.id} 的默认核心` })
}
for (const [platform, list] of Object.entries(CORE_OPTIONS)) {
  for (const opt of list) wanted.push({ id: opt.id, from: `CORE_OPTIONS.${platform} 的「${opt.label}」` })
}
// 由 ROM CRC 自动选择的隐藏核心，不在玩家下拉里，但它的产物同样是启动硬依赖。
wanted.push({ id: 'fbneo-wofcn', from: 'wofcn CRC 命中后的专用核心' })

check(`一共 ${wanted.length} 处引用，去重后 ${new Set(wanted.map((w) => w.id)).size} 个核心`, () => {
  assert.ok(wanted.length > 0, '一个都没收集到，说明 import 的两张表读空了')
})

const seen = new Set()
for (const { id, from } of wanted) {
  const core = resolve(id)
  if (seen.has(`${id}`)) continue
  seen.add(`${id}`)
  // 自构建核心不在 EmulatorJS 别名表里，EJS_core 直接传核心名。
  // 自构建核心一旦对后台开放，缺产物就会让已配置的游戏开局失败，必须阻断构建。
  if (SELF_BUILT_CORES.has(id)) {
    const haveJs = existsSync(join(coresDir, `${core}-wasm.data`))
    const haveReport = existsSync(join(coresDir, 'reports', `${core}.json`))
    if (haveJs && haveReport) console.log(`  ✅ ${id}（自构建核心，已就位）`)
    else if (REQUIRED_SELF_BUILT_CORES.has(id)) {
      check(`${id}（必需自构建核心）`, () => {
        const missing = [!haveJs && `${core}-wasm.data`, !haveReport && `reports/${core}.json`].filter(Boolean).join('、')
        const buildCommand = id === 'mame-current'
          ? 'node scripts/build-mame-current-core.mjs'
          : id === 'fbneo-lowmem' ? 'npm run build:fbneo-lowmem'
            : id === 'fbneo-wofcn' ? 'npm run build:fbneo-wofcn' : 'npm run build:melondsds'
        assert.fail(`缺 ${missing}；运行 ${buildCommand}，否则选用 ${id} 的游戏会开局失败`)
      })
    } else {
      const missing = [!haveJs && `${core}-wasm.data`, !haveReport && `reports/${core}.json`].filter(Boolean).join('、')
      console.warn(`  ⚠️  ${id} 是自构建核心，尚未构建：缺 ${missing}。用 scripts/build-mame-current-core.mjs 构建后放到 public/emulatorjs/cores/，否则选它的游戏会回落 CDN、初始化失败。`)
    }
    continue
  }
  check(`${id}${core === id ? '' : ` → ${core}`}（${from}）`, () => {
    assert.ok(
      TABLE[id] || KNOWN.has(id),
      `引擎不认识 "${id}" —— 既不是平台别名，也不在任何别名的核心列表里。多半是拼错了。`,
    )
    for (const variant of [`${core}-wasm.data`, `${core}-legacy-wasm.data`]) {
      assert.ok(
        existsSync(join(coresDir, variant)),
        `public/emulatorjs/cores/${variant} 不存在。` +
          `后台会把这个核心发给引擎，而引擎在本地找不到就回落 CDN、初始化失败 —— ` +
          `玩家看到的是「Error loading EmulatorJS runtime」。` +
          `补法见 scripts/copy-ejs-cores.mjs 头注释里的 npm pack 那一段。`,
      )
    }
    /*
      reports/<core>.json 少了不会让游戏打不开，但**每次进游戏都会重新下核心**：
      引擎拿不到这份 build 报告就不敢用 IndexedDB 缓存。
      1MB 一次、每局一次，在慢网上就是十几秒白等，所以也当硬性要求。
    */
    assert.ok(
      existsSync(join(coresDir, 'reports', `${core}.json`)),
      `cores/reports/${core}.json 不存在 —— 核心还是能跑，但引擎会禁用它的 IndexedDB 缓存，每次进游戏重下一遍`,
    )
  })
}

check(`melonDS DS 构建报告与代码锁定的 ${MELONDSDS_VERSION} 一致`, () => {
  const report = JSON.parse(readFileSync(join(coresDir, 'reports', 'melondsds.json'), 'utf8'))
  assert.equal(report.core, 'melondsds')
  assert.equal(report.upstreamVersion, MELONDSDS_VERSION)
  assert.match(report.upstreamCommit, /^[0-9a-f]{40}$/)
  const binary = readFileSync(join(coresDir, 'melondsds-wasm.data'))
  assert.equal(createHash('sha256').update(binary).digest('hex'), report.sha256, '核心二进制与构建报告不是同一批')
})

check('FBNeo 低内存实验版报告与普通 / legacy 产物一致', () => {
  const report = JSON.parse(readFileSync(join(coresDir, 'reports', 'fbneo-lowmem.json'), 'utf8'))
  const binary = readFileSync(join(coresDir, 'fbneo-lowmem-wasm.data'))
  assert.equal(report.core, 'fbneo-lowmem')
  assert.match(report.upstreamCommit, /^[0-9a-f]{40}$/)
  assert.equal(createHash('sha256').update(binary).digest('hex'), report.sha256, '实验核心二进制与构建报告不是同一批')
  assert.equal(report.memory.initialHeapBytes, 72 * 1024 * 1024)
  assert.equal(report.memory.minimumBytes, 72 * 1024 * 1024)
  assert.equal(report.memory.legacyMinimumBytes, 72 * 1024 * 1024)
  assert.equal(report.memory.baselineMinimumBytes, 128 * 1024 * 1024)
  assert.equal(report.memory.maximumBytes, 2 * 1024 * 1024 * 1024)
  assert.equal(report.memory.allowMemoryGrowth, true)
})

check('wofcn 专用 FBNeo 普通 / legacy 产物和构建报告一致', () => {
  const report = JSON.parse(readFileSync(join(coresDir, 'reports', 'fbneo-wofcn.json'), 'utf8'))
  assert.equal(report.core, 'fbneo-wofcn')
  assert.match(report.upstreamCommit, /^[0-9a-f]{40}$/)
  assert.match(report.patchSha256, /^[0-9a-f]{64}$/)
  const wofcnPatch = readFileSync(join(root, 'scripts', 'patch-fbneo-wofcn-source.mjs'))
  assert.equal(createHash('sha256').update(wofcnPatch).digest('hex'), report.patchSha256, '核心构建报告没有包含当前 wofcn 源码补丁')
  assert.match(wofcnPatch.toString('utf8'), /rawCode >= 0xe000 && rawCode <= 0xefff[\s\S]*\(a & 0x1f\) == 16[\s\S]*rawCode & 0x07ff/, '只把人物对白框的 E000-EFFF 字码导向专用字库')
  const patchSource = wofcnPatch.toString('utf8')
  const rawCodeCapture = patchSource.indexOf('rawCode = t;')
  const genericMaskPatch = patchSource.indexOf('const mapBlock =')
  assert.ok(rawCodeCapture >= 0 && genericMaskPatch > rawCodeCapture &&
    patchSource.includes('if (Scroll1TileMask) t &= Scroll1TileMask;'),
  '先保留掩码前的原始汉字字码，再应用通用图块掩码')
  assert.doesNotMatch(wofcnPatch.toString('utf8'), /Code >= 0xd000 && Code <= 0xdfff/, 'D 段含普通场景图块，不映射到中文字库')
  assert.doesNotMatch(wofcnPatch.toString('utf8'), /const dialogueGate =/, '不在绘制坐标上扩展未经验证的 D 段映射')
  assert.ok(wofcnPatch.toString('utf8').includes('source = source.replace(/\\n#ifdef __EMSCRIPTEN__'), '复用构建目录时清除临时逐 tile 诊断输出')
  assert.doesNotMatch(wofcnPatch.toString('utf8'), /Code >= 0xe000[\s\S]{0,80}return 0x4000/, '不把对白地址错误折到 0x4000')
  assert.match(wofcnPatch.toString('utf8'), /if \(IsWofcnRomData\(\)\) nCpsGfxLen \+= nCpsExtraGfxLen/, '独立字库 bank 只在专用 RomData 下增长')
  assert.match(wofcnPatch.toString('utf8'), /CpsLoadTiles\(CpsGfx \+ 0x400000, i\)/, 'wofcn 扩展字库通过 CPS1 tile loader 解码')
  assert.doesNotMatch(wofcnPatch.toString('utf8'), /memcpy\(CpsGfx \+ 0x040000,|memcpy\(CpsGfx \+ 0x380000,/, 'wofcn 不覆盖其他场景会复用的普通图形 tile')
  for (const file of ['fbneo-wofcn-wasm.data', 'fbneo-wofcn-legacy-wasm.data']) {
    assert.ok(existsSync(join(coresDir, file)), `${file} 缺失`)
  }
  const normal = readFileSync(join(coresDir, 'fbneo-wofcn-wasm.data'))
  assert.equal(createHash('sha256').update(normal).digest('hex'), report.sha256, '普通核心与构建报告不是同一批')
  const sourceReport = readFileSync(join(coresDir, 'reports', 'fbneo-wofcn.json'))
  const metadata = readFileSync(join(coresDir, 'metadata', 'fbneo-wofcn.json'))
  assert.ok(sourceReport.equals(metadata), 'metadata 必须和 reports 逐字节相同')
})

check('旧 melonDS 只作为崩溃兜底，产物与报告必须完整', () => {
  for (const relative of ['melonds-wasm.data', 'melonds-legacy-wasm.data', 'reports/melonds.json']) {
    assert.equal(existsSync(join(coresDir, relative)), true, `${relative} 缺失，WASM 崩溃时无法兜底`)
  }
})

console.log('\n三、下拉的键必须是真的平台 id')

const platformIds = new Set(platforms.map((p) => p.id))
for (const key of Object.keys(CORE_OPTIONS)) {
  check(`CORE_OPTIONS.${key} 是已知平台`, () => {
    assert.ok(platformIds.has(key), `"${key}" 不是 platforms.ts 里的平台 id —— 这一栏在后台永远不会出现`)
  })
}

console.log('\n四、发出去但没人用的核心（只提示，不算失败）')

const used = new Set([...wanted.map((w) => resolve(w.id)), 'melonds'])
const orphans = [...shipped].filter((c) => !used.has(c))
console.log(orphans.length ? `  ℹ️ ${orphans.join(', ')} —— 没有任何平台默认或下拉项指向它们` : '  ✅ 没有多余的核心')

/* ---------------- 致命判定不能误杀 ---------------- */

console.log('\n五、FATAL 判定（打通核心 stderr 之后的必要收紧）')
/*
  背景：引擎把 Emscripten 的 printErr 写成 `t=>{this.debug&&console.log(t)}`，而 this.debug
  来自从没设过的 EJS_DEBUG_XX —— 核心的 stderr 一个字都出不来，于是 adapters 里那套
  按关键词分流的 FATAL 判定整块是死代码（所以它当时写成一串宽泛单词也没出事）。

  09-11 在 patch-emulatorjs.mjs 里把 printErr 改成无条件 console.warn 打通之后，核心原文
  第一次真的流进来。而 **MAME 2003/2003-Plus 在「能跑但有缺件」时照样会打 NOT FOUND /
  INCORRECT CHECKSUM / WARNING: the game might not run correctly** —— 按老那张宽泛的表，
  这些会把本来能启动的游戏直接毙掉。

  所以两头都钉：补丁必须在位；判定必须收紧到认不出 MAME 的常规警告。
*/
{
  const engine = readFileSync(join(root, 'public', 'emulatorjs', 'emulator.min.js'), 'utf8')
  check('⭐ printErr 的补丁在位（没有它，三种完全不同的病都只报一句 Failed to start game）', () => {
    assert.ok(engine.includes('printErr:t=>{console.warn(t)}'), '跑一次 npm run ejspatch')
  })
  check('⭐ libretro ERROR 不再被 debug 开关吞掉（melonDS 拒绝 ROM 时必须能看到根因）', () => {
    assert.ok(
      engine.includes('print:t=>{this.debug&&console.log(t),/^\\[libretro ERROR\\]/i.test(t)&&console.warn(t),!this.debug&&t.includes("[State]:")&&console.log(t)}'),
      '跑一次 npm run ejspatch',
    )
  })

  const adapter = readFileSync(join(root, 'src', 'emulator', 'adapters', 'emulatorjs.ts'), 'utf8')
  const from = adapter.indexOf('const FATAL_PHRASES')
  assert.ok(from > 0, '找不到 FATAL_PHRASES')
  const body = adapter.slice(from, adapter.indexOf('\n]', from))
  const phrases = [...body.matchAll(/^\s*'([^']+)',/gm)].map((m) => m[1])
  const hits = (line) => phrases.some((p) => line.toLowerCase().includes(p))

  check(`致命短语表解析出来了（${phrases.length} 条）`, () => assert.ok(phrases.length >= 3))

  for (const line of [
    'NOT FOUND (NO GOOD DUMP KNOWN)',
    'WARNING: the game might not run correctly.',
    'INCORRECT CHECKSUM:',
    'romset kof97 not supported by this version',
    'Loading bios neogeo.zip',
    'warning: missing optional samples',
  ]) {
    check(`⭐ 不误杀：${line.slice(0, 44)}`, () => assert.ok(!hits(line), '这句在「游戏能跑」时也会出现'))
  }

  for (const line of [
    'Romset is unknown',
    'FATAL ERROR: required files are missing',
    'Error loading EmulatorJS runtime',
    'Loaded an empty file as content, please load a valid Nintendo DS ROM.',
    'Failed to create melonDS DS system subdirectory at "/system"',
  ]) {
    check(`认得出致命：${line.slice(0, 44)}`, () => assert.ok(hits(line)))
  }

  for (const line of ['Failed to load state from slot 1', 'Failed to open host microphone']) {
    check(`NDS 非致命不误杀：${line}`, () => assert.ok(!hits(line)))
  }
}

console.log(failed ? `\n${failed} 项失败` : `\n全部通过 ✅（${shipped.size} 个核心齐全）`)
process.exit(failed ? 1 : 0)
