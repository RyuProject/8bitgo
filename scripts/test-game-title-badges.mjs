// 通过实际组件渲染三种称号，检查游戏译名、奖牌和个人中心链接。
import assert from 'node:assert/strict'
import { resolve, join } from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'vite'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'

const cache = mkdtempSync(join(tmpdir(), '8bitgo-title-test-'))
const vite = await createServer({
  cacheDir: cache,
  optimizeDeps: { noDiscovery: true, include: [] },
  configFile: false,
  resolve: { alias: { '@': resolve('src') } },
  oxc: { jsx: { runtime: 'automatic' } },
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
})
try {
  const { GameTitleBadges } = await vite.ssrLoadModule('/src/components/GameTitleBadges.tsx')
  const titles = [
    { gameSlug: 'mario', title: 'Mario', titleZh: '超级玛丽', place: 1 },
    { gameSlug: 'contra', title: 'Contra', titleZh: '魂斗罗', place: 2 },
    { gameSlug: 'zelda', title: 'Zelda', titleZh: '塞尔达', place: 3 },
  ]
  const render = (props) => renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(GameTitleBadges, props)))
  const plain = render({ titles })
  assert.match(plain, /超级玛丽 🏆/)
  assert.match(plain, /魂斗罗 🥈/)
  assert.match(plain, /塞尔达 🥉/)
  assert.doesNotMatch(plain, /href=/)
  const linked = render({ titles, linked: true })
  assert.match(linked, /href="\/games\/mario"/)
  assert.equal(render({ titles: [] }), '')
  // 评论里只显示玩家选中的一个；没选时取名次最高的，个人页仍显示全部
  const single = render({ titles, single: true })
  assert.match(single, /超级玛丽 🏆/)
  assert.doesNotMatch(single, /魂斗罗|塞尔达/)
  const chosen = render({ titles: titles.map((a) => (a.gameSlug === 'zelda' ? { ...a, selected: true } : a)), single: true })
  assert.match(chosen, /塞尔达 🥉/)
  assert.doesNotMatch(chosen, /超级玛丽|魂斗罗/)
  const comments = readFileSync(new URL('../src/components/comments/Comments.tsx', import.meta.url), 'utf8')
  assert.equal((comments.match(/<GameTitleBadges\b/g) ?? []).length, (comments.match(/<GameTitleBadges titles=\{\w+\} single \/>/g) ?? []).length)
  console.log('✓ 游戏称号组件三种奖牌、中文游戏名和链接渲染通过')
} finally {
  await vite.close()
  rmSync(cache, { recursive: true, force: true })
}
