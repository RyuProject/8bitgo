/**
 * 存档写入的并发与丢档防护。跑：npm run test:save-sync
 *
 * 盯的是 2026-09-11 审出来的两条丢档路径。它们的共同点是**失败时玩家什么都看不到**：
 * 界面说「已保存」，进度在下一次进游戏时悄悄退回去。
 *
 *   1. 同一个存档位并发写没有串行化 —— 两个 PUT 到达顺序反过来，云端留下更旧的那份；
 *   2. idbMark 只认 key 不认版本 —— 会把**别人刚写进去的**数据标成「已同步」，
 *      然后那一份在下次读档时被云端的旧档盖掉。
 *
 * 这里跑的是**真的** idb.ts 和 saves.ts：IndexedDB 用一个内存替身垫着（下面那 40 行），
 * fetch 和 localStorage 也是替身。不是在测替身。
 */
/* ---------------- 浏览器侧的替身 ---------------- */

globalThis.__viteEnv = { VITE_API_URL: 'https://api.test' }

const tokenFor = (uid) => `header.${Buffer.from(JSON.stringify({ uid })).toString('base64url')}.signature`
const store = new Map([['8bitgo.token', tokenFor('user-a')]])
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}

/** 够 src/lib/idb.ts 用的最小 IndexedDB。只实现它真正调到的那几个方法 */
const DBS = new Map()
class Req {
  constructor() {
    this.onsuccess = null
    this.onerror = null
    this.onupgradeneeded = null
    this.onblocked = null
    this.result = undefined
    this.listeners = new Map()
  }
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }
  dispatch(type) {
    for (const listener of this.listeners.get(type) ?? []) listener()
    this[`on${type}`]?.()
  }
}
function objectStore(db, name, transaction, pendingWrites) {
  if (!db.stores.has(name)) db.stores.set(name, new Map())
  const m = db.stores.get(name)
  const request = (run) => {
    const req = new Req()
    transaction.pending++
    queueMicrotask(() => {
      try {
        if (transaction.completed) return
        req.result = run()
        req.dispatch('success')
      } catch {
        req.dispatch('error')
      } finally {
        transaction.pending--
        transaction.completeWhenIdle()
      }
    })
    return req
  }
  return {
    transaction,
    get: (k) => request(() => m.has(k) ? structuredClone(m.get(k)) : undefined),
    put: (v, k) => request(() => (pendingWrites.push(() => m.set(k, structuredClone(v))), k)),
    delete: (k) => request(() => (pendingWrites.push(() => m.delete(k)), undefined)),
    getAllKeys: () => request(() => [...m.keys()]),
  }
}
function makeTransaction(db) {
  const pendingWrites = []
  const transaction = {
    pending: 0,
    completeScheduled: false,
    completed: false,
    oncomplete: null,
    onerror: null,
    onabort: null,
    abort() {
      if (transaction.completed) return
      transaction.completed = true
      pendingWrites.length = 0
      queueMicrotask(() => transaction.onabort?.())
    },
    completeWhenIdle() {
      if (transaction.pending || transaction.completeScheduled || transaction.completed) return
      transaction.completeScheduled = true
      queueMicrotask(() => {
        transaction.completeScheduled = false
        if (transaction.pending || transaction.completed) return
        transaction.completed = true
        if (db.failNextCommit) {
          db.failNextCommit = false
          transaction.onabort?.()
          return
        }
        for (const commit of pendingWrites) commit()
        transaction.oncomplete?.()
      })
    },
    objectStore: (name) => objectStore(db, name, transaction, pendingWrites),
  }
  return transaction
}
globalThis.indexedDB = {
  open(name) {
    const req = new Req()
    const fresh = !DBS.has(name)
    if (fresh) DBS.set(name, { stores: new Map(), failNextCommit: false })
    const db = DBS.get(name)
    req.result = {
      objectStoreNames: { contains: (s) => db.stores.has(s) },
      createObjectStore: (s) => (db.stores.set(s, new Map()), {}),
      transaction: () => makeTransaction(db),
      close: () => {},
    }
    queueMicrotask(() => {
      if (fresh) req.onupgradeneeded?.()
      req.onsuccess?.()
    })
    return req
  },
}

const later = (ms) => new Promise((r) => setTimeout(r, ms))

const responseHeaders = (values = {}) => ({
  get: (name) => values[String(name).toLowerCase()] ?? null,
})

