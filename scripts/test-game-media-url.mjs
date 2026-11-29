import assert from 'node:assert/strict'
import { cnPreviewVideoUrl, coverImageUrl, coverPosterWidth, coverQualityForSizes, coverSrcSet, gameMediaUrl, saveRomConfig } from '../src/services/roms.ts'
import { coverTransformationsAllowed, reportCoverTransformFailure } from '../src/services/coverCdn.ts'
import { isCnHost, isCnRequest } from '../shared/cn-host.js'

// 测试运行时没有 Vite 注入的对象存储根地址；站内路径仍足以钉住“不误走代理”。
const local = { slug: 'kof-97', cover: '/covers/kof.webp', video: '/videos/kof.mp4' }
assert.equal(gameMediaUrl(local, 'cover'), '/covers/kof.webp')
assert.equal(gameMediaUrl(local, 'video'), '/videos/kof.mp4')

// R2 封面能安全长缓存的前提是覆盖对象时 URL 随游戏记录更新时间改变。
const storage = new Map()
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: (key) => storage.delete(key),
}
globalThis.window = { localStorage: globalThis.localStorage }
globalThis.document = { querySelector: () => null }
saveRomConfig({ base: 'https://image.8bitgo.com' })
const keyedCover = { slug: 'kof-97', cover: 'covers/kof.webp', updatedAt: '2026-11-29T12:00:00.000Z' }
const versionedCoverUrl = gameMediaUrl(keyedCover, 'cover')
assert.match(versionedCoverUrl, /^https:\/\/image\.8bitgo\.com\/covers\/kof\.webp\?v=[0-9a-z]+$/)
assert.match(
  coverSrcSet(versionedCoverUrl, 'https://image.8bitgo.com', 'auto', '120px'),
  /\/covers\/kof\.webp\?v=[0-9a-z]+ 96w.*\/covers\/kof\.webp\?v=[0-9a-z]+ 240w$/,
  '每个 CDN 变换档都必须保留源图版本，避免命中上一版封面',
)
assert.notEqual(
  versionedCoverUrl,
  gameMediaUrl({ ...keyedCover, updatedAt: '2026-11-29T12:00:01.000Z' }, 'cover'),
  '同一个 R2 key 的封面更新后必须换缓存 URL',
)
assert.equal(
  gameMediaUrl({ slug: 'kof-97', cover: 'covers/kof.webp' }, 'cover'),
  'https://image.8bitgo.com/covers/kof.webp',
  '缺更新时间时保留短缓存 URL，不能猜一个长期有效版本',
)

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

// 封面 srcset 只改写本站封面域下的 covers/ 原图；其余一律空串，让 <img> 保持原样。
const base = 'https://image.8bitgo.com'
assert.equal(
  coverSrcSet(`${base}/covers/kof%2097.webp`, base),
  `${base}/cdn-cgi/image/width=160,quality=75,format=auto,fit=scale-down/covers/kof%2097.webp 160w, ` +
    `${base}/cdn-cgi/image/width=240,quality=75,format=auto,fit=scale-down/covers/kof%2097.webp 240w, ` +
    `${base}/cdn-cgi/image/width=320,quality=75,format=auto,fit=scale-down/covers/kof%2097.webp 320w, ` +
    `${base}/cdn-cgi/image/width=384,quality=75,format=auto,fit=scale-down/covers/kof%2097.webp 384w, ` +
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
  `${base}/cdn-cgi/image/width=160,quality=60,format=auto,fit=scale-down/covers/kof.webp 160w, ` +
    `${base}/cdn-cgi/image/width=240,quality=60,format=auto,fit=scale-down/covers/kof.webp 240w, ` +
    `${base}/cdn-cgi/image/width=320,quality=60,format=auto,fit=scale-down/covers/kof.webp 320w, ` +
    `${base}/cdn-cgi/image/width=384,quality=60,format=auto,fit=scale-down/covers/kof.webp 384w, ` +
    `${base}/cdn-cgi/image/width=480,quality=60,format=auto,fit=scale-down/covers/kof.webp 480w`,
  'srcset 中所有分辨率候选应统一使用首屏压缩质量',
)
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '120px'),
  `${base}/cdn-cgi/image/width=96,quality=75,format=auto,fit=scale-down/covers/kof.webp 96w, ` +
    `${base}/cdn-cgi/image/width=160,quality=75,format=auto,fit=scale-down/covers/kof.webp 160w, ` +
    `${base}/cdn-cgi/image/width=240,quality=75,format=auto,fit=scale-down/covers/kof.webp 240w`,
  'srcset 档位应根据实际卡片宽度自动生成并归并到共享宽度档',
)
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '(min-width: 1280px) 211px, (min-width: 1024px) 158px, 141px'),
  `${base}/cdn-cgi/image/width=96,quality=75,format=auto,fit=scale-down/covers/kof.webp 96w, ` +
    `${base}/cdn-cgi/image/width=160,quality=75,format=auto,fit=scale-down/covers/kof.webp 160w, ` +
    `${base}/cdn-cgi/image/width=240,quality=75,format=auto,fit=scale-down/covers/kof.webp 240w, ` +
    `${base}/cdn-cgi/image/width=320,quality=75,format=auto,fit=scale-down/covers/kof.webp 320w, ` +
    `${base}/cdn-cgi/image/width=384,quality=75,format=auto,fit=scale-down/covers/kof.webp 384w, ` +
    `${base}/cdn-cgi/image/width=480,quality=75,format=auto,fit=scale-down/covers/kof.webp 480w`,
  '各媒体断点分别生成并合并候选，手机和桌面能按实际槽宽挑档',
)
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', 'auto, (min-width: 1400px) 160px, (min-width: 640px) 120px, 88px'),
  `${base}/cdn-cgi/image/width=96,quality=75,format=auto,fit=scale-down/covers/kof.webp 96w, ` +
    `${base}/cdn-cgi/image/width=160,quality=75,format=auto,fit=scale-down/covers/kof.webp 160w, ` +
    `${base}/cdn-cgi/image/width=240,quality=75,format=auto,fit=scale-down/covers/kof.webp 240w, ` +
    `${base}/cdn-cgi/image/width=320,quality=75,format=auto,fit=scale-down/covers/kof.webp 320w`,
  '自动尺寸加响应式回退应提供小屏 96px 档和桌面 320px 高密度档',
)
assert.equal(coverPosterWidth('auto, (min-width: 1400px) 160px, (min-width: 640px) 120px, 88px'), 320,
  '合集小格的最大候选应覆盖桌面 160px 槽位的 2x 屏')
