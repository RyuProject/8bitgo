/** Flash 工具栏云存档通过真实 HTTP 路由验收，数据库使用隔离的事务替身。 */
import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { load, stubs } from './helpers/target.mjs'

let rows = new Map()
let transaction = Promise.resolve()
beforeEach(() => {
  rows = new Map()
  transaction = Promise.resolve()
})
const key = (p) => JSON.stringify(p.slice(0, 4))
function run(sql, p = [], data = rows) {
  const s = sql.replace(/\s+/g, ' ').trim()
  if (s.startsWith('SELECT id FROM users')) return [{ id: p[0] }]
  if (s.includes('COUNT(*)') && s.includes('FROM saves')) {
    const owned = [...data.values()].filter((row) => row.user === p[0] && row.size > 0)
    return [{ n: owned.length, bytes: owned.reduce((sum, row) => sum + row.size, 0) }]
  }
  if (s.startsWith('SELECT') && s.includes('FROM saves')) {
    const row = data.get(key(p))
    return row ? [{ ...row, parent_revision: row.parent, updated_at: new Date(0), created_at: new Date(0) }] : []
  }
  if (s.startsWith('INSERT INTO saves')) {
    if (s.includes('size = 0')) {
      const [user, runtime, slug, slot, bytes, revision, parent] = p
      data.set(key(p), { user, runtime, slug, slot, size: 0, data: Buffer.from(bytes), revision, parent })
      return { affectedRows: 1 }
    }
    const [user, runtime, slug, slot, size, bytes, revision, parent] = p
    data.set(key(p), { user, runtime, slug, slot, size, data: Buffer.from(bytes), revision, parent })
    return { affectedRows: 1 }
  }
  if (s.startsWith('DELETE FROM saves')) return { affectedRows: data.delete(key(p)) ? 1 : 0 }
  throw new Error(`未处理的测试查询 ${s}`)
}
globalThis.__flashCloudDb = {
  query: (sql, p) => run(sql, p),
  queryOne: (sql, p) => run(sql, p)[0],
  withTransaction(fn) {
    // 测试中串行提交，模拟同一账号行锁；失败时丢弃事务副本。
    const result = transaction.then(async () => {
      const draft = new Map(rows)
      const value = await fn((sql, p) => run(sql, p, draft))
      rows = draft
      return value
    })
    transaction = result.catch(() => {})
    return result
  },
}
stubs({
  'db.js': `export const query=(...a)=>globalThis.__flashCloudDb.query(...a);export const queryOne=(...a)=>globalThis.__flashCloudDb.queryOne(...a);export const withTransaction=(...a)=>globalThis.__flashCloudDb.withTransaction(...a);`,
  'auth.js': `export const requireUser=(req,res,next)=>{const id=req.headers.authorization;if(!['user-a','user-b'].includes(id))return res.status(401).end();req.user={id};next()};`,
})
const { savesRouter } = await load('src/routes/saves.js')
const app = express()
app.use('/api/saves', savesRouter)
app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }))
const server = app.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
after(() => new Promise((resolve) => server.close(resolve)))
const base = `http://127.0.0.1:${server.address().port}/api/saves`
const url = (runtime, slug = 'test-game', slot = 0) => `${base}/${runtime}/${slug}?slot=${slot}`
const put = (runtime, revision, parent, body, user = 'user-a', slot = 0) => fetch(url(runtime, 'test-game', slot), {
  method: 'PUT', headers: { authorization: user, 'content-type': 'application/octet-stream',
    'x-save-revision': revision, 'x-save-parent-revision': parent }, body: Buffer.from(body),
})
const get = (runtime, user = 'user-a', slot = 0) => fetch(url(runtime, 'test-game', slot), { headers: { authorization: user } })
const del = (runtime, revision, user = 'user-a', slot = 0) => fetch(url(runtime, 'test-game', slot), {
  method: 'DELETE', headers: { authorization: user, 'x-save-delete-revision': revision },
})

for (const runtime of ['ruffle', 'awayfl']) {
  test(`${runtime} 云档并发保存只接受一个基于相同版本的写入`, async () => {
    assert.equal((await put(runtime, 'first', 'none', 'initial')).status, 200)
    const results = await Promise.all([
      put(runtime, 'second-a', 'first', 'progress-a'), put(runtime, 'second-b', 'first', 'progress-b'),
    ])
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
    const stored = await get(runtime)
    const revision = stored.headers.get('x-save-revision')
    const content = await stored.text()
    assert.ok((revision === 'second-a' && content === 'progress-a') || (revision === 'second-b' && content === 'progress-b'))
    assert.equal((await put(runtime, revision, 'first', content)).status, 200, '相同内容的重试可成功')
    assert.equal((await put(runtime, revision, 'first', 'changed')).status, 409, '重复版本不能换内容')
    assert.equal((await del(runtime, 'first')).status, 409, '旧页面不能删除新档')
    assert.equal((await del(runtime, 'none')).status, 409, '预期为空时不能删掉后来建立的档')
    assert.equal((await (await get(runtime)).text()), content)
    assert.equal((await del(runtime, revision)).status, 200)
    assert.equal((await get(runtime)).status, 404)
    assert.equal((await del(runtime, revision)).status, 200, '重复删除保持幂等')
  })
  test(`${runtime} 删档后迟到的首次保存不会复活旧进度`, async () => {
    const removed = await del(runtime, 'none', 'user-a', 2)
    const tombstone = removed.headers.get('x-save-revision')
    assert.equal(removed.status, 200)
    assert.ok(tombstone?.startsWith('deleted:'))
    assert.equal((await put(runtime, 'late-first', 'none', 'old', 'user-a', 2)).status, 409)
    const missing = await get(runtime, 'user-a', 2)
    assert.equal(missing.status, 404)
    assert.equal(missing.headers.get('x-save-revision'), tombstone)
    const meta = await fetch(`${base}/${runtime}/test-game/meta?slot=2`, { headers: { authorization: 'user-a' } })
    assert.equal(meta.status, 200)
    assert.equal(meta.headers.get('x-save-revision'), tombstone)
    assert.deepEqual(await meta.json(), { size: 0, revision: tombstone, deleted: true })
    assert.equal((await put(runtime, 'fresh', tombstone, 'new', 'user-a', 2)).status, 200)
    assert.equal(await (await get(runtime, 'user-a', 2)).text(), 'new')
  })
  test(`${runtime} 账号和槽位各自独立`, async () => {
    assert.equal((await put(runtime, 'a0', 'none', 'a0')).status, 200)
    assert.equal((await put(runtime, 'a1', 'none', 'a1', 'user-a', 1)).status, 200)
    assert.equal((await put(runtime, 'b0', 'none', 'b0', 'user-b')).status, 200)
    assert.equal(await (await get(runtime, 'user-a', 1)).text(), 'a1')
    assert.equal(await (await get(runtime, 'user-b')).text(), 'b0')
    assert.equal((await del(runtime, 'a0')).status, 200)
    assert.equal(await (await get(runtime, 'user-b')).text(), 'b0')
  })
}