/** 可编排的假云端：plan 按 PUT 顺序消费，能让某一次慢、某一次失败 */
const cloud = {
  puts: [], plan: [], deletes: [], deletePlan: [], stored: null, revision: null,
  deletionSequence: 0,
  metaPlan: [], metaRequests: [], onMetaStart: null, onPutStart: null,
  listStatus: 200, listRows: [], getStatus: null,
}
globalThis.fetch = async (url, init = {}) => {
  if (String(url).endsWith('/api/saves')) {
    return cloud.listStatus === 200
      ? { ok: true, status: 200, headers: responseHeaders(), json: async () => cloud.listRows }
      : { ok: false, status: cloud.listStatus, headers: responseHeaders(), json: async () => ({}) }
  }
  if (init.method === 'PUT') {
    const body = new Uint8Array(init.body)
    const step = cloud.plan.shift() ?? { delay: 0, ok: true }
    cloud.onPutStart?.()
    if (step.wait) await step.wait
    else await later(step.delay)
    const revision = init.headers['x-save-revision']
    const parent = init.headers['x-save-parent-revision']
    cloud.puts.push({ body, revision, parent })
    if (!step.ok) return { ok: false, status: 500, headers: responseHeaders(), json: async () => ({ error: 'boom' }) }
    const current = cloud.revision ?? 'none'
    if (revision === current) {
      return {
        ok: true,
        status: 200,
        headers: responseHeaders({ 'x-save-revision': current }),
        json: async () => ({ revision: current }),
      }
    }
    if (step.conflict || parent !== current) {
      return {
        ok: false,
        status: 409,
        headers: responseHeaders(),
        json: async () => ({ code: 'save_conflict', error: 'conflict', currentRevision: current }),
      }
    }
    cloud.stored = body
    cloud.revision = revision
    return {
      ok: true,
      status: 200,
      headers: responseHeaders({ 'x-save-revision': revision }),
      json: async () => ({ revision }),
    }
  }
  if (init.method === 'DELETE') {
    const step = cloud.deletePlan.shift() ?? { ok: true, status: 200 }
    const expected = init.headers?.['x-save-delete-revision']
    cloud.deletes.push({ expected })
    if (!step.ok) {
      return {
        ok: false,
        status: step.status ?? 500,
        headers: responseHeaders(),
        json: async () => ({ error: step.error ?? 'delete failed' }),
      }
    }
    const current = cloud.revision ?? 'none'
    if (cloud.stored !== null && expected && expected !== current) {
      return { ok: false, status: 409, headers: responseHeaders(), json: async () => ({ error: '云端版本已变化' }) }
    }
    if (!cloud.revision?.startsWith('deleted:')) {
      cloud.stored = null
      cloud.revision = `deleted:test-${++cloud.deletionSequence}`
    }
    const revision = cloud.revision
    return { ok: true, status: step.status ?? 200, headers: responseHeaders({ 'x-save-revision': revision }), json: async () => ({ ok: true, revision }) }
  }
  if (String(url).includes('/meta?')) {
    const step = cloud.metaPlan.shift() ?? {}
    cloud.metaRequests.push({ authorization: init.headers?.Authorization })
    cloud.onMetaStart?.()
    if (step.wait) await step.wait
    else if (step.delay) await later(step.delay)
    if (cloud.stored === null) {
      const revision = cloud.revision
      return revision
        ? { ok: true, status: 200, headers: responseHeaders({ 'x-save-revision': revision }), json: async () => ({ size: 0, revision, deleted: true }) }
        : { ok: true, status: 204, headers: responseHeaders(), json: async () => ({}) }
    }
    return {
      ok: true,
      status: 200,
      headers: responseHeaders({ 'x-save-revision': cloud.revision }),
      json: async () => ({ size: cloud.stored.length, updatedAt: Date.now(), revision: cloud.revision }),
    }
  }
  if (cloud.getStatus !== null) {
    const status = cloud.getStatus
    return { ok: status >= 200 && status < 300, status, headers: responseHeaders(), json: async () => ({}) }
  }
  if (cloud.stored === null) {
    const revision = cloud.revision ?? 'none'
    return { ok: false, status: 404, headers: responseHeaders(), json: async () => ({ revision }) }
  }
  const buf = cloud.stored
  return {
    ok: true,
    status: 200,
    headers: responseHeaders({
      'content-type': 'application/octet-stream',
      'x-save-revision': cloud.revision,
      'x-save-updated-at': String(Date.now()),
    }),
    body: new Blob([buf]).stream(),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  }
}

/* ---------------- 真模块 ---------------- */

const { idbGet, idbPut, idbMark } = await import('../src/lib/idb.ts')
const { deleteCloudSave, deleteSave, installSaveAutoSync, listCloudSaves, MAX_CLOUD_SAVE_BYTES, fetchCloudSaveStrict, prepareCloudSaveAutoSync, pushSave, pullSave, retryPendingSaves, saveInfo } = await import('../src/services/saves.ts')
const { TOKEN_CHANGED_EVENT } = await import('../src/services/api.ts')
const { RequestTimeoutError, withRequestTimeout } = await import('../src/services/requestTimeout.ts')
const { decodeSaveArchive } = await import('../src/emulator/saveEnvelope.ts')
const { setSaveTarget } = await import('../src/services/saveTarget.ts')

