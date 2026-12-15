import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUILTIN_WEB_GAMES } from '../shared/builtin-web-games.js'
import { games } from '../src/data/games.ts'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const slugs = [
  'animal-crossing-wild-world',
  'brotato-wasm-rip',
  'keep-talking-nobody-explodes-wasm-rip',
  'hill-climb-racing-truffled',
  'chaotic-spin',
  'color-turntable',
  'tamaweb',
  'diablo-1-d07riv-web',
  'super-mario-galaxy-smgwebport',
  'little-fighter-2-online',
  'max-payne-browser-port',
  'murdoku',
  'starcraft-openbw',
  'undertale-turbowarp-project',
  'quake-fteqw-webgl',
  'tsukihime-tsukiweb',
  'red-alert-2-ra2web',
  'ride-tales',
  'roadster-rush',
  'beyond-the-mountain-gate',
  'doodle-shooter',
  'tesana-browser-games',
  'the-legend-of-zelda-breath-of-the-wild-html5-2017',
]
const topLevelOnly = new Set([
  'little-fighter-2-online',
  'the-legend-of-zelda-breath-of-the-wild-html5-2017',
])

assert.equal(slugs.length, 23)
for (const slug of slugs) {
  const game = games.find((item) => item.slug === slug)
  const webGame = BUILTIN_WEB_GAMES[slug]
  assert.ok(game, `${slug} 必须有游戏记录`)
  assert.equal(game.platform, 'html5', `${slug} 必须使用 HTML5 播放器`)
  assert.ok(webGame?.entry?.startsWith('https://'), `${slug} 必须有安全的 HTTPS 游戏入口`)
  assert.equal(game.cover, `/game-covers/${slug}.svg`, `${slug} 的数据记录必须指向配套封面`)
  assert.equal(Boolean(webGame.externalLaunchUrl), topLevelOnly.has(slug), `${slug} 的启动方式必须符合已确认的 iframe 规则`)

  const svg = await readFile(resolve(root, 'public', game.cover.slice(1)), 'utf8')
  assert.match(svg, /^<\?xml[^>]+\?>\s*<svg\b/)
  assert.match(svg, /viewBox="0 0 640 640"/, `${slug} 的卡片封面必须是方形构图`)
  assert.doesNotMatch(svg, /<image\b|\bhref\s*=|url\(https?:/i, `${slug} 的封面不能依赖远程图片`)
  assert.ok(Buffer.byteLength(svg) < 20_000, `${slug} 的 SVG 应保持轻量`)
}

console.log(`第三方 HTML5 封面：${slugs.length} 款记录、封面和启动方式均通过`)
