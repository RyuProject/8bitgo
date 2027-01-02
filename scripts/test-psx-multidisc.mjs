import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildPsxM3u, isPsxM3uUrl, parsePsxM3u, PSX_M3U_MAX_DISCS } from '../src/emulator/psxM3u.ts'
import { canStreamPsxM3u, preparePsxRangePlaylist, PSX_RANGE_BYTES } from '../src/emulator/psxRangeDisc.ts'
import { psxCoreForTransfer, PSX_CHD_COMPAT_CORE } from '../src/emulator/psxChd.ts'

const entries = [
  { filename: 'Disc 1 - Final Fantasy VII.chd', label: 'Disc 1' },
  { filename: 'Disc 2 - Final Fantasy VII.chd', label: 'Disc 2' },
]
const m3u = buildPsxM3u(entries)
assert.equal(m3u, `${entries[0].filename}\n${entries[1].filename}\n`, '核心清单只写原始相对文件路径，不写非标准 pipe 标签')
assert.deepEqual(parsePsxM3u(m3u).map(item => item.filename), entries.map(item => item.filename))
assert.equal(isPsxM3uUrl('https://assets.example/set/discs.m3u?romv=0123456789abcdef0123456789abcdef'), true)
assert.equal(canStreamPsxM3u('psx', 'https://assets.example/set/discs.m3u?romv=0123456789abcdef0123456789abcdef'), true)
assert.equal(canStreamPsxM3u('psp', 'https://assets.example/set/discs.m3u?romv=0123456789abcdef0123456789abcdef'), false)
assert.equal(psxCoreForTransfer('psx', 'mednafen_psx', 'https://assets.example/set/discs.m3u?romv=x'), PSX_CHD_COMPAT_CORE)
assert.throws(() => parsePsxM3u('../secret.chd\ndisc-2.chd'), /同目录 CHD/)
assert.throws(() => parsePsxM3u('disc-1.chd\ndisc-1.CHD'), /重复引用/)
assert.throws(() => buildPsxM3u(Array.from({ length: PSX_M3U_MAX_DISCS + 1 }, (_, i) => ({ filename: `disc-${i}.chd`, label: '' }))), /2–8/)

const encoder = new TextEncoder()
const manifestUrl = 'https://assets.example/roms/psx/game.set-123/discs.m3u?romv=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const manifestTag = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const discTags = [
  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  'cccccccccccccccccccccccccccccccc',
]
const manifestBody = encoder.encode(m3u)
const discBytes = [0x31, 0x42].map((fill, index) => {
  const bytes = new Uint8Array(PSX_RANGE_BYTES * 2).fill(fill)
  bytes.set(encoder.encode('MComprHD'), 0)
  bytes.set([0, 0, 0, 124, 0, 0, 0, 5], 8)
  bytes.set(encoder.encode(index ? 'cdfl' : 'cdzl'), 16)
  return bytes
})
const calls = []
const fetcher = async (input, init = {}) => {
  const url = new URL(String(input))
  const method = init.method || 'GET'
  if (url.pathname.endsWith('.m3u')) {
    assert.equal(method, 'GET')
    return new Response(manifestBody, { status: 200, headers: { ETag: `"${manifestTag}"`, 'Content-Length': String(manifestBody.length), 'Content-Type': 'audio/x-mpegurl' } })
  }
  const discIndex = url.pathname.includes('Disc%202') || url.pathname.includes('Disc 2') ? 1 : 0
  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers: { ETag: `"${discTags[discIndex]}"`, 'Content-Length': String(discBytes[discIndex].length) } })
  }
  const range = new Headers(init.headers).get('Range')
  const match = /^bytes=(\d+)-(\d+)$/.exec(range || '')
  assert.ok(match, 'CHD 只应使用 HTTP Range 请求')
  const start = Number(match[1])
  const end = Number(match[2])
  calls.push({ discIndex, start, end })
  const bytes = discBytes[discIndex].slice(start, end + 1)
  return new Response(bytes, {
    status: 206,
    headers: {
      ETag: `"${discTags[discIndex]}"`,
      'Content-Length': String(bytes.length),
      'Content-Range': `bytes ${start}-${end}/${discBytes[discIndex].length}`,
    },
  })
}

