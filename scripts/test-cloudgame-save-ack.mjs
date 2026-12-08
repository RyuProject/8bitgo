import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createCloudGameSaveAck } from '../src/emulator/cloudGameSaveAck.ts'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let sent = 0
const ack = createCloudGameSaveAck(() => { sent++; return true }, 100)
let done = false
const saved = ack.save().then(() => { done = true })
await Promise.resolve()
assert.equal(sent, 1)
assert.equal(done, false, '只发出请求不能算保存成功')
assert.equal(ack.accept({ t: 3, p: 'ok' }), false, '其它协议回包不能误确认存档')
assert.equal(ack.accept({ t: 106, p: 'ok' }), true)
await saved
assert.equal(done, true, '服务端 ok 回包确认后才成功')

await assert.rejects((async () => {
  const failed = createCloudGameSaveAck(() => true, 100)
  const pending = failed.save()
  failed.accept({ t: 106, p: 'err' })
  await pending
})(), /没有保存/)

await assert.rejects((async () => {
  const disconnected = createCloudGameSaveAck(() => false, 100)
  await disconnected.save()
})(), /连接已断开/)

await assert.rejects((async () => {
  const timed = createCloudGameSaveAck(() => true, 5)
  await timed.save()
})(), /超时/)

await assert.rejects((async () => {
  const stopped = createCloudGameSaveAck(() => true, 100)
  const pending = stopped.save()
  stopped.stop('页面已关闭')
  await pending
})(), /页面已关闭/)

const source = readFileSync(new URL('../src/emulator/adapters/cloudgame.ts', import.meta.url), 'utf8')
assert.match(source, /createCloudGameSaveAck/)
assert.match(source, /saveAck\.accept\(m\)/)
assert.match(source, /await saveAck\.save\(\)/)

await delay(1)
console.log('云游戏存档确认：只在服务端返回 ok 后提示成功；拒绝、断线、超时和销毁均明确失败')