let n = 0
let failed = 0
const ok = (c, m) => {
  if (c) {
    n++
    console.log('✅ ' + m)
  } else {
    failed++
    console.log('❌ ' + m)
  }
}
const reset = () => {
  // idb.ts 会缓存已打开的连接；只清 DBS 外层 Map 不会清到那条连接仍引用的对象仓库。
  for (const db of DBS.values()) {
    for (const objectStore of db.stores.values()) objectStore.clear()
    db.failNextCommit = false
  }
  cloud.puts = []
  cloud.plan = []
  cloud.deletes = []
  cloud.deletePlan = []
  cloud.deletionSequence = 0
  cloud.getStatus = null
  cloud.stored = null
  cloud.revision = null
  cloud.listStatus = 200
  cloud.listRows = []
  cloud.metaPlan = []
  cloud.metaRequests = []
  cloud.onMetaStart = null
  cloud.onPutStart = null
}
const bytes = (tag, len = 8) => {
  const b = new Uint8Array(len)
  b.fill(tag)
  return b
}
const uploadedTags = async () => Promise.all(cloud.puts.map(async ({ body }) => (
  await decodeSaveArchive(body)
).payload[0]))
const storedTag = async () => (await decodeSaveArchive(cloud.stored)).payload[0]

console.log('── idbMark 的版本守卫 ──')
{
  reset()
  await idbPut('k', bytes(1), 100, true)
  await idbMark('k', false, 100)
  ok((await idbGet('k')).dirty === false, '版本对得上 → 清掉「待同步」标记')

  await idbPut('k', bytes(2), 200, true)
  await idbMark('k', false, 100)
  ok(
    (await idbGet('k')).dirty === true,
    '⭐⭐ 版本对不上 → 什么都不做（这份已经是后来者写的，清它的标记就等于丢档）',
  )
  ok((await idbGet('k')).data[0] === 2, '而且不许把数据改回去')

  await idbPut('k', bytes(3), 300, true)
  await idbMark('k', false)
  ok((await idbGet('k')).dirty === false, '不传版本时保持老行为')

  await idbPut('k', bytes(4), 400, true, 'rev-a')
  await idbPut('k', bytes(5), 400, true, 'rev-b')
  await idbMark('k', false, 400, 'rev-a')
  ok((await idbGet('k')).data[0] === 5, '同一毫秒的后来者数据不被旧回调覆盖')
  ok((await idbGet('k')).dirty === true, '⭐⭐ 时间戳相同但 revision 不同，仍保留待同步标记')
  await idbMark('k', false, 400, 'rev-b')
  ok((await idbGet('k')).dirty === false, '同一毫秒里只有自己的 revision 能清标记')

  await idbPut('k', bytes(6), 500, false, 'rev-new')
  await idbMark('k', false, 400, 'rev-old')
  ok(
    (await idbGet('k')).dirty === true,
    '⭐⭐ 较新的存档已同步后旧上传才返回，也要重新标为待同步，防止云端被旧档倒退',
  )

  const db = DBS.get('8bitgo')
  db.failNextCommit = true
  const didPersist = await idbPut('aborted-write', bytes(0x7), 600, true)
  ok(didPersist === false, '⭐⭐ 写请求成功但事务最终中止时，不能提前报告本地已保存')
  ok(await idbGet('aborted-write') === null, '事务中止后数据没有被假测试存储留下')

  await idbPut('aborted-mark', bytes(0x8), 700, true, 'mark-rev')
  db.failNextCommit = true
  const didMark = await idbMark('aborted-mark', false, 700, 'mark-rev')
  ok(didMark === false, '⭐⭐ 同步标记也要等事务提交后才能报告成功')
  ok((await idbGet('aborted-mark'))?.dirty === true, '事务中止时仍保留待同步标记')
}

console.log('\n── 半开云请求有界结束 ──')
{
  let aborted = false
  const timedOut = await withRequestTimeout(10, undefined, (signal) => new Promise(() => {
    signal?.addEventListener('abort', () => {
      aborted = true
    }, { once: true })
  })).then(() => null, (error) => error)
  ok(timedOut instanceof RequestTimeoutError, '云请求卡在包体时会以超时错误结束')
  ok(aborted, '超时会取消底层请求，不留下继续占连接的读取')

  // 总耗时 200ms 远超 60ms 时限，但每 20ms 都有新数据，不该被掐断（慢线路下载几 MB 的存档）
  const slow = await withRequestTimeout(60, undefined, async (_signal, extend) => {
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      extend()
    }
    return 'done'
  })
  ok(slow === 'done', '还在收数据时重新计时，慢但有进展的读档能完成')

  const controller = new AbortController()
  const cancelled = withRequestTimeout(1_000, controller.signal, (signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })).then(() => null, (error) => error)
  controller.abort()
  const cancelledError = await cancelled
  ok(cancelledError?.name === 'AbortError', '调用方主动取消仍立即中止，不误报超时')
}

