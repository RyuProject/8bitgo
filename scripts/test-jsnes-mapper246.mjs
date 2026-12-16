/**
 * C&E G0151-1（iNES mapper 246）纯 JS 核心回归。
 *
 * 现场 #5247 在没有 WebGL 的 Linux Chrome 上被分配到 Canvas 2D 的 jsnes，
 * 但 jsnes 原本没有这块板，导致游戏确定性失败。这里验证四组 PRG / CHR 银行、
 * A17 向量读取、2 KiB RAM、存档状态和至少一帧 CPU/PPU 执行。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { NES } from 'jsnes'

const { analyzeJsnesCompatibility, JSNES_MAPPERS } = await import(
  fileURLToPath(new URL('../src/emulator/nesMapper.ts', import.meta.url))
)
const { preferredNesRuntime } = await import(
  fileURLToPath(new URL('../src/emulator/nesRuntimePolicy.ts', import.meta.url))
)

function makeMapper246Rom() {
  // 512 KiB PRG = 64 x 8 KiB bank；64 KiB CHR = 32 x 2 KiB bank。
  const prgBytes = 32 * 0x4000
  const chrBytes = 8 * 0x2000
  const rom = new Uint8Array(16 + prgBytes + chrBytes)
  rom.set([0x4e, 0x45, 0x53, 0x1a, 32, 8, 0x62, 0xf0])

  for (let bank = 0; bank < 64; bank++) rom.fill(0x40 + bank, 16 + bank * 0x2000, 16 + (bank + 1) * 0x2000)
  const lastBank = 16 + 63 * 0x2000
  // 初始寄存器指向末组 bank：RESET 执行 JMP $E000，供真实 CPU 帧循环验证。
  rom.set([0x4c, 0x00, 0xe0], lastBank)
  rom.set([0x00, 0xe0], lastBank + 0x1ffc)

  const chrStart = 16 + prgBytes
  for (let bank = 0; bank < 32; bank++) rom.fill(0x80 + bank, chrStart + bank * 0x0800, chrStart + (bank + 1) * 0x0800)
  return rom
}

function toBinaryString(bytes) {
  let result = ''
  for (let start = 0; start < bytes.length; start += 0x8000) {
    result += String.fromCharCode(...bytes.subarray(start, start + 0x8000))
  }
  return result
}

assert.ok(JSNES_MAPPERS.has(246), '静态兼容表必须声明 G0151-1 已实现')
const rom = makeMapper246Rom()
const compatibility = analyzeJsnesCompatibility(rom)
assert.equal(compatibility.compatible, true, compatibility.message)
assert.equal(compatibility.mapper, 246)
assert.equal(preferredNesRuntime({ webglUnavailable: true, jsnesCompatible: true }), 'jsnes')

const nes = new NES({
  emulateSound: false,
  onFrame: () => {},
  onAudioSample: () => {},
  onBatteryRamWrite: (address, value) => batteryWrites.push([address, value]),
})
const batteryWrites = []
nes.loadROM(toBinaryString(rom))
assert.equal(nes.mmap.constructor.mapperName, 'G0151-1')

// 写 $6000-$6003 分别切换四组 8 KiB PRG；窗口数据必须对应各自 bank。
for (const [slot, bank] of [5, 12, 21, 4].entries()) {
  nes.mmap.write(0x6000 + slot, bank)
  assert.equal(nes.cpu.mem[0x8000 + slot * 0x2000], 0x40 + bank, `PRG slot ${slot} 应映射到 bank ${bank}`)
}

// $FFE4/$FFEC/$FFF4/$FFFC 等地址读取时临时将 bank3 的 A17 拉高。
assert.equal(nes.mmap.load(0xffe0), 0x44, '普通读取保留 bank3')
assert.equal(nes.mmap.load(0xe004), 0x44, '只有规定的末尾向量区会拉高 A17')
for (const address of [0xffe4, 0xffec, 0xfff4, 0xfffc]) {
  assert.equal(nes.mmap.load(address), 0x54, `$${address.toString(16).toUpperCase()} 向量读取只临时选择 bank3 | 0x10`)
}
assert.equal(nes.cpu.mem[0xe000], 0x44, '特殊读取不能污染整个 PRG 窗口')

// $6004-$6007 各选一个 2 KiB CHR bank。
for (const [slot, bank] of [3, 7, 11, 15].entries()) {
  nes.mmap.write(0x6004 + slot, bank)
  assert.equal(nes.ppu.vramMem[slot * 0x0800], 0x80 + bank, `CHR slot ${slot} 应映射到 bank ${bank}`)
}

// 只有 $6800-$6FFF 接到 2 KiB 电池 RAM；相邻空地址必须维持 open bus。
nes.cpu.dataBus = 0x37
nes.mmap.write(0x6801, 0x5a)
assert.equal(nes.mmap.load(0x6801), 0x5a)
assert.deepEqual(batteryWrites.at(-1), [0x6801, 0x5a])
assert.equal(nes.mmap.load(0x6008), 0x37)

// 保存/恢复状态必须保留银行寄存器，后续游戏写寄存器仍从恢复后的映射继续。
const state = JSON.parse(JSON.stringify(nes.toJSON()))
nes.mmap.write(0x6000, 9)
nes.fromJSON(state)
assert.equal(nes.mmap.prgBanks[0], 5)
assert.equal(nes.mmap.chrBanks[2], 11)
assert.equal(nes.cpu.mem[0x8000], 0x45)
nes.mmap.write(0x6000, 6)
assert.equal(nes.cpu.mem[0x8000], 0x46)

// 在纯 JS 核心里真实跑 CPU/PPU，而不是只验证构造器接受了 mapper。
nes.mmap.write(0x6003, 0xff)
nes.cpu.REG_PC = 0xe000
nes.frame()
assert.equal(nes.fpsFrameCount, 1)

// 真实生产 ROM 只由显式本地环境变量提供，不随仓库提交；便于发布前做实机内容验收。
if (process.env.NES_MAPPER246_ROM) {
  const realRom = new Uint8Array(readFileSync(process.env.NES_MAPPER246_ROM))
  const realCheck = analyzeJsnesCompatibility(realRom)
  assert.equal(realCheck.compatible, true, realCheck.message)
  assert.equal(realCheck.mapper, 246)
  let lastFrame
  const realNes = new NES({ emulateSound: false, onFrame: (frame) => { lastFrame = frame }, onAudioSample: () => {} })
  realNes.loadROM(toBinaryString(realRom))
  for (let frame = 0; frame < 120; frame++) realNes.frame()
  assert.equal(realNes.fpsFrameCount, 120)
  assert.equal(lastFrame?.length, 256 * 240, '真实 ROM 必须产出完整 NES 帧缓冲')
  assert.ok(new Set(lastFrame).size > 4, '真实 ROM 的画面不能是空白或单色帧')
  console.log(`生产 ROM ${realRom.length} bytes：已运行 120 帧，画面有 ${new Set(lastFrame).size} 种像素值`)
}

console.log('✅ jsnes mapper 246：PRG/CHR 切换、向量 A17、RAM、状态恢复与帧运行均通过')
