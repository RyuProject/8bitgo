import { placeMameContent } from '../../src/emulator/mameContentPath'
import { arcadeStateShape, createArcadeStateLoader, snapshotEjsManagerState } from '../../src/emulator/ejsState'
import { decodeSaveArchive, encodeSaveArchive } from '../../src/emulator/saveEnvelope'

interface Runtime {
  FS: {
    mkdirTree(path: string): void
    mkdir(path: string): void
    readFile(path: string): Uint8Array
    writeFile(path: string, bytes: Uint8Array | string): void
    unlink(path: string): void
    analyzePath(path: string): { exists: boolean }
  }
  EmulatorJSGetState?: () => Uint8Array
  callMain(args: string[]): unknown
  resumeMainLoop(): void
  cwrap(name: string, result: string, args: string[]): (...args: (string | number)[]) => unknown
}

declare const EJS_Runtime: (options: unknown) => Promise<Runtime>
type TestWindow = Window & { arcadeTest?: Promise<{ ok: boolean; error?: string }> }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 比较暂停时的快照，避免把游戏自然推进产生的差异误当成读档失败。 */
function distance(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) throw new Error('快照长度改变')
  let different = 0
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) different++
  return different
}

async function testCoreState(): Promise<void> {
  const name = new URLSearchParams(location.search).get('name')
  const params = new URLSearchParams(location.search)
  const core = params.get('core') ?? 'mame-current'
  const audio = params.get('audio') === '1'
  const audioSync = params.get('sync') !== '0'
  if (!name || !/^[a-z0-9_-]+\.zip$/i.test(name)) throw new Error('街机 ROM 文件名无效')
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 480
  document.body.appendChild(canvas)
  let loader: ReturnType<typeof createArcadeStateLoader> | undefined
  const logs: string[] = []
  const record = (line: string) => {
    if (!line) return
    logs.push(line.slice(0, 300))
    if (logs.length > 100) logs.shift()
    loader?.observe(line)
  }
  const mod = await EJS_Runtime({
    noInitialRun: true, canvas, parent: document.body, callbacks: {},
    locateFile: () => '/core.wasm', print: record, printErr: record,
  })
  mod.FS.mkdirTree('/home/web_user/.config/retroarch')
  mod.FS.mkdirTree('/data/saves')
  mod.FS.writeFile('/home/web_user/.config/retroarch/retroarch.cfg',
    `savefile_directory = "/data/saves"\nvideo_driver = "gl"\naudio_enable = "${audio ? 'true' : 'false'}"\naudio_sync = "${audioSync ? 'true' : 'false'}"\n`)
  const rom = await fetch('/rom')
  if (!rom.ok) throw new Error('无法读取测试 ROM')
  mod.FS.writeFile('/' + name, new Uint8Array(await rom.arrayBuffer()))
  const content = core === 'mame-current'
    ? placeMameContent({ fileName: name, gameManager: { fileName: name, FS: mod.FS } }) : name
  if (!content) throw new Error('无法准备 MAME 内容目录')
  if (core === 'mame-current' && mod.FS.analyzePath('/' + name).exists) throw new Error('MAME ROM 未通过移动方式释放原路径')
  try { mod.callMain(['-v', '/' + content]) } catch (error) { if (error !== 'unwind') throw error }
  mod.resumeMainLoop()
  const toggle = mod.cwrap('toggleMainLoop', 'null', ['number'])
  const info = mod.cwrap('save_state_info', 'string', [])
  const load = mod.cwrap('load_state', 'number', ['string', 'number'])
  const manager = {
    Module: mod,
    functions: { saveStateInfo: () => String(info()) },
    getState: () => {
      if (!mod.EmulatorJSGetState) throw new Error('缺少新版快照接口')
      return mod.EmulatorJSGetState()
    },
  }
  const take = async () => {
    const blob = snapshotEjsManagerState(manager, true)
    if (!blob) throw new Error('核心没有生成快照')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    if (arcadeStateShape(bytes).kind !== 'rastate') throw new Error('快照结构异常')
    return bytes
  }
  try {
    await sleep(2500)
    toggle(0)
    await sleep(150)
    const saved = await take()
    const stable = await take()
    if (distance(saved, stable) > 16) throw new Error('暂停后快照仍在变化')
    toggle(1)
    await sleep(2500)
    toggle(0)
    await sleep(150)
    const progressed = await take()
    const drift = distance(saved, progressed)
    if (drift < 32) throw new Error('游戏状态变化不足，请使用运行中持续变化的 ROM')
    const coordinate = { runtime: 'emulatorjs', gameSlug: 'browser-test', slot: 0 }
    const archive = await encodeSaveArchive(saved, coordinate,
      { core, format: 'emulatorjs-state' }, Date.now(), { compressArcade: true })
    const decoded = await decodeSaveArchive(archive, coordinate)
    let failed = false
    loader = createArcadeStateLoader({
      write: (path, bytes) => mod.FS.writeFile(path, bytes),
      remove: (path) => mod.FS.unlink(path),
      submit: (path) => { if (load(path, 1) !== 1) throw new Error('读档提交失败') },
      onFailure: () => { failed = true },
      onRead: () => { toggle(0) },
      schedule: (fn) => window.setTimeout(fn, 15_000),
      cancel: (timer) => window.clearTimeout(timer),
    })
    toggle(1)
    const result = await loader.load(decoded.payload)
    await sleep(150)
    if (result !== 'read' || failed) throw new Error('核心未能读取存档')
    const restored = await take()
    const remaining = distance(saved, restored)
    // 恢复时核心可能更新少量计时字段，差异应远小于运行期间的变化。
    if (remaining > Math.max(16, Math.floor(drift / 8))) {
      throw new Error(`状态未恢复，运行差异 ${drift}，恢复差异 ${remaining}`)
    }
    console.log(`街机快照 ${saved.length} 字节，运行差异 ${drift}，恢复差异 ${remaining}`)
  } catch (error) {
    throw new Error(`${String(error)}，核心日志 ${logs.filter((line) => /state|failed|error/i.test(line)).slice(-8).join(' / ')}`)
  } finally {
    loader?.dispose()
  }
}

;(window as TestWindow).arcadeTest = testCoreState().then(
  () => ({ ok: true }),
  (error: unknown) => ({ ok: false, error: String(error) }),
)
