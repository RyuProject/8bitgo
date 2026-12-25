import test from 'node:test'
import assert from 'node:assert/strict'
import { assetIndex, assetKey, cleanupCandidates, gameAssetRefs, payloadAssetRefs, queueSupersededCover, supersededCoverAssets } from '../src/game-asset-refs.js'
import { processGameAssetJob } from '../src/game-asset-cleanup.js'

test('封面解绑或换图只排入旧 R2 图片，未变更与外链不排队', async () => {
  assert.deepEqual(supersededCoverAssets('https://image.8bitgo.com/covers/a.avif?v=2', null),
    { keys: ['covers/a.avif', 'covers/a-96.avif'], prefixes: [] })
  assert.deepEqual(supersededCoverAssets('covers/a.webp', 'covers/b.webp'), { keys: ['covers/a.webp'], prefixes: [] })
  assert.deepEqual(supersededCoverAssets('covers/opaque-id', ''), { keys: ['covers/opaque-id'], prefixes: [] })
  assert.equal(supersededCoverAssets('covers/a.webp', 'https://image.8bitgo.com/covers/a.webp?v=2'), null)
  assert.equal(supersededCoverAssets('https://example.com/a.jpg', null), null)
  assert.equal(supersededCoverAssets('/static/a.jpg', null), null)
  const calls = []
  await queueSupersededCover(async (...args) => calls.push(args), 'covers/a.jpg', null)
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0][1][0]), { keys: ['covers/a.jpg'], prefixes: [] })
})

test('提取语言、备用、封面、附加文件和 Flash 依赖', () => {
  const refs = gameAssetRefs({ cover: 'https://image.8bitgo.com/covers/a.avif?v=2', video: 'videos/a.mp4',
    dos_system: 'roms/dos/system.zip', dos_sockdrive: 'sockdrives/a-v1', dos_extras: '?roms/dos/patch.zip|PATCH.DAT',
    arcade_mame_disks: '[{"key":"roms/arcade/disk.chd"}]' }, [
    { object_key: 'roms/flash/a/sub/main.swf', backup_key: 'roms/flash/backup.swf', bundle_entry: 'sub/main.swf',
      bundle_assets: '["sub/main.swf","sub/data.xml","../other"]', dos_sockdrive: 'sockdrives/a-en' },
  ])
  for (const key of ['covers/a.avif', 'covers/a-96.avif', 'videos/a.mp4', 'roms/dos/system.zip', 'roms/dos/patch.zip',
    'roms/arcade/disk.chd', 'roms/flash/a/sub/main.swf', 'roms/flash/a/sub/data.xml', 'roms/flash/backup.swf.8bg']) {
    assert.ok(refs.keys.includes(key), key)
  }
  assert.deepEqual(refs.prefixes, ['sockdrives/a-v1/', 'sockdrives/a-en/'])
  assert.ok(!refs.keys.some(k => k.includes('..')))
  assert.equal(assetKey('https://elsewhere.example/a.zip'), null)
  assert.equal(assetKey('/static/a.zip'), null)
  assert.equal(assetKey('https://download.8bitgo.com/roms/a%20b.zip?x=1'), 'roms/a b.zip')
})

test('共享目录、派生包和系统文件保留', () => {
  const live = assetIndex(payloadAssetRefs({ roms: { en: 'roms/nes/shared.zip.8bg' },
    dosSockdrives: { en: 'sockdrives/shared' }, cover: 'covers/shared.avif' }))
  const plan = cleanupCandidates({ keys: ['roms/nes/shared.zip', 'covers/shared-96.avif', 'roms/_route-probe/x', 'roms/nes/free.zip'],
    prefixes: ['sockdrives/shared/', 'sockdrives/free/', 'roms/nes/', 'sockdrives/'] }, live)
  assert.deepEqual(plan, { keys: ['roms/nes/free.zip'], prefixes: ['sockdrives/free/'] })
})

test('清理失败保留任务，重试使用固定清单并重新检查引用', async () => {
  let saved
  const statements = []
  const db = async (sql, params) => {
    statements.push(sql)
    if (sql.startsWith('UPDATE game_asset_cleanup SET assets')) saved = JSON.parse(params[0])
    return { affectedRows: 1 }
  }
  const empty = () => assetIndex({ keys: [], prefixes: [] })
  const job = { id: 1, assets: { keys: ['roms/a.zip'], prefixes: ['sockdrives/a/'] } }
  await assert.rejects(processGameAssetJob(job, 'lease', { query: db, liveReferences: async () => empty(),
    expandPrefixes: async () => ['sockdrives/a/part1', 'sockdrives/a/part2'],
    worker: async () => { throw new Error('离线') } }), /离线/)
  assert.ok(saved.groups.length)
  assert.ok(!statements.some(s => s.startsWith('DELETE')))
  const deleted = []
  await processGameAssetJob({ id: 1, assets: saved }, 'lease', { query: db,
    liveReferences: async () => assetIndex({ keys: ['roms/a.zip'], prefixes: ['sockdrives/a/'] }),
    expandPrefixes: async () => { throw new Error('不应重新扫描目录') },
    worker: async (_, options) => { deleted.push(...JSON.parse(options.body).keys); return { ok: true, deleted } },
  })
  assert.deepEqual(deleted, [])
  assert.ok(statements.some(s => s.startsWith('DELETE')))
})

test('批量删除前再次检查新引用，部分成功不会丢失任务', async () => {
  let reads = 0
  const sent = []
  const statements = []
  await assert.rejects(processGameAssetJob({ id: 1, assets: { keys: ['roms/a.zip', 'roms/b.zip'], prefixes: [], groups: [] } }, 'lease', {
    query: async sql => { statements.push(sql); return { affectedRows: 1 } },
    liveReferences: async () => assetIndex({ keys: ++reads > 1 ? ['roms/a.zip'] : [], prefixes: [] }),
    worker: async (_, options) => { sent.push(...JSON.parse(options.body).keys); return { ok: false, deleted: [] } },
  }), /未全部确认/)
  assert.deepEqual(sent, ['roms/b.zip'])
  assert.ok(!statements.some(s => s.startsWith('DELETE')))
})

test('引用读取失败或清理任务失去处理权时不删除文件', async () => {
  const job = { id: 1, assets: { keys: ['roms/a.zip'], prefixes: [], groups: [] } }
  let sent = false
  const deps = { query: async () => ({ affectedRows: 0 }),
    liveReferences: async () => assetIndex({ keys: [], prefixes: [] }), worker: async () => { sent = true } }
  await assert.rejects(processGameAssetJob(job, 'lease', deps), /失去处理权/)
  await assert.rejects(processGameAssetJob(job, 'lease', { ...deps, liveReferences: async () => { throw new Error('数据库不可用') } }), /数据库不可用/)
  assert.equal(sent, false)
})
