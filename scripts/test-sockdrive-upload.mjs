import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { brotliCompressSync, gzipSync } from 'node:zlib'

const uploader = new URL('./upload-sockdrive-r2.mjs', import.meta.url)
const uploaderSource = readFileSync(uploader, 'utf8')
const root = mkdtempSync(join(tmpdir(), '8bitgo-sockdrive-upload-'))

assert.match(uploaderSource, /size,\s*partSize:\s*PART_BYTES,\s*name,/,
  'Sockdrive multipart 必须把分片计划写进 Worker 会话，才能在接收每片时校验长度')
assert.match(uploaderSource,
  /session\.partSizeEnforced === true \? `&marker=\$\{encodeURIComponent\(session\.marker\)\}` : ''/,
  'Worker 声明启用计划校验后，每个 Sockdrive 分片都必须携带会话 marker')

const makeFixture = (name, encoding) => {
  const dir = join(root, name)
  const metadata = Buffer.from(JSON.stringify({
    size: 2,
    ahead_read: 1024,
    range_count: 2,
    sector_size: 512,
    dropped_ranges: [1],
    small_ranges: [],
    preload_ranges: [0],
  }))
  const range = Buffer.alloc(1024, 0x5a)
  const encode = encoding === 'br'
    ? brotliCompressSync
    : encoding === 'gzip'
      ? gzipSync
      : (value) => value
  // 测试产物只活在系统临时目录；和真实发布脚本一样，压缩模式连元数据也要压缩。
  writeFileSync(join(dir, 'sockdrive.metaj'), encode(metadata))
  writeFileSync(join(dir, '0.raw'), encode(range))
  writeFileSync(join(dir, 'preload_ranges.metaj'), encode(Buffer.from('[0]')))
  return dir
}

const makePartialFinalFixture = () => {
  const dir = join(root, 'partial-final')
  mkdirSync(dir)
  const metadata = Buffer.from(JSON.stringify({
    size: 3,
    ahead_read: 2048,
    range_count: 2,
    sector_size: 512,
    dropped_ranges: [],
    small_ranges: [],
    preload_ranges: [0, 1],
  }))
  writeFileSync(join(dir, 'sockdrive.metaj'), metadata)
  writeFileSync(join(dir, '0.raw'), Buffer.alloc(2048, 0x5a))
  writeFileSync(join(dir, '1.raw'), Buffer.alloc(1024, 0xa5))
  writeFileSync(join(dir, 'preload_ranges.metaj'), '[0,1]')
  return dir
}

const run = (dir, encoding, prefix = `sockdrives/test-${encoding}-v1`) => execFileSync(
  process.execPath,
  [uploader.pathname, '--src', dir, '--prefix', prefix, '--encoding', encoding, '--dry-run'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
)

try {
  for (const encoding of ['identity', 'br', 'gzip']) {
    const dir = join(root, encoding)
    mkdirSync(dir)
    const actual = makeFixture(encoding, encoding)
    assert.match(run(actual, encoding), /Sockdrive 结构完整：2 个范围，发布 3 个文件/)
  }

  assert.throws(
    () => run(join(root, 'br'), 'identity', 'sockdrives/wrong-encoding-v1'),
    /sockdrive\.metaj 不是有效 JSON/,
  )
  assert.throws(
    () => run(join(root, 'identity'), 'identity', 'sockdrives/no-version'),
    /必须带版本号或内容哈希/,
  )
  assert.throws(
    () => run(join(root, 'identity'), 'identity', 'sockdrives/v1/no-version'),
    /必须带版本号或内容哈希/,
  )
  assert.match(
    run(makePartialFinalFixture(), 'identity', 'sockdrives/partial-final-v1'),
    /Sockdrive 结构完整：2 个范围/,
  )

  const oversizedBlock = join(root, 'oversized-block')
  mkdirSync(oversizedBlock)
  writeFileSync(join(oversizedBlock, 'sockdrive.metaj'), JSON.stringify({
    size: 32 * 1024,
    ahead_read: 32 * 1024 * 1024,
    range_count: 1,
    sector_size: 512,
    dropped_ranges: [],
    small_ranges: [],
    preload_ranges: [],
  }))
  assert.throws(
    () => run(oversizedBlock, 'identity', 'sockdrives/oversized-block-v1'),
    /单个分块超过 16 MiB/,
    '发布前挡住会迫使玩家一次读取 32 MiB 的清单',
  )

  const invalidProfile = join(root, 'invalid-profile')
  mkdirSync(invalidProfile)
  makeFixture('invalid-profile', 'identity')
  writeFileSync(join(invalidProfile, 'preload_ranges.metaj'), '[0,0]')
  assert.throws(
    () => run(invalidProfile, 'identity', 'sockdrives/invalid-profile-v1'),
    /preload_ranges\.metaj 无效.*重复分块/,
  )

  console.log('Sockdrive 发布器测试通过：热点预热 / identity / Brotli / gzip / 编码错配 / 版本目录 / 尾块长度')
} finally {
  rmSync(root, { recursive: true, force: true })
}
