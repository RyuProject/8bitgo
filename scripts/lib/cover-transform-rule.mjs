/*
 * Cloudflare WAF「只放行本站封面变换参数」规则的唯一来源。
 *
 * 为什么要这条规则：免费版每月 5000 个唯一变换（源图 × 宽度），任何人请求
 * `/cdn-cgi/image/width=<新数字>/covers/...` 都会多计一个；2026-11 额度用尽后新变体全部 9422。
 * 规则按路径前缀精确匹配（免费版没有正则），参数顺序 / 多余参数 / covers/ 以外的路径一律 403。
 * 查询串（封面 ?v= 版本）不在 path 里，不受影响。
 */
import { COVER_TRANSFORM_FORMATS, COVER_TRANSFORM_QUALITIES, COVER_WIDTH_BUCKETS } from '../../src/services/gameMedia.ts'
import { COVER_CDN_PROBE_OPTIONS } from '../../src/services/coverCdn.ts'

export const COVER_TRANSFORM_RULE_DESCRIPTION = 'Image transforms: only site cover widths (protect 5k/month free quota)'

export function coverTransformPathPrefixes() {
  const prefixes = []
  for (const width of COVER_WIDTH_BUCKETS)
    for (const quality of COVER_TRANSFORM_QUALITIES)
      for (const format of COVER_TRANSFORM_FORMATS)
        prefixes.push(`/cdn-cgi/image/width=${width},quality=${quality},format=${format},fit=scale-down/covers/`)
  for (const format of COVER_TRANSFORM_FORMATS)
    prefixes.push(`/cdn-cgi/image/${COVER_CDN_PROBE_OPTIONS},format=${format},fit=scale-down/covers/`)
  return prefixes
}

export function coverTransformRuleExpression() {
  const allowed = coverTransformPathPrefixes().map((prefix) => `starts_with(http.request.uri.path, "${prefix}")`)
  return `(starts_with(http.request.uri.path, "/cdn-cgi/image/") and not (${allowed.join(' or ')}))`
}
