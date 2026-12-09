import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { isValidPlatformBiosKey } from '../server/src/platform-bios-key.js'
import { CACHE } from '../server/src/cache.js'
import { classifyPlatformBiosProbe } from '../src/admin/platformBiosProbe.ts'

const read = (relativePath) => readFile(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')
const [panel, platforms, route, service] = await Promise.all([
  read('../src/admin/PlatformBiosPanel.tsx'),
  read('../src/data/platforms.ts'),
  read('../server/src/routes/platform-bios.js'),
  read('../src/services/platformBios.ts'),
])

assert.doesNotMatch(panel, /\{\s*id:\s*'gba',/, 'GBA 不再需要平台级 BIOS：mGBA 与 gbajs2-fix 都使用内置 HLE BIOS')
assert.match(panel, /accept=\{r\.accept \?\? \(r\.id === 'symbian' \? '\.rom' : undefined\)\}/)
assert.match(panel, /直接打开或下载成功不代表页面脚本能读取 BIOS 字节/)
assert.doesNotMatch(panel, /取不到文件（404 或不可达）/)
assert.match(platforms, /id:\s*'gba'/, 'GBA 平台数据必须仍存在，否则管理行会被过滤')
assert.equal(isValidPlatformBiosKey('gba'), true, '服务端必须接受 GBA 平台级绑定')
assert.equal(CACHE.bios, 'no-store', 'BIOS 映射必须绕过浏览器和边缘缓存，避免刷新恢复旧绑定')
assert.match(route, /platformBiosRouter\.get\('\/map', getPlatformBiosMap\)/, '后台必须使用新的映射读取路径，避开已有边缘缓存')
assert.match(route, /publicApi\(res, CACHE\.bios\)/, 'BIOS 映射接口必须使用专用的 no-store 缓存策略')
assert.match(service, /\.get<PlatformBiosMap>\('\/api\/platform-bios\/map'\)/)
assert.match(service, /cacheRevision/, '写入绑定后必须隔离写入前发出的旧 GET')
assert.match(service, /updatePlatformBiosBinding\(platform, objectKey\)/)

assert.equal(classifyPlatformBiosProbe({ url: 'https://cdn.example/bios.bin', certain: true }), 'ok')
assert.equal(classifyPlatformBiosProbe({ url: '', certain: true, reason: 'http', status: 404 }), 'missing')
assert.equal(classifyPlatformBiosProbe({ url: '', certain: true, reason: 'http', status: 410 }), 'missing')
assert.equal(classifyPlatformBiosProbe({ url: '', certain: true, reason: 'http', status: 400 }), 'rejected')
assert.equal(classifyPlatformBiosProbe({ url: '', certain: true, reason: 'html' }), 'rejected')
assert.equal(classifyPlatformBiosProbe({ url: '', certain: false, reason: 'network' }), 'unconfirmed')
assert.equal(classifyPlatformBiosProbe({ url: '', certain: false, reason: 'timeout' }), 'unconfirmed')

console.log('不再显示无用途的 GBA BIOS 管理行；其它平台 BIOS 探测与服务端绑定校验通过')
