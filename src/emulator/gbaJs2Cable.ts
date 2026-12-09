/**
 * 把两台 gbajs2-fix 核心接成一条本地 GBA 电缆。
 *
 * 网络只交换按帧输入；两台核心在同一浏览器内锁步推进，串口在帧边界原子结算，
 * 避免 WebRTC 延迟或核心的单机超时逻辑把同一次传输算成不同结果。
 */
export interface GbaJs2LinkCore {
  io: {
    registers: Uint16Array
    SIODATA32_LO: number
    SIODATA32_HI: number
    SIODATA8: number
    SIOMLT_SEND: number
    SIOCNT: number
    RCNT: number
    JOYCNT: number
    JOY_RECV: number
    JOY_TRANS: number
    JOYSTAT: number
    store16(offset: number, value: number): void
  }
  sio: {
    SIO_NORMAL_8: number
    SIO_NORMAL_32: number
    SIO_MULTI: number
    SIO_UART: number
    SIO_GPIO: number
    SIO_JOYBUS: number
    mode: number
    sd: boolean
    irq: boolean
    nextEvent: number
    normal: { busy: boolean; irq: boolean }
    multiplayer: { baud: number; si: number; id: number; error: number; busy: number; send: number; states: number[] }
    linkLayer: null | { setBaud(baud: number): void; startMultiplayerTransfer(): void }
    setMode(mode: number): void
    setClockPin(high: boolean): void
    writeSIOCNT(value: number): void
    writeRCNT(value: number): number
    updateTimers(): void
    read(slot: number): number
  }
  irq: { IRQ_SIO: number; raiseIRQ(type: number): void }
}

export interface GbaJs2Cable {
  settleFrame(): 'idle' | 'waiting' | 'transferred' | 'failed'
  readonly failureReason: string | null
  destroy(): void
}

type Mode = 'normal8' | 'normal32'
type Payload = { mode: Mode; data: number; clock: number; baud: number }
type Original = {
  setMode: GbaJs2LinkCore['sio']['setMode']
  writeSIOCNT: GbaJs2LinkCore['sio']['writeSIOCNT']
  writeRCNT: GbaJs2LinkCore['sio']['writeRCNT']
  updateTimers: GbaJs2LinkCore['sio']['updateTimers']
  store16: GbaJs2LinkCore['io']['store16']
  linkLayer: GbaJs2LinkCore['sio']['linkLayer']
}

const WORD_MASK = 0xffff
const MAX_PENDING_FRAMES = 360
const JOY_BUS_REGISTERS = new Set([0x140, 0x150, 0x152, 0x154, 0x156, 0x158])

function normalPayload(core: GbaJs2LinkCore, mode = core.sio.mode, controlValue?: number): Payload | null {
  const { io, sio } = core
  if (mode !== sio.SIO_NORMAL_8 && mode !== sio.SIO_NORMAL_32) return null
  const control = controlValue ?? io.registers[io.SIOCNT >> 1] ?? 0
  let data: number
  if (mode === sio.SIO_NORMAL_8) {
    data = (io.registers[io.SIODATA8 >> 1] ?? 0) & 0xff
  } else {
    data = ((io.registers[io.SIODATA32_LO >> 1] ?? 0) | ((io.registers[io.SIODATA32_HI >> 1] ?? 0) << 16)) >>> 0
  }
  return { mode: mode === sio.SIO_NORMAL_8 ? 'normal8' : 'normal32', data, clock: control & 1, baud: (control >> 1) & 1 }
}

function writeNormalPayload(core: GbaJs2LinkCore, value: number) {
  const { io, sio } = core
  if (sio.mode === sio.SIO_NORMAL_8) {
    const index = io.SIODATA8 >> 1
    io.registers[index] = (io.registers[index] & 0xff00) | (value & 0xff)
  } else {
    io.registers[io.SIODATA32_LO >> 1] = value & WORD_MASK
    io.registers[io.SIODATA32_HI >> 1] = (value >>> 16) & WORD_MASK
  }
}

