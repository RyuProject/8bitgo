#!/usr/bin/env node
/**
 * 降低 mGBA / melonDS DS 核心的 WASM 初始内存预留，不改核心代码、存档 ABI 或最大内存。
 *
 * Chrome 108 的启动诊断出现了核心实例化 OOM。三份核心都声明启动即预留 128 MiB，实际静态数据与栈仅约 6 MiB，
 * 同时胶水明确支持 `memory.grow()` 并保留 2 GiB 上限。把初值改为 32 MiB 可减少实例化时的连续内存需求；
 * 游戏需要更多内存时仍按原逻辑增长。只改等长 LEB128 字段，因此归档成员路径、wasm 代码和存档格式不变。
 *
 * 运行：node scripts/reduce-startup-memory-cores.mjs
 * 回归：npm run test:ejs-cores
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertGrowableGlue, inspectWasm } from './build-pcsx-lowmem-core.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const cores = join(root, 'public', 'emulatorjs', 'cores')
const PAGE_BYTES = 65536
const INITIAL_BYTES = 32 * 1024 * 1024
const INITIAL_PAGES = INITIAL_BYTES / PAGE_BYTES
const EXPECTED_SOURCE_PAGES = 2048
const EXPECTED_MAX_PAGES = 32768
const HEAP_HEADROOM_BYTES = 16 * 1024 * 1024
const sevenZip = existsSync('/opt/homebrew/bin/7zz') || existsSync('/usr/local/bin/7zz') ? '7zz' : '7z'
const TARGETS = [
  { core: 'mgba', variants: ['', '-legacy'] },
  { core: 'melondsds', variants: [''] },
]

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function encodeUlebPadded(value, length) {
  const result = []
  for (let i = 0; i < length; i++) {
    let byte = value & 0x7f
    value = Math.floor(value / 128)
    if (i < length - 1) byte |= 0x80
    result.push(byte)
  }
  if (value !== 0) throw new Error('32 MiB 页数无法放入原 LEB128 字段')
  return Buffer.from(result)
}

function run(args, cwd) {
  execFileSync(sevenZip, args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] })
}

function lowerInitialMemory(wasm, glue, core) {
  const info = inspectWasm(wasm)
  assertGrowableGlue(glue)
  const staticTop = Math.max(info.dataEnd, info.stackPointer)
  if (info.memory.maxPages !== EXPECTED_MAX_PAGES) {
    throw new Error(`${core} 最大内存声明变化：${info.memory.maxPages} 页，不再是预期的 ${EXPECTED_MAX_PAGES} 页`)
  }
  if (staticTop + HEAP_HEADROOM_BYTES > INITIAL_BYTES) {
    throw new Error(`${core} 静态数据 / 栈上界 ${staticTop} 字节，32 MiB 起步空间不足`)
  }
  if (info.memory.minPages === INITIAL_PAGES) return { wasm, staticTop, alreadyPatched: true }
  if (info.memory.minPages !== EXPECTED_SOURCE_PAGES) {
    throw new Error(`${core} 初始内存声明变化：${info.memory.minPages} 页，拒绝猜测式改写`)
  }
  const result = Buffer.from(wasm)
  encodeUlebPadded(INITIAL_PAGES, info.memory.minLength).copy(result, info.memory.minOffset)
  const after = inspectWasm(result)
  if (after.memory.minPages !== INITIAL_PAGES || after.memory.maxPages !== EXPECTED_MAX_PAGES || !WebAssembly.validate(result)) {
    throw new Error(`${core} 改写后的 WASM 内存声明或验证失败`)
  }
  return { wasm: result, staticTop, alreadyPatched: false }
}

function derive(core, variant) {
  const file = `${core}${variant}-wasm.data`
  const archive = join(cores, file)
  if (!existsSync(archive)) throw new Error(`缺少核心包：${archive}`)
  const memberBase = core
  const jsMember = `${memberBase}_libretro.js`
  const wasmMember = `${memberBase}_libretro.wasm`
  const temp = mkdtempSync(join(tmpdir(), '8bitgo-startup-memory-'))
  try {
    run(['x', '-bd', '-y', `-o${temp}`, archive], temp)
    const wasmPath = join(temp, wasmMember)
    const jsPath = join(temp, jsMember)
    if (!existsSync(wasmPath) || !existsSync(jsPath)) throw new Error(`${file} 缺少预期的胶水或 WASM 成员`)
    const original = readFileSync(wasmPath)
    const { wasm, staticTop, alreadyPatched } = lowerInitialMemory(original, readFileSync(jsPath, 'utf8'), core)
    if (!alreadyPatched) {
      writeFileSync(wasmPath, wasm)
      const output = join(temp, 'out.7z')
      const members = [jsMember, wasmMember, 'build.json', 'core.json', 'license.txt']
      run(['a', '-bd', '-t7z', '-mx=9', output, ...members], temp)
      renameSync(output, archive)
    }
    return {
      file,
      archiveSha256: sha256(readFileSync(archive)),
      wasmSha256: sha256(wasm),
      sourceWasmSha256: alreadyPatched ? null : sha256(original),
      staticTopBytes: staticTop,
      alreadyPatched,
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

for (const target of TARGETS) {
  const variants = target.variants.map((variant) => derive(target.core, variant))
  const reportPath = join(cores, 'reports', `${target.core}.json`)
  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  report.memory = {
    initialBytes: INITIAL_BYTES,
    maximumBytes: EXPECTED_MAX_PAGES * PAGE_BYTES,
    sourceInitialBytes: EXPECTED_SOURCE_PAGES * PAGE_BYTES,
    allowMemoryGrowth: true,
  }
  report.sha256 = variants[0].archiveSha256
  report.memoryDerivation = {
    method: 'memory section initial pages only; wasm instructions, data, glue and save-state ABI unchanged',
    variants,
  }
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`✔ ${target.core}: ${variants.map((v) => `${v.file} staticTop=${v.staticTopBytes}`).join(', ')}`)
}

execFileSync(process.execPath, [join(root, 'scripts', 'sync-emulatorjs-core-metadata.mjs')], { stdio: 'inherit' })
execFileSync(process.execPath, [join(root, 'scripts', 'gen-ejs-core-versions.mjs')], { stdio: 'inherit' })