const media = await preparePsxRangePlaylist(manifestUrl, new AbortController().signal, fetcher)
assert.equal(media.multiDisc, true)
assert.equal(media.name, 'discs.m3u')
assert.equal(media.heads.length, 2)
assert.equal(media.size, 8 * 1024 * 1024)
assert.ok(media.startupBytes < media.size, '开局只读清单和每张盘的必要首块，不把整套盘报成已下载')
assert.ok(calls.some(call => call.discIndex === 0 && call.start === PSX_RANGE_BYTES), '第一张盘预热尾块')
assert.ok(!calls.some(call => call.discIndex === 1 && call.start > 0), '非当前盘只探首块，切盘后按需读取')
assert.ok(calls.some(call => call.discIndex === 1 && call.start === 0 && call.end === 4095), '后续盘开局只读取 CHD 头')

const nodes = new Map()
const fs = {
  writeFile(path, bytes) {
    const node = { usedBytes: bytes.length, stream_ops: { read: () => 0 } }
    nodes.set(path, { bytes: new Uint8Array(bytes), node })
  },
  lookupPath(path) {
    const item = nodes.get(path)
    if (!item) throw new Error(`missing ${path}`)
    return { node: item.node }
  },
}
media.install(fs, class {})
assert.equal(new TextDecoder().decode(nodes.get('/discs.m3u').bytes), m3u)
assert.equal(nodes.get(`/${entries[0].filename}`).node.usedBytes, 4 * 1024 * 1024)
assert.equal(nodes.get(`/${entries[1].filename}`).node.usedBytes, 4 * 1024 * 1024)
for (const [index, entry] of entries.entries()) {
  const out = new Uint8Array(120)
  const count = nodes.get(`/${entry.filename}`).node.stream_ops.read({}, out, 0, out.length, 0)
  assert.equal(count, out.length)
  assert.equal(out[100], index ? 0x42 : 0x31, '两张盘各自读回自己的 Range 缓存')
}
media.dispose()

let currentDisc = 0
const tracked = await preparePsxRangePlaylist(manifestUrl, new AbortController().signal, fetcher, undefined, () => currentDisc)
const trackedNodes = new Map()
tracked.install({
  writeFile(path, bytes) { trackedNodes.set(path, { usedBytes: bytes.length, stream_ops: {} }) },
  lookupPath(path) { return { node: trackedNodes.get(path) } },
}, class {})
// 核心扫描未选中的盘时，不应误触发切盘和取消当前盘预热。
trackedNodes.get(`/${entries[1].filename}`).stream_ops.read({}, new Uint8Array(8), 0, 8, 0)
currentDisc = 1
trackedNodes.get(`/${entries[1].filename}`).stream_ops.read({}, new Uint8Array(8), 0, 8, 0)
tracked.selectDisc(0)
tracked.selectDisc(-1)
tracked.selectDisc(99)
tracked.dispose()

