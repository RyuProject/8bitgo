#!/usr/bin/env node
// 从已校验的 v37 生成独立目录，避免浏览器混用新旧读盘桥。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installPspRangeRoutes, replacePspRangeReadAhead } from './helpers/ppsspp-runtime-patch.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const base = join(root, 'public/ppsspp/v0dbfaca')
const source = join(base, 'v37')
const target = join(base, 'v38')
const read = path => readFileSync(path, 'utf8')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sri = bytes => 'sha256-' + createHash('sha256').update(bytes).digest('base64')
const once = (text, old, replacement) => {
  if (text.split(old).length !== 2) throw new Error('无法唯一定位 ' + old.slice(0, 80))
  return text.replace(old, () => replacement)
}
if (existsSync(target)) throw new Error('不能覆盖已发布目录')
const manifest = JSON.parse(read(join(source, 'runtime.json')))
if (manifest.runtimeGeneration !== 'v37' || manifest.coreAssetGeneration !== 'v37') throw new Error('基线版本不匹配')
for (const [name, expected] of Object.entries(manifest.artifacts)) {
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) throw new Error('基线校验失败 ' + name)
}
const temp = mkdtempSync(join(base, '.v38-stream-'))
const out = join(temp, 'v38')
try {
  cpSync(source, out, { recursive: true })
  const scriptPath = join(out, 'PPSSPPSDL.js')
  const oldScript = read(scriptPath)
  const script = installPspRangeRoutes(replacePspRangeReadAhead(oldScript, read(join(root, 'vendor/ppsspp/range-read-ahead.js'))))
  writeFileSync(scriptPath, script)
  writeFileSync(join(out, 'range-prefetch-worker.js'), readFileSync(join(root, 'vendor/ppsspp/range-prefetch-worker.js')))
  const hostPath = join(out, 'host.js')
  const oldHost = read(hostPath)
  let host = once(oldHost, "script.integrity = '" + sri(Buffer.from(oldScript)) + "'", "script.integrity = '" + sri(Buffer.from(script)) + "'")
  /*
    FAST（0）在游戏读盘没按模拟时间返回时会阻塞整个模拟线程：画面、声音、按键一起冻住，网络每慢一次就卡一次。
    HOST（1）每 0.5ms 模拟时间复查一次，盘没到就让游戏其它线程继续跑。只用于远程流式；
    本地盘和整包下载读盘够快，保留 FAST 的加载速度。
  */
  host = once(host, 'const performanceConfig = (profile) =>', 'const performanceConfig = (profile, streaming) =>')
  host = once(host, 'IOTimingMethod = 0', "IOTimingMethod = ${streaming ? 1 : 0}")
  host = once(host, 'performanceConfig(profile))', 'performanceConfig(profile, !isLocal))')
  host = once(host, `          if (data?.type === 'stats') window.__8bitgoPspRangeBrokerStats = data.stats
        }`, `          if (data?.type === 'stats') window.__8bitgoPspRangeBrokerStats = data.stats
        }
        // 线路表在第一次读盘前交给代理；空闲预取和大缓存只给明确识别的高配桌面设备。
        if (!isLocal) window.__8bitgoPspRangeBrokerWorker.postMessage({
          cmd: 'configure',
          urls: window.__8bitgoPspRangeUrls,
          idleFill: profile.id === 'high-end',
          cacheBytes: (profile.id === 'high-end' ? 96 : 32) * 1024 * 1024,
        })`)
  host = once(host, "      window.__8bitgoPspRangeUrls = [...new Set(rangeUrls.filter((url) => /^https?:\\/\\//i.test(String(url))))]\n",
    "      window.__8bitgoPspRangeUrls = [...new Set(rangeUrls.filter((url) => /^https?:\\/\\//i.test(String(url))))]\n" +
    '      window.__8bitgoPspRangeTotal = Number(remote.size) || 0\n')
  writeFileSync(hostPath, host)
  const indexPath = join(out, 'index.html')
  writeFileSync(indexPath, once(read(indexPath), 'integrity="' + sri(Buffer.from(oldHost)) + '"', 'integrity="' + sri(Buffer.from(host)) + '"'))
  const sourcePath = join(out, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv38 keeps emulation running while a remote disc read is pending, and lets the broker measure, switch and hedge routes.\n')
  manifest.runtimeGeneration = 'v38'
  manifest.coreAssetGeneration = 'v38'
  manifest.rangeReadAheadProfile = 'shared-bounded-multi-route-hedged-v3'
  manifest.rangeBrokerHighEndCacheBytes = 96 * 1024 * 1024
  manifest.rangeIdleFillBlocks = 64
  manifest.rangeAlternateRouteProfile = 'broker-hedge-and-sync-failover-v2'
  manifest.ioTimingProfile = 'remote-host-local-fast-v1'
  delete manifest.artifacts['PPSSPPSDL.wasm.br']
  for (const name of readdirSync(out)) {
    const path = join(out, name)
    if (!statSync(path).isFile() || name === 'runtime.json' || name === 'PPSSPPSDL.wasm.br' || name.endsWith('.br.json')) continue
    const bytes = readFileSync(path)
    manifest.artifacts[name] = { bytes: bytes.length, sha256: hash(bytes) }
  }
  writeFileSync(join(out, 'runtime.json'), JSON.stringify(manifest, null, 2) + '\n')
  renameSync(out, target)
} finally { rmSync(temp, { recursive: true, force: true }) }
