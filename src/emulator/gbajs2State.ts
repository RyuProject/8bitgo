const STATE_TAG = '8bitgo-gbajs2-freeze-state-v1'
const MAX_STATE_BYTES = 32 * 1024 * 1024
const MAX_NODES = 1_000_000
const MAX_DEPTH = 100

type EncodedValue =
  | null
  | boolean
  | number
  | string
  | { kind: 'undefined' }
  | { kind: 'number'; value: 'NaN' | 'Infinity' | '-Infinity' | '-0' }
  | { kind: 'bigint'; value: string }
  | { kind: 'blob'; mime: string; data: string }
  | { kind: 'buffer'; data: string }
  | { kind: 'view'; name: string; length?: number; data: string }
  | { kind: 'array'; values: EncodedValue[] }
  | { kind: 'object'; values: Record<string, EncodedValue> }

interface GbaJs2StateEnvelope {
  tag: typeof STATE_TAG
  build: string
  game: string
  snapshot: EncodedValue
  battery: string | null
}

export interface DecodedGbaJs2State {
  snapshot: unknown
  battery: Uint8Array | null
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  if (value.length > MAX_STATE_BYTES * 2) throw new Error('GBA 即时存档数据过大')
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

async function blobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => reader.result instanceof ArrayBuffer ? resolve(reader.result) : reject(new Error('读取 GBA 即时存档数据失败'))
    reader.onerror = () => reject(reader.error ?? new Error('读取 GBA 即时存档数据失败'))
    reader.readAsArrayBuffer(blob)
  })
}

async function encodeValue(value: unknown, ancestors: WeakSet<object>, depth: number, nodes: { count: number }): Promise<EncodedValue> {
  nodes.count++
  if (nodes.count > MAX_NODES || depth > MAX_DEPTH) throw new Error('GBA 即时存档结构过于复杂')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'undefined') return { kind: 'undefined' }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { kind: 'number', value: 'NaN' }
    if (value === Infinity) return { kind: 'number', value: 'Infinity' }
    if (value === -Infinity) return { kind: 'number', value: '-Infinity' }
    if (Object.is(value, -0)) return { kind: 'number', value: '-0' }
    return value
  }
  if (typeof value === 'bigint') return { kind: 'bigint', value: value.toString() }
  if (typeof value === 'function' || typeof value === 'symbol') throw new Error('GBA 即时存档含有不支持的数据')

  if (value instanceof Blob) {
    const bytes = new Uint8Array(await blobArrayBuffer(value))
    return { kind: 'blob', mime: value.type, data: bytesToBase64(bytes) }
  }
  if (value instanceof ArrayBuffer) return { kind: 'buffer', data: bytesToBase64(new Uint8Array(value)) }
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    const name = value instanceof DataView ? 'DataView' : value.constructor.name
    const length = value instanceof DataView ? undefined : (value as ArrayBufferView & { length?: number }).length
    return { kind: 'view', name, length, data: bytesToBase64(bytes) }
  }

  const object = value as object
  if (ancestors.has(object)) throw new Error('GBA 即时存档包含循环引用')
  ancestors.add(object)
  try {
    if (Array.isArray(value)) {
      const values: EncodedValue[] = []
      for (const item of value) values.push(await encodeValue(item, ancestors, depth + 1, nodes))
      return { kind: 'array', values }
    }
    const values: Record<string, EncodedValue> = Object.create(null) as Record<string, EncodedValue>
    for (const key of Object.keys(value as Record<string, unknown>)) {
      values[key] = await encodeValue((value as Record<string, unknown>)[key], ancestors, depth + 1, nodes)
    }
    return { kind: 'object', values }
  } finally {
    ancestors.delete(object)
  }
}