console.log('\n── 云存档列表错误不伪装成空 ──')
{
  reset()
  const empty = await listCloudSaves()
  ok(empty.length === 0, '服务端确认空列表时才返回空列表')
  cloud.listRows = [{ runtime: 'emulatorjs', gameSlug: 'contra', slot: 0, size: 8, updatedAt: 1, revision: 'rev-a' }]
  const rows = await listCloudSaves()
  ok(rows.length === 1 && rows[0].where === 'cloud', '清单读取成功时保留云端标记与记录')
  cloud.listStatus = 503
  const failed = await listCloudSaves().then(() => false, () => true)
  ok(failed, 'HTTP 错误会交给界面展示重试，不会显示成“没有云存档”')
}

console.log('\n── ⭐⭐ 并发存两次：慢的那次先发、后回 ──')
{
  /*
    没有串行化时的剧本：
      存档 A 上路（PUT 慢）→ 玩家没看到反馈又按一次 → 存档 B 写本地、PUT B 快 →
      PUT A 后回且成功 → idbMark(clean) 清掉的是 **B** 的标记 →
      PUT B 失败 → 本地是 B 但标成已同步 → 下次读档读云端的 A。**B 没了。**
  */
  reset()
  setSaveTarget('cloud')
  cloud.plan = [
    { delay: 60, ok: true }, // A：慢，成功
    { delay: 0, ok: false }, // B：快，失败
  ]
  const pa = pushSave('jsdos', 'g', bytes(0xa), 0, 'cloud')
  await later(5)
  const pb = pushSave('jsdos', 'g', bytes(0xb), 0, 'cloud')
  await Promise.all([pa, pb])

  const tags = await uploadedTags()
  ok(tags.join(',') === '10,11', `⭐ 两个 PUT 按下发顺序到达（实际 ${tags.join(',')}）`)
  const local = await idbGet('jsdos:g:0')
  ok(local.data[0] === 0xb, '本地留的是后按的那一份 B')
  ok(local.dirty === true, '⭐⭐ B 的云端那一路失败了，本地必须仍然是「待同步」')

  const pulled = await pullSave('jsdos', 'g')
  ok(pulled?.where === 'local' && pulled.data[0] === 0xb, '⭐⭐ 读档读到 B，不是云端那份更旧的 A')
}

console.log('\n── ⭐ 两次都成功时，云端留下的必须是后按的那一份 ──')
{
  /*
    不串行化的话，HTTP/2 多路复用 / 代理重试都可能让后发的先到，
    而服务端是 last-writer-wins —— 云端最终留下更旧的 A，没有任何迹象。
  */
  reset()
  cloud.plan = [
    { delay: 80, ok: true }, // A：很慢
    { delay: 0, ok: true }, // B：立刻
  ]
  await Promise.all([
    pushSave('jsdos', 'g2', bytes(0xa), 0, 'cloud'),
    later(5).then(() => pushSave('jsdos', 'g2', bytes(0xb), 0, 'cloud')),
  ])
  const tag = await storedTag()
  ok(tag === 0xb, `⭐⭐ 云端最终是 B（实际 0x${tag.toString(16)}）`)
  ok((await idbGet('jsdos:g2:0')).dirty === false, '都成功了，本地标记该被清掉')
}

console.log('\n── ⭐⭐ 另一个标签页插进来（串行化管不到的地方）──')
{
  /*
    串行化只在**本标签页**的队列里生效。同一个玩家开两个标签页玩同一款游戏时，
    两边各有各的队列，共用同一个 IndexedDB —— 这正是版本守卫非有不可的场景：

      本页：idbPut(A, dirty) → PUT A 上路（慢）
      另一页：idbPut(B, dirty)        ← 直接写库，绕过本页的队列
      本页：PUT A 回来 200 → idbMark(clean)

    不带版本的话，被清掉标记的是**另一个标签页刚写进去的 B**，
    而云端是 A —— 下次读档读 A，B 没了。
  */
  reset()
  setSaveTarget('cloud')
  cloud.plan = [{ delay: 60, ok: true }]
  const p = pushSave('jsdos', 'g4', bytes(0xa), 0, 'cloud')
  await later(20)
  // 另一个标签页：不经过 pushSave，直接写同一个 key
  await idbPut('jsdos:g4:0', bytes(0xb), Date.now() + 1, true)
  await p

  const local = await idbGet('jsdos:g4:0')
  ok(local.data[0] === 0xb, '另一个标签页写的 B 还在')
  ok(
    local.dirty === true,
    '⭐⭐ B 的「待同步」标记不许被本页那次 PUT 的回调清掉（串行化管不到跨标签页，只有版本守卫能挡）',
  )
  const pulled = await pullSave('jsdos', 'g4')
  ok(pulled?.where === 'local' && pulled.data[0] === 0xb, '⭐⭐ 读档读到 B，不是云端的 A')
}

console.log('\n── 只存本地那条路不受影响 ──')
{
  reset()
  setSaveTarget('local')
  const r = await pushSave('jsdos', 'g3', bytes(0xc), 0, 'local')
  ok(r.ok && r.where === 'local', '写本地成功')
  ok(cloud.puts.length === 0, '没有往云端发任何请求')
  const pulled = await pullSave('jsdos', 'g3')
  ok(pulled?.where === 'local' && pulled.data[0] === 0xc, '读回来的是刚写的那份')
  cloud.stored = bytes(0xd)
  const info = await saveInfo('jsdos', 'g3')
  ok(info?.where === 'local' && info.size === 8, '面板元信息也尊重“只存本地”，不会写云端却读本地')
}

