/**
 * 封面预生成缩略图（2026-12-13）：上传时在后台浏览器里生成，存量用 scripts/generate-cover-variants.mjs 补。
 *
 * 为什么不再用 Cloudflare 的 /cdn-cgi/image/ 按需缩放：免费版每月只有 5000 个「源图 × 宽度」，
 * 用完后全部回 429（err=9422），大陆线路要等 3～5 秒才失败；2026-12 迁 NS 后变换缓存重来一遍，月中就耗尽了。
 * 封面主图上传时已经压成 300×300（src/lib/imageResize.ts），所以只预生成比它小的三档，
 * 320 / 480 的槽位直接用主图（之前的变换用 fit=scale-down，本来也不会放大）。
 *
 * 命名：covers/<路径>.<扩展名> → covers/w<宽>/<路径>.<扩展名>.webp
 * 保留原扩展名，避免 foo.jpg 与 foo.png 的变体撞名；变体统一是 WebP。
 * 前端、后台上传、补生成脚本必须共用这里的规则，别各写一份。
 */
export const COVER_VARIANT_WIDTHS = Object.freeze([96, 160, 240])
export const COVER_VARIANT_QUALITY = 60

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|avif|gif|bmp)$/i
const VARIANT_DIR_RE = /^covers\/w\d+\//

/** 这个 key 能不能有预生成变体：只限 covers/ 下的图片，本身不是变体。 */
export function coverKeyHasVariants(key) {
  const k = String(key || '')
  return k.startsWith('covers/') && !VARIANT_DIR_RE.test(k) && IMAGE_EXT_RE.test(k)
}

export function coverVariantKey(key, width) {
  if (!coverKeyHasVariants(key) || !COVER_VARIANT_WIDTHS.includes(width)) return ''
  return `covers/w${width}/${String(key).slice('covers/'.length)}.webp`
}

/** 显示宽度对应的变体档；超过最大档返回 0，表示直接用主图。 */
export function coverVariantWidthFor(width) {
  const w = Math.max(1, Math.ceil(Number(width) || 0))
  return COVER_VARIANT_WIDTHS.find((bucket) => bucket >= w) || 0
}

/**
 * 把完整的封面地址换成变体地址，保留域名与 ?v= 版本参数（换封面时 updated_at 变，变体跟着换 URL）。
 * 不是 https 的 covers/ 图片（外链代理、站内路径）返回 ''。
 */
export function coverVariantUrl(url, width) {
  if (!COVER_VARIANT_WIDTHS.includes(width)) return ''
  const match = /^(https:\/\/[^/?#]+)\/covers\/([^?#]+)(\?[^#]*)?$/.exec(String(url || ''))
  if (!match) return ''
  const [, origin, path, query = ''] = match
  if (/^w\d+\//.test(path) || !IMAGE_EXT_RE.test(path)) return ''
  return `${origin}/covers/w${width}/${path}.webp${query}`
}

/** 浏览器里加载失败的是不是变体图（失败不能记成封面域故障）。 */
export function isCoverVariantUrl(url) {
  return /\/covers\/w\d+\/[^?#]+\.webp(?:[?#]|$)/.test(String(url || ''))
}
