import assert from 'node:assert/strict'
import { cnPreviewVideoUrl, coverImageUrl, coverPosterWidth, coverSrcSet, gameMediaUrl } from '../src/services/roms.ts'
import { mediaAssetUrl, versionedCoverUrl } from '../src/services/gameMedia.ts'
import { coverCdnProbeUrl } from '../src/services/coverCdn.ts'
import { coverTransformPathPrefixes, coverTransformRuleExpression } from './lib/cover-transform-rule.mjs'
import { isCnHost, isCnRequest } from '../shared/cn-host.js'

// 测试运行时没有 Vite 注入的对象存储根地址；站内路径仍足以钉住“不误走代理”。
const local = { slug: 'kof-97', cover: '/covers/kof.webp', video: '/videos/kof.mp4' }
assert.equal(gameMediaUrl(local, 'cover'), '/covers/kof.webp')
assert.equal(gameMediaUrl(local, 'video'), '/videos/kof.mp4')

const remote = {
  slug: '别名/episode',
  cover: 'https://screenshots.flash.homes/cover.webp',
  video: 'https://screenshots.flash.homes/clip.mp4',
}
assert.match(gameMediaUrl(remote, 'cover'), /^\/api\/games\/%E5%88%AB%E5%90%8D%2Fepisode\/media\/cover\?v=[a-z0-9]+$/)
assert.match(gameMediaUrl(remote, 'video'), /^\/api\/games\/%E5%88%AB%E5%90%8D%2Fepisode\/media\/video\?v=[a-z0-9]+$/)
assert.notEqual(
  gameMediaUrl({ ...remote, updatedAt: '2026-11-28T12:00:00.000Z' }, 'cover'),
  gameMediaUrl({ ...remote, updatedAt: '2026-11-28T12:00:01.000Z' }, 'cover'),
  '游戏记录更新后，即使外链地址没变也要换 URL，避免一天浏览器缓存保留旧图',
)
assert.equal(gameMediaUrl({ slug: 'empty' }, 'cover'), '')
assert.equal(mediaAssetUrl('/covers/kof.webp'), '/covers/kof.webp')
assert.equal(mediaAssetUrl('https://screenshots.flash.homes/cover.webp'), 'https://screenshots.flash.homes/cover.webp')
assert.equal(mediaAssetUrl('covers/kof.webp'), '', '未配置对象存储时不应拼出空根地址')

