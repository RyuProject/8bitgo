/**
 * CDN 与 R2 边缘缓存响应状态只保留固定枚举，供 ROM 慢尾归因；绝不保留原始响应头内容。
 */
export type RomCacheLayerStatus = 'hit' | 'miss' | 'other' | 'unknown' | 'mixed' | 'partial'

export interface RomCacheStatus {
  cloudflare: RomCacheLayerStatus
  worker: RomCacheLayerStatus
  edgeOne: RomCacheLayerStatus
}

export interface RomCacheHeaders {
  get(name: string): string | null
}

const CACHE_HIT = /^HIT$/i
const CACHE_MISS = /^MISS$/i

function normalize(value: string | null): RomCacheLayerStatus {
  const status = String(value ?? '').trim()
  if (!status) return 'unknown'
  if (CACHE_HIT.test(status)) return 'hit'
  if (CACHE_MISS.test(status)) return 'miss'
  return 'other'
}

/** 单个网络响应的固定分类；任何非 HIT/MISS 值都会折叠到 other。 */
export function romCacheStatusFromHeaders(headers: RomCacheHeaders): RomCacheStatus {
  return {
    cloudflare: normalize(headers.get('CF-Cache-Status')),
    worker: normalize(headers.get('X-8BitGo-Edge-Cache')),
    edgeOne: normalize(headers.get('EO-Cache-Status')),
  }
}

function summarize(values: Iterable<RomCacheLayerStatus>): RomCacheLayerStatus {
  let known: RomCacheLayerStatus | undefined
  let unknown = false
  for (const value of values) {
    if (value === 'unknown') {
      unknown = true
      continue
    }
    if (value === 'mixed' || value === 'partial') return value
    if (known && known !== value) return 'mixed'
    known = value
  }
  if (!known) return 'unknown'
  return unknown ? 'partial' : known
}

/** 同一次 ROM 获取的成功 Range 响应可能命中不同缓存状态，压成一个可聚合值。 */
export function summarizeRomCacheStatuses(statuses: Iterable<RomCacheStatus>): RomCacheStatus {
  const cloudflare: RomCacheLayerStatus[] = []
  const worker: RomCacheLayerStatus[] = []
  const edgeOne: RomCacheLayerStatus[] = []
  for (const status of statuses) {
    cloudflare.push(status.cloudflare)
    worker.push(status.worker)
    edgeOne.push(status.edgeOne)
  }
  return {
    cloudflare: summarize(cloudflare),
    worker: summarize(worker),
    edgeOne: summarize(edgeOne),
  }
}