assert.equal(coverPosterWidth('111px'), 240, '视频 poster 应按实际卡片尺寸生成并吸附到不低于目标的共享 2x 宽度')
assert.equal(coverQualityForSizes('120px'), 60, '240px 小卡片候选使用实测更省流量的 q60')
assert.equal(coverQualityForSizes('160px'), 60, '320px 以内候选仍使用 q60')
assert.equal(coverQualityForSizes('240px'), 60, '240px 卡片按 CSS 槽宽用实测更省流量的 q60')
assert.equal(coverQualityForSizes('288px'), 75, '大于 240px 的宽卡片保留 q75 细节')
assert.equal(coverQualityForSizes('auto, 240px'), 60, '自动适配卡片按具体回退槽宽选择压缩质量')
assert.equal(coverQualityForSizes('auto, 100vw'), 75, '无法解析的宽度保守保留 q75')
assert.equal(coverQualityForSizes('288px', false, 60), 60, '调用方设置的卡片画质只作为上限，不会被大卡自动档覆盖')
assert.equal(coverQualityForSizes('120px', false, 45), 45, '游戏列表显式指定 q45 上限时小尺寸不会被自动档抬高')
assert.equal(coverQualityForSizes('288px', false, 45), 45, '游戏列表显式指定 q45 上限时大尺寸也不会被自动档抬高')
assert.equal(coverQualityForSizes('120px', false, 75), 60, '小卡仍按实际尺寸自动选择 q60')
assert.equal(coverQualityForSizes('120px', true), 45, 'LCP 优先图沿用 PSI 验证过的 q45')
assert.equal(coverQualityForSizes('288px', true, 60), 45, '首屏优先级覆盖卡片画质上限，保持 q45')
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '212px'),
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '211px'),
  '相邻卡片尺寸应复用同一组 Cloudflare 变换档位',
)
assert.equal(
  coverSrcSet(`${base}/covers/kof.webp`, base, 'auto', '288px'),
  `${base}/cdn-cgi/image/width=240,quality=75,format=auto,fit=scale-down/covers/kof.webp 240w, ` +
    `${base}/cdn-cgi/image/width=320,quality=75,format=auto,fit=scale-down/covers/kof.webp 320w, ` +
    `${base}/cdn-cgi/image/width=384,quality=75,format=auto,fit=scale-down/covers/kof.webp 384w, ` +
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
  `${cnBase}/cdn-cgi/image/width=160,quality=75,format=webp,fit=scale-down/covers/kof.webp 160w, ` +
    `${cnBase}/cdn-cgi/image/width=240,quality=75,format=webp,fit=scale-down/covers/kof.webp 240w, ` +
    `${cnBase}/cdn-cgi/image/width=320,quality=75,format=webp,fit=scale-down/covers/kof.webp 320w, ` +
    `${cnBase}/cdn-cgi/image/width=384,quality=75,format=webp,fit=scale-down/covers/kof.webp 384w, ` +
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

// 共享变换额度拒绝新尺寸后，同一页面剩余封面直接用 300px 源图，不重复撞失败变体。
const coverBase = 'https://image.8bitgo.com'
const transformed = (name) => `${coverBase}/cdn-cgi/image/width=240,quality=60,format=auto,fit=scale-down/covers/${name}.webp`
assert.equal(coverTransformationsAllowed(), true)
for (const name of ['quota-a', 'quota-b', 'quota-c']) reportCoverTransformFailure(transformed(name), [coverBase])
assert.equal(coverTransformationsAllowed(), false)
assert.equal(coverSrcSet(`${coverBase}/covers/quota-d.webp`, coverBase), '', '熔断后不再为后续图片生成变换候选')
assert.equal(coverImageUrl(`${coverBase}/covers/quota-d.webp`, 240, coverBase), `${coverBase}/covers/quota-d.webp`, '熔断后单图地址也回到源图')

console.log('game media URL tests passed')
