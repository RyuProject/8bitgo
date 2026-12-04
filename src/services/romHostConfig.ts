/**
 * ROM 资源域的构建期地址配置与纯地址换算。
 *
 * 只需要把镜像地址规范化的轻量模块（例如缓存键）不该为此加载线路测速、健康记分板与请求调度；
 * 这些运行时能力仍留在 romHosts.ts，地址规则则可独立复用。
 */
const trim = (value: string | undefined) => {
  const raw = String(value ?? '').trim().replace(/\/+$/, '')
  if (!raw) return ''
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
}

export const ENV_ROM_BASE = trim(import.meta.env.VITE_ROM_BASE_URL)
export const ENV_ROM_MIRROR = trim(import.meta.env.VITE_ROM_MIRROR_URL)
export const ENV_ROM_DOWNLOAD = trim(import.meta.env.VITE_ROM_DOWNLOAD_URL)

/** 明文 ROM 的对象地址换到优选下载域；纯地址计算放在轻量配置模块，避免玩家加载线路调度器。 */
export function downloadRomUrl(
  url: string,
  base = ENV_ROM_BASE,
  mirror = ENV_ROM_MIRROR,
  download = ENV_ROM_DOWNLOAD,
): string {
  if (!url || !download) return ''
  for (const source of [base, mirror]) {
    if (source && source !== download && url.startsWith(`${source}/`)) {
      return `${download}${url.slice(source.length)}`
    }
  }
  return ''
}

/** 启动遥测只上传固定线路类别；绝不把 ROM URL / 具体域名写进玩家统计。 */
export type RomRouteClass = 'download' | 'mirror' | 'primary' | 'same-origin' | 'external' | 'mixed' | 'unknown'

/** 把实际响应来源归到匿名类别，便于比较线路表现而不留请求地址。 */
export function classifyRomRoute(url: string): Exclude<RomRouteClass, 'mixed'> {
  if (!url) return 'unknown'
  try {
    const parsed = new URL(url, typeof location === 'undefined' ? 'https://8bitgo.invalid' : location.href)
    if (!/^https?:$/.test(parsed.protocol)) return 'unknown'
    const origin = parsed.origin
    const configuredOrigin = (value: string) => {
      try { return value ? new URL(value).origin : '' }
      catch { return '' }
    }
    if (origin === configuredOrigin(ENV_ROM_DOWNLOAD)) return 'download'
    if (origin === configuredOrigin(ENV_ROM_MIRROR)) return 'mirror'
    if (origin === configuredOrigin(ENV_ROM_BASE)) return 'primary'
    if (typeof location !== 'undefined' && origin === location.origin) return 'same-origin'
    return 'external'
  } catch {
    return 'unknown'
  }
}

/** 镜像或下载域地址换回主域写法；其它地址原样返回。 */
export function canonicalRomUrl(url: string, base = ENV_ROM_BASE, mirror = ENV_ROM_MIRROR): string {
  if (!url || !base) return url
  if (mirror && base !== mirror && url.startsWith(`${mirror}/`)) return `${base}${url.slice(mirror.length)}`
  if (ENV_ROM_DOWNLOAD && base !== ENV_ROM_DOWNLOAD && url.startsWith(`${ENV_ROM_DOWNLOAD}/`)) {
    return `${base}${url.slice(ENV_ROM_DOWNLOAD.length)}`
  }
  return url
}
