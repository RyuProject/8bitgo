/**
 * 游戏图片 / 视频 URL 与封面转码。
 *
 * 这个轻量入口单独供顶栏、侧栏和首页封面使用：这些界面只需要展示媒体，若从 ROM 管理服务
 * 引入 romUrlForKey，会把线路测速、故障恢复等只在选 ROM 时需要的代码也带进首屏脚本。
 */
import { coverCdnHint } from './cnHost'
import { coverVariantUrl, coverVariantWidthFor } from '../../shared/cover-variants.js'
import {
  coverDerivedImagesAllowedThisPage,
  coverTransformationsAllowed,
  reportCoverCdnFailure,
  selectedCoverCdn,
  startCoverCdnProbe,
  subscribeCoverCdn,
} from './coverCdn'
import { ENV_ROM_BASE, ENV_ROM_DOWNLOAD, ENV_ROM_MIRROR } from './romHostConfig'

const ROM_BASE_KEY = '8bitgo.rom.base'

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

function romBase(): string {
  return withScheme(trimSlash(readRomBaseOverride() || import.meta.env.VITE_ROM_BASE_URL || ''))
}

function romMirrorBase(): string {
  if (readRomBaseOverride()) return ''
  return withScheme(trimSlash(import.meta.env.VITE_ROM_MIRROR_URL || ''))
}

export function getCnCoverBase(): string {
  return withScheme(trimSlash(import.meta.env.VITE_CN_COVER_URL || ''))
}

/**
 * 供封面测速使用；SSR 与客户端首帧共享边缘给出的地区提示。
 * 边缘已经选定区域时不再测速，避免两边首帧 URL 不同；没有边缘结论时才回退到封面测速。
 */
export function coverCdnProbeConfig() {
  const primary = withScheme(trimSlash(import.meta.env.VITE_COVER_URL || '')) || romBase()
  const cn = getCnCoverBase()
  const candidates = [...new Set([primary, cn].filter(Boolean))]
  const hint = coverCdnHint()
  return {
    candidates,
    preferred: (hint === 'cn' ? cn || primary : primary || cn) || romBase(),
    decided: hint !== '',
    cnBase: cn,
    transformEnabled: import.meta.env.VITE_COVER_TRANSFORM === '1' && coverTransformationsAllowed(),
  }
}

export function startCoverCdnSelection(key: string): void {
  startCoverCdnProbe(key, coverCdnProbeConfig())
}

export function subscribeCoverCdnSelection(listener: () => void): () => void {
  return subscribeCoverCdn(listener)
}

export function reportCoverLoadFailure(url: string): void {
  reportCoverCdnFailure(url, coverCdnProbeConfig().candidates)
}

/** 封面桶未配置时回落 ROM 桶，与 ROM 服务里的地址解析保持一致。 */
export function getCoverBase(): string {
  const config = coverCdnProbeConfig()
  return selectedCoverCdn(config.candidates, config.preferred) || config.preferred
}

function encodeMediaKey(key: string): string {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
}

function downloadMediaUrl(url: string): string {
  if (!url || !ENV_ROM_DOWNLOAD) return ''
  for (const source of [ENV_ROM_BASE, ENV_ROM_MIRROR]) {
    if (source && source !== ENV_ROM_DOWNLOAD && url.startsWith(`${source}/`)) {
      return `${ENV_ROM_DOWNLOAD}${url.slice(source.length)}`
    }
  }
  return ''
}

/**
 * 只处理图片、视频和友情链接媒体 key；ROM 本身仍走完整的线路选择服务。
 * 非封面媒体仍按明文下载域换址；自定义 ROM 根地址不匹配构建期域名时保留原地址，不能误送到本站生产桶。
 */
