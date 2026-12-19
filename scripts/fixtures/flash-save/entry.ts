import { loadLocale } from '../../../src/locales'
import { getLang } from '../../../src/services/lang'
import { mount as mountRuffle } from '../../../src/emulator/adapters/ruffle'
import { mount as mountAwayfl } from '../../../src/emulator/adapters/awayfl'
import { flashMovieUrl, flashSavePrefix } from '../../../src/emulator/ruffleSaves'

// 只在独立测试页运行真实播放器，避免触及用户的游戏或存档。
const slug = new URL(location.href).searchParams.get('slug') || 'a'
const awayfl = slug.startsWith('awayfl')
const local = slug.startsWith('local-')
const fileName = slug === 'local-renamed' ? 'renamed.swf' : 'shared.swf'
const localBytes = local ? await (await fetch('/fixture.swf')).arrayBuffer() : null
const game = localBytes
  ? new File(slug === 'local-other' ? [localBytes, new Uint8Array([1])] : [localBytes], fileName)
  : '/fixture.swf'
const test = { ready: false, errors: [] as string[], warnings: [] as string[] }
Object.assign(window, { flashTest: test })
if (new URL(location.href).searchParams.has('childEnumerationFailure')) {
  // 仅播放器内的存储枚举失败，父页仍可读取原进度。
  Object.assign(window, { __testAwayChildEnumerationFailure: true })
}
await loadLocale(getLang())
if (slug === 'memory' || slug === 'awayfl-memory') {
  // 仅模拟父页存储不可用，播放器仍应能在本局保留并导出进度。
  Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('不可用', 'SecurityError') } })
}
if (slug === 'enumeration-failure' || slug === 'awayfl-enumeration-failure') {
  // 部分浏览器给出 Storage 对象，却拒绝枚举其中的槽。
  const parentStore = localStorage
  const descriptor = Object.getOwnPropertyDescriptor(Storage.prototype, 'length')!
  Object.defineProperty(Storage.prototype, 'length', {
    ...descriptor,
    get() {
      if (this === parentStore) throw new DOMException('无法枚举', 'SecurityError')
      return descriptor.get!.call(this)
    },
  })
}
const handle = (awayfl ? mountAwayfl : mountRuffle)(document.getElementById('stage')!, {
  platform: 'flash',
  game: awayfl ? (slug === 'awayfl-avm1' ? '/awayfl-avm1.swf' : '/awayfl-fixture.swf') : slug === 'alias-a' ? '/fixture-alt.swf' : game,
  gameName: slug,
  gameSlug: awayfl ? slug : local ? `local:${fileName}` : slug === 'a' || slug === 'alias-a'
    ? 'infectonator-2' : slug === 'variant' ? 'kingdom-rushfrontiers~rom-en' : 'kingdom-rushfrontiers',
  catalogSlug: slug === 'variant' ? 'kingdom-rushfrontiers' : undefined,
  onReady: () => { test.ready = true },
  onError: (message) => { test.errors.push(message) },
  onSaveWarning: (message) => { test.warnings.push(message) },
})
const frame = () => document.querySelector('iframe')!.contentWindow as Window & typeof globalThis
const player = () => frame().document.querySelector('ruffle-player') as HTMLElement & {
  ruffle(): { callExternalInterface(name: string, ...args: unknown[]): unknown }
}
let restoreWrites: (() => void) | undefined
let restoreReads: (() => void) | undefined
Object.assign(test, {
  awayKey: () => frame().postMessage({ channel: '8bitgo-awayfl-v1', session: new URL(frame().location.href).searchParams.get('session'), type: 'keydown', key: ' ', code: 'Space', keyCode: 32 }, location.origin),
  awayFailWrites: () => { Object.assign(window, { __testAwayQuota: true }) },
  awayResumeWrites: () => { Object.assign(window, { __testAwayQuota: false }); frame().dispatchEvent(new (frame().Event)('focus')) },
  awayFailReads: () => { Object.assign(window, { __testAwayReadFailure: true }) },
  awayResumeReads: () => { Object.assign(window, { __testAwayReadFailure: false }); frame().dispatchEvent(new (frame().Event)('focus')) },
  call: (name: string, ...args: unknown[]) => player().ruffle().callExternalInterface(name, ...args),
  export: async () => (await handle.saveState!()).text(),
  import: async (value: string) => handle.loadState!(new TextEncoder().encode(value).buffer),
  hasLegacy: () => handle.hasLegacyFlashSave?.(),
  storageValues: () => Array.from({ length: localStorage.length }, (_, i) => { const key = localStorage.key(i)!; return [key, localStorage.getItem(key)] }),
  storageKeys: () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)),
  setDiskSlot: (slot: string, value: string) => {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.includes('/flash-frames/') && key.endsWith('/' + slot)) { localStorage.setItem(key, value); return }
    }
    throw new Error('测试槽不存在')
  },
  recover: async () => handle.recoverLegacyFlashSave?.(),
  destroy: () => handle.destroy(),
  identity: () => handle.saveArchiveKey,
  seedLocal: (slot: string, value: string) => {
    const prefix = flashSavePrefix(flashMovieUrl(frame().location.href, 'main.swf'))
    localStorage.setItem(prefix + slot, value)
  },
  failWrites: () => {
    const prototype = Storage.prototype
    const original = prototype.setItem
    prototype.setItem = function (key, value) {
      if (key.includes('/flash-frames/')) throw new DOMException('存储空间已满', 'QuotaExceededError')
      return original.call(this, key, value)
    }
    restoreWrites = () => { prototype.setItem = original }
  },
  resumeWrites: () => { restoreWrites?.(); restoreWrites = undefined },
  failReads: () => {
    const prototype = Storage.prototype
    const original = prototype.getItem
    prototype.getItem = function (key) {
      if (key.includes('/flash-frames/')) throw new DOMException('存储暂不可用', 'SecurityError')
      return original.call(this, key)
    }
    restoreReads = () => { prototype.getItem = original }
  },
  resumeReads: () => { restoreReads?.(); restoreReads = undefined },
  failImportOnce: (target: string) => {
    const proto = Storage.prototype
    const original = proto.setItem
    proto.setItem = function (key, value) {
      if (key.endsWith('/slot1') && value === target) {
        proto.setItem = original
        throw new DOMException('存储空间已满', 'QuotaExceededError')
      }
      return original.call(this, key, value)
    }
    return true
  },
  failRuffleReloadOnce: (afterWrite = false, otherValue?: string, hang = false) => {
    Object.assign(window, { __testReloadWrote: false })
    const win = frame() as Window & { RufflePlayer: { newest(): { createPlayer(): HTMLElement & { ruffle(): object } } } }
    const source = win.RufflePlayer.newest()
    const create = source.createPlayer
    source.createPlayer = function () {
      source.createPlayer = create
      const next = create.call(source)
      const api = next.ruffle()
      Object.defineProperty(next, 'ruffle', { value: () => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop !== 'load') return Reflect.get(target, prop, receiver)
          return async (options: Record<string, unknown>) => {
            if (hang) {
              Object.assign(window, { __testReloadWrote: true })
              return new Promise<void>(() => {})
            }
            if (afterWrite) {
              const playerApi = target as { load(options: Record<string, unknown>): Promise<void>; callExternalInterface?(name: string, value: number): unknown }
              await playerApi.load(options)
              // 模拟新影片已经写过自己的槽，随后启动失败。
              for (let i = 0; i < 100; i++) {
                if (playerApi.callExternalInterface?.('writeProgress', 123) === 123) {
                  Object.assign(window, { __testReloadWrote: true })
                  break
                }
                await new Promise((resolve) => setTimeout(resolve, 20))
              }
              if (otherValue) {
                // 模拟新播放器启动期间另一页更新了同一个槽。
                for (let i = 0; i < localStorage.length; i++) {
                  const key = localStorage.key(i)
                  if (key?.includes('/flash-frames/') && key.endsWith('/slot1')) {
                    localStorage.setItem(key, otherValue)
                    break
                  }
                }
              }
            }
            throw new Error('测试重载失败')
          }
        },
      }) })
      return next
    }
  },
  reloadWrote: () => (window as Window & { __testReloadWrote?: boolean }).__testReloadWrote === true,
  rememberPlayer: () => { Object.assign(window, { __previousFlashPlayer: player() }) },
  samePlayer: () => (window as Window & { __previousFlashPlayer?: HTMLElement }).__previousFlashPlayer === player(),
})
