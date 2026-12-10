import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isManagedBrotatoEntry, html5SaveBridgeOrigin } from '../src/emulator/adapters/html5.ts'

const page = 'https://8bitgo.com/games/brotato'
for (const entry of ['https://8bitgo-brotato.pages.dev/', 'https://8bitgo-brotato.pages.dev/index.html']) {
  assert.equal(isManagedBrotatoEntry(entry, page), true, `${entry} 应允许 Brotato 的 SDK 直播采集`)
  assert.equal(html5SaveBridgeOrigin(entry, page), 'https://8bitgo-brotato.pages.dev', `${entry} 应允许 Brotato 的云存档桥`)
}
for (const entry of [
  'http://8bitgo-brotato.pages.dev/',
  'https://8bitgo-brotato.pages.dev.evil.example/',
  'https://8bitgo-brotato.pages.dev/other-app/',
  'https://8bitgo-subway-surfers.pages.dev/',
]) {
  assert.equal(isManagedBrotatoEntry(entry, page), false, `${entry} 不得获得 Brotato 的 SDK 直播采集`)
}
assert.equal(html5SaveBridgeOrigin('https://8bitgo-brotato.pages.dev.evil.example/', page), null,
  '仿冒域名不得取得云存档消息权限')

const source = readFileSync(new URL('../src/emulator/adapters/html5.ts', import.meta.url), 'utf8')
assert.match(source, /options\.gameSlug === 'brotato' && isManagedBrotatoEntry\(frameEntry \?\? ''\)/,
  '自动存档与 SDK 直播还要核对游戏 slug，不能只依赖页面域名')
assert.match(source, /'8bitgo-brotato-idbfs-v1'/, '云存档元数据需要独立的 Brotato IDBFS 格式版本')

console.log('Brotato Pages 云存档与 SDK 直播来源校验通过')