console.log('\n── NDS 大型即时状态能保存在本机 ──')
{
  reset()
  setSaveTarget('local')
  const state = bytes(0x5a, MAX_CLOUD_SAVE_BYTES + 32)
  const result = await pushSave('emulatorjs', 'pokemon-soulsilver', state, 0, 'local')
  ok(result.ok && result.where === 'local', '超过云端 10 MiB 上限的 NDS 即时状态仍能保存到本机')
  ok(cloud.puts.length === 0, '选择本地存档时不发送云端写入')
  const pulled = await pullSave('emulatorjs', 'pokemon-soulsilver')
  ok(pulled?.where === 'local' && pulled.data.length === state.length && pulled.data[0] === 0x5a,
    '超过 10 MiB 的 NDS 即时状态能从本机原样读回')
  const fileSave = bytes(0x5b, MAX_CLOUD_SAVE_BYTES + 1)
  const fileResult = await pushSave('jsdos', 'large-local-file', fileSave, 0, 'local')
  ok(fileResult.ok && fileResult.where === 'local', '超过 10 MiB 的本地文件存档仍可保存')
}

console.log('\n── 云端超限时保留 NDS 本地副本 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  const state = bytes(0x6b, MAX_CLOUD_SAVE_BYTES + 32)
  const result = await pushSave('emulatorjs', 'pokemon-soulsilver', state, 0, 'cloud')
  ok(result.ok && result.where === 'local' && result.blocked === 'too-large',
    '云端仍守 10 MiB 单份上限，但超限快照明确退回本机')
  ok(cloud.puts.length === 0, '超限快照不会发起必然失败的云端 PUT')
  const local = await idbGet('emulatorjs:pokemon-soulsilver:0')
  ok(local?.data.length === state.length && local.dirty && local.syncBlocked === 'too-large',
    '云端超限时本机完整保留进度且标记为需手动处理')
}

console.log('\n── ⭐ 断网后的待同步存档会自动补传 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  cloud.plan = [{ delay: 0, ok: false }]
  const first = await pushSave('jsdos', 'retry-game', bytes(0xe), 0, 'cloud')
  const pending = await idbGet('jsdos:retry-game:0')
  ok(first.cloudFailed === true && pending.dirty === true, '首次网络失败时保住本地进度并标成待同步')
  const firstRevision = pending.revision

  cloud.plan = [{ delay: 0, ok: true }]
  const retried = await retryPendingSaves()
  const clean = await idbGet('jsdos:retry-game:0')
  ok(retried.synced === 1 && clean.dirty === false, '网络恢复后补传成功并清掉待同步标记')
  ok(cloud.puts[1].revision === firstRevision, '补传复用原 revision，响应丢失时可幂等确认')
  ok(await storedTag() === 0xe, '云端收到的是断网时保住的那份进度')
}

console.log('\n── ⭐⭐ 另一台设备改过云端时不静默覆盖 ──')
{
  reset()
  setSaveTarget('cloud')
  await pushSave('jsdos', 'conflict-game', bytes(0x21), 0, 'cloud')
  // 模拟另一台设备在本机两次保存之间推进了云端版本。
  cloud.revision = 'remote-newer'
  const result = await pushSave('jsdos', 'conflict-game', bytes(0x22), 0, 'cloud')
  const local = await idbGet('jsdos:conflict-game:0')
  ok(result.cloudFailed === true && local.dirty === true, '冲突时新进度仍留在本地')
  ok(local.syncBlocked === 'conflict', '冲突被标成需人工确认，不在后台反复覆盖')
  const putCount = cloud.puts.length
  const retried = await retryPendingSaves()
  ok(retried.blocked >= 1 && cloud.puts.length === putCount, '自动补传跳过冲突档，不制造请求风暴')
}

console.log('\n── ⭐⭐ 删除失败不能伪装成成功或毒化版本缓存 ──')
{
  reset()
  setSaveTarget('cloud')
  await pushSave('jsdos', 'delete-guard', bytes(0x41), 0, 'cloud')
  const before = cloud.revision
  cloud.deletePlan = [{ ok: false, status: 409, error: '另一台设备已有更新' }]
  const rejected = await deleteCloudSave('jsdos', 'delete-guard').then(
    () => false,
    () => true,
  )
  ok(rejected, '版本冲突的删除会明确失败，而不是界面假装“已删除”')
  ok(cloud.stored !== null && cloud.revision === before, '删除失败不会清掉云端数据')
  await pushSave('jsdos', 'delete-guard', bytes(0x42), 0, 'cloud')
  ok(
    cloud.puts.at(-1)?.parent === before,
    '删除失败后下一次保存仍基于旧 revision，不会把版本缓存错误改成 none',
  )
  ok(cloud.deletes[0]?.expected === before, '已知 revision 的删除请求会带条件版本头')

  await idbPut('jsdos:local-delete-failure:0', bytes(0x43), 900, false, 'local-rev')
  DBS.get('8bitgo').failNextCommit = true
  const localDeleteRejected = await deleteSave('jsdos', 'local-delete-failure').then(
    () => false,
    () => true,
  )
  ok(localDeleteRejected, '本机事务中止时删除操作会明确失败，不假报两边都已清理')
  ok((await idbGet('jsdos:local-delete-failure:0'))?.data[0] === 0x43, '本机删除事务中止时原始副本仍完整保留')
}

