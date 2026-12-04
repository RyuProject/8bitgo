// M3G（3D）J2ME 游戏不换到没有 M3G 的备用 JVM（src/emulator/j2meM3g.ts + adapters/j2me.ts）。
// 2026-11-27～30《模拟人生 3》系列：大陆 CheerpJ 慢时被 45 秒规则切到 j2me-web，必然 NoClassDefFoundError: javax.microedition.m3g.*。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deflateRawSync, crc32 as zcrc32 } from 'node:zlib'
import { jarUsesM3g } from '../src/emulator/j2meM3g.ts'

let failed = 0
const check = async (name, fn) => {
  try {
    await fn()
    console.log(`  ✅ ${name}`)
  } catch (error) {
    failed++
    console.error(`  ❌ ${name}\n     ${error.stack ?? error.message}`)
  }
}

/** 造一个最小的 ZIP；deflate = true 时用 method 8 */
function zip(files, deflate = true) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, text] of files) {
    const nameBytes = Buffer.from(name)
    const data = Buffer.from(text)
    const body = deflate ? deflateRawSync(data) : data
    const crc = zcrc32(data) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(deflate ? 8 : 0, 8)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    locals.push(local, nameBytes, body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
    central.writeUInt16LE(deflate ? 8 : 0, 10); central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)
    offset += 30 + nameBytes.length + body.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  const out = Buffer.concat([...locals, cd, end])
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength)
}

const cls2d = '\xca\xfe\xba\xbejavax/microedition/lcdui/Canvas\x00padding padding padding'
const cls3d = '\xca\xfe\xba\xbejavax/microedition/m3g/Graphics3D\x00padding'

await check('压缩的 class 里引用 M3G：认出来', async () => {
  assert.equal(await jarUsesM3g(zip([['META-INF/MANIFEST.MF', 'Manifest-Version: 1.0'], ['a.class', cls2d], ['b.class', cls3d]])), true)
})
await check('未压缩的 class 也认', async () => {
  assert.equal(await jarUsesM3g(zip([['b.class', cls3d]], false)), true)
})
await check('只有 2D：不算 M3G', async () => {
  assert.equal(await jarUsesM3g(zip([['a.class', cls2d], ['res/m3g.txt', 'javax/microedition/m3g/ only in a resource']])), false)
})
await check('不是 JAR / 没有 class：返回 null，由调用方按原逻辑处理', async () => {
  assert.equal(await jarUsesM3g(new TextEncoder().encode('not a zip').buffer), null)
  assert.equal(await jarUsesM3g(zip([['README', 'x']])), null)
})
await check('接线：M3G 游戏卡住时不换 j2me-web，改等 CheerpJ；查不出时照旧换', () => {
  const src = readFileSync(new URL('../src/emulator/adapters/j2me.ts', import.meta.url), 'utf8')
  assert.match(src, /const canFallback = !crossOrigin && Boolean\(jarName\) && jarM3g !== true/)
  assert.match(src, /if \(canFallback && jarM3g === undefined && foregroundMs < J2ME_READY_HARD_CAP_MS\) \{\s*\/\/[^\n]*\n\s*checkJarM3g\(\)\s*return/)
  assert.match(src, /jarM3g = result === true/, '读不出来不能当成用到 M3G')
  assert.match(src, /jarBytesForScan = data/, '本地上传的 JAR 不再下载一次')
})

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\nJ2ME M3G 识别测试通过 ✅')
