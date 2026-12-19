/** 用真实 jsnes 核心和内存数据库验证卡带档的跨局恢复、冲突与退出。 */
import assert from 'node:assert/strict'
import { NES } from 'jsnes'

const db = new Map()
let opened = false
let failCommit = false
globalThis.window = Object.assign(new EventTarget(), { setInterval, clearInterval })
globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
globalThis.localStorage = { getItem: () => null, setItem: () => {} }
globalThis.__viteEnv = { VITE_API_URL: 'https://api.test' }
globalThis.indexedDB = {
  open() {
    const fresh = !opened
    opened = true
    const request = { result: {
      objectStoreNames: { contains: () => true },
      createObjectStore: () => {},
      transaction() {
        const writes = []
        let pending = 0
        let scheduled = false
        const tx = {
          completeWhenIdle() {
            if (pending || scheduled || tx.aborted) return
            scheduled = true
            queueMicrotask(() => {
              scheduled = false
              if (pending || tx.aborted) return
              if (failCommit) { failCommit = false; tx.onabort?.(); return }
              for (const write of writes) write()
              tx.oncomplete?.()
            })
          },
          aborted: false,
          abort() {
            if (tx.aborted) return
            tx.aborted = true
            writes.length = 0
            queueMicrotask(() => tx.onabort?.())
          },
          objectStore() {
            const requestFor = (operation) => {
              const listeners = new Map()
              const request = {
                addEventListener(type, listener) {
                  const list = listeners.get(type) ?? []
                  list.push(listener)
                  listeners.set(type, list)
                },
                dispatch(type) {
                  for (const listener of listeners.get(type) ?? []) listener()
                  this['on' + type]?.()
                },
              }
              pending++
              queueMicrotask(() => {
                try {
                  if (!tx.aborted) { request.result = operation(); request.dispatch('success') }
                } catch { request.dispatch('error') }
                finally { pending--; tx.completeWhenIdle() }
              })
              return request
            }
            return {
              transaction: tx,
              get: (key) => requestFor(() => structuredClone(db.get(key))),
              getAllKeys: () => requestFor(() => [...db.keys()]),
              put: (value, key) => requestFor(() => { writes.push(() => db.set(key, structuredClone(value))); return key }),
              delete: (key) => requestFor(() => { writes.push(() => db.delete(key)) }),
            }
          },
        }
        return tx
      },
    } }
    queueMicrotask(() => { if (fresh) request.onupgradeneeded?.(); request.onsuccess?.() })
    return request
  },
}

const { prepareJsnesBattery } = await import('../src/emulator/jsnesBattery.ts')