console.log('\n── ⭐⭐ 云端删除与飞行中的首次保存按调用顺序串行 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  let releasePut
  let markPutStarted
  const putWait = new Promise((resolve) => { releasePut = resolve })
  const putStarted = new Promise((resolve) => { markPutStarted = resolve })
  cloud.plan = [{ wait: putWait, ok: true }]
  cloud.onPutStart = markPutStarted

  const saving = pushSave('jsdos', 'delete-in-flight', bytes(0x52), 0, 'cloud')
  await putStarted
  const localBeforeDelete = await idbGet('jsdos:delete-in-flight:0')
  ok(localBeforeDelete?.data[0] === 0x52, '上传请求尚未返回时，本地进度已经安全落盘')
  const deleting = deleteCloudSave('jsdos', 'delete-in-flight')
  ok(cloud.deletes.length === 0, '云端删除等待先发起的保存完成，避免空基线 PUT 在删除后复活云档')
  releasePut()
  await Promise.all([saving, deleting])
  ok(cloud.stored === null, '保存与删除并发完成后，后发起的删除仍是最终云端状态')
  ok((await idbGet('jsdos:delete-in-flight:0'))?.data[0] === 0x52, '只删云端仍保留本机备份')

  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  let releaseLocalPut
  let markLocalPutStarted
  const localPutWait = new Promise((resolve) => { releaseLocalPut = resolve })
  const localPutStarted = new Promise((resolve) => { markLocalPutStarted = resolve })
  cloud.plan = [{ wait: localPutWait, ok: true }]
  cloud.onPutStart = markLocalPutStarted
  const savingAgain = pushSave('jsdos', 'delete-both-in-flight', bytes(0x54), 0, 'cloud')
  await localPutStarted
  const deletingBoth = deleteSave('jsdos', 'delete-both-in-flight')
  releaseLocalPut()
  await Promise.all([savingAgain, deletingBoth])
  ok(cloud.stored === null, '双删等待先发起的云端上传后再移除云档')
  ok(await idbGet('jsdos:delete-both-in-flight:0') === null, '双删完成后本地也没有被旧上传回调复活')
}

console.log('\n── ⭐⭐ 排队的云端删除保留发起账号，切号后绝不删新账号 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  let releasePut
  let markPutStarted
  const putWait = new Promise((resolve) => { releasePut = resolve })
  const putStarted = new Promise((resolve) => { markPutStarted = resolve })
  cloud.plan = [{ wait: putWait, ok: true }]
  cloud.onPutStart = markPutStarted

  const saving = pushSave('jsdos', 'delete-account-switch', bytes(0x53), 0, 'cloud')
  await putStarted
  const deletion = deleteCloudSave('jsdos', 'delete-account-switch').then(
    () => null,
    (error) => error,
  )
  store.set('8bitgo.token', tokenFor('user-b'))
  releasePut()
  await saving
  const deletionError = await deletion
  ok(deletionError instanceof Error, '执行排队删除时账号已变化，操作明确失败')
  ok(cloud.deletes.length === 0, '旧账号页面的删除不会触及新账号同名云档')
}

console.log('\n── ⭐⭐ 换账号后不能把前一个人的待同步档传走 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  cloud.plan = [{ delay: 0, ok: false }]
  await pushSave('jsdos', 'account-isolation', bytes(0x31), 0, 'cloud')
  const pending = await idbGet('jsdos:account-isolation:0')
  ok(pending.cloudOwner === 'user-a' && pending.dirty === true, '待同步档记住原账号')

  store.set('8bitgo.token', tokenFor('user-b'))
  const putCount = cloud.puts.length
  const wrongAccount = await retryPendingSaves()
  ok(wrongAccount.blocked === 1 && cloud.puts.length === putCount, '换号后不把原账号进度补传给新账号')
  ok(await pullSave('jsdos', 'account-isolation') === null, '新账号也不会读到原账号尚未上云的本地进度')

  store.set('8bitgo.token', tokenFor('user-a'))
  cloud.plan = [{ delay: 0, ok: true }]
  const rightAccount = await retryPendingSaves()
  ok(rightAccount.synced === 1 && await storedTag() === 0x31, '切回原账号后可以继续补传')
}