const runtimeSource = readFileSync(fileURLToPath(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url)), 'utf8')
const adminSource = readFileSync(fileURLToPath(new URL('../src/admin/GameForm.tsx', import.meta.url)), 'utf8')
const ejsRuntime = readFileSync(fileURLToPath(new URL('../public/emulatorjs/emulator.min.js', import.meta.url)), 'utf8')
const pcsxWasm = execFileSync('7z', ['x', '-so', fileURLToPath(new URL('../public/emulatorjs/cores/pcsx_rearmed-wasm.data', import.meta.url)), 'pcsx_rearmed_libretro.wasm'], { maxBuffer: 64 * 1024 * 1024 })
assert.match(runtimeSource, /preparePsxRangePlaylist\(/, '播放器接入 M3U Range 预备')
// 低内存 PCSX（src/emulator/psxLowmem.ts）就是同一份 PCSX，多盘照样由它读
assert.match(runtimeSource, /preparedPsxRange\?\.multiDisc[\s\S]{0,80}\? \(core === PSX_LOWMEM_CORE \? PSX_LOWMEM_CORE : PSX_CHD_COMPAT_CORE\)/, '多盘组固定选 codec 完整的 PCSX 核心')
assert.match(runtimeSource, /streaming:\s*true/, 'Range 进度标记为流式而非整盘已下载')
assert.match(adminSource, /选择双盘 \/ 多盘组/, '后台提供多盘上传入口')
assert.ok(ejsRuntime.includes('getDiskCount()>1') && ejsRuntime.includes('"m3u"===this.fileName.split'), 'EmulatorJS 包含 M3U 盘片切换菜单')
assert.ok(pcsxWasm.includes(Buffer.from('.m3u')) && pcsxWasm.includes(Buffer.from('SET_DISK_CONTROL_EXT_INTERFACE')), '发布的 PCSX wasm 支持 M3U 与 libretro 扩展盘片控制接口')

console.log('✅ PS1 多盘清单校验、逐盘强版本 Range、内存预算和后台入口回归通过')

// 开局建换盘菜单 / 恢复上次选的盘都会走 handleSpecialOptions("disk")。主程序刚启动就弹光驱，
// 《生化危机 2》会停住只剩黑屏（2027-01-02）。这里执行引擎产物里的真实方法，不只查字符串。
{
  const engine = readFileSync(new URL('../public/emulatorjs/emulator.min.js', import.meta.url), 'utf8')
  const start = engine.indexOf('handleSpecialOptions(t,e){')
  const end = engine.indexOf('menuOptionChanged(t,e){', start)
  assert.ok(start > 0 && end > start, '引擎产物里应有 handleSpecialOptions')
  const method = new Function(`return ({${engine.slice(start, end)}}).handleSpecialOptions`)()
  const switched = []
  let current = 0
  const emu = { started: false, gameManager: { getCurrentDisk: () => current, setCurrentDisk: (i) => { switched.push(i); current = Number(i) } } }
  method.call(emu, 'disk', '0')
  method.call(emu, 'disk', '1')
  assert.deepEqual(switched, [], '开局完成前不能弹光驱')
  emu.started = true
  method.call(emu, 'disk', '0')
  assert.deepEqual(switched, [], '目标就是当前盘时不能弹光驱')
  method.call(emu, 'disk', '1')
  method.call(emu, 'disk', '0')
  assert.deepEqual(switched, ['1', '0'], '玩家运行中换盘仍然生效')
}

// 从指定光盘启动：换盘后核心约 2 秒内仍报告开盖，过早重置会停在 PS1 主菜单，顺序和等待都不能少。
{
  const { bootPsxDisc, PSX_LID_CLOSE_MS, standaloneDiscNames } = await import('../src/emulator/psxDiscBoot.ts')
  assert.ok(PSX_LID_CLOSE_MS >= 3000, '必须等过核心的合盖时间（按整秒计，最长 3 秒）')
  const run = async (index, { current = 0, switchOk = true, dieWhileWaiting = false } = {}) => {
    const steps = []
    let alive = true
    const ok = await bootPsxDisc(index, {
      flushSaves: () => steps.push('flush'), pause: () => steps.push('pause'), play: () => steps.push('play'),
      currentDisc: () => current,
      selectDisc: (i) => { steps.push(`disc${i}`); return switchOk },
      restart: () => steps.push('restart'),
      isAlive: () => alive,
      wait: async (ms) => { steps.push(`wait${ms}`); if (dieWhileWaiting) alive = false },
    })
    return [ok, ...steps]
  }
  assert.deepEqual(await run(1), [true, 'flush', 'pause', 'disc1', `wait${PSX_LID_CLOSE_MS}`, 'restart', 'play'])
  assert.deepEqual(await run(0), [true, 'flush', 'pause', 'restart', 'play'], '从当前盘重启不用等合盖')
  assert.deepEqual(await run(1, { switchOk: false }), [false, 'flush', 'pause', 'disc1', 'play'], '换盘失败要继续原游戏，不能重置')
  assert.deepEqual(await run(1, { dieWhileWaiting: true }), [false, 'flush', 'pause', 'disc1', `wait${PSX_LID_CLOSE_MS}`], '等待期间离开游戏后不能再操作核心')
  assert.deepEqual(standaloneDiscNames('resident-evil-2', 2), ['discNameLeon', 'discNameClaire'])
  assert.equal(standaloneDiscNames('resident-evil-2', 3), undefined)
  assert.equal(standaloneDiscNames('final-fantasy-vii', 3), undefined)
  assert.equal(standaloneDiscNames('constructor', 2), undefined)
}
