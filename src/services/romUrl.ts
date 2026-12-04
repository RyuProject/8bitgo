/**
 * ROM key 到公开地址的轻量换算。
 * 玩家启动只需要这些纯地址规则；把它从 roms.ts 分开，避免同时加载后台上传与线路探测服务。
 */
import { isRomPackUrl } from '../../shared/rom-pack-format.js'
import { romArchiveRef } from '@/lib/romArchiveUrl'
import { getCoverBase } from './gameMedia'
import { downloadRomUrl, ENV_ROM_BASE, ENV_ROM_DOWNLOAD, ENV_ROM_MIRROR } from './romHostConfig'

export const ROM_BASE_KEY = '8bitgo.rom.base'

function readRomBaseOverride(): string {
  try {
    return localStorage.getItem(ROM_BASE_KEY) ?? ''
  } catch {
    return ''
  }
}

const trimSlash = (value: string) => value.trim().replace(/\/+$/, '')

function withScheme(value: string): string {
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) return value
  if (value.startsWith('//')) return `https:${value}`
  if (value.startsWith('/')) return value
  return `https://${value}`
}

/** 公开 ROM 根地址；后台本机覆盖与 ROM 管理页保持同一 localStorage 键。 */
export function getRomBase(): string {
  return withScheme(trimSlash(readRomBaseOverride() || import.meta.env.VITE_ROM_BASE_URL || ''))
}

/** key 的每一段单独编码，保留路径分隔符。 */
export function encodeKey(key: string): string {
  return key.replace(/^\/+/, '').split('/').map((segment) => encodeURIComponent(segment)).join('/')
}

/** 对象 key、公开 URL 与站内路径的判定必须和 ROM 管理服务一致。 */
export function romUrlForKey(key: string, base = getRomBase()): string {
  if (!key.trim()) return ''
  if (/^https?:\/\//i.test(key)) return key
  if (key.startsWith('/')) return key
  const useBase = key.startsWith('covers/') ? getCoverBase() || base : base
  if (!useBase) return ''
  const url = `${useBase}/${encodeKey(key)}`
  return key.startsWith('covers/') || isRomPackUrl(key)
    ? url
    : downloadRomUrl(url, ENV_ROM_BASE, ENV_ROM_MIRROR, ENV_ROM_DOWNLOAD) || url
}

/** 把对象 ETag 写进 URL，让 HTTP 与 IndexedDB 缓存能识别 R2 上被覆盖的新内容。 */
export function versionedRomUrl(url: string, etag: string | null): string {
  const version = etag?.replace(/^W\//, '').replace(/"/g, '').trim()
  if (!version) return url
  if (romArchiveRef(url)) {
    // 外站签名 URL 不改查询串；romArchiveRef 已将归档版本语义放在 fragment。
    return `${url}${url.endsWith('#') ? '' : '&'}romv=${encodeURIComponent(version)}`
  }
  const hashAt = url.indexOf('#')
  const address = hashAt < 0 ? url : url.slice(0, hashAt)
  const fragment = hashAt < 0 ? '' : url.slice(hashAt)
  const separator = address.includes('?') ? '&' : '?'
  return `${address}${separator}romv=${encodeURIComponent(version)}${fragment}`
}