console.log('\n── ⭐⭐ 云端 revision 缓存按账号隔离，不依赖页面切号监听是否已安装 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  await pushSave('html5', 'revision-owner-isolation', bytes(0x18), 0, 'cloud')
  const before = cloud.metaRequests.length
  store.set('8bitgo.token', tokenFor('user-b'))
  await pushSave('html5', 'revision-owner-isolation', bytes(0x19), 0, 'cloud')
  ok(cloud.metaRequests.length === before + 1, '没有切号事件监听时，新账号仍重新读取自己的 revision 基线')
}

console.log('\n── ⭐⭐ 云存档请求飞行中切号不能把旧账号内容写进新账号 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  let releaseMeta
  let markMetaStarted
  const metaWait = new Promise((resolve) => { releaseMeta = resolve })
  const metaStarted = new Promise((resolve) => { markMetaStarted = resolve })
  cloud.metaPlan = [{ wait: metaWait }]
  cloud.onMetaStart = markMetaStarted

  const inFlight = pushSave('jsdos', 'account-switch-in-flight', bytes(0x39), 0, 'cloud')
  await metaStarted
  ok(cloud.metaRequests[0]?.authorization === `Bearer ${tokenFor('user-a')}`, '基线查询使用发起操作时的账号令牌')
  store.set('8bitgo.token', tokenFor('user-b'))
  releaseMeta()
  const result = await inFlight
  const held = await idbGet('jsdos:account-switch-in-flight:0')
  ok(result.where === 'local' && cloud.puts.length === 0, '收到旧账号基线后立即停止，不向新账号发送 PUT')
  ok(held?.cloudOwner === 'user-a' && held.dirty === true, '原账号进度仍留在原账号待同步队列')
  const blocked = await retryPendingSaves()
  ok(blocked.blocked === 1 && cloud.puts.length === 0, '新账号的补传任务也不会接管这份旧账号进度')
}

console.log('\n── ⭐⭐ 不知道基线的自动写入不能拿服务端当前版本直接覆盖 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  // 另一台设备已经写过；这台浏览器从没读过、也没同步过这一格。
  cloud.stored = bytes(0x77)
  cloud.revision = 'rev-other-device'
  const auto = await pushSave('html5', 'unknown-base-auto', bytes(0x11), 0, 'cloud', undefined, { automatic: true })
  ok(auto.blocked === 'conflict' && cloud.puts.length === 0, '自动写入：云端已有存档且基线未知 → 按冲突停下，不发 PUT')
  const kept = await idbGet('html5:unknown-base-auto:0')
  ok(kept?.dirty === true && kept.syncBlocked === 'conflict' && kept.data[0] === 0x11, '本地进度保留为冲突待同步档')
  const retried = await retryPendingSaves()
  ok(retried.blocked >= 1 && cloud.puts.length === 0, '补传队列也不会越过冲突')

  const manual = await pushSave('html5', 'unknown-base-manual', bytes(0x12), 0, 'cloud')
  ok(manual.where === 'cloud' && cloud.puts.at(-1)?.parent === 'rev-other-device', '玩家手动保存到云端仍可确认覆盖')

  reset()
  const empty = await pushSave('html5', 'unknown-base-empty', bytes(0x13), 0, 'cloud', undefined, { automatic: true })
  ok(empty.where === 'cloud' && cloud.puts.at(-1)?.parent === 'none', '云端没有存档时自动写入照常上传')
}

console.log('\n── ⭐⭐ 同账号换令牌不清版本缓存，换账号才清 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  globalThis.window = Object.assign(new EventTarget(), { setTimeout: () => 0, clearTimeout: () => {} })
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
  const uninstall = installSaveAutoSync()
  try {
    await pushSave('html5', 'token-rotation', bytes(0x21), 0, 'cloud')
    const base = cloud.revision
    // 同一账号签了新令牌（改密码、退出其它设备）
    store.set('8bitgo.token', tokenFor('user-a') + 'x')
    window.dispatchEvent(new Event(TOKEN_CHANGED_EVENT))
    const again = await pushSave('html5', 'token-rotation', bytes(0x22), 0, 'cloud', undefined, { automatic: true })
    ok(again.where === 'cloud' && cloud.puts.at(-1)?.parent === base, '令牌轮换后自动写入仍沿用已知基线')

    store.set('8bitgo.token', tokenFor('user-b'))
    window.dispatchEvent(new Event(TOKEN_CHANGED_EVENT))
    const puts = cloud.puts.length
    const other = await pushSave('html5', 'token-rotation', bytes(0x23), 0, 'cloud', undefined, { automatic: true })
    ok(other.blocked === 'conflict' && cloud.puts.length === puts, '换了账号后旧基线作废，自动写入按冲突停下')
  } finally {
    uninstall()
    globalThis.window = savedWindow
    globalThis.document = savedDocument
    store.set('8bitgo.token', tokenFor('user-a'))
  }
}

