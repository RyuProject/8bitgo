#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const root = new URL('../public/emulatorjs/compression/', import.meta.url)
const transferCall = /postMessage\(\{t:2,file:Pointer_stringify\(e\),size:r,data:n\},\[n\.buffer\]\)/

for (const [file, clearRef] of [['extract7z.js', false], ['extractzip.js', true]]) {
  const source = readFileSync(new URL(file, root), 'utf8')
  const match = source.match(transferCall)
  assert.ok(match, `${file} must transfer the extracted ArrayBuffer instead of structured-cloning hundreds of MB`)
  if (clearRef) assert.ok(source.includes(`${match[0]},n=null`), 'ZIP worker drops its last local reference after transfer')

  let received
  const context = {
    Uint8Array,
    e: 'mame-current_libretro.wasm',
    r: 4,
    n: new Uint8Array([0, 17, 128, 255]),
    Pointer_stringify: (value) => value,
    postMessage: (message, transferList) => { received = structuredClone(message, { transfer: transferList }) },
  }
  vm.runInNewContext(match[0], context, { filename: file })
  assert.equal(context.n.byteLength, 0, `${file} must detach the sender buffer, proving ownership transferred`)
  assert.equal(received.file, 'mame-current_libretro.wasm')
  assert.deepEqual(Array.from(received.data), [0, 17, 128, 255], `${file} preserves the extracted bytes`)
}

console.log('✔ 7z / ZIP 解压 Worker 使用 ArrayBuffer 零拷贝转移，原缓冲区 detach 且字节不变')
