import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  createEjsHostDisconnectRecovery,
  EJS_HOST_DISCONNECT_GRACE_MS,
  EJS_HOST_DISCONNECT_MAX_RECOVERIES,
  EJS_HOST_DISCONNECT_RETRY_COOLDOWN_MS,
} from '../src/emulator/ejsHostDisconnectRecovery.ts'

class FakeClock {
  now = 0
  nextId = 1
  tasks = new Map()

  schedule = (callback, delayMs) => {
    const id = this.nextId++
    this.tasks.set(id, { at: this.now + delayMs, callback })
    return id
  }

  cancel = (id) => this.tasks.delete(id)

  tick = (ms) => {
    const target = this.now + ms
    while (true) {
      const due = [...this.tasks.entries()].filter(([, task]) => task.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.now = due[1].at
      this.tasks.delete(due[0])
      due[1].callback()
    }
    this.now = target
  }
}

function fixture() {
  const clock = new FakeClock()
  const recoveryErrors = []
  const host = {
    owner: true,
    name: 'room',
    emu: { isNetplay: true },
    peerConnections: {},
    created: [],
    createPeerConnection(peerId) {
      const next = { connectionState: 'new', closed: false, close() { this.closed = true } }
      this.peerConnections[peerId] = { pc: next }
      this.created.push({ peerId, pc: next })
      return next
    },
  }
  const recovery = createEjsHostDisconnectRecovery({
    getNetplay: () => host,
    schedule: clock.schedule,
    cancel: clock.cancel,
    now: () => clock.now,
    onRecoveryFailed: (error) => recoveryErrors.push(error),
  })
  const addPeer = (peerId = 'guest-1') => {
    const pc = { connectionState: 'new', closed: false, close() { this.closed = true } }
    host.peerConnections[peerId] = { pc }
    return pc
  }
  return { clock, host, recovery, recoveryErrors, addPeer }
}

function transition(recovery, pc, state) {
  pc.connectionState = state
  recovery.stateChanged(pc, state)
}

let checks = 0
function check(name, fn) {
  fn()
  checks += 1
  console.log(`✅ ${name}`)
}

check('短暂 disconnected 在宽限期内恢复时不会拆连接', () => {
  const { clock, host, recovery, addPeer } = fixture()
  const pc = addPeer()
  transition(recovery, pc, 'disconnected')
  transition(recovery, pc, 'connected')
  clock.tick(EJS_HOST_DISCONNECT_GRACE_MS + 1)
  assert.equal(host.created.length, 0)
  assert.equal(pc.closed, false)
})

check('仅当前活动房主的原连接持续断开才重建一次', () => {
  const { clock, host, recovery, addPeer } = fixture()
  const pc = addPeer()
  transition(recovery, pc, 'disconnected')
  clock.tick(EJS_HOST_DISCONNECT_GRACE_MS - 1)
  assert.equal(host.created.length, 0)
  clock.tick(1)
  assert.equal(host.created.length, 1)
  assert.equal(host.created[0].peerId, 'guest-1')
  assert.equal(pc.closed, true)
  assert.equal(host.peerConnections['guest-1'].pc, host.created[0].pc)
})

check('加入方、退房会话和已替换连接都不会误触发房主恢复', () => {
  for (const mutate of [
    (host) => { host.owner = false },
    (host) => { host.emu.isNetplay = false },
  ]) {
    const { clock, host, recovery, addPeer } = fixture()
    const pc = addPeer()
    mutate(host)
    transition(recovery, pc, 'disconnected')
    clock.tick(EJS_HOST_DISCONNECT_GRACE_MS * 2)
    assert.equal(host.created.length, 0)
  }

  const { clock, host, recovery, addPeer } = fixture()
  const stale = addPeer()
  addPeer()
  transition(recovery, stale, 'disconnected')
  clock.tick(EJS_HOST_DISCONNECT_GRACE_MS * 2)
  assert.equal(host.created.length, 0)
})

check('断网持续时最多有界重建两次，并在连接恢复后重置额度', () => {
  const { clock, host, recovery, addPeer } = fixture()
  let pc = addPeer()
  transition(recovery, pc, 'disconnected')
  clock.tick(EJS_HOST_DISCONNECT_GRACE_MS)
  assert.equal(host.created.length, 1)

  pc = host.peerConnections['guest-1'].pc
  transition(recovery, pc, 'disconnected')
  clock.tick(EJS_HOST_DISCONNECT_RETRY_COOLDOWN_MS)
  assert.equal(host.created.length, 2)

  pc = host.peerConnections['guest-1'].pc
  transition(recovery, pc, 'disconnected')
  clock.tick(EJS_HOST_DISCONNECT_RETRY_COOLDOWN_MS * 2)
  assert.equal(host.created.length, EJS_HOST_DISCONNECT_MAX_RECOVERIES)

  pc = host.peerConnections['guest-1'].pc
  transition(recovery, pc, 'connected')
  transition(recovery, pc, 'disconnected')
  clock.tick(EJS_HOST_DISCONNECT_GRACE_MS)
  assert.equal(host.created.length, 3)
})

check('引擎同步创建新连接失败时保留旧连接映射与生命周期', () => {
  const { clock, host, recovery, recoveryErrors, addPeer } = fixture()
  const pc = addPeer()
  host.createPeerConnection = () => { throw new Error('暂时无法创建 PeerConnection') }
  transition(recovery, pc, 'disconnected')
  clock.tick(EJS_HOST_DISCONNECT_GRACE_MS)
  assert.equal(pc.closed, false)
  assert.equal(host.peerConnections['guest-1'].pc, pc)
  assert.equal(recoveryErrors.length, 1)
})

check('恢复测试守住适配器的异常隔离与真实引擎重建接线', async () => {
  const adapter = await readFile(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
  assert.match(adapter, /try\s*\{\s*onState\?\.\(state\)/)
  assert.match(adapter, /hostDisconnectRecovery\.stateChanged\(pc, state\)/)
  assert.match(adapter, /createPeerConnection\?: \(peerId: string\) => RTCPeerConnection/)
  const engine = await readFile(new URL('../public/emulatorjs/emulator.min.js', import.meta.url), 'utf8')
  assert.match(engine, /"disconnected"===i\.connectionState&&\(this\._dcTimer/)
  assert.match(engine, /delete this\.peerConnections\[t\],setTimeout\(\(\)=>\{this\.createPeerConnection\(t\)\},1500\)/)
})

console.log(`\n${checks} 项通过`)