function rom(mapper = 0, battery = true, nes2 = false) {
  const bytes = new Uint8Array(16 + 4 * 16384 + 8192)
  bytes.set([0x4e, 0x45, 0x53, 0x1a, 4, 1, (mapper << 4) | (battery ? 2 : 0), nes2 ? 8 : 0])
  if (nes2) bytes[10] = 0x70
  bytes.set([0x4c, 0x00, 0xc0], 16)
  bytes[16 + 4 * 16384 - 4] = 0
  bytes[16 + 4 * 16384 - 3] = 0xc0
  return bytes
}
function core(bytes) {
  const nes = new NES({ onFrame: () => {}, onAudioSample: () => {} })
  nes.loadROM(bytes)
  return nes
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const settle = async () => { for (let i = 0; i < 4; i++) await tick() }
const entry = (id) => db.get(`jsnes-battery:v1:guest:${id}`)
async function open(bytes, mapper, id) {
  const issues = []
  const battery = await prepareJsnesBattery(bytes, mapper, id, 'local:test', (issue) => issues.push(issue))
  const nes = core(bytes)
  battery?.start(() => nes)
  return { battery, nes, issues }
}

assert.equal(await prepareJsnesBattery(rom(0, false), 0, 'no-battery', undefined, () => {}), null)
const bytes = rom()
const first = await open(bytes, 0, 'roundtrip')
first.nes.mmap.write(0x6000, 17)
first.battery.capture()
first.nes.mmap.write(0x6000, 33)
first.battery.capture()
first.battery.stop()
await settle()
assert.equal(entry('roundtrip').data[0], 33, 'rapid updates and stop keep the last snapshot')
const reopened = await open(bytes, 0, 'roundtrip')
assert.equal(reopened.nes.mmap.load(0x6000), 33, 'the next game restores cartridge RAM before its first frame')
reopened.battery.suspend()
reopened.nes.mmap.write(0x6000, 99)
reopened.battery.capture()
reopened.battery.stop()
await settle()
assert.equal(entry('roundtrip').data[0], 33, 'peer or suspended state is never saved')

const a = await open(bytes, 0, 'tabs')
const b = await open(bytes, 0, 'tabs')
a.nes.mmap.write(0x6000, 1)
a.battery.capture()
await settle()
b.nes.mmap.write(0x6000, 2)
b.battery.capture()
await settle()
assert.equal(entry('tabs').data[0], 1, 'a stale tab cannot overwrite the newer local save')
assert.ok(b.issues.includes('local-conflict'))
assert.ok([...db].some(([key, value]) => key.startsWith('jsnes-battery:v1:guest:tabs:session:') && value.data[0] === 2), 'the conflicting session is preserved')
const backups = await b.battery.listBackups()
assert.equal(backups.length, 1, 'the conflicting session appears in the recovery list')
assert.equal((await b.battery.readBackup(backups[0].id))[0], 2, 'the conflicting session can be recovered')
assert.equal(await b.battery.readBackup('jsnes-battery:v1:guest:other:session:123-x'), null, 'other games cannot be restored')
a.battery.stop()
b.battery.stop()
await settle()
const recovered = await open(bytes, 0, 'tabs')
assert.equal(await recovered.battery.importSave(await recovered.battery.readBackup(backups[0].id)), true)
const recoveredAgain = await open(bytes, 0, 'tabs')
assert.equal(recoveredAgain.nes.mmap.load(0x6000), 2, 'a closed conflicting session can be restored')
recoveredAgain.battery.stop()

const mmc5 = await open(rom(5), 5, 'mmc5')
mmc5.nes.mmap.prgRam[0xf123] = 71
mmc5.battery.stop()
await settle()
const mmc5Again = await open(rom(5), 5, 'mmc5')
assert.equal(mmc5Again.nes.mmap.prgRam[0xf123], 71, 'all MMC5 RAM banks survive')
mmc5Again.battery.stop()
const nes2 = await open(rom(0, false, true), 0, 'nes2')
assert.ok(nes2.battery, 'NES 2.0 nonvolatile PRG RAM does not require the iNES battery bit')
nes2.nes.mmap.write(0x6000, 61)
failCommit = true
nes2.battery.capture()
await settle()
assert.ok(nes2.issues.includes('storage'), 'failed writes are visible')
nes2.battery.capture()
await settle()
assert.equal(entry('nes2').data[0], 61, 'a failed write can retry without losing the progress')
nes2.battery.stop()
await settle()

const importing = await open(bytes, 0, 'import')
importing.nes.mmap.write(0x6000, 70)
const replacement = new Uint8Array(8192)
replacement[0] = 81
assert.equal(await importing.battery.importSave(new Uint8Array(3)), false, 'wrong-sized RAM is rejected')
assert.equal(await importing.battery.importSave(replacement), true, 'an explicit import saves the replacement')
await settle()
assert.equal(entry('import').data[0], 81, 'the old core cannot overwrite the imported save')
assert.ok([...db].some(([key, value]) => key.startsWith('jsnes-battery:v1:guest:import:import-backup:') && value.data[0] === 70), 'the previous cartridge save is backed up')
const imported = await open(bytes, 0, 'import')
assert.equal(imported.nes.mmap.load(0x6000), 81, 'the next boot restores the imported save')
imported.battery.stop()
const failedImport = await open(bytes, 0, 'import-failure')
failedImport.nes.mmap.write(0x6000, 12)
failedImport.battery.capture()
await settle()
failCommit = true
assert.equal(await failedImport.battery.importSave(replacement), false, 'a failed backup does not replace the original')
assert.equal(entry('import-failure').data[0], 12)
failedImport.nes.mmap.write(0x6000, 13)
failedImport.battery.capture()
await settle()
assert.equal(entry('import-failure').data[0], 13, 'saving resumes after a failed import')
failedImport.battery.stop()
await settle()

// 走真实存档服务与归档格式，验证卡带云端恢复和版本冲突不会覆盖另一台设备。
const { encodeSaveArchive, decodeSaveArchive, inspectSaveArchiveBlob, decodeSaveArchiveBlob } = await import('../src/emulator/saveEnvelope.ts')
const storage = new Map([
  ['8bitgo.token', `header.${Buffer.from(JSON.stringify({ uid: 'player' })).toString('base64url')}.signature`],
  ['8bitgo.save.target', 'cloud'],
])
globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) }
const cloud = new Map()
const puts = []
async function seed(slug, revision, value, romId = 'cloud-id') {
  const data = new Uint8Array(8192)
  data[0] = value
  const archive = await encodeSaveArchive(data, { runtime: 'jsnes', gameSlug: slug, slot: 9 }, {
    format: `battery:jsnes/${romId}.srm`, core: 'jsnes',
  })
  cloud.set(slug, { revision, archive })
}
globalThis.fetch = async (url, options = {}) => {
  const match = /\/api\/saves\/jsnes\/([^/?]+)\?slot=9$/.exec(String(url))
  assert.ok(match, `unexpected request ${url}`)
  const slug = decodeURIComponent(match[1])
  const current = cloud.get(slug)
  if (options.method === 'PUT') {
    const parent = options.headers['x-save-parent-revision']
    puts.push({ slug, parent })
    if (parent !== (current?.revision ?? 'none')) {
      return new Response(JSON.stringify({ code: 'save_conflict', currentRevision: current?.revision }), { status: 409 })
    }
    const revision = options.headers['x-save-revision']
    cloud.set(slug, { revision, archive: new Uint8Array(options.body) })
    return new Response(JSON.stringify({ revision }), { status: 200, headers: { 'x-save-revision': revision } })
  }
  if (!current) return new Response(null, { status: 404 })
  return new Response(current.archive, { status: 200, headers: { 'x-save-revision': current.revision } })
}
async function waitFor(test) {
  for (let i = 0; i < 200; i++) {
    if (await test()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('云端测试超时')
}
await seed('cloud-game', 'r1', 45)
const cloudBattery = await prepareJsnesBattery(bytes, 0, 'cloud-id', 'cloud-game', () => {})
const cloudNes = core(bytes)
cloudBattery.start(() => cloudNes)
assert.equal(cloudNes.mmap.load(0x6000), 45, 'cloud cartridge RAM is restored before play')
cloudNes.mmap.write(0x6000, 46)
cloudBattery.stop()
await waitFor(() => puts.some((p) => p.slug === 'cloud-game'))
const saved = await decodeSaveArchive(cloud.get('cloud-game').archive, { runtime: 'jsnes', gameSlug: 'cloud-game', slot: 9 })
assert.equal(saved.payload[0], 46)
const download = new Blob([cloud.get('cloud-game').archive])
assert.equal((await inspectSaveArchiveBlob(download)).slot, 9, 'profile downloads identify the battery slot')
assert.equal((await decodeSaveArchiveBlob(download, { runtime: 'jsnes', gameSlug: 'cloud-game', slot: 9 })).payload[0], 46)
assert.equal(await inspectSaveArchiveBlob(new Blob([replacement])), null, 'legacy raw states remain distinguishable')
assert.equal(puts.find((p) => p.slug === 'cloud-game').parent, 'r1')

await seed('race-game', 'r1', 50, 'race-id')
const raced = await prepareJsnesBattery(bytes, 0, 'race-id', 'race-game', () => {})
const racedNes = core(bytes)
raced.start(() => racedNes)
await seed('race-game', 'r2', 51, 'race-id')
racedNes.mmap.write(0x6000, 52)
raced.stop()
await waitFor(() => puts.some((p) => p.slug === 'race-game'))
assert.equal(puts.find((p) => p.slug === 'race-game').parent, 'r1')
assert.equal(cloud.get('race-game').revision, 'r2', 'a newer cloud save is never overwritten')
await settle()
console.log('✅ jsnes battery round trips, isolation, conflict, MMC5 and failed writes')
