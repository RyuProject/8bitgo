#!/usr/bin/env node
/**
 * 「看直播时画面最多放大到原生分辨率的几倍」的回归测试。跑：npm run test:live-scale
 *
 * 背景（2026-09-11 站长报的）：**大播放器会导致串流画面很糊。**
 *
 * 病因不是布局难看，是放大倍数：推流发的是**源画布的分辨率**，像素画那一档还刻意
 * `maintain-resolution`（videoTuning.ts：小源宁可掉帧也不减分辨率）。
 * 云端真 Chromium 实测（probe + Playwright，流按 256×240）：1920×1170 上画面
 * 1077×1010 = **4.21 倍**，2560×1440 上 4.45 倍 —— 而这是一条按 0.25 bit/像素/帧 压过的流。
 * 限 3 倍之后统一是 768×720；**矮屏（1280×720）上画面一个像素都没变**
 * （那里本来就是视口高度在限），完整表格在 screenAspect.ts 的 LIVE_MAX_SCALE 上方。
 *
 * ⚠️ 顺带钉一条结论，省得以后又绕回去：**「改回第一版布局」解决不了这件事。**
 * 09-07 那次「限宽 → 限高」的改动里画面尺寸一个像素都没变（推导在 stageHeightCap 上方），
 * 而 09-07 之前那个 8/4 两栏虽然真的更小，但它跟着窗口缩放 —— 4K 屏上照样撑到 1400 宽。
 * 只有「按流自己的分辨率限」才和窗口无关。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LIVE_MAX_SCALE,
  LIVE_MAX_WIDTH_PX,
  STAGE_CAP_EXPR,
  liveStageStyle,
  stableLiveGeometry,
  stageHeightCap,
} from '../src/emulator/screenAspect.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')
const code = (rel) => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

let failed = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`  ✅ ${name}`)
  } catch (e) {
    failed++
    console.error(`  ❌ ${name}\n     ${e.message}`)
  }
}

/** 几个真实平台的源尺寸 */
const NES = { width: 256, height: 240 }
const GB = { width: 160, height: 144 }
const DOS = { width: 640, height: 480 }
const NDS_STACK = { width: 256, height: 384 }

/* ---------------- 一、算出来的尺寸 ---------------- */

check('⚠️ 网络降分辨率只降画质，播放器宽高保持不变；恢复画质也不会跳动', () => {
  const initial = stableLiveGeometry(null, NES)
  const originalStyle = liveStageStyle(initial, false)
  const degraded = stableLiveGeometry(initial, { width: 128, height: 120 })
  assert.equal(degraded, initial, '收到低分辨率时不该把舞台改小')
  assert.deepEqual(liveStageStyle(degraded, false), originalStyle)
  const recovered = stableLiveGeometry(degraded, NES)
  assert.equal(recovered, initial, '画质恢复到原档时不该重新布局')
  assert.deepEqual(liveStageStyle(recovered, false), originalStyle)
  assert.equal(stableLiveGeometry(initial, { width: 2, height: 2 }), initial, '废帧不能改布局')
})

check('真正更大的画面与双屏等像素布局仍可更新，换场后能重建尺寸', () => {
  assert.deepEqual(stableLiveGeometry(NDS_STACK, { width: 512, height: 192 }), { width: 512, height: 192 })
  assert.deepEqual(stableLiveGeometry(NES, DOS), DOS)
  assert.deepEqual(stableLiveGeometry(null, GB), GB, '新一场直播不继承上一场的播放器尺寸')
})

check('观众端采用稳定几何，主播端仍然跟随核心上报的尺寸', () => {
  const src = code('src/emulator/EmulatorPlayer.tsx')
  assert.match(src, /session\.live \? stableLiveGeometry\(current, snapshot\) : snapshot/)
  assert.match(src, /sameRuntimeGeometry\(current, geometry\) \? current : geometry/,
    '核心重复上报相同尺寸时必须保留旧引用，避免播放器无意义重渲染')
  assert.match(src, /setGeometry\(null\)/, '换场必须清掉旧直播的尺寸')
})

