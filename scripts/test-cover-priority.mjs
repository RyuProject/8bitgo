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

assert.match(cover, /const coverSizes = sizes \|\| \(thumb \? '96px' : ''\)/,
  '封面缩略图要使用 96px 目标尺寸，已知卡片尺寸由调用方优先指定')
assert.match(cover, /sizes=\{srcSet \? coverSizes \|\| \(priority \|\| eager \? '100vw' : 'auto, 100vw'\) : undefined\}/,
  '响应式图片优先使用实际尺寸，否则保留按优先级选择的默认尺寸')
assert.match(cover, /sizes=\{srcSet && !sourceMedia \? coverSizes \|\| \(priority \|\| eager \? '100vw' : 'auto, 100vw'\) : undefined\}/,
  'picture 的主图与 source 必须使用同一组尺寸策略')
assert.equal((cover.match(/decoding=\{priority \? 'sync' : 'async'\}/g) ?? []).length, 2,
  '首屏优先图与视频海报同步解码，其它封面异步解码')
assert.match(cover, /deferMedia\?: boolean/)
assert.match(cover, /const mediaDeferred = deferMedia && !mediaVisible/)
assert.match(cover, /videoSrc && !mediaDeferred/)
assert.match(cover, /coverSrc && !coverFailed && !mediaDeferred/)
assert.match(cover, /!mediaDeferred && priority && videoSrc && coverSrc/)
assert.match(cover, /posterSrcSet = videoSrc && coverSrc/)
assert.match(cover, /const activePosterSrcSet = posterSrc === poster \? posterSrcSet : ''/)
assert.match(cover, /srcSet=\{activePosterSrcSet \|\| undefined\}/)
assert.match(cover, /sizes=\{activePosterSrcSet \? posterSizes : undefined\}/)
assert.match(cover, /imageSrcSet: posterSrcSet, imageSizes: posterSizes/)
assert.match(gameCard, /GAME_CARD_IMAGE_SIZES = '240px'/)
assert.match(gameCard, /eager=\{eager\}/)
assert.match(gameCard, /priority=\{priority\}/)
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
  /GameCard key=\{g\.slug\} game=\{g\} priority=\{i === 0\} eager=\{i < 3\} deferCover=\{i >= 3\}/,
  '精选栏只把首张设为高优先级，主动加载首三张并延后其余封面',
)
assert.match(
  read('src/components/home/sections.tsx'),
  /GameCardWide key=\{g\.slug\} game=\{g\} isNew=\{i < 3\} priority=\{i === 0\} deferCover=\{i !== 0\}/,
  '首页宽卡片只提升首张可见封面的优先级，并延后其余媒体',
)
assert.match(collectionCard, /priority=\{priority && i === 0\}/)
assert.match(collectionCard, /eager=\{\(eager && !incoming\) \|\| swapped\}/)
assert.match(collectionCard, /COLLECTION_TILE_IMAGE_SIZES = 'auto, \(min-width: 1400px\) 160px, \(min-width: 640px\) 120px, 88px'/)
assert.match(collectionCard, /sizes=\{COLLECTION_TILE_IMAGE_SIZES\}/)

console.log('✅ 游戏列表和合集封面按真实展示尺寸加载，详情页相关推荐仅在进入视口后请求媒体')
