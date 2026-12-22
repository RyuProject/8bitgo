import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { extOf, resolveRuntime } from '../src/emulator/registry.ts'

const pc98Rom = 'https://assets.8bitgo.com/roms/dos/mtower.ja.fdi.8bg?romv=abc123'
assert.equal(extOf(pc98Rom), 'fdi', '8BG URL 必须保留 PC-98 FDI 的内层扩展名')
assert.equal(resolveRuntime({ platform: 'dos', ext: 'fdi', runtimeOverride: 'emulatorjs' })?.id, 'jsdos',
  'FDI 格式必须压过旧的 EmulatorJS 逐游戏覆盖')
assert.equal(extOf('https://assets.8bitgo.com/roms/dos/game.ja.hdi.8bg?romv=abc123'), 'hdi',
  '8BG URL 必须保留 PC-98 HDI 的内层扩展名')
assert.equal(resolveRuntime({ platform: 'dos', ext: 'hdi', runtimeOverride: 'emulatorjs' })?.id, 'jsdos',
  'HDI 格式必须压过旧的 EmulatorJS 逐游戏覆盖')
assert.equal(resolveRuntime({ platform: 'dos', dosPc98: true, runtimeOverride: 'emulatorjs' })?.id, 'jsdos',
  'PC-98 后台标记必须压过旧的 EmulatorJS 逐游戏覆盖')
assert.equal(resolveRuntime({ platform: 'dos', ext: 'zip' })?.id, 'jsdos',
  '普通 DOS 文件继续由 DOS 专用运行时处理')

const detailPage = readFileSync(new URL('../src/pages/GameDetailPage.tsx', import.meta.url), 'utf8')
assert.match(detailPage, /dosPc98: Boolean\(game\.dosPc98\)/,
  '详情页需要把数据库的 PC-98 标记传入运行时选择')
const player = readFileSync(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url), 'utf8')
assert.match(player, /ext: extOf\(romUrl\),\s+dosPc98,/,
  '播放器重新解析运行时时必须保留 PC-98 标记')

console.log('PC-98 DOS 运行时选择回归通过 ✅')
