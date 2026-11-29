import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { brotliQualityFor, generate, runtimeTargets } from './precompress-runtimes.mjs'

const tempRoot = mkdtempSync(join(tmpdir(), '8bitgo-precompress-test-'))
try {
  const appAsset = join(tempRoot, 'assets', 'PlayerChunk-AbCd1234.js')
  const criticalAsset = join(tempRoot, 'assets', 'index-AbCd1234.js')
  const criticalCss = join(tempRoot, 'assets', 'index-AbCd1234.css')
  const existingAppAsset = join(tempRoot, 'assets', 'OldChunk-AbCd1234.js')
  const runtimeAsset = join(tempRoot, 'ruffle', 'v1.0.0', 'core.wasm')
  const bytes = Buffer.from('function startGame(){return "ready"}\n'.repeat(4096))
  const existingBytes = Buffer.from('const alreadyCompressed = true;\n'.repeat(2048))
  mkdirSync(join(tempRoot, 'assets'), { recursive: true })
  mkdirSync(join(tempRoot, 'ruffle', 'v1.0.0'), { recursive: true })
  writeFileSync(appAsset, bytes)
  writeFileSync(criticalCss, bytes)
  const oldCriticalBrotli = brotliCompressSync(bytes, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 6,
      [constants.BROTLI_PARAM_LGWIN]: 24,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
    },
  })
  writeFileSync(criticalAsset, bytes)
  writeFileSync(`${criticalAsset}.br`, oldCriticalBrotli)
  writeFileSync(`${criticalAsset}.br.json`, `${JSON.stringify({
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    brBytes: oldCriticalBrotli.byteLength,
    quality: 6,
  })}\n`)
  const existingBrotli = brotliCompressSync(existingBytes, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_LGWIN]: 24,
      [constants.BROTLI_PARAM_SIZE_HINT]: existingBytes.byteLength,
    },
  })
  writeFileSync(existingAppAsset, existingBytes)
  writeFileSync(`${existingAppAsset}.br`, existingBrotli)
  writeFileSync(`${existingAppAsset}.br.json`, `${JSON.stringify({
    bytes: existingBytes.byteLength,
    sha256: createHash('sha256').update(existingBytes).digest('hex'),
    brBytes: existingBrotli.byteLength,
    quality: 11,
  })}\n`)
  // 多类资源使用相同字节，确保缓存键包含档位，且旧的首屏 q6 旁注会升级到 q11。
  writeFileSync(runtimeAsset, bytes)

  assert.equal(brotliQualityFor('assets/PlayerChunk-AbCd1234.js'), 6)
  assert.equal(brotliQualityFor('assets/index-AbCd1234.js'), 11)
  assert.equal(brotliQualityFor('assets/index-AbCd1234.css'), 11)
  assert.equal(brotliQualityFor('assets/react-vendor-AbCd1234.js'), 11)
  assert.equal(brotliQualityFor('assets/site-AbCd1234.css'), 6)
  assert.equal(brotliQualityFor('ruffle/v1.0.0/core.wasm'), 11)
  assert.deepEqual(runtimeTargets(tempRoot), [existingAppAsset, appAsset, criticalCss, criticalAsset, runtimeAsset])

  await generate(tempRoot)
  for (const [path, quality] of [[appAsset, 6], [criticalCss, 11], [criticalAsset, 11], [runtimeAsset, 11]]) {
    const encoded = readFileSync(`${path}.br`)
    const sidecar = JSON.parse(readFileSync(`${path}.br.json`, 'utf8'))
    assert.equal(sidecar.quality, quality)
    assert.equal(sidecar.bytes, bytes.byteLength)
    assert.equal(sidecar.brBytes, encoded.byteLength)
    assert.deepEqual(brotliDecompressSync(encoded), bytes)
    assert.deepEqual(encoded, brotliCompressSync(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: quality,
        [constants.BROTLI_PARAM_LGWIN]: 24,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
      },
    }))
  }
  assert.equal(JSON.parse(readFileSync(`${existingAppAsset}.br.json`, 'utf8')).quality, 11)
  assert.deepEqual(brotliDecompressSync(readFileSync(`${existingAppAsset}.br`)), existingBytes)

  console.log('✔ 首屏入口 JS / CSS 使用 Brotli 11，其余应用分块保持 q6，复用高档压缩件且升级旧旁注')
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}