check('按原生分辨率的整数倍限大小', () => {
  const s = liveStageStyle(NES, false)
  assert.equal(s.maxWidth, `${256 * LIVE_MAX_SCALE}px`)
  // 固定 16:9：高度从夹完的宽度按 9/16 折算
  assert.ok(s.maxHeight.includes(`${144 * LIVE_MAX_SCALE}px`))
})

check('⚠️ 观众端播放器固定 16:9，不跟着流的真实比例走', () => {
  /*
    产品决定：观众端播放器一律 16:9。竖屏流 / 4:3 老主机流在画面里
    object-fit:contain 居中留边，框不变形，详情页和列表布局也统一。
  */
  assert.equal(liveStageStyle(NES, false).aspectRatio, '16 / 9')
  assert.equal(liveStageStyle(NDS_STACK, false).aspectRatio, '16 / 9', '双屏上下叠（竖）也收成 16:9')
  assert.equal(liveStageStyle(DOS, false).aspectRatio, '16 / 9')
})

check('⚠️ 高度上限必须和视口上限做 min，不能顶掉它', () => {
  /*
    inline style 的优先级高过任何类名。直接写 `maxHeight: '720px'` 会把
    stageHeightCap 那条**顶掉** —— 矮屏（1280×720 的笔记本）上画面就会比视口还高，
    玩家得滚着看直播。
  */
  const normal = liveStageStyle(NES, false)
  assert.match(normal.maxHeight, /^min\(/)
  assert.ok(normal.maxHeight.includes(STAGE_CAP_EXPR.normal), '少了视口那一半')
  assert.ok(normal.maxHeight.includes(`${144 * LIVE_MAX_SCALE}px`), '少了分辨率那一半')
  // 沉浸模式那一档用的是另一个视口预算（顶栏藏了）
  const imm = liveStageStyle(NES, true)
  assert.ok(imm.maxHeight.includes(STAGE_CAP_EXPR.immersive))
  assert.ok(!imm.maxHeight.includes(STAGE_CAP_EXPR.normal))
})

check('⚠️ 不知道流多大时**不猜**', () => {
  // 第一帧还没到。这时候限成任何尺寸都是瞎猜，照走类名那一套
  for (const bad of [null, undefined, { width: 0, height: 0 }, { width: 256, height: 0 }, {}]) {
    assert.equal(liveStageStyle(bad, false), undefined, `${JSON.stringify(bad)} 竟然算出了上限`)
  }
})

check('倍数可调，且至少是 1 倍', () => {
  assert.equal(liveStageStyle(GB, false, 2).maxWidth, '320px')
  // 0 / 负数 / NaN 一律当 1 —— 限成 0 像素比不限糟得多
  for (const n of [0, -3, Number.NaN]) {
    assert.equal(liveStageStyle(GB, false, n).maxWidth, '160px', `${n} 倍没有兜到 1`)
  }
})

check('⚠️ 绝对宽度上限：大源（640×480）也不准铺满', () => {
  /*
    这一条是 09-11 第二轮加的，原因是第一版的上限**在线上完全空转**。
    第一版只有「流宽 × 3」，前提是「推过来的流就是原生分辨率」——
    实测不是：画布是主播的播放器大小 × dpr，384×224 的街机推出去是 2079×1098，
    于是上限算成 6237px，比任何显示器都宽（表格在 screenAspect.ts 的 LIVE_MAX_SCALE 上方）。

    站长的要求是「观众端看起来糊，用小播放器来弥补」，那就必须有一条
    **不看流尺寸**也成立的上限 —— 因为「流≈原生」这件事有漏网的路径：
    分享标签页推的是整个标签页（1080p 起步，故意不缩）、
    或者主播的浏览器不认 scaleResolutionDownBy。
  */
  assert.equal(liveStageStyle(DOS, false).maxWidth, `${LIVE_MAX_WIDTH_PX}px`)
  // 实测那条 2079×1098 的流：第一版给出 6237px（= 空转），现在被绝对上限接住
  assert.equal(liveStageStyle({ width: 2079, height: 1098 }, false).maxWidth, `${LIVE_MAX_WIDTH_PX}px`)
  assert.ok(2079 * LIVE_MAX_SCALE > 3000, '这条断言的前提是「流宽×倍数」确实大得离谱')
})

check('⚠️ 两条上限取小的那个 —— 小源仍然走倍数，不被绝对上限放大', () => {
  /*
    绝对上限是**上限**，不是目标值。写成 `maxWidth: 880px` 一刀切的话，
    NES 256 宽的流会被允许放到 880 = 3.44 倍，比原来的 3 倍更糊 ——
    一条本该收紧的规则反而放宽了，而且只在小机型上发生。
  */
  assert.equal(liveStageStyle(NES, false).maxWidth, `${256 * LIVE_MAX_SCALE}px`)
  assert.ok(256 * LIVE_MAX_SCALE < LIVE_MAX_WIDTH_PX, 'NES 三倍应当仍在绝对上限以内')
  assert.equal(liveStageStyle(GB, false).maxWidth, `${160 * LIVE_MAX_SCALE}px`)
})

check('⚠️ 高度从**夹完之后**的宽度按 16:9 折算，不是流高 × 倍数', () => {
  /*
    绝对上限一旦生效，「流高 × 倍数」就比宽度允许的高度大得多，那条 min 等于没写：
    固定 16:9 之后，DOS 夹到绝对上限宽之后高度只能按 9/16 折算，和流的比例无关 ——
    写「流高 × 倍数」（480×3 = 1440）的话高度一路完全不设限，矮屏上靠视口那一半兜着。
  */
  const dos = liveStageStyle(DOS, false)
  assert.ok(dos.maxHeight.includes(`${Math.round(LIVE_MAX_WIDTH_PX * 9 / 16)}px`), `折算错了：${dos.maxHeight}`)
  assert.ok(!dos.maxHeight.includes(`${480 * LIVE_MAX_SCALE}px`), '还在用流高 × 倍数')
  // 小源没被夹时，按 16:9 折算出来的高度就是宽 × 9/16（两条路在这里必须重合）
  const nes = liveStageStyle(NES, false)
  assert.ok(nes.maxHeight.includes(`${144 * LIVE_MAX_SCALE}px`), `小源那一路漂了：${nes.maxHeight}`)
})

check('绝对上限可调，且至少是 1px', () => {
  assert.equal(liveStageStyle(DOS, false, 3, 500).maxWidth, '500px')
  for (const n of [0, -3, Number.NaN]) {
    assert.equal(liveStageStyle(DOS, false, 3, n).maxWidth, '1px', `${n} 没有兜到 1`)
  }
})

/* ---------------- 二、两份数字必须同步 ---------------- */

check('⚠️ STAGE_CAP_EXPR 和 stageHeightCap 的类名是同一份数字', () => {
  /*
    Tailwind 的类名必须是字面量，而 CSS 的 calc() 里减号两侧要有空格 ——
    两种写法拼不成一个，只能写两遍。这条断言把它们钉在一起。
  */
  const squeeze = (s) => s.replace(/\s+/g, '')
  assert.ok(
    squeeze(stageHeightCap(false)).includes(squeeze(STAGE_CAP_EXPR.normal)),
    `普通档漂了：${stageHeightCap(false)} vs ${STAGE_CAP_EXPR.normal}`,
  )
  assert.ok(
    squeeze(stageHeightCap(true)).includes(squeeze(STAGE_CAP_EXPR.immersive)),
    `沉浸档漂了：${stageHeightCap(true)} vs ${STAGE_CAP_EXPR.immersive}`,
  )
})

/* ---------------- 三、只在该生效的地方生效 ---------------- */

check('⚠️ 只对观众生效，主播端一个像素都不动', () => {
  const src = code('src/emulator/EmulatorPlayer.tsx')
  const m = src.match(/const watchingLiveStage = ([^\n]+)/)
  assert.ok(m, '找不到 watchingLiveStage')
  assert.match(m[1], /session\?\.live/, '判据必须是「我在看别人的直播」')
  assert.match(m[1], /!narrow/, '手机上舞台是 auto 高度的三段，给它 aspectRatio 会把手柄和工具栏挤出去')
  assert.ok(
    !/liveSession/.test(m[1]),
    '判据里出现了 liveSession（那是「我在推流」= 主播）—— 主播看的是本地画布，不该被限',
  )
})

check('⚠️ 只挂在普通分支，全屏 / 游玩布局不能被夹住', () => {
  const src = read('src/emulator/EmulatorPlayer.tsx')
  const i = src.indexOf('liveCap\n')
  assert.ok(i > 0, '找不到那一支三元')
  // 上限出现在 embedFill 之后的那一支里（也就是最后那个「普通」分支）
  const branch = src.slice(src.indexOf('fullscreen\n            ?'), src.indexOf('dragging &&'))
  assert.ok(branch.includes('liveCap'), '上限没挂在普通分支里')
  const before = branch.slice(0, branch.indexOf('liveCap'))
  for (const other of ["'relative h-full'", "'fixed inset-0 z-[60]'"]) {
    assert.ok(before.includes(other), `${other} 那一支应该排在前面（也就是不受上限影响）`)
  }
})

check('⚠️ 限了之后要居中，否则框会贴在内容列左边', () => {
  const src = read('src/emulator/EmulatorPlayer.tsx')
  assert.match(src, /liveCap\s*\n?\s*\? 'relative mx-auto'/)
})

check('⚠️ 舞台的比例和高度上限这时只能有一个来源', () => {
  /*
    一个类名（sm:aspect-video / lg:max-h-[…]）+ 一条 inline 规则同时描述同一件事，
    谁赢就要去想优先级 —— 而 inline 永远赢，于是类名那份成了误导。
    所以这一支把两个类名一起让出去。
  */
  const src = read('src/emulator/EmulatorPlayer.tsx')
  const branch = src.slice(src.indexOf("liveCap\n"), src.indexOf('dragging &&'))
  const fallback = branch.slice(branch.indexOf(': cx('))
  assert.ok(fallback.includes('desktopScreenAspect'), '非直播那一支照旧用类名')
  const capped = branch.slice(0, branch.indexOf(': cx('))
  assert.ok(!capped.includes('desktopScreenAspect') && !capped.includes('stageHeightCap'))
})

/* ---------------- 四、观众端必须上报流的分辨率 ---------------- */

check('⚠️ liveview 要上报流的真实尺寸（以前一次都没报过）', () => {
  const src = code('src/emulator/adapters/liveview.ts')
  assert.match(src, /options\.onGeometry\?\.\(\{ width: w, height: h \}\)/, '没有上报几何 —— 上限就无从算起')
  assert.match(src, /if \(!usableVideoSize\(w, h\)\) return/, '一条 2×2 的废流报上去会把舞台限成 6×6')
  // 主播换游戏 / NDS 切布局时流的尺寸会变
  assert.match(src, /video\.addEventListener\('resize', reportSize\)/, '没跟着 resize 更新')
  assert.match(src, /video\.removeEventListener\('resize', reportSize\)/, 'destroy 时要摘掉')
})

check('第一帧那一刻就报（不然进来的头几秒是按旧尺寸限的）', () => {
  const src = code('src/emulator/adapters/liveview.ts')
  // ⚠️ 锚点要取 onEvent 那个函数体，别拿 `tinyFrame = false` 去 indexOf ——
  // 那个串在文件里出现三次，第一次是模块顶部的声明（第一版就这么假红过）
  const i = src.indexOf('const onEvent = () =>')
  assert.ok(i > 0, '找不到 onEvent')
  const body = src.slice(i, src.indexOf('const cleanup', i))
  const report = body.indexOf('reportSize()')
  const fire = body.indexOf('fire()')
  assert.ok(report >= 0, 'onEvent 里没上报尺寸')
  assert.ok(report < fire, '要在 fire() 之前报 —— 否则上层撤进度条那一刻还不知道流多大')
})


/* ---------------- 三、详情页的稳定网格版面 ---------------- */

const GDP = code('src/pages/GameDetailPage.tsx')

check('⚠️ watchLayout 由 URL 的 ?live= 决定，不是运行时的 session.live', () => {
  /*
    用运行时状态的话，版面会在「开播 / 断流」的瞬间跳一下；更要命的是一旦哪天有人
    顺手把它改成两套 JSX，`<EmulatorPlayer>` 就会在那一刻被卸载重建 —— 正在看的那路直播
    当场断流。URL 参数在这个页面的整个生命周期里不变，没有这个风险。
  */
  assert.match(GDP, /const watchLayout = Boolean\(liveInvite\)/, 'watchLayout 的判据被改掉了')
})

check('⚠️ 沉浸模式优先：那时侧栏是收起的，播放器该吃满 12 列', () => {
  assert.match(GDP, /const watchLayout = Boolean\(liveInvite\) && !matchPlayer && !immersive/, '沉浸模式下还在按 8 列排')
})

check('看直播或联机时播放器缩到三分之二宽；自己玩时播放器整行、下面资料 + 341px 右栏（2026-11 新版设计稿）', () => {
  assert.match(
    GDP,
    /const twoColumn = watchLayout \|\| matchLayout/,
    '两种侧栏布局必须共用同一判断',
  )
  // 看直播 / 联机是 2:1 两栏、间距 16px（2027-01 新稿，1440 屏上 768 + 384）；自己玩时网格换成「正文 + 341px 右栏」，播放器跨两列整行
  assert.match(
    GDP,
    /twoColumn\s*\? 'gap-x-4 gap-y-8 lg:grid-cols-\[minmax\(0,2fr\)_minmax\(0,1fr\)\]'\s*: 'gap-x-6 gap-y-5 xl:gap-y-\[21px\] xl:grid-cols-\[minmax\(0,1fr\)_341px\]'/,
    '网格两种形态的列定义不对',
  )
  assert.match(
    GDP,
    /cx\('w-full min-w-0', !twoColumn && 'xl:col-span-2'\)/,
    '播放器那一层的列宽不对',
  )
})

check('⚠️ 看直播 / 联机时侧栏要显式排到第 2 列、第 1 行、跨两行', () => {
  /*
    不写这一条的话自动排版是：播放器 8 列落第 1 行 → 资料区 8 列放不下落第 2 行 →
    侧栏补到第 2 行右边。结果侧栏和**标题**齐平，比播放器矮一整行 —— 正是参考图里没有的样子。
  */
  assert.match(
    GDP,
    /twoColumn\s*\?\s*'lg:col-start-2 lg:row-start-1 lg:row-span-2'/,
    '侧栏没有显式定位',
  )
})

check('⚠️ 播放器只能有一处 JSX —— 两套版面绝不能写成两套 JSX', () => {
  /*
    换位置 = React 卸载重建。观众那边是直播当场断流，自己玩那边是这一局没落盘的进度没了。
    两种版面必须靠**只换类名**实现，DOM 结构一个字不动。
  */
  const hits = GDP.match(/<EmulatorPlayer\s/g) ?? []
  assert.equal(hits.length, 1, `<EmulatorPlayer> 出现了 ${hits.length} 处`)
})

check('⚠️ 播放器和侧栏在**同一个**网格元素里（版面切换只换类名）', () => {
  // 两者之间再开一个 grid 的话，「顶边齐」是做不到的 —— col-start / row-start 只对同一个网格生效；
  // 把两种版面写成两个网格元素的话，切换时 <EmulatorPlayer> 会被卸载（直播断流 / 进度丢失）
  const at = GDP.search(/<div\s+data-game-detail-grid\b/)
  const player = GDP.search(/<EmulatorPlayer\s/)
  const aside = GDP.search(/<aside\b/)
  assert.ok(at > 0 && at < player, '合并后的网格不在播放器之前')
  assert.ok(player < aside, '播放器应当排在侧栏之前')
  const between = GDP.slice(player, aside)
  assert.ok(!/grid-cols-12|grid-cols-\[/.test(between), '播放器和侧栏之间又开了一个网格')
})

console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exit(failed ? 1 : 0)
