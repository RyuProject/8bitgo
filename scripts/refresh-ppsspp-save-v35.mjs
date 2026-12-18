#!/usr/bin/env node
// 从已发布的 v34 生成新目录。旧目录会被缓存，不能原地修改。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const base = join(root, 'public/ppsspp/v0dbfaca')
const source = join(base, 'v34')
const target = join(base, 'v35')
const temporary = join(base, '.v35-save-build')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sri = (bytes) => 'sha256-' + createHash('sha256').update(bytes).digest('base64')
const read = (path) => readFileSync(path, 'utf8')
const fail = (message) => { throw new Error('PPSSPP v35 生成失败：' + message) }
const replaceOnce = (text, before, after) => {
  if (text.split(before).length !== 2) fail('找不到唯一的替换位置 ' + before.slice(0, 80))
  return text.replace(before, () => after)
}
const replaceSpan = (text, start, end, replacement) => {
  const a = text.indexOf(start)
  const b = text.indexOf(end, a + start.length)
  if (a < 0 || b < 0 || text.indexOf(start, a + start.length) >= 0) fail('无法定位 ' + start)
  return text.slice(0, a) + replacement + text.slice(b)
}

if (existsSync(target) || existsSync(temporary)) fail('目标或暂存目录已存在，请先检查')
const baseline = JSON.parse(read(join(source, 'runtime.json')))
if (baseline.runtimeGeneration !== 'v34' || baseline.coreAssetGeneration !== 'v34') fail('基线代次不匹配')
for (const [name, artifact] of Object.entries(baseline.artifacts)) {
  // v34 的说明文字在生成清单后追加过，不参与运行时校验。
  if (name === 'SOURCE.txt') continue
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== artifact.bytes || hash(bytes) !== artifact.sha256) fail(name + ' 与基线清单不符')
}
const helper = read(join(root, 'vendor/ppsspp/web-save-bridge.js')).replace(/^export /gm, '')
cpSync(source, temporary, { recursive: true })
try {
  const hostPath = join(temporary, 'host.js')
  let host = read(hostPath)
  host = replaceOnce(host, "  'use strict'\n", "  'use strict'\n\n" + helper + '\n')
  host = replaceOnce(host, "  let nativePending = null\n", "  let nativePending = null\n  let saveOperations = null\n  let lastSaveWarning = ''\n")
  host = replaceSpan(host, '  let syncPromise = null\n', '  const safeName =', [
    "  const saveWarning = (message, error) => {",
    "    if (error) console.warn('[ppsspp]', message, error)",
    "    if (message === lastSaveWarning) return",
    "    lastSaveWarning = message",
    "    post('save-warning', { error: message })",
    "  }",
    "  const persistence = createPspPersistence({",
    "    getFs: () => FS, enabled: () => saveSyncEnabled, warn: saveWarning,",
    "  })",
    "  const syncSaves = (force = false) => {",
    "    if (saveOperations?.busy && !force) return Promise.resolve(false)",
    "    return persistence.sync()",
    "  }",
    "",
  ].join('\n'))
  host = replaceSpan(host, '  const nativeCommand =', '  const walkFiles =', [
    "  const nativeCommand = (command) => new Promise((resolve, reject) => {",
    "    if (nativePending) {",
    "      reject(new Error('PPSSPP 正在处理另一个存档操作'))",
    "      return",
    "    }",
    "    const enqueue = window.Module?.__ppssppBridgeSetCommand",
    "    if (typeof enqueue !== 'function') {",
    "      reject(new Error('PPSSPP 核心没有加载存档/改键桥'))",
    "      return",
    "    }",
    "    let markIdle",
    "    const idle = new Promise((done) => { markIdle = done })",
    "    const timer = window.setTimeout(() => {",
    "      // 超时后仍等待原生回调，不能让迟到的结果完成下一次操作。",
    "      reject(Object.assign(new Error('PPSSPP 存档操作超时，正在等待核心结束'), { uncertain: true }))",
    "    }, NATIVE_TIMEOUT_MS)",
    "    nativePending = {",
    "      idle,",
    "      finish(status) {",
    "        window.clearTimeout(timer)",
    "        nativePending = null",
    "        markIdle()",
    "        if (status > 0) resolve()",
    "        else reject(new Error(status === -2 ? 'PPSSPP 正在处理另一个存档操作' : 'PPSSPP 存档操作失败'))",
    "      },",
    "    }",
    "    let accepted",
    "    try { accepted = enqueue(command) } catch (error) {",
    "      window.clearTimeout(timer)",
    "      nativePending = null",
    "      markIdle()",
    "      reject(error)",
    "      return",
    "    }",
    "    if (!accepted) {",
    "      window.clearTimeout(timer)",
    "      nativePending = null",
    "      markIdle()",
    "      reject(new Error('PPSSPP 命令队列正忙'))",
    "    }",
    "  })",
    "",
  ].join('\n'))
  host = replaceSpan(host, '  const walkFiles =', '  const encodeState =', '')
  host = replaceOnce(host, '      version: 1,\n      game: saveIdentity,',
    '      version: 2,\n      checksum: pspStateChecksum(bytes),\n      game: saveIdentity,')
  host = replaceOnce(host, '    const state = bytes.slice(magic.byteLength + 4 + headerSize)',
    '    const state = bytes.subarray(magic.byteLength + 4 + headerSize)')
  host = replaceOnce(host, '      header?.version !== 1 ||', '      (header?.version !== 1 && header?.version !== 2) ||')
  host = replaceOnce(host, '      Number(header?.size) !== state.byteLength ||',
    '      Number(header?.size) !== state.byteLength ||\n      (header.version === 2 && header.checksum !== pspStateChecksum(state)) ||')
  host = replaceSpan(host, '  const exportState =', '  const start = async', [
    "  saveOperations = createPspSaveOperations({",
    "    getFs: () => FS, root: SAVE_ROOT, maxBytes: MAX_STATE_BYTES,",
    "    nativeCommand, nativeIdle: () => nativePending?.idle || Promise.resolve(),",
    "    beforeOperation: persistence.idle,",
    "    encode: encodeState, decode: decodeState, sync: () => syncSaves(true), warn: saveWarning,",
    "    disableSync: () => { saveSyncEnabled = false },",
    "  })",
    "  const exportState = () => saveOperations.exportState()",
    "  const importState = (data) => saveOperations.importState(data)",
    "  window.__8bitgoPspShutdown = async () => {",
    "    window.clearInterval(syncTimer)",
    "    if (!await waitPspDeadline(saveOperations.idle(), 3500, false)) return false",
    "    // 先让核心处理已排队的存档命令，再暂停主循环并冲刷记忆棒。",
    "    try { window.Module?.pauseMainLoop?.() } catch { /* 核心可能尚未启动 */ }",
    "    return syncSaves(true)",
    "  }",
    "",
  ].join('\n'))
  host = replaceOnce(host, "  window.addEventListener('pagehide', () => {",
    "  document.addEventListener('visibilitychange', () => {\n" +
    "    // 手机浏览器进入后台后可能冻结页面，提前写出尚未落盘的记忆棒。\n" +
    "    if (document.visibilityState === 'hidden') void syncSaves()\n" +
    "  })\n\n  window.addEventListener('pagehide', () => {")
  host = replaceSpan(host, '        const idbfs = FS.filesystems?.IDBFS\n', '      }],\n', [
    "        const idbfs = FS.filesystems?.IDBFS",
    "        if (!idbfs) throw new Error('PPSSPP 核心缺少 IDBFS，无法加载和保存进度')",
    "        const guardReady = installPspIdbfsGuard(idbfs, saveWarning)",
    "        FS.mkdirTree(SAVE_ROOT)",
    "        FS.mount(idbfs, {}, SAVE_ROOT)",
    "        addRunDependency('8bitgo-ppsspp-idbfs')",
    "        let populated = false",
    "        const populateTimer = window.setTimeout(() => {",
    "          if (populated) return",
    "          populated = true",
    "          // 迟到的读取仍可能改写内存文件系统，所以不放行核心启动。",
    "          fail('读取 PSP 本地存档超时，请重新打开游戏。')",
    "        }, 20000)",
    "        const finishPopulate = (error) => {",
    "          if (populated) return",
    "          populated = true",
    "          window.clearTimeout(populateTimer)",
    "          try {",
    "            saveSyncEnabled = !error && guardReady",
    "            if (!saveSyncEnabled) saveWarning('PSP 本地存档读取失败，本局不会写回浏览器。请导出即时存档。', error)",
    "            for (const directory of MEMSTICK_DIRS) FS.mkdirTree(SAVE_ROOT + '/' + directory)",
    "            for (const relative of MEMSTICK_SEED_FILES) {",
    "              const path = SAVE_ROOT + '/' + relative",
    "              try { FS.stat(path) } catch { FS.writeFile(path, new Uint8Array()) }",
    "            }",
    "          } catch (directoryError) {",
    "            saveSyncEnabled = false",
    "            saveWarning('无法准备 PSP 记忆棒，本局不会写回浏览器。请导出即时存档。', directoryError)",
    "          } finally {",
    "            removeRunDependency('8bitgo-ppsspp-idbfs')",
    "          }",
    "        }",
    "        try { FS.syncfs(true, finishPopulate) } catch (error) { finishPopulate(error) }",
    "",
  ].join('\n'))
  writeFileSync(hostPath, host)
  const indexPath = join(temporary, 'index.html')
  const index = replaceOnce(read(indexPath),
    '<script src="host.js" integrity="' + sri(readFileSync(join(source, 'host.js'))) + '" crossorigin="anonymous"></script>',
    '<script src="host.js" integrity="' + sri(Buffer.from(host)) + '" crossorigin="anonymous"></script>')
  writeFileSync(indexPath, index)
  const sourcePath = join(temporary, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv35 preserves current-game save slots, serializes Memory Stick persistence and waits for a bounded flush when closing the frame.\n')
  const manifest = { ...baseline, runtimeGeneration: 'v35', coreAssetGeneration: 'v35', savePersistenceProfile: 'tracked-slots-and-idbfs-v1', artifacts: { ...baseline.artifacts } }
  for (const name of Object.keys(manifest.artifacts)) {
    const bytes = readFileSync(join(temporary, name))
    manifest.artifacts[name] = { bytes: bytes.length, sha256: hash(bytes) }
  }
  writeFileSync(join(temporary, 'runtime.json'), JSON.stringify(manifest, null, 2) + '\n')
  renameSync(temporary, target)
} catch (error) {
  rmSync(temporary, { recursive: true, force: true })
  throw error
}
console.log('✓ PPSSPP v35 已生成')
