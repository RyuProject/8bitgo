/** 生成只含 SharedObject 写入的自制 AVM1 测试影片，便于离线复现自动刷盘。 */
import { writeFileSync } from 'node:fs'
const byte = (n) => Buffer.from([n])
const word = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b }
const action = (op, data) => data ? Buffer.concat([byte(op), word(data.length), data]) : byte(op)
const pushString = (s) => action(0x96, Buffer.concat([byte(0), Buffer.from(s), byte(0)]))
const pushInt = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n); return action(0x96, Buffer.concat([byte(7), b])) }
// var slot = SharedObject.getLocal("slot1"); slot.data.progress = 42;
const actions = Buffer.concat([
  pushString('slot'), pushString('slot1'), pushInt(1), pushString('SharedObject'), action(0x1c),
  pushString('getLocal'), action(0x52), action(0x1d),
  pushString('slot'), action(0x1c), pushString('data'), action(0x4e),
  pushString('progress'), pushInt(42), action(0x4f), action(0),
])
function rect(values, bits) {
  const stream = bits.toString(2).padStart(5, '0') + values.map((n) => n.toString(2).padStart(bits, '0')).join('')
  const padded = stream.padEnd(Math.ceil(stream.length / 8) * 8, '0')
  return Buffer.from(padded.match(/.{8}/g).map((s) => parseInt(s, 2)))
}
const tag = Buffer.concat([word((12 << 6) | 63), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(actions.length); return b })(), actions])
const body = Buffer.concat([rect([0, 11000, 0, 8000], 15), word(24 << 8), word(1), tag, word(1 << 6), word(0)])
const header = Buffer.alloc(8)
header.write('FWS'); header[3] = 8; header.writeUInt32LE(body.length + 8, 4)
writeFileSync(new URL('./awayfl-avm1.swf', import.meta.url), Buffer.concat([header, body]))
