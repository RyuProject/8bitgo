import test from 'node:test'
import assert from 'node:assert/strict'
import { Mir2Connection } from './src/network.js?v=mir2-sso-20261216-r14'
import { FrameScanner, parseFramePayload } from './src/protocol.js?v=mir2-sso-20261214-r7'

const originalWebSocket = globalThis.WebSocket

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances = []

  constructor(url) {
    super()
    this.url = url
    this.readyState = FakeWebSocket.CONNECTING
    this.sent = []
    FakeWebSocket.instances.push(this)
  }

  open() {
    this.readyState = FakeWebSocket.OPEN
    this.dispatchEvent(new Event('open'))
  }

  send(frame) {
    assert.equal(this.readyState, FakeWebSocket.OPEN)
    this.sent.push(frame)
  }

  close() {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    this.dispatchEvent(new Event('close'))
  }

  fail() {
    this.readyState = FakeWebSocket.CLOSED
    this.dispatchEvent(new Event('error'))
    this.dispatchEvent(new Event('close'))
  }
}

function messageIds(socket) {
  const scanner = new FrameScanner()
  return socket.sent.flatMap(frame => scanner.feed(frame, {client:true}))
    .map(parseFramePayload)
    .filter(Boolean)
    .map(frame => frame.message.ident)
}

test('preconnected socket sends only protocol negotiation until credentials arrive', () => {
  globalThis.WebSocket = FakeWebSocket
  FakeWebSocket.instances = []
  const client = new Mir2Connection('wss://game.test/mir2/ws')
  try {
    client.preconnect()
    const socket = FakeWebSocket.instances[0]
    assert.equal(socket.readyState, FakeWebSocket.CONNECTING)
    assert.deepEqual(socket.sent, [])

    socket.open()
    assert.deepEqual(messageIds(socket), [2000])

    client.bootstrap('abcdefghij', 'klmnopqrst')
    assert.equal(FakeWebSocket.instances.length, 1, '登录复用已完成握手的 socket')
    assert.deepEqual(messageIds(socket), [2000, 2002], '只有拿到凭据后才发送注册消息')
  } finally {
    client.close()
    globalThis.WebSocket = originalWebSocket
  }
})

test('credentials arriving before WebSocket open are sent on the preconnected socket', () => {
  globalThis.WebSocket = FakeWebSocket
  FakeWebSocket.instances = []
  const client = new Mir2Connection('wss://game.test/mir2/ws')
  try {
    client.preconnect()
    const socket = FakeWebSocket.instances[0]
    client.bootstrap('abcdefghij', 'klmnopqrst')
    assert.equal(FakeWebSocket.instances.length, 1)
    assert.deepEqual(socket.sent, [])

    socket.open()
    assert.deepEqual(messageIds(socket), [2000, 2002])
  } finally {
    client.close()
    globalThis.WebSocket = originalWebSocket
  }
})

test('a failed speculative handshake retries when credentials are ready', () => {
  globalThis.WebSocket = FakeWebSocket
  FakeWebSocket.instances = []
  const client = new Mir2Connection('wss://game.test/mir2/ws')
  const errors = []
  client.addEventListener('error-message', event => errors.push(event.detail))
  try {
    client.preconnect()
    FakeWebSocket.instances[0].fail()
    assert.equal(client.socket, null)
    assert.deepEqual(errors, [], '凭据交换仍在进行时不把预连接失败当成登录失败')

    client.bootstrap('abcdefghij', 'klmnopqrst')
    assert.equal(FakeWebSocket.instances.length, 2)
    FakeWebSocket.instances[1].open()
    assert.deepEqual(messageIds(FakeWebSocket.instances[1]), [2000, 2002])
  } finally {
    client.close()
    globalThis.WebSocket = originalWebSocket
  }
})

test('a preconnect that fails after credentials arrive retries once without resending credentials early', () => {
  globalThis.WebSocket = FakeWebSocket
  FakeWebSocket.instances = []
  const client = new Mir2Connection('wss://game.test/mir2/ws')
  const errors = []
  client.addEventListener('error-message', event => errors.push(event.detail))
  try {
    client.preconnect()
    client.bootstrap('abcdefghij', 'klmnopqrst')
    FakeWebSocket.instances[0].fail()

    assert.equal(FakeWebSocket.instances.length, 2, '在账号凭据已就绪但尚未发送时重连一次')
    assert.deepEqual(errors, [], '第一次预连接失败不打断登录流程')
    assert.deepEqual(FakeWebSocket.instances[0].sent, [], '失败的 socket 没有发出游戏凭据')

    const retry = FakeWebSocket.instances[1]
    retry.open()
    assert.deepEqual(messageIds(retry), [2000, 2002])
  } finally {
    client.close()
    globalThis.WebSocket = originalWebSocket
  }
})

test('pre-authentication connection failures stop after one retry and report an error', () => {
  globalThis.WebSocket = FakeWebSocket
  FakeWebSocket.instances = []
  const client = new Mir2Connection('wss://game.test/mir2/ws')
  const errors = []
  client.addEventListener('error-message', event => errors.push(event.detail))
  try {
    client.preconnect()
    client.bootstrap('abcdefghij', 'klmnopqrst')
    FakeWebSocket.instances[0].fail()
    FakeWebSocket.instances[1].fail()

    assert.equal(FakeWebSocket.instances.length, 2, '只允许一次不带凭据的自动重试')
    assert.equal(errors.length, 1)
    assert.match(errors[0], /无法连接游戏服务器/)
  } finally {
    client.close()
    globalThis.WebSocket = originalWebSocket
  }
})