function decodeValue(value: EncodedValue, depth: number, nodes: { count: number }): unknown {
  nodes.count++
  if (nodes.count > MAX_NODES || depth > MAX_DEPTH) throw new Error('GBA 即时存档结构过于复杂')
  if (value === null || typeof value !== 'object') return value
  const record = value as Exclude<EncodedValue, null | boolean | number | string>
  switch (record.kind) {
    case 'undefined': return undefined
    case 'number':
      if (record.value === 'NaN') return NaN
      if (record.value === 'Infinity') return Infinity
      if (record.value === '-Infinity') return -Infinity
      if (record.value === '-0') return -0
      throw new Error('GBA 即时存档数值格式不合法')
    case 'bigint': return BigInt(record.value)
    case 'blob': return new Blob([exactArrayBuffer(base64ToBytes(record.data))], { type: record.mime })
    case 'buffer': return exactArrayBuffer(base64ToBytes(record.data))
    case 'view': {
      const bytes = base64ToBytes(record.data)
      if (record.name === 'DataView') return new DataView(bytes.buffer)
      const constructors: Record<string, (buffer: ArrayBuffer, length: number) => ArrayBufferView> = {
        Int8Array: (buffer, length) => new Int8Array(buffer, 0, length),
        Uint8Array: (buffer, length) => new Uint8Array(buffer, 0, length),
        Uint8ClampedArray: (buffer, length) => new Uint8ClampedArray(buffer, 0, length),
        Int16Array: (buffer, length) => new Int16Array(buffer, 0, length),
        Uint16Array: (buffer, length) => new Uint16Array(buffer, 0, length),
        Int32Array: (buffer, length) => new Int32Array(buffer, 0, length),
        Uint32Array: (buffer, length) => new Uint32Array(buffer, 0, length),
        Float32Array: (buffer, length) => new Float32Array(buffer, 0, length),
        Float64Array: (buffer, length) => new Float64Array(buffer, 0, length),
      }
      const makeView = constructors[record.name]
      if (!makeView || !Number.isSafeInteger(record.length) || (record.length ?? -1) < 0) {
        throw new Error('GBA 即时存档包含不支持的数组格式')
      }
      return makeView(exactArrayBuffer(bytes), record.length!)
    }
    case 'array': return record.values.map((item) => decodeValue(item, depth + 1, nodes))
    case 'object': {
      const output: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(record.values)) {
        Object.defineProperty(output, key, {
          value: decodeValue(item, depth + 1, nodes), enumerable: true, writable: true, configurable: true,
        })
      }
      return output
    }
    default: throw new Error('GBA 即时存档数据类型不合法')
  }
}

export async function encodeGbaJs2StateFile(
  snapshot: unknown,
  battery: Uint8Array | null,
  game: string,
  build: string,
): Promise<Blob> {
  if (!snapshot || typeof snapshot !== 'object' || !game || !build) throw new Error('GBA 即时存档尚未就绪')
  const encoded = await encodeValue(snapshot, new WeakSet(), 0, { count: 0 })
  const envelope: GbaJs2StateEnvelope = {
    tag: STATE_TAG,
    build,
    game,
    snapshot: encoded,
    battery: battery?.length ? bytesToBase64(battery) : null,
  }
  const json = JSON.stringify(envelope)
  if (!json || json.length > MAX_STATE_BYTES) throw new Error('GBA 即时存档超过大小限制')
  return new Blob([json], { type: 'application/json' })
}

export async function decodeGbaJs2StateFile(
  data: ArrayBuffer,
  expectedGame: string,
  expectedBuild: string,
): Promise<DecodedGbaJs2State> {
  if (!data.byteLength || data.byteLength > MAX_STATE_BYTES) throw new Error('GBA 即时存档为空或超过大小限制')
  let envelope: unknown
  try {
    envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
  } catch {
    throw new Error('GBA 即时存档无法读取')
  }
  const file = envelope as Partial<GbaJs2StateEnvelope> | null
  if (!file || file.tag !== STATE_TAG || file.game !== expectedGame || file.build !== expectedBuild) {
    throw new Error('这不是当前 GBA 游戏与 gbajs2-fix 版本的即时存档')
  }
  if (!file.snapshot || (file.battery !== null && typeof file.battery !== 'string')) {
    throw new Error('GBA 即时存档内容不完整')
  }
  const snapshot = decodeValue(file.snapshot, 0, { count: 0 })
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('GBA 即时存档状态结构不合法')
  const battery = file.battery ? base64ToBytes(file.battery) : null
  if (battery && battery.byteLength > 131_072) throw new Error('GBA 电池存档超过大小限制')
  return { snapshot, battery }
}
