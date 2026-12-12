import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// 先让页面级首读失败，再模拟开局重试拿到映射；这覆盖「玩家刚进详情页就点击开始」的竞态。
globalThis.__viteEnv = {
  VITE_API_URL: 'same-origin',
  VITE_ROM_BASE_URL: 'https://assets.8bitgo.com',
}
let requests = 0
globalThis.fetch = async (input) => {
  assert.equal(String(input), '/api/platform-bios/map')
  requests++
  if (requests === 1) throw new TypeError('temporary network failure')
  return new Response(JSON.stringify({
    arcade: 'roms/bios/neogeo.zip',
    'bios:pgm': 'roms/bios/pgm.zip',
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

const bios = await import('../src/services/platformBios.ts')
await bios.fetchPlatformBios()
assert.equal(bios.biosSetUrlSync('pgm'), '', '页面首读失败时同步读必须明确为空')

const resolved = await bios.resolvePlatformBiosForStartup('arcade')
assert.equal(requests, 2, '开局必须绕过短退避重试 BIOS 映射')
assert.equal(resolved.mapLoaded, true)
assert.ok(resolved.url.includes('neogeo.zip'), '启动解析应返回平台 BIOS 地址')
assert.ok(bios.biosSetUrlSync('pgm').includes('pgm.zip'), '启动重试后应能同步取到 PGM BIOS 地址')

const player = await readFile(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
const resolveAt = player.indexOf("await resolvePlatformBiosForStartup('arcade')")
const mountAt = player.indexOf('handle = mount(host, {', resolveAt)
assert.ok(resolveAt >= 0 && mountAt > resolveAt, '街机必须先解析 BIOS 映射，再挂载模拟器')
const startupGuard = player.slice(player.lastIndexOf('const needsArcadeBiosMap', resolveAt), resolveAt)
assert.match(startupGuard, /session\.runtime\.id === 'emulatorjs'/)
assert.match(startupGuard, /session\.platform === 'arcade'/)
assert.match(startupGuard, /!arcadeNoBiosRef\.current/, '已确认无需 BIOS 的街机不应等待映射')

console.log('街机开局会先恢复 BIOS 映射，PGM BIOS 在映射成功后可同步注入')
