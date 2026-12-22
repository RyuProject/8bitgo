#!/usr/bin/env node
/** 自建核心（Beetle PS1 / melonDS DS）的即时存档胶水回归。见 patch-ejs-state-glue.mjs。 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('..', import.meta.url)))
const cores = join(root, 'public/emulatorjs/cores')

// Beetle PS1 两个包被 check-emulatorjs 按 Range 实玩验收过的 sha256 锁定，只带 v2（修内存泄漏）；
// melonDS DS 额外带 v3（失败说明过滤乱码、降为 warn）。PS1 开局已不再调用 getState，乱码不会在开局出现。
const GLUE = { mednafen_psx: 'v2', melondsds: 'v3', 'mame-current': 'v3' }

/*
  核心包是 7z，要系统 7z 才能解开看胶水。Cloudflare Workers Builds 的构建镜像没有 7z，
  以前这里直接 spawnSync ENOENT 让整个 npm run build 失败。没有 7z 时跳过并明说（生产机 / 本机都装了，
  真正的部署仍会跑这道检查）；设 REQUIRE_7Z=1 可强制要求。
*/
function find7z() {
  for (const bin of ['7z', '7zz', '7za']) {
    try {
      execFileSync(bin, ['i'], { stdio: 'ignore' })
      return bin
    } catch (error) {
      if (error?.code !== 'ENOENT') return bin
    }
  }
  return null
}
const sevenZip = find7z()
if (!sevenZip) {
  if (process.env.REQUIRE_7Z === '1') throw new Error('找不到 7z / 7zz / 7za，无法检查核心即时存档胶水')
  console.warn('⚠️ 跳过核心即时存档胶水检查：这台机器没有 7z / 7zz / 7za（装上后会自动执行）')
  process.exit(0)
}
for (const [name, core] of [['mednafen_psx-wasm.data', 'mednafen_psx'], ['mednafen_psx-legacy-wasm.data', 'mednafen_psx'], ['melondsds-wasm.data', 'melondsds'], ['mame-current-wasm.data', 'mame-current'], ['mame-current-legacy-wasm.data', 'mame-current']]) {
  const archive = join(cores, name)
  assert.ok(existsSync(archive), `缺少自建核心：${name}`)
  const temp = mkdtempSync(join(tmpdir(), '8bitgo-psx-state-test-'))
  try {
    // 只检查给胶水打补丁的 JS；7z 包里的 wasm 有数百 MB，写进临时目录既不增加覆盖，也会挤占构建机磁盘。
    execFileSync(sevenZip, ['x', '-bd', '-y', `-o${temp}`, `-i!${core}_libretro.js`, archive], { stdio: 'ignore' })
    const glue = readFileSync(join(temp, `${core}_libretro.js`), 'utf8')
    // mame-current 的胶水是未压缩排版（`function EmulatorJSGetState() {`）
    const start = glue.search(/function EmulatorJSGetState\(\) ?\{/)
    const end = glue.indexOf('function EmulatorJSGetMemoryData', start)
    assert.ok(start >= 0 && end > start, `${name} 缺少 EmulatorJSGetState`)
    const state = glue.slice(start, end)
    assert.match(
      state,
      /const data=new Uint8Array\(HEAPU8\.subarray\(dataStart,dataStart\+size\)\);_free\(dataStart\);return data/,
      `${name} 必须先复制即时存档，再释放实际分配的状态缓冲`,
    )
    assert.doesNotMatch(state, /_free\(info\)|_free\(data\)/, `${name} 不能释放说明字符串或 Uint8Array 视图`)
    // save_state_info() 的说明在栈上，失败分支读到的是被覆盖的字节：不能把乱码当错误原因抛给玩家
    if (GLUE[core] === 'v3') assert.match(state, /const reason=\/\^\[\\x20-\\x7e\]\{1,120\}\$\/\.test\(state\[0\]\|\|""\)\?state\[0\]:"State is not available yet";console\.warn\(/, `${name} 失败分支必须过滤乱码说明并降为 warn`)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

for (const [core, version] of Object.entries(GLUE)) {
  const report = JSON.parse(readFileSync(join(cores, `metadata/${core}.json`), 'utf8'))
  assert.match(report.patch ?? '', new RegExp(`save-state-glue-${version}`), `${core} 核心报告必须标记安全存档胶水代次`)
  assert.equal(report.saveStateGlue, version, `${core} 核心报告必须声明安全存档胶水版本`)
}
const ndsReport = JSON.parse(readFileSync(join(cores, 'reports/melondsds.json'), 'utf8'))
const { createHash } = await import('node:crypto')
assert.equal(ndsReport.sha256, createHash('sha256').update(readFileSync(join(cores, 'melondsds-wasm.data'))).digest('hex'),
  'melonDS DS 报告的 sha256 必须对应实际发布的包（换代常量都按它推导）')

const adapterSource = readFileSync(join(root, 'src/emulator/adapters/emulatorjs.ts'), 'utf8')
assert.match(
  adapterSource,
  /const skipEagerStateProbe = \(options\.platform === 'psx' && core === PSX_CHD_CORE\) \|\| core === 'melondsds' \|\|\s*isMameCurrentCore\(core\) \|\| \(options\.platform === 'arcade' && typeof gameManager\?\.supportsStates === 'function'\)/,
  'PS1、NDS 和提供能力查询的街机核心都应跳过主动快照探测',
)
assert.match(
  adapterSource,
  /if \(!skipEagerStateProbe\) probeSaveState\(\)\s*else probeSaveState\(true, true\)/,
  '跳过主动快照时只查询能力，查询失败可重试',
)
assert.match(adapterSource, /if \(supportOnly && !queryFailed\) return/, '能力查询成功后不得调用 getState()')

console.log('✓ PS1 / NDS 自建核心即时存档胶水回归通过')
