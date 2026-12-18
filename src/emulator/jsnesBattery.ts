/**
 * jsnes 的游戏内存档独立于即时快照。核心只提供写入通知，不负责跨局保存；
 * 这里定期复制实际卡带 RAM，连 MMC5 不发写入通知的银行也能保存。
 */
import { idbGet, idbKeys, idbPutIfRevision } from '@/lib/idb'
import {
  cloudSaveOwnerId, cloudSaveOwnerTag, cloudSavesEnabled, fetchCloudSaveStrict, getSaveTarget,
} from '@/services/saves'
import { createBatterySync, type BatteryFs } from './batterySync'
import type { BatterySaveBackup } from './types'

export interface JsnesBatteryCore {
  cpu?: { mem?: Uint8Array }
  mmap?: { prgRam?: Uint8Array } | null
}

export type JsnesBatteryIssue = 'storage' | 'local-conflict' | 'cloud-conflict' | 'cloud-unavailable' | 'peer'

export interface JsnesBattery {
  start(core: () => JsnesBatteryCore | undefined): void
  capture(): void
  suspend(): void
  resume(): void
  importSave(bytes: Uint8Array): Promise<boolean>
  listBackups(): Promise<BatterySaveBackup[]>
  readBackup(id: string): Promise<Uint8Array | null>
  stop(): void
}

let revisionSequence = 0
function newRevision(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch { /* 旧浏览器没有 UUID 时仍需区分同一毫秒的写入 */ }
  return `${Date.now().toString(36)}-${(++revisionSequence).toString(36)}-${Math.random().toString(36).slice(2)}`
}

function equalBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** 不让挂住的浏览器数据库挡住开局；超时后本局不会再读取它的旧结果。 */
async function withStorageTimeout<T>(work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 2500) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const readLocal = (key: string) => withStorageTimeout(idbGet(key))

function backupSuffix(): string {
  return `${Date.now()}-${newRevision()}`
}

/**
 * iNES 的电池位和 NES 2.0 的 PRG 非易失 RAM 都可能表示有游戏内存档。
 * 不给普通卡带保存工作内存；MMC5 的独立 PRG RAM 不在 CPU 的 8 KiB 窗口里。
 */
