import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BUILTIN_WEB_GAMES, builtinWebGameFor } from '../shared/builtin-web-games.js'
import { games } from '../src/data/games.ts'

const slug = 'the-legend-of-zelda-breath-of-the-wild-html5-2017'
const directGameUrl = 'https://playobsidian.com/cdn/assets/html/ef03b68c-b26e-4a2d-a340-d37b25f80c42/2/index.html'
const game = games.find((item) => item.slug === slug)
const webGame = builtinWebGameFor(slug)

assert.ok(game, 'BOTW must exist as a game catalog entry')
assert.equal(game.platform, 'html5')
assert.equal(game.titleZh, '塞尔达传说：旷野之息')
assert.equal(game.rom, directGameUrl)
assert.equal(webGame?.entry, directGameUrl)
assert.equal(webGame?.externalLaunchUrl, directGameUrl)
assert.equal(webGame?.isolated, false)
assert.equal(Object.keys(BUILTIN_WEB_GAMES).filter((key) => key === slug).length, 1)

const page = readFileSync(new URL('../src/pages/GameDetailPage.tsx', import.meta.url), 'utf8')
const roms = readFileSync(new URL('../src/services/roms.ts', import.meta.url), 'utf8')
assert.match(page, /\) : externalLaunchUrl \? \([\s\S]*?href=\{externalLaunchUrl\}[\s\S]*?target="_blank"[\s\S]*?rel="noopener noreferrer"[\s\S]*?\) : usesIsolatedLaunchCard \? \(/)
assert.match(page, /\) : usesIsolatedLaunchCard \? \([\s\S]*?<EmulatorPlayer/)
assert.match(page, /!usesIsolatedLaunchCard && !externalLaunchUrl && !liveInvite/)
assert.match(roms, /if \(game\.platform === 'html5' && builtinWebGameFor\(game\.slug\)\?\.externalLaunchUrl\) return false/)
console.log('BOTW PlayObsidian iframe launch: 3 groups passed')