/** 连接两份真正的 gbajs2-fix SIO；该核心原生只有一个 multiplayer linkLayer 钩子。 */
export function attachGbaJs2Cable(first: GbaJs2LinkCore, second: GbaJs2LinkCore): GbaJs2Cable {
  const cores = [first, second] as const
  if (first === second || first.sio === second.sio) throw new Error('GBA 电缆需要两份互相独立的 gbajs2-fix 核心')

  const originals = cores.map((core) => ({
    setMode: core.sio.setMode,
    writeSIOCNT: core.sio.writeSIOCNT,
    writeRCNT: core.sio.writeRCNT,
    updateTimers: core.sio.updateTimers,
    store16: core.io.store16,
    linkLayer: core.sio.linkLayer,
  })) as [Original, Original]

  let destroyed = false
  let failureReason: string | null = null
  let unsupportedProtocol: 'UART' | 'GPIO' | 'JoyBus' | 'RFU' | null = null
  let unsupportedActivity = false
  let pendingFrames = 0
  let multiStarted = false
  let multiSend: [number, number] = [0xffff, 0xffff]
  const normalOutbox: [Payload | null, Payload | null] = [null, null]
  let gpioClockEdges = 0

  const unsupported = (protocol: NonNullable<typeof unsupportedProtocol>) => {
    unsupportedProtocol = protocol
    unsupportedActivity = true
  }

  const restoreNormal = (send: number, receive: number) => {
    const payload = normalOutbox[send]
    const peer = normalOutbox[receive]
    if (!payload || !peer) return false
    if (payload.mode !== peer.mode || payload.baud !== peer.baud || payload.clock === peer.clock) return false
    for (const port of cores) {
      const outgoing = normalOutbox[cores.indexOf(port)]
      if (!outgoing) return false
      writeNormalPayload(port, normalOutbox[cores.indexOf(port) === send ? receive : send]!.data)
      port.sio.normal.busy = false
      port.sio.nextEvent = 0
      if (port.sio.normal.irq) port.irq.raiseIRQ(port.irq.IRQ_SIO)
    }
    normalOutbox[0] = null
    normalOutbox[1] = null
    pendingFrames = 0
    return true
  }

  for (let index = 0; index < cores.length; index++) {
    const core = cores[index]
    const seat = index as 0 | 1
    const sio = core.sio
    const original = originals[index]
    sio.linkLayer = {
      setBaud: () => {},
      startMultiplayerTransfer: () => {
        if (seat !== 0) {
          unsupported('RFU')
          return
        }
        if (!multiStarted) {
          multiStarted = true
          multiSend = [
            core.io.registers[core.io.SIOMLT_SEND >> 1] ?? 0xffff,
            cores[1].io.registers[cores[1].io.SIOMLT_SEND >> 1] ?? 0xffff,
          ]
          const slave = cores[1].sio
          slave.multiplayer.busy = 0x80
          slave.multiplayer.error = 0
          slave.multiplayer.send = multiSend[1]
          slave.multiplayer.states = [0xffff, 0xffff, 0xffff, 0xffff]
          slave.nextEvent = 0
          slave.setClockPin(false)
        }
      },
    }
    sio.multiplayer.id = seat
    sio.multiplayer.si = seat === 0 ? 0 : 0x0004
    sio.multiplayer.error = 0
    sio.sd = true

    sio.setMode = function (mode: number) {
      original.setMode.call(sio, mode)
      if (sio.mode === sio.SIO_MULTI) {
        sio.multiplayer.id = seat
        sio.multiplayer.si = seat === 0 ? 0 : 0x0004
        sio.sd = true
      }
    }

    sio.writeSIOCNT = function (value: number) {
      const wasNormalBusy = sio.normal.busy
      original.writeSIOCNT.call(sio, value)
      if (sio.mode === sio.SIO_MULTI) {
        sio.multiplayer.id = seat
        sio.multiplayer.si = seat === 0 ? 0 : 0x0004
        sio.sd = true
        sio.nextEvent = 0
        return
      }
      if (sio.mode === sio.SIO_UART && (value & 0x000c)) unsupported('UART')
      if ((sio.mode === sio.SIO_NORMAL_8 || sio.mode === sio.SIO_NORMAL_32) && !wasNormalBusy && sio.normal.busy) {
        const payload = normalPayload(core, sio.mode, value)
        if (payload) normalOutbox[index] = payload
        // 自身的单机计时器会用全 1 假回复；传输只能在两端同步结算。
        sio.nextEvent = 0
      }
    }

    sio.writeRCNT = function (value: number) {
      const previous = core.io.registers[core.io.RCNT >> 1] ?? 0
      const rfuReset = (value & 0x20) !== 0 && (previous & 0x02) === 0
      const gpioClockOutput = (previous & 0x0400) !== 0 && (value & 0x0400) !== 0
      const gpioClockEdge = ((previous ^ value) & 0x0004) !== 0
      const result = original.writeRCNT.call(sio, value)
      if (sio.mode === sio.SIO_GPIO) {
        if (rfuReset) unsupported('RFU')
        if (gpioClockOutput && gpioClockEdge) {
          gpioClockEdges++
          if (gpioClockEdges >= 2) unsupported('GPIO')
        }
      }
      return result
    }

    sio.updateTimers = function () {
      if (destroyed) return original.updateTimers.call(sio)
      // 双机传输的完成时刻由两边共同推进到帧边界，不接受核心本地假回包。
      if (sio.nextEvent && (sio.mode === sio.SIO_NORMAL_8 || sio.mode === sio.SIO_NORMAL_32 || sio.mode === sio.SIO_MULTI)) return
      original.updateTimers.call(sio)
    }

    core.io.store16 = function (offset: number, data: number) {
      if (sio.mode === sio.SIO_JOYBUS && JOY_BUS_REGISTERS.has(offset)) unsupported('JoyBus')
      return original.store16.call(core.io, offset, data)
    }
  }

  return {
    get failureReason() { return failureReason },
    settleFrame() {
      if (destroyed) return 'idle'
      if (failureReason) return 'failed'
      if (unsupportedActivity) {
        failureReason = `当前游戏使用了暂未支持的 GBA ${unsupportedProtocol ?? '串口'}协议`
        return 'failed'
      }

      const [a, b] = cores
      const sioA = a.sio
      const sioB = b.sio
      if (sioA.mode === sioA.SIO_MULTI && sioB.mode === sioB.SIO_MULTI) {
        if (!multiStarted) return 'idle'
        if (sioA.multiplayer.baud !== sioB.multiplayer.baud || !sioA.multiplayer.busy || !sioB.multiplayer.busy) {
          failureReason = '两台 gbajs2-fix 核心的 Multi-Pak 模式、座位或波特率不一致'
          return 'failed'
        }
        for (const [index, core] of cores.entries()) {
          const sio = core.sio
          sio.multiplayer.states = [multiSend[0], multiSend[1], WORD_MASK, WORD_MASK]
          sio.multiplayer.busy = 0
          sio.multiplayer.error = 0
          sio.multiplayer.id = index
          sio.nextEvent = 0
          sio.setClockPin(true)
          if (sio.irq) core.irq.raiseIRQ(core.irq.IRQ_SIO)
        }
        multiStarted = false
        pendingFrames = 0
        return 'transferred'
      }
      if (sioA.mode === sioA.SIO_MULTI || sioB.mode === sioB.SIO_MULTI) {
        if (!multiStarted && !sioA.multiplayer.busy && !sioB.multiplayer.busy) return 'idle'
        pendingFrames++
        if (pendingFrames >= MAX_PENDING_FRAMES) {
          failureReason = '两台核心进入了不同的 GBA 串口模式'
          return 'failed'
        }
        return 'waiting'
      }

      const normalActive = cores.some((core, index) => core.sio.normal.busy || normalOutbox[index] !== null)
      if (!normalActive) return 'idle'
      pendingFrames++
      if (normalOutbox[0] && normalOutbox[1]) {
        if (normalOutbox[0].mode !== normalOutbox[1].mode || normalOutbox[0].baud !== normalOutbox[1].baud) {
          failureReason = '两台核心的普通串口模式或传输速率不一致'
          return 'failed'
        }
        if (normalOutbox[0].clock === normalOutbox[1].clock) {
          failureReason = 'GBA 普通串口需要一台内部时钟主机和一台外部时钟从机'
          return 'failed'
        }
        if (restoreNormal(0, 1)) return 'transferred'
      }
      if (pendingFrames >= MAX_PENDING_FRAMES) {
        failureReason = '等待 GBA 串口对端超时；请确认双方使用相同游戏并已进入联机模式'
        return 'failed'
      }
      return 'waiting'
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      for (let index = 0; index < cores.length; index++) {
        const core = cores[index]
        const original = originals[index]
        core.sio.setMode = original.setMode
        core.sio.writeSIOCNT = original.writeSIOCNT
        core.sio.writeRCNT = original.writeRCNT
        core.sio.updateTimers = original.updateTimers
        core.sio.linkLayer = original.linkLayer
        core.io.store16 = original.store16
      }
      multiStarted = false
      normalOutbox[0] = null
      normalOutbox[1] = null
    },
  }
}