console.log('\n── ⭐⭐ 明确写云端（电池存档）时待同步档必须记账号 ──')
{
  reset()
  setSaveTarget('local')
  store.set('8bitgo.token', tokenFor('user-a'))
  cloud.plan = [{ delay: 0, ok: false }]
  await pushSave('emulatorjs', 'battery-owner', bytes(0x41), 9, 'cloud')
  const entry = await idbGet('emulatorjs:battery-owner:9')
  ok(entry?.dirty === true && entry.cloudOwner === 'user-a', '落点偏好不是云端，但这次明确写云端：待同步档记到当前账号')
  cloud.plan = [{ delay: 0, ok: true }]
  const retried = await retryPendingSaves()
  ok(retried.synced === 1, '补传队列能把它传上去')
  setSaveTarget('cloud')
}

console.log('\n── 慢网中后续进度也要立即写入本机 ──')
{
  reset()
  let release
  let started
  const began = new Promise((resolve) => { started = resolve })
  const held = new Promise((resolve) => { release = resolve })
  cloud.onPutStart = started
  cloud.plan = [{ wait: held, ok: true }, { delay: 0, ok: true }]
  const first = pushSave('ruffle', 'slow-cloud', bytes(0xa), 0, 'cloud')
  await began
  const second = pushSave('ruffle', 'slow-cloud', bytes(0xb), 0, 'cloud')
  try {
    await later(10)
    const local = await idbGet('ruffle:slow-cloud:0')
    ok(local?.data[0] === 0xb && local.dirty, '前一次上传还没结束时，后一次进度已在本机待同步')
  } finally {
    release()
  }
  await Promise.all([first, second])
  const local = await idbGet('ruffle:slow-cloud:0')
  ok(await storedTag() === 0xb && local?.dirty === false, '慢网恢复后按父版本顺序上传最新进度')
}


console.log('\n── 删除版本与首次同步 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  cloud.revision = 'deleted:other-device'
  const auto = await pushSave('html5', 'deleted-unknown-auto', bytes(0x31), 0, 'cloud', undefined, { automatic: true })
  ok(auto.blocked === 'conflict' && cloud.puts.length === 0, '未知删除版本时自动同步不会复活旧档')
  const manual = await pushSave('html5', 'deleted-unknown-manual', bytes(0x32), 0, 'cloud')
  ok(manual.where === 'cloud' && cloud.puts.at(-1)?.parent === 'deleted:other-device', '手动保存可基于删除版本创建新档')
  cloud.stored = null
  cloud.revision = 'deleted:read-back'
  const restored = await prepareCloudSaveAutoSync('html5', 'deleted-read')
  const fresh = await pushSave('html5', 'deleted-read', bytes(0x33), 0, 'cloud', undefined, { automatic: true, expectedCloudRevision: restored.revision })
  ok(restored.data === null && restored.revision === 'deleted:read-back' && fresh.where === 'cloud' && cloud.puts.at(-1)?.parent === 'deleted:read-back', '读到删除版本后可保存新的游戏进度')
}


console.log('\n── 持续运行的游戏使用自己的云端版本基线 ──')
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  const initial = await pushSave('emulatorjs', 'nds-game', bytes(1), 9, 'cloud')
  const firstRevision = initial.revision
  cloud.revision = 'other-device-revision'
  await fetchCloudSaveStrict('emulatorjs', 'nds-game', 9)
  const stale = await pushSave('emulatorjs', 'nds-game', bytes(2), 9, 'cloud', undefined, {
    automatic: true,
    expectedCloudRevision: firstRevision,
  })
  ok(Boolean(firstRevision) && cloud.puts.at(-1)?.parent === firstRevision, '其它界面读到新版本后，旧游戏仍使用自己的版本')
  ok(stale.blocked === 'conflict' && cloud.revision === 'other-device-revision', '旧游戏不能覆盖另一设备的新进度')
}

// 网页游戏的自动快照也要沿用开局版本；手动面板读到的新档不能替旧局授权覆盖。
{
  reset()
  setSaveTarget('cloud')
  store.set('8bitgo.token', tokenFor('user-a'))
  const initial = await pushSave('html5', 'plants-vs-zombies', bytes(3), 0, 'cloud')
  const opening = await prepareCloudSaveAutoSync('html5', 'plants-vs-zombies')
  cloud.revision = 'newer-pvz-revision'
  await fetchCloudSaveStrict('html5', 'plants-vs-zombies')
  const stale = await pushSave('html5', 'plants-vs-zombies', bytes(4), 0, 'cloud', undefined, {
    automatic: true,
    expectedCloudRevision: opening.revision,
  })
  ok(Boolean(initial.revision) && opening.revision === initial.revision && cloud.puts.at(-1)?.parent === initial.revision,
    '网页游戏自动快照使用开局版本')
  ok(stale.blocked === 'conflict' && cloud.revision === 'newer-pvz-revision', '网页游戏旧局不会覆盖另一设备的新进度')
}


console.log(`\n${failed ? '❌' : '✅'} 存档同步：${n} 项通过，${failed} 项失败`)
process.exit(failed ? 1 : 0)