// 封面 srcset 只改写本站封面域下的 covers/ 原图；其余一律空串，让 <img> 保持原样。
const base = 'https://image.8bitgo.com'
const sharedCoverWidths = new Set([96, 160, 240, 320, 480])
const bucketCover = base + '/covers/bucket.webp'
for (let width = 1; width <= 960; width++) {
  const url = coverImageUrl(bucketCover, width, base, 'auto')
  const match = url.match(/width=(\d+),/)
  assert.ok(match && sharedCoverWidths.has(Number(match[1])), '直接尺寸调用只能生成共享宽度档')
}
for (let width = 1; width <= 480; width++) {
  const srcSet = coverSrcSet(bucketCover, base, 'auto', String(width) + 'px')
  const candidates = [...srcSet.matchAll(/width=(\d+),[^\s]+ (\d+)w/g)]
  const requestedWidths = candidates.map((match) => Number(match[1]))
  const descriptors = candidates.map((match) => Number(match[2]))
  assert.ok(candidates.length > 0 && candidates.length <= 4, '每个卡片尺寸只保留有限候选')
  assert.deepEqual(requestedWidths, descriptors, 'srcset 描述符必须与变换 URL 的宽度一致')
  assert.deepEqual([...requestedWidths].sort((a, b) => a - b), requestedWidths, '候选宽度必须递增且无重复')
  assert.ok(requestedWidths.every((value) => sharedCoverWidths.has(value)), '不同卡片尺寸必须归并到共享档')
}
assert.equal(
  coverSrcSet(`${base}/covers/kof%2097.webp`, base),
  `${base}/cdn-cgi/image/width=240,quality=75,format=auto,fit=scale-down/covers/kof%2097.webp 240w, ` +
    `${base}/cdn-cgi/image/width=480,quality=75,format=auto,fit=scale-down/covers/kof%2097.webp 480w`,
)
assert.equal(coverSrcSet(`${base}/covers/kof.webp`, ''), '')
assert.equal(
  coverImageUrl(`${base}/covers/kof.webp`, 480, base, 'auto', 60),
  `${base}/cdn-cgi/image/width=480,quality=60,format=auto,fit=scale-down/covers/kof.webp`,
  '首屏优先封面可单独使用更高压缩率，其余封面仍保留默认质量',
)
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '240px', 60),
  `${base}/cdn-cgi/image/width=240,quality=60,format=auto,fit=scale-down/covers/kof.webp 240w, ` +
    `${base}/cdn-cgi/image/width=480,quality=60,format=auto,fit=scale-down/covers/kof.webp 480w`,
  'srcset 中所有分辨率候选应统一使用首屏压缩质量',
)
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '120px'),
  `${base}/cdn-cgi/image/width=160,quality=75,format=auto,fit=scale-down/covers/kof.webp 160w, ` +
    `${base}/cdn-cgi/image/width=240,quality=75,format=auto,fit=scale-down/covers/kof.webp 240w`,
  'srcset 档位应根据实际卡片宽度自动生成并归并到共享宽度档',
)
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '(min-width: 1280px) 211px, (min-width: 1024px) 158px, 141px'),
  `${base}/cdn-cgi/image/width=160,quality=75,format=auto,fit=scale-down/covers/kof.webp 160w, ` +
    `${base}/cdn-cgi/image/width=240,quality=75,format=auto,fit=scale-down/covers/kof.webp 240w, ` +
    `${base}/cdn-cgi/image/width=480,quality=75,format=auto,fit=scale-down/covers/kof.webp 480w`,
  '媒体断点值不能混入图宽；要把所有实际槽宽分支纳入响应档位',
)
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '(max-width: 607px) calc(50vw - 24px), 240px'),
  `${base}/cdn-cgi/image/width=160,quality=75,format=auto,fit=scale-down/covers/kof.webp 160w, ` +
    `${base}/cdn-cgi/image/width=240,quality=75,format=auto,fit=scale-down/covers/kof.webp 240w, ` +
    `${base}/cdn-cgi/image/width=320,quality=75,format=auto,fit=scale-down/covers/kof.webp 320w, ` +
    `${base}/cdn-cgi/image/width=480,quality=75,format=auto,fit=scale-down/covers/kof.webp 480w`,
  '必须解析手机 calc 和桌面 px 分支，让浏览器按实际 sizes 选择最贴近的共享档',
)
assert.equal(
  coverPosterWidth('(max-width: 607px) calc(50vw - 24px), 240px'),
  480,
  '响应式 poster 的最大槽宽应覆盖 2x 屏幕，同时受共享变换上限约束',
)
assert.equal(coverPosterWidth('111px'), 240, '视频 poster 应按实际卡片尺寸生成并吸附到不低于目标的共享 2x 宽度')
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '212px'),
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '211px'),
  '相邻卡片尺寸应复用同一组 Cloudflare 变换档位',
)
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '288px'),
  `${base}/cdn-cgi/image/width=320,quality=75,format=auto,fit=scale-down/covers/kof.webp 320w, ` +
    `${base}/cdn-cgi/image/width=480,quality=75,format=auto,fit=scale-down/covers/kof.webp 480w`,
  '首页最大宽卡的候选上限为480px，避免继续产生大图变换',
)
assert.equal(coverPosterWidth('auto, 100vw'), 480, '无法解析的布局提示应使用安全的卡片宽度回退')
assert.equal(
  coverImageUrl(`${base}/covers/super-mario-bros-96.jpg`, 96, base, 'auto'),
  `${base}/cdn-cgi/image/width=96,quality=75,format=auto,fit=scale-down/covers/super-mario-bros-96.jpg`,
  '96px 缩略图即使回退到大图对象也必须保持缩放',
)
assert.equal(
  coverImageUrl(`${base}/covers/kof.webp`, 640, base, 'auto'),
  `${base}/cdn-cgi/image/width=480,quality=75,format=auto,fit=scale-down/covers/kof.webp`,
  '历史调用方请求超大尺寸时也必须限制封面最大变换宽度',
)
assert.equal(
  coverImageUrl(base + '/covers/kof.webp', 384, base, 'auto'),
  base + '/cdn-cgi/image/width=480,quality=75,format=auto,fit=scale-down/covers/kof.webp',
  '直接尺寸调用也必须归并到共享档位，不能重新引入已合并的384px变换',
)
const avif = `${base}/covers/the-king-of-fighters-2000.avif`
assert.equal(coverSrcSet(avif, base), '', 'Cloudflare 不接受 AVIF 源图变换（HTTP 415），不发出必失败的 srcset')
assert.equal(coverImageUrl(avif, 480, base, 'auto'), avif, 'AVIF video poster 直接复用已压缩源图')
assert.equal(coverSrcSet('/api/games/kof/media/cover?v=1', base), '')
assert.equal(coverSrcSet(`${base}/logos/kof.png`, base), '')
assert.equal(coverSrcSet('http://localhost:8787/covers/kof.webp', 'http://localhost:8787'), '')
// 构建期开关没开（测试环境就是这样）时默认不改写
assert.equal(coverSrcSet(`${base}/covers/kof.webp`), '')

