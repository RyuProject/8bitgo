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
const sidebarGames = read('src/components/layout/SidebarGameBoxes.tsx')
const rankCard = read('src/components/game/GameRankCard.tsx')

assert.match(cover, /const coverSizes = sizes \|\| \(thumb \? '96px' : ''\)/,
  '封面缩略图要使用 96px 目标尺寸，已知卡片尺寸由调用方优先指定')
assert.match(cover, /sizes=\{srcSet \? coverSizes \|\| \(priority \|\| eager \|\| deferMedia \? '100vw' : 'auto, 100vw'\) : undefined\}/,
  '响应式图片优先使用实际尺寸，否则保留按优先级选择的默认尺寸')
assert.match(cover, /sizes=\{srcSet && !sourceMedia \? coverSizes \|\| \(priority \|\| eager \|\| deferMedia \? '100vw' : 'auto, 100vw'\) : undefined\}/,
  'picture 的主图与 source 必须使用同一组尺寸策略')
assert.equal((cover.match(/decoding=\{priority \? 'sync' : 'async'\}/g) ?? []).length, 2,
  '只有首屏优先封面与视频海报同步解码，其余仍异步解码')
assert.match(cover, /deferMedia\?: boolean/)
assert.match(cover, /const mediaDeferred = deferMedia && !mediaVisible/)
assert.match(cover, /loading=\{priority \|\| eager \|\| deferMedia \? 'eager' : 'lazy'\}/,
  '延迟封面通过视口观察器放行后立即请求，避免再叠一层原生懒加载')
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
  '列表封面统一用 45 档压缩，priority 仍由 GameCover 单独选择加载优先级')
assert.match(gameCard, /deferMedia=\{deferCover\}/)
assert.match(rankCard, /sizes="\(max-width: 607px\) calc\(50vw - 24px\), 240px"/,
  '榜单封面在延迟放行后仍按实际卡片宽度选择图片档位')
assert.match(
  gameCard,
  /sizes=\{coverSizes \?\? GAME_CARD_IMAGE_SIZES\}/,
  '所有方卡包括懒加载卡都按真实尺寸选择封面，调用方传入的真实尺寸仍优先',
)
assert.match(detailSections, /new IntersectionObserver\(\(\[entry\]\) => \{[\s\S]*?setCoversReady\(true\)[\s\S]*?\}\)/)
assert.match(detailSections, /GameCard key=\{g\.slug\} game=\{g\} showCoin=\{false\} deferCover=\{!coversReady\}/)
assert.match(gamesPage, /coverSizes=\{GAME_CARD_IMAGE_SIZES\}/)
assert.match(collectionPage, /coverSizes=\{GAME_CARD_IMAGE_SIZES\}/)
assert.match(collectionsPage, /eager=\{i < 4\} priority=\{i === 0\}/)
assert.match(
  read('src/components/home/sections.tsx'),
  /GameCard key=\{g\.slug\} game=\{g\} priority=\{i === 0\} eager=\{i === 0\} deferCover=\{i !== 0\} coverSizes=\{HOME_CARD_SIZES\} videoMode="visible"/,
  '首张 LCP 封面优先加载，其余封面延迟到接近视口，视频等可见后播放',
)
assert.match(
  read('src/components/home/sections.tsx'),
  /GameCardWide key=\{g\.slug\} game=\{g\} isNew=\{i < 3\} deferCover \/>/,
  '首页最新栏目低于首屏，所有横卡封面都等接近视口再挂载',
)
assert.match(collectionCard, /priority=\{priority && i === 0\}/)
assert.match(collectionCard, /eager=\{\(eager && !incoming\) \|\| swapped\}/)
assert.match(collectionCard, /sizes="120px"/)
assert.match(sidebarGames, /GameCover game=\{g\} ratio="landscape"[^\n]*sizes="56px" quality=\{60\} still/,
  '侧栏最近游玩封面必须按 56px 展示宽度选图，并使用列表卡质量档')

console.log('✅ 游戏列表和合集封面按真实展示尺寸加载，延迟图片进入预取区后立即请求')
