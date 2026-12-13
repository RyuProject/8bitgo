/**
 * 优选线路的真实用户回报（server/src/route-report.js）：
 *   cd server && npm run test:route-report
 *
 * 锁住：只收白名单域名与大陆访客、一人一票、窗口与 since 过滤、内部汇总只给本机直连（经 nginx 进来的一律 404）。
 * 不联网、不用数据库。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import { createRouteReportRouter, createRouteReportStore, parseRouteReport, trustedLocalRequest } from '../src/route-report.js'
import { resetBuckets } from '../src/rateLimit.js'

let failed = 0
const check = async (name, fn) => {
  try {
    await fn()
    console.log('  ✓ ' + name)
  } catch (e) {
    failed++
    console.log('  ✗ ' + name)
    console.error(e)
  }
}

await check('解析：只留白名单域名、截断计数、坏包返回 null', () => {
  const r = parseRouteReport('{"r":[{"h":"ROM.8bitgo.com","ok":3,"fail":999},{"h":"evil.example","ok":1},{"h":"download.8bitgo.com","ok":0,"fail":0},{"h":"CN-ASSETS.8bitgo.com","ok":1,"fail":0,"b":100000,"ms":100,"n":1}]}')
  assert.deepEqual([...r], [
    ['rom.8bitgo.com', { ok: 3, fail: 50 }],
    ['cn-assets.8bitgo.com', { ok: 1, fail: 0, bytes: 100000, elapsedMs: 100, samples: 1 }],
  ])
  assert.equal(parseRouteReport('not json'), null)
  assert.equal(parseRouteReport({ r: [{ h: 'evil.example', ok: 1 }] }), null)
  assert.equal(parseRouteReport('x'.repeat(5000)), null)
})

await check('速率遥测：只接受有界聚合字节 / 耗时，不收不完整或超范围样本', () => {
  const r = parseRouteReport(JSON.stringify({ r: [
    { h: 'rom.8bitgo.com', ok: 2, fail: 0, b: 1_000_000, ms: 1000, n: 3 },
    { h: 'ROM.8bitgo.com', ok: 1, fail: 0, b: 1_000_000, ms: 1000, n: 2 },
    { h: 'download.8bitgo.com', ok: 1, fail: 0, b: 999, ms: 1, n: 1 },
  ] }))
  assert.deepEqual([...r], [
    ['rom.8bitgo.com', { ok: 3, fail: 0, bytes: 2_000_000, elapsedMs: 2000, samples: 5 }],
    ['download.8bitgo.com', { ok: 1, fail: 0 }],
  ])
})

await check('汇总：一人一票，只失败的访客单独计数', () => {
  const store = createRouteReportStore()
  const t = 1_000_000
  store.record('rom.8bitgo.com', 'a', { ok: 0, fail: 5 }, t)
  store.record('rom.8bitgo.com', 'a', { ok: 0, fail: 5 }, t + 1)
  store.record('rom.8bitgo.com', 'b', { ok: 1, fail: 3 }, t)
  store.record('rom.8bitgo.com', 'c', { ok: 2, fail: 0 }, t)
  const { byIsp: _byIsp, ...s } = store.summary(0, t + 10).hosts['rom.8bitgo.com']
  assert.deepEqual(s, { visitors: 3, okVisitors: 2, failOnlyVisitors: 1, okEvents: 3, failEvents: 13, rateVisitors: 0, medianBytesPerMs: null })
})

await check('大陆速率：每访客先合并，再对独立访客取中位数', () => {
  const store = createRouteReportStore()
  const t = 1_000_000
  store.record('rom.8bitgo.com', 'a', { ok: 1, fail: 0, bytes: 1_000_000, elapsedMs: 1000, samples: 1 }, t)
  store.record('rom.8bitgo.com', 'a', { ok: 1, fail: 0, bytes: 1_000_000, elapsedMs: 1000, samples: 1 }, t + 1)
  store.record('rom.8bitgo.com', 'b', { ok: 1, fail: 0, bytes: 3_000_000, elapsedMs: 1000, samples: 1 }, t)
  store.record('rom.8bitgo.com', 'c', { ok: 1, fail: 0, bytes: 2_000_000, elapsedMs: 1000, samples: 1 }, t)
  const s = store.summary(0, t + 10).hosts['rom.8bitgo.com']
  assert.equal(s.rateVisitors, 3)
  assert.equal(s.medianBytesPerMs, 2000)
})

await check('30 分钟汇总窗口保留每位访客 30 轮分钟级报告', () => {
  const store = createRouteReportStore({ windowMs: 60_000 })
  for (let i = 0; i < 30; i++) store.record('rom.8bitgo.com', 'a', { ok: 1, fail: 0 }, i * 1000)
  assert.equal(store.summary(0, 30_000).hosts['rom.8bitgo.com'].okEvents, 30)
})

await check('汇总：since 之前与窗口外的回报不算', () => {
  const store = createRouteReportStore({ windowMs: 1000 })
  store.record('rom.8bitgo.com', 'old', { ok: 0, fail: 1 }, 0)
  store.record('rom.8bitgo.com', 'mid', { ok: 0, fail: 1 }, 1500)
  store.record('rom.8bitgo.com', 'new', { ok: 1, fail: 0 }, 1900)
  assert.equal(store.summary(0, 2000).hosts['rom.8bitgo.com'].visitors, 2, '窗口外的被清掉')
  assert.equal(store.summary(1800, 2000).hosts['rom.8bitgo.com'].visitors, 1, 'since 之后才算')
})

await check('访客上限：满了丢最久没动静的', () => {
  const store = createRouteReportStore({ maxVisitors: 2 })
  store.record('rom.8bitgo.com', 'a', { ok: 1, fail: 0 }, 1)
  store.record('rom.8bitgo.com', 'b', { ok: 1, fail: 0 }, 2)
  store.record('rom.8bitgo.com', 'a', { ok: 1, fail: 0 }, 3)
  store.record('rom.8bitgo.com', 'c', { ok: 1, fail: 0 }, 4)
  assert.equal(store.summary(0, 5).hosts['rom.8bitgo.com'].visitors, 2)
  assert.equal(store.summary(0, 5).hosts['rom.8bitgo.com'].okEvents, 3, 'b 被丢掉，a 的两条 + c')
})

await check('本机判定：带任何反代头都不算', () => {
  const req = (address, headers = {}) => ({ socket: { remoteAddress: address }, headers })
  assert.equal(trustedLocalRequest(req('127.0.0.1')), true)
  assert.equal(trustedLocalRequest(req('::ffff:127.0.0.1')), true)
  assert.equal(trustedLocalRequest(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4' })), false, '经 nginx 进来的')
  assert.equal(trustedLocalRequest(req('10.0.0.5')), false)
})

await check('HTTP：大陆访客计入、海外丢弃、内部接口只给本机', async () => {
  resetBuckets()
  const store = createRouteReportStore()
  const app = express()
  app.set('trust proxy', 'loopback')
  app.use(express.json())
  app.use('/api', createRouteReportRouter({ store, hosts: ['rom.8bitgo.com'], countryOf: (req) => req.headers['x-test-country'], ispOf: (req) => req.headers['x-test-isp'] || null }))
  const server = http.createServer(app)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const post = (country, ip, body, isp = '') => fetch(`${base}/api/route-health`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-test-country': country, 'x-forwarded-for': ip, ...(isp ? { 'x-test-isp': isp } : {}) },
      body,
    })
    const body = JSON.stringify({ r: [{ h: 'rom.8bitgo.com', ok: 0, fail: 2 }] })
    assert.equal((await post('CN', '1.1.1.1', body, 'cm')).status, 204)
    assert.equal((await post('CN', '1.1.1.2', JSON.stringify({ r: [{ h: 'rom.8bitgo.com', ok: 1 }] }))).status, 204)
    assert.equal((await post('US', '1.1.1.3', body)).status, 204)
    assert.equal((await post('CN', '1.1.1.4', 'garbage')).status, 400)

    const viaProxy = await fetch(`${base}/api/internal/route-health`, { headers: { 'x-forwarded-for': '9.9.9.9' } })
    assert.equal(viaProxy.status, 404, '经反代来的读不到')
    const direct = await (await fetch(`${base}/api/internal/route-health`)).json()
    const { byIsp, ...total } = direct.hosts['rom.8bitgo.com']
    assert.equal(byIsp.cm.failOnlyVisitors, 1, '运营商标签随上报记下')
    assert.equal(byIsp.ct.visitors, 0)
    assert.deepEqual(total, { visitors: 2, okVisitors: 1, failOnlyVisitors: 1, okEvents: 1, failEvents: 2, rateVisitors: 0, medianBytesPerMs: null })
  } finally {
    server.close()
  }
})

await check('按运营商拆分：移动全失败不影响电信；认不出运营商只进总数；后台测速算连上', () => {
  const store = createRouteReportStore()
  const t = 2_000_000
  for (const v of ['m1', 'm2', 'm3']) store.record('rom.8bitgo.com', v, { ok: 0, fail: 3 }, t, 'cm')
  for (const v of ['t1', 't2']) store.record('rom.8bitgo.com', v, { ok: 2, fail: 0 }, t, 'ct')
  store.record('rom.8bitgo.com', 'u1', { ok: 0, fail: 0, bytes: 65536, elapsedMs: 200, samples: 1 }, t, 'cu')
  store.record('rom.8bitgo.com', 'x1', { ok: 1, fail: 0 }, t, null)
  store.record('rom.8bitgo.com', 'bogus', { ok: 1, fail: 0 }, t, 'evil')
  const h = store.summary(0, t + 10).hosts['rom.8bitgo.com']
  assert.equal(h.visitors, 8)
  assert.deepEqual([h.byIsp.cm.visitors, h.byIsp.cm.failOnlyVisitors], [3, 3])
  assert.deepEqual([h.byIsp.ct.visitors, h.byIsp.ct.okVisitors, h.byIsp.ct.failOnlyVisitors], [2, 2, 0])
  assert.deepEqual([h.byIsp.cu.visitors, h.byIsp.cu.okVisitors, h.byIsp.cu.rateVisitors], [1, 1, 1], '只测速的访客算连上并计入速率')
  assert.equal(Object.keys(h.byIsp).join(), 'ct,cu,cm', '未知标签不新增分组')
})

await check('ASN → 运营商：骨干号与组织名兜底，认不出返回 null', async () => {
  const { ispFromAsnRecord } = await import('../src/route-isp.js')
  assert.equal(ispFromAsnRecord({ autonomous_system_number: 4134 }), 'ct')
  assert.equal(ispFromAsnRecord({ autonomous_system_number: 4837 }), 'cu')
  assert.equal(ispFromAsnRecord({ autonomous_system_number: 56040 }), 'cm')
  assert.equal(ispFromAsnRecord({ autonomous_system_number: 999999, autonomous_system_organization: 'CMNET-SHANXI-AP China Mobile' }), 'cm')
  assert.equal(ispFromAsnRecord({ autonomous_system_number: 999998, autonomous_system_organization: 'CHINA169-XX China Unicom' }), 'cu')
  assert.equal(ispFromAsnRecord({ autonomous_system_number: 999997, autonomous_system_organization: 'CHINANET-XX province network' }), 'ct')
  assert.equal(ispFromAsnRecord({ autonomous_system_number: 15169, autonomous_system_organization: 'GOOGLE' }), null)
  assert.equal(ispFromAsnRecord(null), null)
})

if (failed) {
  console.error(`\n❌ ${failed} 项失败`)
  process.exit(1)
}
console.log('\n✅ route-report：全部通过')