// 大陆入口的封面域是 EdgeOne：缓存键不看 Accept，必须固定 webp，不能 format=auto
const cnBase = 'https://image-cn.8bitgo.com'
assert.equal(
  coverSrcSet(`${cnBase}/covers/kof.webp`, cnBase, 'webp'),
  `${cnBase}/cdn-cgi/image/width=240,quality=75,format=webp,fit=scale-down/covers/kof.webp 240w, ` +
    `${cnBase}/cdn-cgi/image/width=480,quality=75,format=webp,fit=scale-down/covers/kof.webp 480w`,
)

// 只认 cn.<站点域名>；服务端看不到这个 Host，只认 nginx 校验过 EdgeOne 密钥后补的标记头
assert.equal(isCnHost('cn.8bitgo.com', '8bitgo.com'), true)
assert.equal(isCnHost('CN.8bitgo.com', '8bitgo.com'), true)
assert.equal(isCnHost('8bitgo.com', '8bitgo.com'), false)
assert.equal(isCnHost('cn.evil.com', '8bitgo.com'), false)
assert.equal(isCnHost('cn.8bitgo.com', ''), false)
assert.equal(isCnRequest({ hostname: '8bitgo.com', siteHostname: '8bitgo.com', siteHeader: 'cn' }), true)
assert.equal(isCnRequest({ hostname: '8bitgo.com', siteHostname: '8bitgo.com', siteHeader: '' }), false)
assert.equal(isCnRequest({ hostname: '8bitgo.com', siteHostname: '8bitgo.com', siteHeader: 'tv' }), false)

// 大陆访客的预览视频走 cn-assets；其它访客、站内路径、外链、没配镜像一律不改
const mirror = 'https://cn-assets.8bitgo.com'
assert.equal(cnPreviewVideoUrl('videos/kof 97.mp4', 'cn', mirror), `${mirror}/videos/kof%2097.mp4`)
assert.equal(cnPreviewVideoUrl('videos/kof.mp4', 'main', mirror), '')
assert.equal(cnPreviewVideoUrl('videos/kof.mp4', '', mirror), '')
assert.equal(cnPreviewVideoUrl('videos/kof.mp4', 'cn', ''), '')
assert.equal(cnPreviewVideoUrl('/videos/kof.mp4', 'cn', mirror), '')
assert.equal(cnPreviewVideoUrl('https://x.test/clip.mp4', 'cn', mirror), '')

