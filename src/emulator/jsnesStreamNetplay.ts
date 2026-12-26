import { io, type Socket } from 'socket.io-client'
import { netplayUrlForFrame, fetchIceConfig } from '@/services/netplay'
import { withSignalTimeout } from './netplaySocketHook'
import type { NetplaySession } from './adapters/emulatorjs'
import { hookSeatEvents } from './netplaySeatEvents'
import type { PadAction } from '@/services/padKeys'

/** EmulatorJS 的 NES RetroPad 编号与 jsnes 按键不同，双方串流时统一使用 RetroPad。 */
type NesPadAction = Exclude<PadAction, 'turboA' | 'turboB'>
export const NES_RETRO_INPUT: Readonly<Record<NesPadAction, number>> = {
  b: 0, select: 2, start: 3, up: 4, down: 5, left: 6, right: 7, a: 8,
}
const retroToAction = new Map<number, PadAction>(
  Object.entries(NES_RETRO_INPUT).map(([action, index]) => [index, action as NesPadAction]),
)

/** 部分旧浏览器没有 randomUUID，仍需为房间生成独立的标识。 */
function newRoomIdentity(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

interface Member { socketId?: string; role?: string; userid?: string }
interface Peer {
  pc: RTCPeerConnection
  channel?: RTCDataChannel
  candidates: RTCIceCandidateInit[]
  localCandidates: RTCIceCandidateInit[]
  offerSent?: boolean
  seat: number
  nesCompatible?: boolean
  lockstepReady?: boolean
}
interface StreamOptions {
  canvas: () => HTMLCanvasElement | null
  audio: () => { node: AudioNode; context: AudioContext } | null
  input: (seat: number, action: PadAction, down: boolean) => void
  receive: (stream: MediaStream | null) => void
  release: (seat: number) => void
  nesId: string
  onNesPeer: () => void
  onNesRoom: (roomId: string) => void
  onNesPeerLeft: () => void
}

/**
 * 使用现有 EmulatorJS 房间和 WebRTC 消息格式。跨核心时由房主提供画面与声音，
 * 双方都支持相同 ROM 的 jsnes 时协商逐帧同步，失败后恢复串流。
 */
export class JsnesStreamNetplay {
  private socket?: Socket
  private peers = new Map<string, Peer>()
  private cfg: NetplaySession
  private opts: StreamOptions
  private stream?: MediaStream
  private audioDestination?: MediaStreamAudioDestinationNode
  private audioSource?: AudioNode
  private remote = new MediaStream()
  private closed = false
  private joined = false
  private roomId = ''
  private userId = ''
  private ice: RTCIceServer[] = []
  private spectator: boolean
  private timeout = 0
  private reconnectTimer = 0
  private pending = new Map<string, Promise<void>>()
  private turbo = new Map<PadAction, number>()
  private pressed = new Set<NesPadAction>()
  private lockstep = false
  private savedTracks = new WeakMap<RTCRtpSender, MediaStreamTrack>()
  constructor(cfg: NetplaySession, opts: StreamOptions) {
    this.cfg = cfg
    this.opts = opts
    this.spectator = cfg.role === 'spectator'
  }

  async start() {
    const ice = await fetchIceConfig()
    if (this.closed) return
    this.ice = ice.iceServers
    this.cfg.onIceReady?.(ice.hasTurn)
    const url = netplayUrlForFrame()
    if (!url) return this.fail('联机服务尚未配置')
    const args = withSignalTimeout([url], 8000)
    const socket = io(url, args[1] as Parameters<typeof io>[1])
    this.socket = socket
    hookSeatEvents(socket, e => this.cfg.onSeatEvent?.(e))
    this.cfg.onSpectatorControl?.(on => this.setSpectator(on))
    this.userId = newRoomIdentity()
    this.roomId = this.cfg.mode === 'host' ? newRoomIdentity() : this.cfg.roomId || ''
    this.timeout = window.setTimeout(() => this.fail('联机连接超时'), 30000)
    socket.on('connect', () => {
      if (this.closed) return
      const extra = {
        domain: location.host, game_id: this.cfg.gameId,
        game_slug: this.cfg.gameSlug, room_name: this.cfg.roomName,
        player_name: this.cfg.playerName, userid: this.userId, sessionid: this.roomId,
        ...(this.spectator ? { role: 'spectator' } : {}),
      }
      if (this.cfg.mode === 'host') {
        try { this.stream = this.capture() } catch (error) {
          return this.fail(error instanceof Error ? error.message : '无法采集游戏画面')
        }
        socket.emit('open-room', { extra, maxPlayers: Math.min(2, this.cfg.maxPlayers), password: this.cfg.password || '' },
          (error: string | null) => this.ack(error))
      } else {
        socket.emit('join-room', { extra, password: this.cfg.password || null },
          (error: string | null, users: Record<string, Member>) => {
            if (!error && users) this.cfg.onPlayers?.(Object.keys(users).length)
            this.ack(error)
          })
      }
    })
    socket.on('users-updated', (users: Record<string, Member>) => {
      if (this.closed || !users || typeof users !== 'object') return
      this.cfg.onPlayers?.(Object.keys(users).length)
      if (this.cfg.mode !== 'host') return
      const active = new Set<string>()
      let seat = 0
      for (const [id, member] of Object.entries(users)) {
        const index = member.role === 'spectator' ? -1 : seat++
        if (!member.socketId || id === this.userId) continue
        active.add(member.socketId)
        if (!this.peers.has(member.socketId)) {
          void this.offer(member.socketId, index).catch(() => this.dropPeer(member.socketId!))
        } else {
          const peer = this.peers.get(member.socketId)!
          // 玩家转为观众或换座时先松开旧手柄，避免方向一直按住。
          if (peer.seat > 0 && peer.seat !== index) {
            this.opts.release(peer.seat)
            if (peer.nesCompatible) this.opts.onNesPeerLeft()
            peer.nesCompatible = false
            peer.lockstepReady = false
          }
          const previousSeat = peer.seat
          peer.seat = index
          if (previousSeat !== 1 && index === 1 && peer.channel?.readyState === 'open') {
            peer.channel.send(JSON.stringify({ type: '8bg-nes-hello', id: this.opts.nesId }))
          }
        }
      }
      for (const id of this.peers.keys()) if (!active.has(id)) this.dropPeer(id)
    })
    socket.on('webrtc-signal', (message: { sender?: string; offer?: RTCSessionDescriptionInit; answer?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit; requestRenegotiate?: boolean }) => {
      if (!message?.sender || this.closed) return
      const id = message.sender
      // 信令可能先于上一条异步 SDP 操作到达，按对端串行处理。
      const task = (this.pending.get(id) ?? Promise.resolve()).then(async () => {
        if (this.closed) return
        if (message.requestRenegotiate && this.cfg.mode === 'host') {
          const seat = this.peers.get(id)?.seat ?? -1
          this.dropPeer(id)
          await this.offer(id, seat)
          return
        }
        const peer = this.peers.get(id) ?? this.makePeer(id, -1)
        if (message.offer && this.cfg.mode === 'join') {
          await peer.pc.setRemoteDescription(message.offer)
          await this.flushCandidates(peer)
          const answer = await peer.pc.createAnswer()
          await peer.pc.setLocalDescription(answer)
          this.signal(id, { answer: peer.pc.localDescription })
        } else if (message.answer && this.cfg.mode === 'host') {
          await peer.pc.setRemoteDescription(message.answer)
          await this.flushCandidates(peer)
        } else if (message.candidate) {
          if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(message.candidate)
          else peer.candidates.push(message.candidate)
        }
      }).catch(() => { if (!this.closed) this.cfg.onLinkState?.('failed') })
      this.pending.set(id, task)
      void task.finally(() => { if (this.pending.get(id) === task) this.pending.delete(id) })
    })
    socket.on('data-message', (msg: Record<string, unknown>) => {
      if (msg?.['host-left']) this.fail('房主已离开')
      // EJS 在数据通道不可用时可能通过信令发送按键，正常串流使用数据通道。
    })
    socket.on('room-token', (msg: { token?: string }) => { if (msg?.token) this.cfg.onToken?.(msg.token) })
    socket.on('disconnect', () => { if (!this.closed && this.joined) this.fail('联机连接已断开') })
    socket.on('connect_error', () => this.cfg.onLinkState?.('connecting'))
  }

  private ack(error: string | null) {
    if (this.closed) return
    if (error) return this.fail(error)
    this.joined = true
    window.clearTimeout(this.timeout)
    if (this.cfg.mode === 'join') {
      this.timeout = window.setTimeout(() => this.fail('联机画面连接超时'), 30000)
    }
    this.cfg.onIdentity?.(this.userId)
    this.cfg.onRoom?.(this.roomId, this.cfg.mode === 'host')
  }

  private capture(): MediaStream {
    const canvas = this.opts.canvas()
    if (!canvas?.captureStream) throw new Error('浏览器无法采集游戏画面')
    const stream = canvas.captureStream(30)
    const audio = this.opts.audio()
    if (audio) {
      this.audioDestination = audio.context.createMediaStreamDestination()
      this.audioSource = audio.node
      audio.node.connect(this.audioDestination)
      for (const track of this.audioDestination.stream.getAudioTracks()) stream.addTrack(track)
    }
    return stream
  }

  private signal(id: string, data: object) { this.socket?.emit('webrtc-signal', { target: id, ...data }) }

  private makePeer(id: string, seat: number): Peer {
    const pc = new RTCPeerConnection({ iceServers: this.ice })
    const peer: Peer = { pc, candidates: [], localCandidates: [], seat }
    this.peers.set(id, peer)
    pc.onicecandidate = (e) => {
      if (!e.candidate) return
      if (this.cfg.mode === 'host' && !peer.offerSent) peer.localCandidates.push(e.candidate.toJSON())
      else this.signal(id, { candidate: e.candidate.toJSON() })
    }
    pc.onconnectionstatechange = () => {
      this.cfg.onLinkState?.(pc.connectionState)
      if (this.cfg.mode === 'join' && pc.connectionState === 'connected') {
        window.clearTimeout(this.reconnectTimer)
      }
      if (pc.connectionState === 'failed' && this.cfg.mode === 'join') {
        this.signal(id, { requestRenegotiate: true, reason: 'pc-failed' })
        this.dropPeer(id)
        this.timeout = window.setTimeout(() => this.fail('联机画面重连超时'), 30000)
      } else if (pc.connectionState === 'disconnected' && this.cfg.mode === 'join') {
        window.clearTimeout(this.reconnectTimer)
        this.reconnectTimer = window.setTimeout(() => {
          if (pc.connectionState !== 'disconnected' || this.closed) return
          this.signal(id, { requestRenegotiate: true, reason: 'pc-disconnected' })
          this.dropPeer(id)
          this.timeout = window.setTimeout(() => this.fail('联机画面重连超时'), 30000)
        }, 2500)
      }
    }
    pc.ontrack = (e) => {
      if (this.cfg.mode !== 'join' || this.closed) return
      if (e.track.kind === 'video') {
        window.clearTimeout(this.timeout)
        e.track.onended = () => {
          if (this.closed || this.peers.get(id) !== peer) return
          this.signal(id, { requestRenegotiate: true, reason: 'video-track-ended' })
          this.dropPeer(id)
          this.timeout = window.setTimeout(() => this.fail('联机画面重连超时'), 30000)
        }
      }
      if (!this.remote.getTracks().some(t => t.id === e.track.id)) this.remote.addTrack(e.track)
      this.opts.receive(this.remote)
    }
    pc.ondatachannel = (e) => {
      peer.channel = e.channel
      e.channel.onmessage = ({ data }) => {
        const message = this.nesMessage(data)
        if (!message || this.spectator) return
        if (message.type === 'hello' && message.id === this.opts.nesId) {
          e.channel.send(JSON.stringify({ type: '8bg-nes-hello', id: this.opts.nesId }))
        } else if (message.type === 'room' && typeof message.roomId === 'string'
          && /^[a-f0-9]{16}$/.test(message.roomId)) {
          this.opts.onNesRoom(message.roomId)
        } else if (message.type === 'mode' && message.active === false && this.lockstep) {
          this.opts.onNesPeerLeft()
        }
      }
      e.channel.onopen = () => {
        if (!this.spectator) for (const action of this.pressed) this.transmit(action, true)
      }
    }
    return peer
  }

  private async offer(id: string, seat: number) {
    if (this.closed || this.peers.has(id) || !this.stream) return
    const peer = this.makePeer(id, seat)
    const ch = peer.pc.createDataChannel('inputs', { ordered: true })
    peer.channel = ch
    ch.onmessage = (e) => {
      const current = this.peers.get(id)
      if (!current || current.seat < 1 || current.seat > 1 || typeof e.data !== 'string' || e.data.length > 256) return
      try {
        const message = this.nesMessage(e.data)
        if (message) {
          if (message.type === 'hello' && message.id === this.opts.nesId && !current.nesCompatible) {
            current.nesCompatible = true
            this.opts.onNesPeer()
          } else if (message.type === 'mode' && current.nesCompatible) {
            current.lockstepReady = message.active === true
            if (!current.lockstepReady) this.opts.onNesPeerLeft()
            this.updateMedia(current)
          }
          return
        }
        const m = JSON.parse(e.data) as { index?: number; value?: number }
        if (this.lockstep && current.nesCompatible) return
        const action = retroToAction.get(m.index ?? -1)
        if (action && (m.value === 0 || m.value === 1)) this.opts.input(current.seat, action, m.value === 1)
      } catch { /* 不是手柄消息时忽略 */ }
    }
    ch.onopen = () => {
      if (peer.seat === 1) ch.send(JSON.stringify({ type: '8bg-nes-hello', id: this.opts.nesId }))
    }
    for (const track of this.stream.getTracks()) peer.pc.addTrack(track, this.stream)
    const offer = await peer.pc.createOffer()
    await peer.pc.setLocalDescription(offer)
    this.signal(id, { offer: peer.pc.localDescription })
    peer.offerSent = true
    for (const candidate of peer.localCandidates.splice(0)) this.signal(id, { candidate })
  }

  /** 只识别双方明确支持的 NES 协商消息，旧客户端继续按串流处理。 */
  private nesMessage(data: unknown): { type: string; id?: string; roomId?: string; active?: boolean } | null {
    if (typeof data !== 'string' || data.length > 256) return null
    try {
      const value = JSON.parse(data) as { type?: string; id?: string; roomId?: string; active?: boolean }
      if (value.type === '8bg-nes-hello') return { ...value, type: 'hello' }
      if (value.type === '8bg-nes-room') return { ...value, type: 'room' }
      if (value.type === '8bg-nes-mode') return { ...value, type: 'mode' }
    } catch { /* 普通手柄消息由原有路径处理 */ }
    return null
  }

  sendNesRoom(roomId: string) {
    for (const peer of this.peers.values()) {
      if (peer.seat === 1 && peer.nesCompatible && peer.channel?.readyState === 'open') {
        peer.channel.send(JSON.stringify({ type: '8bg-nes-room', roomId }))
      }
    }
  }

  setLockstep(active: boolean) {
    if (this.cfg.mode === 'join' && active) {
      for (const action of this.pressed) this.transmit(action, false)
      this.pressed.clear()
      for (const timer of this.turbo.values()) window.clearInterval(timer)
      this.turbo.clear()
    }
    this.lockstep = active
    for (const peer of this.peers.values()) {
      if (peer.channel?.readyState === 'open' && (this.cfg.mode === 'join' || peer.nesCompatible)) {
        peer.channel.send(JSON.stringify({ type: '8bg-nes-mode', active }))
      }
      if (this.cfg.mode === 'host') this.updateMedia(peer)
    }
  }

  private updateMedia(peer: Peer) {
    // 两端都接管时才停止传画面，失败后可用同一条连接恢复串流。
    const enabled = !(this.lockstep && peer.lockstepReady && peer.nesCompatible)
    for (const sender of peer.pc.getSenders()) {
      if (!enabled && sender.track) {
        const original = sender.track
        this.savedTracks.set(sender, original)
        void sender.replaceTrack(null).catch(() => {})
      } else if (enabled && this.savedTracks.has(sender)) {
        const original = this.savedTracks.get(sender)!
        this.savedTracks.delete(sender)
        void sender.replaceTrack(original).catch(() => {})
      }
    }
  }

  /** 锁步中断时，之前接收的媒体轨道仍可显示。 */
  showRemote() {
    if (this.remote.getVideoTracks().length) this.opts.receive(this.remote)
  }

  private async flushCandidates(peer: Peer) {
    for (const candidate of peer.candidates.splice(0)) await peer.pc.addIceCandidate(candidate)
  }

  /** 访客的输入直接发给房主，画面由房主的核心生成。 */
  send(action: PadAction, down: boolean) {
    if (this.cfg.mode !== 'join' || this.spectator) return
    if (action === 'turboA' || action === 'turboB') {
      const key = action === 'turboA' ? 'a' : 'b'
      const old = this.turbo.get(action)
      if (down && old === undefined) {
        let on = true
        this.send(key, true)
        this.turbo.set(action, window.setInterval(() => {
          on = !on
          this.send(key, on)
        }, 1000 / 60))
      } else if (!down && old !== undefined) {
        window.clearInterval(old)
        this.turbo.delete(action)
        this.send(key, false)
      }
      return
    }
    if (down) this.pressed.add(action)
    else this.pressed.delete(action)
    this.transmit(action, down)
  }

  private transmit(action: NesPadAction, down: boolean) {
    for (const peer of this.peers.values()) {
      if (peer.channel?.readyState === 'open') {
        peer.channel.send(JSON.stringify({ player: 1, index: NES_RETRO_INPUT[action], value: down ? 1 : 0 }))
        return
      }
    }
  }

  setSpectator(on: boolean) {
    if (on && !this.spectator && this.lockstep) this.opts.onNesPeerLeft()
    if (on && !this.spectator) {
      for (const action of this.pressed) this.transmit(action, false)
      this.pressed.clear()
      for (const timer of this.turbo.values()) window.clearInterval(timer)
      this.turbo.clear()
    }
    this.spectator = on
  }

  private dropPeer(id: string) {
    const peer = this.peers.get(id)
    if (!peer) return
    if (this.cfg.mode === 'host' && peer.seat > 0) {
      this.opts.release(peer.seat)
      if (peer.nesCompatible) this.opts.onNesPeerLeft()
    }
    peer.pc.onconnectionstatechange = null
    peer.pc.close()
    this.peers.delete(id)
    if (this.cfg.mode === 'join') {
      this.remote.getTracks().forEach(track => track.stop())
      this.remote = new MediaStream()
      this.opts.receive(null)
    }
  }

  private fail(message: string) {
    if (this.closed) return
    const joined = this.joined
    this.close()
    if (joined) this.cfg.onHostLeft?.()
    else this.cfg.onConnectionFailed?.(message)
  }

  close() {
    if (this.closed) return
    this.closed = true
    window.clearTimeout(this.timeout)
    window.clearTimeout(this.reconnectTimer)
    for (const timer of this.turbo.values()) window.clearInterval(timer)
    this.turbo.clear()
    for (const id of [...this.peers.keys()]) this.dropPeer(id)
    this.socket?.emit('leave-room')
    this.socket?.disconnect()
    this.socket = undefined
    try { if (this.audioDestination) this.audioSource?.disconnect(this.audioDestination) } catch { /* 音频节点可能已释放 */ }
    this.stream?.getTracks().forEach(t => t.stop())
    this.remote.getTracks().forEach(t => t.stop())
    this.opts.receive(null)
  }
}
