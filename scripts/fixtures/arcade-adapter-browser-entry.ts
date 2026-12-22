import { mount } from '../../src/emulator/adapters/emulatorjs'
import type { RuntimeHandle } from '../../src/emulator/types'
import { loadLocale } from '../../src/locales'
import { getLang } from '../../src/services/lang'
import { arcadeBatteryDirectory } from '../../src/emulator/arcadeBatteryStorage'

type TestWindow = Window & { arcadeTest?: Promise<{ ok: boolean; error?: string }> }
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
type TestManager = {
  getFrameNum?: () => number
  getSaveFilePath?: () => string
  FS?: {
    readFile: (path: string) => Uint8Array
    writeFile: (path: string, bytes: Uint8Array) => void
    mkdir: (path: string) => void
    syncfs: (populate: boolean, done: (error: unknown) => void) => void
  }
}

/** 走站点真实适配器，验证暂停、存档、继续运行与读档都能衔接。 */
async function testAdapter(): Promise<void> {
  await loadLocale(getLang())
  const rom = await fetch('/__arcade_test__/rom')
  if (!rom.ok) throw new Error('无法读取本地测试 ROM')
  const params = new URLSearchParams(location.search)
  const name = params.get('name')
  const core = params.get('core') ?? 'mame-current'
  const biosFixture = params.get('bios') === '1'
  if (!name) throw new Error('缺少测试 ROM 名称')
  const file = new File([await rom.blob()], name, { type: 'application/zip' })
  const container = document.querySelector<HTMLElement>('#player')!
  let handle: RuntimeHandle | undefined
  const managerOf = (host = container) => {
    const frame = host.querySelector('iframe')
    return (frame?.contentWindow as (Window & { EJS_emulator?: { gameManager?: TestManager } }) | null)?.EJS_emulator?.gameManager
  }
  const start = () => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('游戏启动超时')), 75_000)
    handle = mount(container, {
      platform: 'arcade', core, game: file, gameName: name,
      ...(biosFixture ? { biosSet: { name: 'testbios', url: '/__arcade_test__/bios' } } : {}),
      onStart: () => { clearTimeout(timer); resolve() },
      onError: (message) => { clearTimeout(timer); reject(new Error(message)) },
    })
  })
  try {
    await start()
    if (params.get('conflict') === '1') {
      // 两份真实核心共享浏览器存档库，模拟旧标签页晚于新标签页保存。
      const first = managerOf()
      const path = first?.getSaveFilePath?.()
      const firstFs = first?.FS as NonNullable<TestManager['FS']> & { readdir: (path: string) => string[] }
      if (!path || !firstFs) throw new Error('缺少第一份游戏存档路径')
      const parent = path.slice(0, path.lastIndexOf('/'))
      try { firstFs.mkdir(parent) } catch { /* 核心可能已创建目录。 */ }
      const sync = (fs: NonNullable<TestManager['FS']>) => new Promise<unknown>((resolve) => fs.syncfs(false, resolve))
      firstFs.writeFile(path, new Uint8Array([1]))
      const initialError = await sync(firstFs)
      if (initialError) throw new Error('无法写入初始存档：' + String(initialError))
      container.style.width = '49vw'
      container.style.height = '80vh'
      const secondHost = document.createElement('div')
      secondHost.style.cssText = 'position:fixed;top:0;left:50vw;width:49vw;height:80vh'
      document.body.appendChild(secondHost)
      let secondHandle: RuntimeHandle | undefined
      let warnings = 0
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('第二份游戏启动超时')), 75_000)
          secondHandle = mount(secondHost, {
            platform: 'arcade', core, game: file, gameName: name,
            onStart: () => { clearTimeout(timer); resolve() },
            onError: (message) => { clearTimeout(timer); reject(new Error(message)) },
            onSaveWarning: () => warnings++,
          })
        })
        const secondFs = managerOf(secondHost)?.FS as typeof firstFs | undefined
        if (!secondFs || secondFs.readFile(path)[0] !== 1) throw new Error('第二份游戏未读取初始存档')
        firstFs.writeFile(path, new Uint8Array([2]))
        if (await sync(firstFs)) throw new Error('新存档写入失败')
        secondFs.writeFile(path, new Uint8Array([3]))
        if (!await sync(secondFs) || warnings !== 1) throw new Error('旧标签页未报告冲突')
        const backup = secondFs.readdir(parent).find((entry) => entry.startsWith(`${path.split('/').pop()}.local-`) && entry.endsWith('.bak'))
        if (!backup) throw new Error('冲突进度未留下副本')
        const persisted = await new Promise<[number, number]>((resolve, reject) => {
          const request = indexedDB.open('/data/saves')
          request.onerror = () => reject(request.error)
          request.onsuccess = () => {
            const db = request.result
            const tx = db.transaction('FILE_DATA', 'readonly')
            const store = tx.objectStore('FILE_DATA')
            const main = store.get(path)
            const copy = store.get(`${parent}/${backup}`)
            tx.oncomplete = () => { db.close(); resolve([main.result?.contents?.[0], copy.result?.contents?.[0]]) }
            tx.onabort = () => { db.close(); reject(tx.error) }
          }
        })
        if (persisted[0] !== 2 || persisted[1] !== 3) throw new Error('主档或冲突副本未正确落盘')
        console.log('[arcade-test] 双实例存档冲突与副本通过')
      } finally {
        await secondHandle?.finishBeforeLeave?.()
        secondHandle?.destroy()
        await sleep(100)
        secondHost.remove()
      }
    }
    if (params.get('legacy') === '1') {
      const manager = managerOf()
      const fs = manager?.FS
      const parts = manager?.getSaveFilePath?.().split('/')
      if (!fs || !parts || parts.length < 2) throw new Error('缺少游戏内存档路径')
      const [coreDir, filename] = parts.slice(-2)
      const oldPath = `/data/saves/${coreDir}/${filename}`
      try { fs.mkdir(`/data/saves/${coreDir}`) } catch { /* 目录可能已存在。 */ }
      fs.writeFile(oldPath, new Uint8Array([1, 2, 3, 4]))
      await new Promise<void>((resolve, reject) => fs.syncfs(false, (error) => error ? reject(error) : resolve()))
      handle?.destroy()
      handle = undefined
      await sleep(1800)
      const originalConfirm = window.confirm
      let confirmations = 0
      try {
        window.confirm = () => { confirmations++; return true }
        await start()
      } finally { window.confirm = originalConfirm }
      const restored = managerOf()
      const newPath = restored?.getSaveFilePath?.()
      const restoredFs = restored?.FS
      if (confirmations !== 1 || !newPath || !restoredFs ||
          restoredFs.readFile(oldPath).join(',') !== '1,2,3,4' || restoredFs.readFile(newPath).join(',') !== '1,2,3,4') {
        throw new Error('旧游戏内存档迁移未保留两份文件')
      }
    }
    if (!handle?.saveState || !handle.loadState || !handle.setPaused) throw new Error('缺少存档接口')
    if (!handle.saveMetadata?.build?.startsWith(`arcade-core-v1:${core}-`) ||
        !handle.saveMetadata.romFingerprint?.startsWith('arcade-rom-v1:') || !handle.saveArchiveKey) {
      throw new Error('适配器未识别街机核心版本或 ROM 存档身份')
    }
    const frame = container.querySelector('iframe')
    const manager = (frame?.contentWindow as (Window & { EJS_emulator?: { gameManager?: {
      getFrameNum?: () => number; getSaveFilePath?: () => string; FS?: { readFile?: (path: string) => Uint8Array }
      Module?: { pauseMainLoop?: () => void; resumeMainLoop?: () => void }
    } } }) | null)?.EJS_emulator?.gameManager
    const nativePath = manager?.getSaveFilePath?.()
    const expectedDirectory = arcadeBatteryDirectory(core, handle.saveMetadata.romFingerprint)
    if (!nativePath?.startsWith(`${expectedDirectory}/`)) {
      throw new Error(`游戏内存档目录未隔离：${nativePath}`)
    }
    if (params.get('inspect') === '1') console.log('[arcade-test] 核心存档路径', nativePath)
    if (biosFixture) {
      const path = core === 'mame-current' ? '/roms/testbios.zip' : '/testbios.zip'
      const bytes = manager?.FS?.readFile?.(path)
      if (!bytes || bytes.join(',') !== '1,2,3,4' || handle.saveIdentityUncertain) throw new Error('BIOS 身份未绑定')
    }
    await sleep(2500)
    const firstFrame = manager?.getFrameNum?.()
    handle.setPaused(true)
    await sleep(150)
    const saved = await handle.saveState()
    if (!saved?.size) throw new Error('适配器未生成存档')
    handle.setPaused(false)
    await sleep(2500)
    const lastFrame = manager?.getFrameNum?.()
    handle.setPaused(true)
    await sleep(150)
    const progressed = await handle.saveState()
    if (!progressed?.size) throw new Error('运行后未生成存档')
    const difference = (a: Uint8Array, b: Uint8Array) => {
      if (a.length !== b.length) throw new Error('状态长度改变')
      let count = 0
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) count++
      return count
    }
    const original = new Uint8Array(await saved.arrayBuffer())
    const drift = difference(original, new Uint8Array(await progressed.arrayBuffer()))
    if (drift < 32) {
      const canvas = frame?.contentDocument?.querySelector('canvas')
      const gl = canvas?.getContext('webgl2') ?? canvas?.getContext('webgl')
      const rect = canvas?.getBoundingClientRect()
      const parentRect = canvas?.parentElement?.getBoundingClientRect()
      const module = (frame?.contentWindow as (Window & { EJS_emulator?: { Module?: {
        AL?: { currentCtx?: { sources?: Array<{ gain?: { context?: { state?: string } } }> } }
      } } }) | null)?.EJS_emulator?.Module
      const audioStates = module?.AL?.currentCtx?.sources?.map((source) => source.gain?.context?.state)
      throw new Error('游戏状态变化不足 ' + JSON.stringify({ drift, bytes: original.length,
        paused: (frame?.contentWindow as (Window & { EJS_emulator?: { paused?: boolean } }) | null)?.EJS_emulator?.paused,
        canvas: [canvas?.width, canvas?.height], visibility: frame?.contentDocument?.visibilityState,
        glLost: gl?.isContextLost(), rect: rect && [rect.x, rect.y, rect.width, rect.height],
        parent: parentRect && [parentRect.width, parentRect.height], audioStates, firstFrame, lastFrame }))
    }
    await handle.loadState(await saved.arrayBuffer())
    await sleep(150)
    const restored = await handle.saveState()
    if (!restored) throw new Error('读档后无法生成存档')
    const remaining = difference(original, new Uint8Array(await restored.arrayBuffer()))
    if (remaining > Math.max(16, Math.floor(drift / 8))) {
      throw new Error('状态未恢复，运行差异 ' + drift + '，恢复差异 ' + remaining)
    }
    if (params.get('nativeClose') === '1') {
      // 关闭核心才会让部分 MAME 驱动写出 NVRAM，核对实际生成的文件。
      type NativeManager = { Module?: { EmscriptenSendCommand?: (command: string) => void }; FS?: {
        readdir: (path: string) => string[]
        stat: (path: string) => { mode: number; size: number }
        readFile: (path: string) => Uint8Array
        writeFile: (path: string, data: Uint8Array) => void
        syncfs: (populate: boolean, done: (error: unknown) => void) => void
      } }
      const nativeManager = () => (container.querySelector('iframe')?.contentWindow as (Window & {
        EJS_emulator?: { gameManager?: NativeManager }
      }) | null)?.EJS_emulator?.gameManager
      const locate = (fs: NonNullable<NativeManager['FS']>, root: string, depth = 0): string[] => {
        if (depth > 8) return []
        try {
          return fs.readdir(root).filter((part) => part !== '.' && part !== '..').flatMap((part) => {
            const path = `${root}/${part}`
            return (fs.stat(path).mode & 0xf000) === 0x4000 ? locate(fs, path, depth + 1) : [path]
          })
        } catch { return [] }
      }
      const close = async () => {
        const current = nativeManager()
        if (!current?.Module?.EmscriptenSendCommand || !current.FS) throw new Error('核心没有关闭命令接口')
        handle?.setPaused(false)
        current.Module.EmscriptenSendCommand('LOAD_CORE /__8bitgo_mame_session_ended__.missing')
        await sleep(1500)
        return current.FS
      }
      const fs = await close()
      const path = locate(fs, expectedDirectory).find((entry) => /\/nvram\/.*\/nvram$/i.test(entry))
      if (!path) throw new Error('关闭后没有写出 NVRAM')
      const marker = new Uint8Array(fs.readFile(path))
      marker.fill(0x5a, marker.length - 16)
      fs.writeFile(path, marker)
      await new Promise<void>((resolve, reject) => fs.syncfs(false, (error) => error ? reject(error) : resolve()))
      handle?.destroy()
      handle = undefined
      await sleep(4000)
      await start()
      const restoredFs = nativeManager()?.FS
      if (!restoredFs || !restoredFs.readFile(path).every((value, i) => value === marker[i])) throw new Error('原生存档未持久化')
      handle?.setPaused(true)
      await sleep(150)
      const startedClosing = performance.now()
      if (!handle?.finishBeforeLeave) throw new Error('缺少退出前存档接口')
      const leave = handle.finishBeforeLeave()
      if (handle.finishBeforeLeave() !== leave) throw new Error('重复退出没有复用存档流程')
      await leave
      handle?.destroy()
      handle = undefined
      while (container.querySelector('iframe') && performance.now() - startedClosing < 6500) await sleep(50)
      console.log('[arcade-test] 暂停后退出耗时', Math.round(performance.now() - startedClosing))
      // 此处直接读取持久化库，确保测试的是播放器销毁流程写入的内容。
      const persisted = await new Promise<Uint8Array>((resolve, reject) => {
        const request = indexedDB.open('/data/saves')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const db = request.result
          const tx = db.transaction('FILE_DATA', 'readonly')
          const read = tx.objectStore('FILE_DATA').get(path)
          read.onsuccess = () => resolve(new Uint8Array(read.result?.contents ?? []))
          read.onerror = () => reject(read.error)
          tx.oncomplete = () => db.close()
        }
      })
      if (persisted.length !== marker.length || !persisted.subarray(-16).every((value) => value === 0x5a)) {
        throw new Error('播放器退出后未保留核心载入的原生存档')
      }
      console.log('[arcade-test] 原生存档退出、持久化与重启读取通过')
    }
  } finally {
    handle?.destroy()
  }
}

;(window as TestWindow).arcadeTest = testAdapter().then(
  () => ({ ok: true }),
  (error: unknown) => ({ ok: false, error: String(error) }),
)
