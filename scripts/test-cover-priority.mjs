import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const cover = read('src/components/game/GameCover.tsx')
const gameCard = read('src/components/game/GameCard.tsx')
const detailSections = read('src/components/game/GameDetailSections.tsx')
const collectionCard = read('src/components/game/CollectionCard.tsx')
const collectionsPage = read('src/pages/CollectionsPage.tsx')
const gamesPage = read('src/pages/GamesPage.tsx')
const collectionPage = read('src/pages/CollectionPage.tsx')

assert.match(cover, /const coverSizes = sizes \|\| \(thumb \? '96px' : 'auto, 240px'\)/,
  '普通封面按真实懒加载槽宽自动选档，旧浏览器回退到卡片宽而非整屏宽')
assert.match(cover, /posterSizes = coverSizes/,
  '视频海报与封面共享同一份尺寸提示，避免预载和展示选到不同档')
assert.match(cover, /sizes=\{srcSet \? coverSizes : undefined\}/,
  'picture source 使用相同的自动尺寸提示')
assert.match(cover, /sizes=\{srcSet && !sourceMedia \? coverSizes : undefined\}/,
  '响应式主图与 picture source 使用同一组尺寸策略')
assert.equal((cover.match(/decoding=\{priority \? 'sync' : 'async'\}/g) ?? []).length, 2,
  '只有首屏优先封面与视频海报同步解码，其余仍异步解码')
assert.match(cover, /deferMedia\?: boolean/)
assert.match(cover, /const mediaDeferred = deferMedia && !mediaVisible/)
assert.match(cover, /videoSrc && !mediaDeferred/)
assert.match(cover, /coverSrc && !coverFailed && !mediaDeferred/)
assert.match(cover, /!mediaDeferred && priority && videoSrc && coverSrc/)
assert.match(cover, /!mediaDeferred && priority && !videoSrc && coverSrc && !sourceMedia/)
assert.match(cover, /preload\(imgSrc, \{[\s\S]*imageSrcSet: srcSet, imageSizes: coverSizes/)
assert.match(cover, /posterSrcSet = videoSrc && coverSrc/)
assert.match(cover, /const activePosterSrcSet = posterSrc === poster \? posterSrcSet : ''/)
assert.match(cover, /srcSet=\{activePosterSrcSet \|\| undefined\}/)
assert.match(cover, /sizes=\{activePosterSrcSet \? posterSizes : undefined\}/)
assert.match(cover, /imageSrcSet: posterSrcSet, imageSizes: posterSizes/)
assert.match(gameCard, /GAME_CARD_IMAGE_SIZES = '\(max-width: 607px\) calc\(50vw - 24px\), 240px'/)
assert.match(gameCard, /eager=\{eager\}/)
assert.match(gameCard, /priority=\{priority\}[\s\S]*quality=\{45\}/,
  '游戏卡片把轻量压缩档限制在 q45，priority 仍由 GameCover 单独选择更高优先级策略')
assert.match(gameCard, /deferMedia=\{deferCover\}/)
assert.match(
  gameCard,
  /sizes=\{coverSizes \?\? \(priority \|\| eager \? GAME_CARD_IMAGE_SIZES : undefined\)\}/,
  '优先封面和主动加载的首屏卡使用卡片宽度，调用方传入的真实尺寸仍优先',
)
assert.match(detailSections, /new IntersectionObserver\(\(\[entry\]\) => \{[\s\S]*?setCoversReady\(true\)[\s\S]*?\}\)/)
assert.match(detailSections, /GameCard key=\{g\.slug\} game=\{g\} showCoin=\{false\} deferCover=\{!coversReady\}/)
assert.match(gamesPage, /coverSizes=\{GAME_CARD_IMAGE_SIZES\}/)
assert.match(collectionPage, /coverSizes=\{GAME_CARD_IMAGE_SIZES\}/)
assert.match(collectionsPage, /eager=\{i < 4\} priority=\{i === 0\}/)
assert.match(
  read('src/components/home/sections.tsx'),
  /GameCard key=\{g\.slug\} game=\{g\} priority=\{i === 0\} eager=\{i === 0\} deferCover=\{i !== 0\} videoMode="visible"/,
  '首张 LCP 封面优先加载，其余封面延迟到接近视口，视频等可见后播放',
)
assert.match(
  read('src/components/home/sections.tsx'),
  /GameCardWide key=\{g\.slug\} game=\{g\} isNew=\{i < 3\} deferCover \/>/,
  '首页最新栏目低于首屏，所有横卡封面都等接近视口再挂载',
)
assert.match(collectionCard, /priority=\{priority && i === 0\}/)
assert.match(collectionCard, /eager=\{\(eager && !incoming\) \|\| swapped\}/)
assert.match(collectionCard, /COLLECTION_TILE_IMAGE_SIZES = 'auto, \(min-width: 1400px\) 160px, \(min-width: 640px\) 120px, 88px'/)
assert.match(collectionCard, /sizes=\{COLLECTION_TILE_IMAGE_SIZES\}/)
assert.match(collectionCard, /srcSet=\{incomingSrcSet \|\| undefined\}/,
  '合集轮播入场图使用与当前格子相同的响应式变体')
assert.match(collectionCard, /img\.srcset = srcSet/,
  '合集轮播预载的 URL 与最终显示共用一组响应式变体')

console.log('✅ 游戏列表和合集封面按真实展示尺寸加载，详情页相关推荐仅在进入视口后请求媒体')
