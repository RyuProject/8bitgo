import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeGbaJs2StateFile, encodeGbaJs2StateFile } from '../src/emulator/gbajs2State.ts'

const snapshot = {
  cpu: { registers: [1, -2, 3], exact: -0, notANumber: Number.NaN },
  mmu: { ram: new Blob([new Uint8Array([0, 3, 255])], { type: 'application/octet-stream' }) },
  irq: { pending: false },
  io: { registers: new Uint16Array([0x1234, 0xabcd]) },
  sio: { fifo: [] },
  audio: { samples: [0, -0.5, 1] },
  video: { frame: { image: new Blob([new Uint8Array([9, 8, 7])], { type: 'application/octet-stream' }) } },
}
const battery = new Uint8Array([5, 4, 3, 2, 1])
const file = await encodeGbaJs2StateFile(snapshot, battery, 'pokemon-sapphire~rom-en', 'core-build-1')
const loaded = await decodeGbaJs2StateFile(await file.arrayBuffer(), 'pokemon-sapphire~rom-en', 'core-build-1')

assert.deepEqual(loaded.snapshot.cpu.registers, snapshot.cpu.registers, '数组保留数组类型与顺序')
assert.ok(Object.is(loaded.snapshot.cpu.exact, -0), '负零不被 JSON 编码改写')
assert.ok(Number.isNaN(loaded.snapshot.cpu.notANumber), 'NaN 不被 JSON 编码改写')
assert.ok(loaded.snapshot.io.registers instanceof Uint16Array, 'TypedArray 类型保留')
assert.deepEqual([...loaded.snapshot.io.registers], [...snapshot.io.registers], 'TypedArray 内容保留')
assert.deepEqual([...new Uint8Array(await loaded.snapshot.mmu.ram.arrayBuffer())], [0, 3, 255], '核心 SRAM/RAM Blob 内容保留')
assert.deepEqual([...new Uint8Array(await loaded.snapshot.video.frame.image.arrayBuffer())], [9, 8, 7], '嵌套视频 Blob 内容保留')
assert.deepEqual([...loaded.battery], [...battery], '卡带电池存档随状态快照保留')
await assert.rejects(async () => decodeGbaJs2StateFile(await file.arrayBuffer(), 'another-game', 'core-build-1'), /当前 GBA 游戏/)
await assert.rejects(async () => decodeGbaJs2StateFile(await file.arrayBuffer(), 'pokemon-sapphire~rom-en', 'core-build-2'), /当前 GBA 游戏/)
await assert.rejects(() => decodeGbaJs2StateFile(new TextEncoder().encode('{broken').buffer, 'game', 'build'), /无法读取/)
const invalid = JSON.parse(await file.text())
invalid.snapshot.kind = 'unexpected'
await assert.rejects(
  () => decodeGbaJs2StateFile(new TextEncoder().encode(JSON.stringify(invalid)).buffer, 'pokemon-sapphire~rom-en', 'core-build-1'),
  /数据类型不合法/,
)

const adapter = readFileSync(new URL('../src/emulator/adapters/gbajs2.ts', import.meta.url), 'utf8')
assert.match(adapter, /caps\.add\('saveState'\)/, '播放器只在核心启动后开放即时存档')
assert.match(adapter, /saveState: async \(\) =>[\s\S]*?core\.freeze\(\)/, '适配器将上游 freeze 接到存档入口')
assert.match(adapter, /loadState: async \(data\) =>[\s\S]*?core\.defrost\(imported\.snapshot\)/, '适配器将上游 defrost 接到读档入口')

console.log('✔ gbajs2-fix 状态存档：数组、Blob、TypedArray、SRAM、游戏/核心代次隔离与读写接线均通过')