// R2 封面带 ?v= 版本：Worker 才给 30 天边缘缓存，变换结果跟着长缓存，额度用尽时缓存里的变体还能用。
const r2Cover = 'https://image.8bitgo.com/covers/kof%2097.webp'
const v1 = versionedCoverUrl(r2Cover, 'covers/kof 97.webp', '2026-12-01T00:00:00.000Z')
assert.match(v1, /^https:\/\/image\.8bitgo\.com\/covers\/kof%2097\.webp\?v=[a-z0-9]+$/)
assert.notEqual(v1, versionedCoverUrl(r2Cover, 'covers/kof 97.webp', '2026-12-02T00:00:00.000Z'), '保存游戏（换封面）后 URL 要换新')
assert.equal(versionedCoverUrl(r2Cover, 'covers/kof 97.webp'), r2Cover, '没有 updatedAt 的轻量数据保持原地址')
assert.equal(versionedCoverUrl('/covers/kof.webp', 'covers/kof.webp', 'x'), '/covers/kof.webp', '本地相对地址不加版本')
assert.equal(versionedCoverUrl('https://assets.8bitgo.com/videos/a.mp4', 'videos/a.mp4', 'x'), 'https://assets.8bitgo.com/videos/a.mp4')
const versionedTransform = coverImageUrl(v1, 240, base, 'auto')
assert.ok(versionedTransform.startsWith(`${base}/cdn-cgi/image/width=240,`) && versionedTransform.endsWith(v1.slice(v1.indexOf('?'))), '变换 URL 保留源图版本查询串')

// Cloudflare WAF 只放行这份前缀表；站点能生成的任何变换路径都必须在表里，否则封面会被 403。
const rulePrefixes = coverTransformPathPrefixes()
const pathOf = (url) => new URL(url).pathname
const assertAllowed = (url, label) =>
  assert.ok(rulePrefixes.some((prefix) => pathOf(url).startsWith(prefix)), `${label} 不在 WAF 放行表里：${url}`)
for (const format of ['auto', 'webp']) {
  for (const quality of [45, 60, 75]) {
    for (let width = 1; width <= 960; width += 7) assertAllowed(coverImageUrl(v1, width, base, format, quality), '直接尺寸变换')
    for (const sizes of ['', '96px', '240px', '(max-width: 640px) calc(50vw - 24px), 240px', '480px']) {
      for (const candidate of coverSrcSet(v1, base, format, sizes, quality).split(', ')) assertAllowed(candidate.split(' ')[0], 'srcset 候选')
    }
  }
  assertAllowed(coverCdnProbeUrl(base, 'covers/kof.webp', format === 'webp' ? base : 'https://image-cn.test', true), '测速探针')
}
assert.ok(coverTransformRuleExpression().length <= 4096, 'Cloudflare 规则表达式上限 4096 字符')

// 封面版本取自 updated_at：按需翻译缓存的写入不是内容编辑，必须保留 updated_at，否则访客一翻译就让该游戏全部宽度重计额度。
{
  const { readFileSync } = await import('node:fs')
  const repo = readFileSync(new URL('../server/src/games-repo.js', import.meta.url), 'utf8')
  for (const column of ['description_i18n', 'title_i18n']) {
    const start = repo.indexOf(`UPDATE games SET ${column} = JSON_SET(`)
    assert.ok(start > 0 && /updated_at = updated_at/.test(repo.slice(start, start + 400)), `${column} 译文写入要保留 updated_at`)
  }
  assert.match(repo, /plays = plays \+ 1, updated_at = updated_at/, '游玩计数要保留 updated_at')
}

console.log('game media URL tests passed')