export async function prepareJsnesBattery(
  rom: Uint8Array,
  mapper: number | undefined,
  romId: string,
  slug: string | undefined,
  onIssue: (issue: JsnesBatteryIssue) => void,
): Promise<JsnesBattery | null> {
  const nes2 = (rom[7] & 0x0c) === 0x08
  if (!(rom[6] & 2) && !(nes2 && (rom[10] & 0xf0))) return null
  const size = mapper === 5 ? 0x10000 : 0x2000
  const owner = cloudSaveOwnerId()
  const key = `jsnes-battery:v1:${cloudSaveOwnerTag(owner) ?? 'guest'}:${romId}`
  const path = `/data/saves/jsnes/${romId}.srm`
  const format = `battery:jsnes/${romId}.srm`
  // 本地数据库与云端并行读取，弱网或挂起的数据库不会串行拖慢开局。
  const localRead = readLocal(key)
  let local: Uint8Array | null = null
  let revision: string | null = null
  let isolated = false
  let backupRevision: string | null = null
  const backupKey = `${key}:session:${backupSuffix()}`
  const backupTime = (id: string): number | null => {
    if (!id.startsWith(`${key}:`)) return null
    const match = /^(?:session|cloud-backup|import-backup):(\d{1,16})-[\w-]+$/.exec(id.slice(key.length + 1))
    const time = match ? Number(match[1]) : 0
    return Number.isSafeInteger(time) && time > 0 ? time : null
  }
  const warned = new Set<JsnesBatteryIssue>()
  const warn = (issue: JsnesBatteryIssue) => {
    if (!warned.has(issue)) {
      warned.add(issue)
      onIssue(issue)
    }
  }

  const writeLocal = async (bytes: Uint8Array): Promise<boolean> => {
    const next = newRevision()
    const result = await idbPutIfRevision(isolated ? backupKey : key, bytes, isolated ? backupRevision : revision, next)
    if (result === 'written') {
      if (isolated) backupRevision = next
      else revision = next
      local = new Uint8Array(bytes)
      return true
    }
    if (result === 'conflict' && !isolated) {
      // 另一个标签页已保存：本局改写独立副本，绝不覆盖它的进度。
      isolated = true
      sync?.stop()
      warn('local-conflict')
    } else {
      warn('storage')
    }
    return false
  }

  const fs: BatteryFs = {
    analyzePath: (p) => ({ exists: p === path && local !== null }),
    readFile: (p) => {
      if (p !== path || !local) throw new Error('卡带存档不存在')
      return new Uint8Array(local)
    },
    async writeFile(p, bytes) {
      if (p === path) {
        if (bytes.length !== size || !(await writeLocal(bytes))) throw new Error('卡带存档无法写入')
      } else if (p.startsWith(`${path}.cloud-`) && p.endsWith('.bak')) {
        const next = newRevision()
        if (await idbPutIfRevision(`${key}:cloud-backup:${backupSuffix()}`, bytes, null, next) !== 'written') {
          throw new Error('云端副本无法保留')
        }
      } else {
        throw new Error('卡带存档路径不匹配')
      }
    },
    mkdir: () => {},
  }

  // 云端只接受同一份 ROM 的卡带档。读取到的版本固定为下一次写入的前提，
  // 即使页面其它存档操作后来读了新版本，也不能替本局授权覆盖。
  const sync = slug && !slug.startsWith('local:') ? createBatterySync(slug, {
    runtime: 'jsnes',
    enabled: () => cloudSavesEnabled() && getSaveTarget() === 'cloud',
    fetch: async (...args) => {
      const got = await fetchCloudSaveStrict(...args)
      if (got && (got.format !== format || got.data.length !== size)) throw new Error('卡带版本不匹配')
      return got
    },
  }) : null
  const entry = await localRead
  if (entry === undefined || (entry && (!entry.revision || entry.data.length !== size))) {
    sync?.stop()
    onIssue('storage')
    return null
  }
  local = entry ? new Uint8Array(entry.data) : null
  revision = entry?.revision ?? null
  if (sync) {
    const decision = await sync.apply(fs)
    if (decision === 'conflict' || decision === 'pull-failed') {
      sync.stop()
      if (!isolated) warn(decision === 'conflict' ? 'cloud-conflict' : 'cloud-unavailable')
    }
  }

  let getCore: (() => JsnesBatteryCore | undefined) | null = null
  let timer = 0
  let suspended = false
  let importing = false
  let closed = false
  let draining = false
  const idleWaiters: Array<() => void> = []
  let pending: Uint8Array | null = null
  let cloudBusy = false
  let lastCloudAttempt = 0
  const ram = (): Uint8Array | null => {
    const core = getCore?.()
    if (mapper === 5) return core?.mmap?.prgRam?.length === size ? core.mmap.prgRam : null
    const mem = core?.cpu?.mem
    return mem && mem.length >= 0x8000 ? mem.subarray(0x6000, 0x8000) : null
  }
  const pushCloud = () => {
    if (!sync || isolated || closed || suspended || cloudBusy || !local || Date.now() - lastCloudAttempt < 30_000) return
    cloudBusy = true
    lastCloudAttempt = Date.now()
    void sync.push(fs, path, 'jsnes').then((result) => {
      if (result === 'failed') warn('cloud-unavailable')
    }).finally(() => { cloudBusy = false })
  }
  const finishCloud = () => {
    // 退出时先把已落盘的最后一份排队，再停止接收新快照；上传不再依赖核心内存。
    if (getCore && sync && local && !isolated) void sync.push(fs, path, 'jsnes')
    sync?.stop()
  }
  const drain = async () => {
    if (draining) return
    draining = true
    try {
      while (pending) {
        const bytes = pending
        pending = null
        if (equalBytes(local, bytes)) continue
        if (!(await writeLocal(bytes)) && isolated) await writeLocal(bytes)
      }
    } finally {
      draining = false
      for (const resolve of idleWaiters.splice(0)) resolve()
      if (closed) finishCloud()
      else pushCloud()
    }
  }
  const capture = () => {
    if (!getCore || closed || suspended) return
    const current = ram()
    if (!current) { warn('storage'); return }
    // 从未保存过的全零卡带和没有存档等价，避免开局就写入空档和云端配额。
    if (!local && !draining && current.every((byte) => byte === 0)) return
    // 写入尚未完成时也要记录新快照：玩家可能又把 RAM 改回旧值。
    if (!draining && equalBytes(local, current)) { pushCloud(); return }
    pending = new Uint8Array(current)
    void drain()
  }
  const onVisibility = () => { if (document.visibilityState === 'hidden') capture() }
  const stop = () => {
    if (closed) return
    capture()
    closed = true
    if (!draining) finishCloud()
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('pagehide', capture)
    window.removeEventListener('beforeunload', capture)
  }
  return {
    start(core) {
      if (closed || getCore) return
      getCore = core
      const current = ram()
      if (!current) { warn('storage'); stop(); return }
      if (local) current.set(local)
      // 不依赖写入回调，避免漏掉直接写银行 RAM 的 mapper。
      timer = window.setInterval(capture, 5000)
      document.addEventListener('visibilitychange', onVisibility)
      window.addEventListener('pagehide', capture)
      window.addEventListener('beforeunload', capture)
      pushCloud()
    },
    capture,
    suspend() { capture(); suspended = true },
    resume() { if (!closed && !importing) { suspended = false; capture() } },
    async importSave(bytes) {
      if (!getCore || closed || suspended || isolated || bytes.length !== size || cloudSaveOwnerId() !== owner) return false
      const imported = new Uint8Array(bytes)
      // 先保存当前卡带，再暂停自动保存，避免旧核心在导入后覆盖新档。
      capture()
      suspended = true
      importing = true
      if (draining) await new Promise<void>((resolve) => idleWaiters.push(resolve))
      const fail = () => { importing = false; if (!closed) suspended = false; return false }
      if (closed || isolated) return fail()
      const current = ram()
      if (!current || (!equalBytes(local, current) && (local || current.some((byte) => byte !== 0)))) return fail()
      if (local) {
        // 导入是主动替换，仍保留原卡带副本，避免选错文件后失去原进度。
        const next = newRevision()
        if (await idbPutIfRevision(`${key}:import-backup:${backupSuffix()}`, local, null, next) !== 'written') return fail()
      }
      if (closed || isolated) return fail()
      if (!(await writeLocal(imported))) return fail()
      // 旧核心不再上传；重开后再根据云端版本决定是否同步。
      sync?.stop()
      stop()
      return true
    },
    async listBackups() {
      // 列表只读键名，不为显示备份列表而把所有卡带正文载入内存。
      if (cloudSaveOwnerId() !== owner) return []
      const keys = await withStorageTimeout(idbKeys())
      if (cloudSaveOwnerId() !== owner) return []
      return (keys ?? []).flatMap((id) => {
        const createdAt = backupTime(id)
        return createdAt === null ? [] : [{ id, createdAt }]
      }).sort((a, b) => b.createdAt - a.createdAt)
    },
    async readBackup(id) {
      if (cloudSaveOwnerId() !== owner || backupTime(id) === null) return null
      const entry = await readLocal(id)
      return cloudSaveOwnerId() === owner && entry?.data.length === size ? new Uint8Array(entry.data) : null
    },
    stop,
  }
}