export function mediaAssetUrl(key: string): string {
  if (!key.trim()) return ''
  if (/^https?:\/\//i.test(key)) return key
  if (key.startsWith('/')) return key
  const base = key.startsWith('covers/') ? getCoverBase() || romBase() : romBase()
  if (!base) return ''
  const url = `${base}/${encodeMediaKey(key)}`
  return key.startsWith('covers/') ? url : downloadMediaUrl(url) || url
}

export type GameMediaKind = 'cover' | 'video'

function mediaVersion(value: string, updatedAt?: string): string {
  let hash = 2166136261
  const source = updatedAt ? `${value}\0${updatedAt}` : value
  for (let index = 0; index < source.length; index++) {
    hash ^= source.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

/**
 * R2 封面原地替换同一个 key，无版本 URL 只能按 Worker 的 s-maxage=600 缓存；
 * 变换结果继承这条头，于是边缘每 10 分钟就丢掉一批缩放图。一旦 Cloudflare 免费变换额度
 * （每月 5000 个「源图 × 宽度」）用尽，丢掉的变体再也生成不出来，几乎所有封面退回原图。
 * 拼上 `?v=<key + updatedAt 指纹>` 后 Worker 按版本化策略给 30 天边缘缓存（cachePolicy），
 * 变换结果跟着长缓存；换封面要保存游戏，updated_at 随之变化，URL 自然换新。
 * ⚠️ 只有游戏行真实编辑才能改 updated_at：游玩计数、按需翻译缓存的写入都显式保留它，
 * 否则每次变化都会让全部宽度重新计一遍额度。没有 updatedAt 的轻量数据保持原地址。
 */
export function versionedCoverUrl(url: string, key: string, updatedAt?: string): string {
  if (!url || !updatedAt || !key.startsWith('covers/') || !/^https:\/\//i.test(url)) return url
  return `${url}?v=${mediaVersion(key, updatedAt)}`
}

export function gameMediaUrl(
  game: { slug: string; cover?: string; video?: string; updatedAt?: string },
  kind: GameMediaKind,
): string {
  const value = String(game[kind] || '').trim()
  if (!value) return ''
  if (!/^https?:\/\//i.test(value)) {
    if (kind === 'video') return cnPreviewVideoUrl(value, coverCdnHint(), romMirrorBase()) || mediaAssetUrl(value)
    return versionedCoverUrl(mediaAssetUrl(value), value, game.updatedAt)
  }
  return `/api/games/${encodeURIComponent(game.slug)}/media/${kind}?v=${mediaVersion(value, game.updatedAt)}`
}

/** 大陆预览视频走同对象的镜像；外链、站内资源和未配置镜像都交给主 URL 回退。 */
export function cnPreviewVideoUrl(key: string, hint: ReturnType<typeof coverCdnHint>, mirror: string): string {
  if (hint !== 'cn' || !mirror || !key || key.startsWith('/') || /^https?:\/\//i.test(key)) return ''
  return `${mirror}/${encodeMediaKey(key)}`
}

export function gameVideoFallbackUrl(game: { slug: string; video?: string }, current: string): string {
  const value = String(game.video || '').trim()
  if (!value || /^https?:\/\//i.test(value)) return ''
  const primary = mediaAssetUrl(value)
  return primary && primary !== current ? primary : ''
}

const DEFAULT_COVER_SLOT_WIDTH = 240
const MIN_LAYOUT_VIEWPORT_WIDTH = 320
// 保留 320px 覆盖 256–288px 卡片；合并 384px 中间档，减少一档独立变换且不让常见横卡退到 480px。
const COVER_WIDTH_SCALES = [1, 1.6, 2] as const
/*
 * ⚠️ Cloudflare 区域里有一条 WAF 规则，只放行这里能生成的变换参数（宽度 × 质量 × format，
 * 外加 coverCdn.ts 的 16px 测速），其余 /cdn-cgi/image/ 一律 403，防止外人刷宽度耗光免费额度。
 * 改档位 / 质量 / 参数顺序必须同一次更新规则：`node scripts/cloudflare-image-transform-rule.mjs`
 * 生成表达式（见 AGENTS.md §2.36「封面变换额度」）。漏了的话新档位全被拦，封面静默退回原图。
 */
export const COVER_WIDTH_BUCKETS = [96, 160, 240, 320, 480] as const
export const COVER_TRANSFORM_QUALITIES = [45, 60, 75] as const
export const COVER_TRANSFORM_FORMATS = ['auto', 'webp'] as const
const MAX_COVER_WIDTH = COVER_WIDTH_BUCKETS[COVER_WIDTH_BUCKETS.length - 1]
type CoverImageWidth = number
type CoverImageQuality = 45 | 60 | 75

function coverWidthBucket(width: number): number {
  // 档位共用缓存结果；超过 480px 后封面细节没有可见收益，且 scale-down 不会放大小源图。
  return COVER_WIDTH_BUCKETS.find((bucket) => bucket >= width) ?? MAX_COVER_WIDTH
}

function coverSlotRangeForSizePart(part: string): [number, number] | null {
  const fixed = part.match(/(?:^|\s)(\d+(?:\.\d+)?)px\s*$/)
  if (fixed) {
    const width = Number(fixed[1])
    return Number.isFinite(width) && width > 0 ? [width, width] : null
  }

  // 只解析带 max-width 的线性 vw ± px：它有明确上界，且能覆盖当前两列卡片布局；
  // 任意 CSS 表达式不做猜测，避免生成错误档位后把缓存额度花在用不到的尺寸上。
  const calc = part.match(/calc\(\s*(\d+(?:\.\d+)?)vw\s*([+-])\s*(\d+(?:\.\d+)?)px\s*\)\s*$/i)
  const maxViewport = part.match(/\(\s*max-width:\s*(\d+(?:\.\d+)?)px\s*\)/i)
  if (!calc || !maxViewport) return null

  const limit = Number(maxViewport[1])
  const viewportStart = Math.min(MIN_LAYOUT_VIEWPORT_WIDTH, limit)
  const percent = Number(calc[1]) / 100
  const offset = Number(calc[3]) * (calc[2] === '+' ? 1 : -1)
  const at = (viewport: number) => Math.max(1, percent * viewport + offset)
  return [at(viewportStart), at(limit)]
}

function coverWidthsForSizes(sizes = ''): number[] {
  const slotRanges = sizes
    .split(',')
    .map(coverSlotRangeForSizePart)
    .filter((range): range is [number, number] => range !== null)
  const slotMin = slotRanges.length ? Math.min(...slotRanges.map(([min]) => min)) : DEFAULT_COVER_SLOT_WIDTH
  const slotMax = slotRanges.length ? Math.max(...slotRanges.map(([, max]) => max)) : DEFAULT_COVER_SLOT_WIDTH

  // 固定槽宽继续使用三档 DPR；响应式布局保留每个断点的 1x、calc 范围端点和最大 2x，
  // 最多四个共享档位。这样手机与桌面分支都能选到贴近槽宽的图，而不会让一处 media query
  // 把另一处的图片也抬到更大的宽度。
  const widths = slotMax - slotMin > 1
    ? [
        ...slotRanges.flatMap(([min, max]) => [min, max]),
        slotMax * 2,
      ].map((width) => coverWidthBucket(Math.max(1, Math.ceil(width))))
    : COVER_WIDTH_SCALES.map((scale) => coverWidthBucket(Math.max(1, Math.ceil(slotMax * scale))))
  return [...new Set(widths)].sort((a, b) => a - b)
}

export function coverPosterWidth(sizes = ''): number {
  const widths = coverWidthsForSizes(sizes)
  return widths[widths.length - 1] || DEFAULT_COVER_SLOT_WIDTH * 2
}

function transformedCoverUrl(
  src: string,
  width: CoverImageWidth,
  base: string,
  format: 'auto' | 'webp',
  quality: CoverImageQuality = 75,
): string {
  const prefix = `${base}/covers/`
  if (!coverTransformationsAllowed()) return ''
  // AVIF 源图在 Cloudflare Image Resizing 上返回 415，直接沿用已压缩源图，不发必失败的变换请求。
  if (!base || !/^https:\/\//i.test(base) || !src.startsWith(prefix) || /\.avif(?:[?#]|$)/i.test(src)) return ''
  const path = src.slice(base.length + 1)
  const boundedWidth = coverWidthBucket(Math.max(1, Math.ceil(width)))
  return `${base}/cdn-cgi/image/width=${boundedWidth},quality=${quality},format=${format},fit=scale-down/${path}`
}

/**
 * 预生成缩略图（shared/cover-variants.js）开着时优先用它：不占 Cloudflare 变换额度，
 * 两条线路都当普通静态文件发。比最大变体还宽的槽位直接用 300px 主图。
 * 某张封面没有变体（补生成之前的旧图）时浏览器拿到 404，GameCover 退回主图；
 * 同页两张不同的变体失败就整页停用（coverCdn.ts 的派生图熔断）。
 */
export function coverVariantsEnabled(): boolean {
  return import.meta.env.VITE_COVER_VARIANTS === '1' && coverDerivedImagesAllowedThisPage()
}

function variantCoverUrl(src: string, width: number): string {
  const bucket = coverVariantWidthFor(coverWidthBucket(Math.max(1, Math.ceil(width))))
  return bucket ? coverVariantUrl(src, bucket) : ''
}

export function coverImageUrl(
  src: string,
  width: CoverImageWidth = coverPosterWidth(),
  base = import.meta.env.VITE_COVER_TRANSFORM === '1' && coverTransformationsAllowed() ? getCoverBase() : '',
  format: 'auto' | 'webp' = base && base === getCnCoverBase() ? 'webp' : 'auto',
  quality: CoverImageQuality = 75,
): string {
  if (coverVariantsEnabled()) return variantCoverUrl(src, width) || src
  return transformedCoverUrl(src, width, base, format, quality) || src
}

export function coverSrcSet(
  src: string,
  base = import.meta.env.VITE_COVER_TRANSFORM === '1' && coverTransformationsAllowed() ? getCoverBase() : '',
  format: 'auto' | 'webp' = base && base === getCnCoverBase() ? 'webp' : 'auto',
  sizes = '',
  quality: CoverImageQuality = 75,
): string {
  const widths = coverWidthsForSizes(sizes)
  if (coverVariantsEnabled()) {
    // 变体档 + 主图兜底：比最大变体宽的槽位都落到主图，只保留一项，描述符取最大宽度。
    const entries = new Map<string, number>()
    for (const width of widths) {
      const url = variantCoverUrl(src, width) || src
      entries.set(url, Math.max(entries.get(url) || 0, width))
    }
    if (![...entries.keys()].some((url) => url !== src)) return ''
    return [...entries].sort((a, b) => a[1] - b[1]).map(([url, width]) => `${url} ${width}w`).join(', ')
  }
  // 边缘变换结果按 Accept 缓存；大陆 EdgeOne 不区分 Accept，因此其 format 固定为 webp。
  const urls = widths.map((width) => transformedCoverUrl(src, width, base, format, quality))
  return urls[0] ? urls.map((url, index) => `${url} ${widths[index]}w`).join(', ') : ''
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|avif)$/i

export function coverThumbKey(key: string): string {
  // 旧图仍可能引用 -96 对象；只允许图片后缀，不能把 ROM key 误改成缩略图名。
  if (!key || /^https?:\/\//i.test(key)) return ''
  const dot = key.lastIndexOf('.')
  if (dot <= 0 || dot === key.length - 1) return ''
  const ext = key.slice(dot)
  if (!IMAGE_EXT_RE.test(ext)) return ''
  return `${key.slice(0, dot)}-96${ext}`
}
