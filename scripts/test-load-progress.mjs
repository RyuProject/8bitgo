/**
 * 加载进度的回归测试 —— 盯的是「一直卡在 80% 不动」那个用户报告。
 *
 * 80% 不是巧合，它是 `LOAD_PHASE_RANGE.rom` 的上界。事故链条是这样的：
 *
 *   1. EmulatorJS（站上绝大多数平台的运行时）和 J2ME **从来不报 `phase: 'starting'`**
 *   2. ROM 下完 → 整条进度正好 0.80，而进度时钟还停在 'rom'
 *   3. 播放器的视觉计时器按 'rom' 算，上限是 `0.8 - 0.01 = 0.79`
 *   4. 0.79 < 0.80，被 `Math.max(已显示, 计时值)` 原样吃掉
 *   5. 于是 WASM 编译 + 核心初始化那十几到几十秒里，条子**一个像素都不动**
 *
 * 修法是在播放器里定一条通用规矩：当前阶段跑满了就自己进下一阶段（不等适配器报）。
 * 这里把那条规矩和视觉计时器的公式一起复刻出来，验「有它」和「没它」的差别 ——
 * 公式本身在 EmulatorPlayer.tsx 里，是 React 组件的一部分，没法直接 import。
 *
 * 跑：npm run test:load-progress
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const {
  abortableDelay,
  createOverallRatio,
  createSpeedMeter,
  fetchBlobWithProgress,
  fetchWithProgress,
  DEFAULT_LOAD_PROGRESS_PLAN,
  firstLoadProgressPhase,
  liftRatio,
  loadProgressDurationMs,
  loadProgressPlan,
  loadProgressRange,
  nextLoadProgressPhase,
  nextStartupMilestone,
  startingSegmentMs,
  STARTING_MILESTONE,
  STARTING_MILESTONE_CAP,
  windowsGuestStartupBudgetMs,
} = await import(fileURLToPath(new URL('../src/emulator/loadProgress.ts', import.meta.url)))
const { formatSpeed } = await import(fileURLToPath(new URL('../src/lib/emulator.ts', import.meta.url)))
const { romCacheStatusFromHeaders, summarizeRomCacheStatuses } = await import(fileURLToPath(new URL('../src/services/romCacheStatus.ts', import.meta.url)))
const { createLoadProgressSession } = await import(fileURLToPath(new URL('../src/emulator/loadProgressSession.ts', import.meta.url)))

assert.deepEqual(romCacheStatusFromHeaders(new Headers({ 'CF-Cache-Status': 'HIT', 'X-8BitGo-Edge-Cache': 'MISS', 'EO-Cache-Status': 'HIT' })), {
  cloudflare: 'hit', worker: 'miss', edgeOne: 'hit',
}, '缓存头只折叠成固定枚举')
assert.deepEqual(romCacheStatusFromHeaders(new Headers({ 'CF-Cache-Status': 'HIT; host=secret.example' })), {
  cloudflare: 'other', worker: 'unknown', edgeOne: 'unknown',
}, '不保留缓存头附带的任意文本')
assert.deepEqual(summarizeRomCacheStatuses([
  { cloudflare: 'hit', worker: 'hit', edgeOne: 'hit' },
  { cloudflare: 'unknown', worker: 'miss', edgeOne: 'miss' },
]), { cloudflare: 'partial', worker: 'mixed', edgeOne: 'mixed' }, '多分片缓存状态压成混合或部分可见的固定标签')

/* ---- 播放器那套的最小复刻（逐字照抄 EmulatorPlayer.tsx 的公式与常量）---- */
const LOAD_PHASE_DURATION_MS = { engine: 20_000, assets: 45_000, rom: 45_000 }
const CEILING = 0.99

/** 逐字照抄 EmulatorPlayer.tsx 的 makeProgressClock */
function makeClock(plan, phase, startup = 0, milestones = false, now = 0) {
  const [start, end] = loadProgressRange(plan, phase)
  const span = end - start
  const segmented = phase === 'starting' && milestones
  return {
    phase,
    startedAt: now,
    from: segmented ? start + span * startup : start,
    to: segmented ? start + span * nextStartupMilestone(startup) : end,
    startup: segmented ? startup : 0,
    milestones,
  }
}

function makePlayer({ autoAdvance, floor = 0, milestones = false, launchDelay = 24, plan = DEFAULT_LOAD_PROGRESS_PLAN }) {
  const overall = createOverallRatio(floor, plan)
  let clock = makeClock(plan, firstLoadProgressPhase(plan), 0, milestones, 0)
  let signal = { phase: clock.phase, measurable: false }
  let shown = floor

  const enterPhase = (phase, now) => {
    const nextIndex = plan.order.indexOf(phase)
    const currentIndex = plan.order.indexOf(clock.phase)
    if (nextIndex < 0 || nextIndex <= currentIndex) return
    clock = makeClock(plan, phase, 0, milestones, now)
    signal = { phase, measurable: false }
  }
  const enterMilestone = (startup, now) => {
    if (startup === undefined) return
    if (clock.phase !== 'starting' || startup <= clock.startup + 1e-6) return
    clock = makeClock(plan, 'starting', Math.min(STARTING_MILESTONE_CAP, startup), true, now)
  }
  const advance = (now) => {
    if (clock.phase === 'starting') {
      if (!clock.milestones) return
      const next = nextStartupMilestone(clock.startup)
      if (next >= 1) return
      clock = makeClock(plan, 'starting', next, true, now)
      signal = { phase: 'starting', measurable: false }
      return
    }
    const next = nextLoadProgressPhase(plan, clock.phase)
    if (next) {
      clock = makeClock(plan, next, 0, clock.milestones, now)
      signal = { phase: next, measurable: false }
    }
  }
  return {
    get shown() { return shown },
    get phase() { return clock.phase },
    get startup() { return clock.startup },
    onProgress(p, now) {
      enterPhase(p.phase, now)
      enterMilestone(p.startup, now)
      if (clock.phase === p.phase && ((p.loaded !== undefined && p.loaded > 0) || p.ratio !== undefined)) {
        signal = { phase: p.phase, measurable: true }
      }
      const actual = Math.min(CEILING, overall(p))
      shown = Math.max(shown, actual)
      const phaseEnd = liftRatio(floor, loadProgressRange(plan, clock.phase)[1])
      if (autoAdvance && actual >= phaseEnd - 1e-6) advance(now)
    },
    /** 250ms 那个视觉计时器的一拍 */
    tick(now) {
      const duration =
        clock.phase === 'starting'
          ? clock.milestones
            ? startingSegmentMs(clock.startup, true, launchDelay)
            : loadProgressDurationMs(plan, clock.phase)
          : plan === DEFAULT_LOAD_PROGRESS_PLAN
            ? LOAD_PHASE_DURATION_MS[clock.phase]
            : loadProgressDurationMs(plan, clock.phase)
      const elapsed = now - clock.startedAt
      const visualStart = Math.max(0.01, clock.from)
      const visualEnd = Math.max(visualStart, Math.min(CEILING, clock.to - 0.01))
      if (!(signal.phase === clock.phase && signal.measurable)) {
        shown = Math.max(
          shown,
          Math.min(CEILING, liftRatio(floor, visualStart + (visualEnd - visualStart) * Math.min(1, elapsed / duration))),
        )
      }
      if (autoAdvance && elapsed >= duration && !(signal.phase === clock.phase && signal.measurable)) advance(now)
    },
  }
}

/**
 * 复刻 2026-09-11 实测到的那条 Windows 客体时间线（zeek-the-geek / Win3.11，热缓存）。
 * 时刻是实测值，不是拍脑袋：0.4s 下载完、0.5s 后 ci-ready、2.4s 桌面、
 * 改完之后约 12s 敲完命令。
 */
function runWindowsGuestLoad(player, t0 = 0) {
  player.onProgress({ phase: 'engine', ratio: 1 }, t0)
  player.onProgress({ phase: 'assets', loaded: 6_425_021, total: 6_425_021, ratio: 1 }, t0 + 300)
  player.onProgress({ phase: 'rom', loaded: 166_281, total: 166_281, ratio: 1 }, t0 + 400)
  player.onProgress({ phase: 'starting' }, t0 + 400)
  return t0 + 400
}

/** 复刻 EmulatorJS 的行为：报 engine / rom，**从不报 starting** */
function runEmulatorJsLoad(player, { t0 = 0 } = {}) {
  player.onProgress({ phase: 'engine', loaded: 2_000_000, total: 2_000_000, ratio: 1 }, t0)
  player.onProgress({ phase: 'rom', loaded: 500_000, total: 1_000_000, ratio: 0.5 }, t0 + 1000)
  player.onProgress({ phase: 'rom', loaded: 1_000_000, total: 1_000_000, ratio: 1 }, t0 + 2000)
  return t0 + 2000
}

let n = 0
let failedChecks = 0
/**
 * ⚠️ 断言失败**不再抛异常**，而是记一笔继续往下跑。
 *
 * 原来是 `assert.ok(cond, msg)` —— 第一条炸了整个进程就退出，后面的用例一条都不执行。
 * 2026-09-11 的教训：test:indexnow 从 09-08 起就红着，28 条里只跑到第 6 条，
 * 后面 22 条三天没被执行过，而没人知道，因为根本没人跑它（现在有 `npm test` 了）。
 * 一条小毛病不该把整套的价值清零。
 *
 * 退出码由下面那个 exit 钩子负责 —— 有失败就是非零，绝不会变成静默通过。
 */
const ok = (cond, msg) => {
  if (cond) {
    n++
    console.log('✅ ' + msg)
    return
  }
  failedChecks++
  console.log('❌ ' + msg)
}
process.on('exit', () => {
  if (failedChecks) {
    console.log(`\n❌ ${failedChecks} 项失败（上面带 ❌ 的那几条）`)
    process.exitCode = 1
  }
})

console.log('── 全平台按真实启动链分配区域 ──')
{
  const cases = [
    [{ runtime: 'emulatorjs', platform: 'nes' }, 'emulatorjs-cartridge', ['engine', 'assets', 'rom', 'starting']],
    [{ runtime: 'emulatorjs', platform: 'psx' }, 'emulatorjs-large-media', ['engine', 'assets', 'rom', 'starting']],
    // 远端街机 ROM 先于 loader.js 下载完成（prepareRemoteArcadeRom），rom 必须排在 engine 之前
    [{ runtime: 'emulatorjs', platform: 'arcade' }, 'emulatorjs-arcade', ['rom', 'engine', 'assets', 'starting']],
    [{ runtime: 'emulatorjs', platform: 'arcade', core: 'mame-current' }, 'emulatorjs-arcade-mame', ['rom', 'engine', 'assets', 'starting']],
    [{ runtime: 'emulatorjs', platform: 'arcade', mameMedia: true, core: 'mame-current' }, 'emulatorjs-arcade-mame-media', ['rom', 'engine', 'assets', 'starting']],
    [{ runtime: 'emulatorjs', platform: 'arcade', localFile: true }, 'emulatorjs-arcade-local', ['engine', 'assets', 'rom', 'starting']],
    [{ runtime: 'ruffle', platform: 'flash' }, 'flash', ['rom', 'starting']],
    [{ runtime: 'html5', platform: 'html5' }, 'html5-surface', ['starting']],
    [{ runtime: 'jsnes', platform: 'nes' }, 'jsnes', ['engine', 'rom', 'starting']],
    [{ runtime: 'j2me', platform: 'java' }, 'j2me', ['rom', 'engine', 'starting']],
    [{ runtime: 'webretro', platform: 'nds' }, 'webretro', ['rom', 'engine', 'assets', 'starting']],
    [{ runtime: 'play', platform: 'ps2' }, 'ps2-stream', ['rom', 'engine', 'starting']],
    [{ runtime: 'ppsspp', platform: 'psp' }, 'ppsspp-stream', ['engine', 'rom', 'starting']],
    [{ runtime: 'dolphin', platform: 'gamecube' }, 'dolphin-stream', ['engine', 'rom', 'starting']],
    [{ runtime: 'jsdos', platform: 'dos' }, 'dos-bundle', ['engine', 'rom', 'starting']],
    [{ runtime: 'jsdos', platform: 'dos', streaming: true }, 'dos-sockdrive', ['engine', 'rom', 'starting']],
    [{ runtime: 'jsdos', platform: 'dos', windowsGuest: true }, 'windows-bundle', ['engine', 'assets', 'rom', 'starting']],
    [{ runtime: 'jsdos', platform: 'dos', windowsGuest: true, streaming: true }, 'windows-sockdrive', ['engine', 'assets', 'rom', 'starting']],
    [{ runtime: 'cloudgame', platform: 'nes' }, 'cloudgame-surface', ['starting']],
    [{ runtime: 'liveview', platform: 'nes' }, 'liveview-surface', ['starting']],
  ]

  for (const [ctx, expectedId, expectedOrder] of cases) {
    const plan = loadProgressPlan(ctx)
    assert.equal(plan.id, expectedId)
    assert.deepEqual(plan.order, expectedOrder)
    assert.equal(firstLoadProgressPhase(plan), expectedOrder[0])
    let cursor = 0
    for (let i = 0; i < plan.order.length; i += 1) {
      const phase = plan.order[i]
      const [start, end] = loadProgressRange(plan, phase)
      assert.ok(Math.abs(start - cursor) < 1e-9, `${plan.id}/${phase} 前一段无空洞`)
      assert.ok(end > start, `${plan.id}/${phase} 占有效区域`)
      assert.equal(nextLoadProgressPhase(plan, phase), plan.order[i + 1])
      assert.ok(loadProgressDurationMs(plan, phase) > 0, `${plan.id}/${phase} 有视觉预算`)
      cursor = end
    }
    assert.ok(Math.abs(cursor - 1) < 1e-9, `${plan.id} 精确覆盖 0~100%`)
  }

  const html = loadProgressPlan({ runtime: 'html5', platform: 'html5' })
  assert.deepEqual(loadProgressRange(html, 'starting'), [0, 1], '⭐ HTML5 不再无依据地从 80% 起步')
  const flash = loadProgressPlan({ runtime: 'ruffle', platform: 'flash' })
  assert.deepEqual(loadProgressRange(flash, 'rom'), [0, 0.6], '⭐ Flash 的真实 SWF 下载从 0% 开始')
  const ps2 = loadProgressPlan({ runtime: 'play', platform: 'ps2' })
  assert.deepEqual(ps2.order, ['rom', 'engine', 'starting'], '⭐ PS2 按“探盘 → 大引擎 → 启动”顺序显示')
  const windows = loadProgressPlan({ runtime: 'jsdos', platform: 'dos', windowsGuest: true })
  assert.ok(loadProgressRange(windows, 'assets')[1] - loadProgressRange(windows, 'assets')[0] === 0.4, '⭐ Windows 系统镜像独占 40%')
  const psp = loadProgressPlan({ runtime: 'ppsspp', platform: 'psp' })
  assert.ok(loadProgressRange(psp, 'engine')[1] === 0.5, '⭐ PSP 隔离运行时与核心占 50%，不再把 Range 探测当主要工作')
}

console.log('── 复现旧行为：确认 80% 真的会冻住 ──')
{
  const old = makePlayer({ autoAdvance: false })
  const t = runEmulatorJsLoad(old)
  ok(Math.abs(old.shown - 0.8) < 1e-9, `ROM 下完时正好停在 ${(old.shown * 100).toFixed(0)}%`)
  ok(old.phase === 'rom', '而进度时钟还停在 rom —— EmulatorJS 不报 starting')
  // 之后 30 秒一个进度事件都没有（WASM 在编译），只有视觉计时器在跑
  for (let i = 1; i <= 120; i++) old.tick(t + i * 250)
  ok(Math.abs(old.shown - 0.8) < 1e-9, '⭐ 30 秒过去，条子一个像素都没动 —— 这就是用户报的「卡在 80%」')
}

console.log('\n── 新行为：跑满就自己进下一阶段 ──')
{
  const p = makePlayer({ autoAdvance: true })
  const t = runEmulatorJsLoad(p)
  ok(p.phase === 'starting', '⭐ ROM 一下完就自动进了 starting，不等适配器报')
  p.tick(t + 5_000)
  ok(p.shown > 0.8, `5 秒后已经走到 ${(p.shown * 100).toFixed(0)}%，条子在动`)
  for (let i = 1; i <= 200; i++) p.tick(t + i * 250)
  ok(p.shown > 0.95 && p.shown <= CEILING, `一直爬到 ${(p.shown * 100).toFixed(0)}%，且不超过 99% 的天花板`)
}

console.log('\n── 拿不到 Content-Length 时不能谎报已进入启动 ──')
{
  /*
    没有 total 时 ratio 是 undefined，createOverallRatio 走渐近映射，
    **永远到不了阶段上界**。旧逻辑在视觉预算耗光后会擅自跳到 starting，导致慢网下
    游戏明明还在下载，文案却说“正在启动”。现在只要真实字节仍在报，就留在原阶段。
  */
  const p = makePlayer({ autoAdvance: true })
  p.onProgress({ phase: 'rom', loaded: 300_000 }, 0)
  const before = p.shown
  ok(p.shown < 0.8, `渐近映射到 ${(before * 100).toFixed(0)}%，够不到 80% 的上界`)
  for (let i = 1; i <= 200; i++) p.tick(i * 250)
  ok(p.phase === 'rom', '⭐ 有真实下载字节时，视觉预算耗光也不会谎称已经开始启动')
  ok(p.shown < 0.8, `仍留在 ROM 区域内（${(p.shown * 100).toFixed(0)}%）`)
  p.onProgress({ phase: 'rom', loaded: 500_000, total: 500_000, ratio: 1 }, 51_000)
  ok(p.phase === 'starting', '下载真正完成后立即进入 starting，不会卡住')
}

console.log('\n── NDS 大 ROM 的真实进度不能被视觉计时抢跑 ──')
{
  const playerCode = readFileSync(fileURLToPath(new URL('../src/emulator/EmulatorPlayer.tsx', import.meta.url)), 'utf8')
  const sessionCode = readFileSync(fileURLToPath(new URL('../src/emulator/loadProgressSession.ts', import.meta.url)), 'utf8')
  ok(/useLoadProgress/.test(playerCode) && /if \(!measurable\)\s*\{\s*const timed/.test(sessionCode),
    '播放器实际使用的进度状态机守住真实字节进度')
  const plan = loadProgressPlan({ runtime: 'emulatorjs', platform: 'nds' })
  const p = makePlayer({ autoAdvance: true, plan })
  p.onProgress({ phase: 'rom', loaded: 9_000_000, total: 68_000_000, ratio: 9 / 68 }, 0)
  const actual = p.shown
  for (let i = 1; i <= 480; i++) p.tick(i * 250)
  ok(Math.abs(p.shown - actual) < 1e-9,
    `有真实字节进度时，两分钟不应从 ${(actual * 100).toFixed(0)}% 假爬到 ROM 阶段末尾`)
  ok(p.phase === 'rom', '真实下载没完成前不提前宣称正在启动模拟器')
  p.onProgress({ phase: 'rom', loaded: 68_000_000, total: 68_000_000, ratio: 1 }, 120_000)
  ok(p.phase === 'starting', '真实下载完毕后仍立刻推进到启动阶段')
}

console.log('\n── 只进不退 ──')
{
  const p = makePlayer({ autoAdvance: true })
  p.onProgress({ phase: 'rom', loaded: 900_000, total: 1_000_000, ratio: 0.9 }, 0)
  const high = p.shown
  // 迟到的 engine 事件（引擎乱序报数）不能把条子拽回去
  p.onProgress({ phase: 'engine', loaded: 100, total: 1_000_000, ratio: 0.0001 }, 100)
  ok(p.shown >= high, '迟到的早期阶段事件不会让条子倒退')
}

console.log('\n── 复现旧行为：Windows 客体「80% 之后一动不动」──')
{
  /*
    旧公式：starting 那一格直接拿 windowsGuestStartupBudgetMs 当 duration。
    这里不用跑播放器，算一下就知道有多离谱。
  */
  const budget = windowsGuestStartupBudgetMs(24)
  ok(budget === 389_000, `旧的视觉预算是 ${budget / 1000} 秒（= 24 + 90 + 15 + 20 + 240）`)
  const at = (ms) => 0.8 + (0.99 - 0.8) * Math.min(1, ms / budget)
  const onePercent = (budget * 0.01) / 0.19
  ok(Math.round(onePercent / 100) / 10 === 20.5, `⭐ 按它铺 0.80→0.99，1% 要走 ${(onePercent / 1000).toFixed(1)} 秒`)
  ok(Math.round(at(39_000) * 100) === 82, `⭐ 游戏 39 秒就跑起来了，条子才走到 ${Math.round(at(39_000) * 100)}% —— 这就是用户报的「80% 之后特别慢」`)
}

console.log('\n── 新行为：Windows 客体按里程碑推进 ──')
{
  const plan = loadProgressPlan({ runtime: 'jsdos', platform: 'dos', windowsGuest: true })
  const p = makePlayer({ autoAdvance: true, milestones: true, plan })
  let t = runWindowsGuestLoad(p)
  ok(Math.abs(p.shown - 0.65) < 1e-9, `按 Windows 权重，下载完正好 ${(p.shown * 100).toFixed(0)}%`)
  ok(p.phase === 'starting', '进了 starting')

  p.onProgress({ phase: 'starting', startup: STARTING_MILESTONE.ci }, t + 500)
  ok(Math.round(p.shown * 100) === 76, `⭐ ci-ready（qcow2 建盘完成）→ ${Math.round(p.shown * 100)}%`)

  p.onProgress({ phase: 'starting', startup: STARTING_MILESTONE.desktop }, t + 2500)
  ok(Math.round(p.shown * 100) === 84, `⭐ 桌面画完了 → ${Math.round(p.shown * 100)}%`)

  // 盯画面 + 按键链那十来秒里没有任何事件，只有视觉计时器在跑
  for (let i = 1; i <= 40; i++) p.tick(t + 2500 + i * 250)
  const crawling = p.shown
  ok(crawling > 0.84 && crawling < 0.95, `按键链期间条子仍在爬（${(crawling * 100).toFixed(0)}%），且没越过下一个里程碑`)

  p.onProgress({ phase: 'starting', startup: STARTING_MILESTONE.launched }, t + 12_000)
  ok(Math.round(p.shown * 100) === 95, `⭐ 启动命令敲完 → ${Math.round(p.shown * 100)}%`)

  // 最后那一格永远留给 onReady
  for (let i = 1; i <= 400; i++) p.tick(t + 12_000 + i * 250)
  ok(p.shown <= CEILING + 1e-9, `视觉进度封顶在 ${(p.shown * 100).toFixed(0)}%，100% 只能由 onReady 画`)
}

console.log('\n── 渐近估计跑在前面后，真实比例要接着往上走（不能冻住）──')
{
  /*
    2026-11-05《主题医院》150MB：第一片 8MB 没带总量，渐近映射把它算成 rom 阶段的 86%（显示 67%），
    之后真实比例从 5% 涨到 85% 的几分钟里条子一动不动。现在把剩余的真实进度铺进 [已显示, 上界]。
  */
  const plan = loadProgressPlan({ runtime: 'jsdos', platform: 'dos' })
  const overall = createOverallRatio(0, plan)
  const [romStart, romEnd] = plan.ranges.rom
  const early = overall({ phase: 'rom', loaded: 8 * 1024 * 1024 })
  ok(early > romStart + (romEnd - romStart) * 0.8, `渐近估计先跑到 ${(early * 100).toFixed(0)}%`)
  const a = overall({ phase: 'rom', loaded: 10e6, total: 150e6, ratio: 10 / 150 })
  const b = overall({ phase: 'rom', loaded: 80e6, total: 150e6, ratio: 80 / 150 })
  const c = overall({ phase: 'rom', loaded: 140e6, total: 150e6, ratio: 140 / 150 })
  ok(a >= early - 1e-9, '拿到真实比例的那一刻不倒退')
  ok(b > a + 0.01 && c > b + 0.01, `⭐ 之后随真实下载继续走：${(a * 100).toFixed(0)}% → ${(b * 100).toFixed(0)}% → ${(c * 100).toFixed(0)}%`)
  ok(c < romEnd, '没下完之前不到阶段上界')
  const done = overall({ phase: 'rom', loaded: 150e6, total: 150e6, ratio: 1 })
  ok(Math.abs(done - romEnd) < 1e-9, '下载完成时正好到 rom 阶段上界，播放器照常进 starting')
  const fresh = createOverallRatio(0, plan)
  const plain = fresh({ phase: 'rom', loaded: 75e6, total: 150e6, ratio: 0.5 })
  ok(Math.abs(plain - (romStart + (romEnd - romStart) * 0.5)) < 1e-9, '没有跑在前面的估计时仍按原比例换算')
}

console.log('\n── 里程碑只进不退、且封不到顶 ──')
{
  const overall = createOverallRatio()
  const high = overall({ phase: 'starting', startup: STARTING_MILESTONE.launched })
  const late = overall({ phase: 'starting', startup: STARTING_MILESTONE.ci })
  ok(late >= high, '迟到的早期里程碑（ci 排在 desktop 后面才跑）不会让条子倒退')

  const maxed = createOverallRatio()({ phase: 'starting', startup: 1 })
  ok(maxed <= 0.8 + 0.2 * STARTING_MILESTONE_CAP + 1e-9, `适配器就算报 startup: 1 也只到 ${(maxed * 100).toFixed(0)}%`)
  ok(maxed < 0.99, '⭐ 无论如何画不到 100% —— 那一步只能由 onReady 走')
}

console.log('\n── starting 阶段仍然不吃 ratio ──')
{
  /*
    ruffle / jsnes / webretro 都是资源一读完就报 `starting: 1`，那只表示「资源准备完了」。
    认了它条子会当场冲到 98% 再原地不动 —— 和「卡在 80%」是同一种病，只换了个数字。
  */
  const overall = createOverallRatio()
  ok(Math.abs(overall({ phase: 'starting', ratio: 1 }) - 0.8) < 1e-9, '⭐ `starting: 1` 仍然只算 80%')
}

console.log('\n── 别的运行时不能被分段拖慢 ──')
{
  /*
    里程碑只有 Windows 客体报得出来。给别的运行时也切成四小格的话，每格都要先耗光
    自己的预算才往下走，80→99% 会从 45 秒变成 180 秒 —— 那是把这次要修的 bug
    搬到别的平台上再犯一遍。
  */
  const p = makePlayer({ autoAdvance: true })
  const t = runEmulatorJsLoad(p)
  ok(p.phase === 'starting' && p.startup === 0, 'EmulatorJS 进了 starting，且没有里程碑')
  for (let i = 1; i <= 200; i++) p.tick(t + i * 250)
  ok(p.shown > 0.95, `⭐ 50 秒内照样爬到 ${(p.shown * 100).toFixed(0)}%，没被切段拖慢`)
}

console.log('\n── 播放器实际使用的进度状态机 ──')
{
  const plan = loadProgressPlan({ runtime: 'emulatorjs', platform: 'nes' })
  const session = createLoadProgressSession(plan, { now: 0 })
  const engineEnd = session.accept({ phase: 'engine', ratio: 1 }, 100)
  ok(session.phase === 'assets', '实际状态机在引擎阶段完成后进入资源阶段')
  const assetsEnd = session.accept({ phase: 'assets', ratio: 1 }, 200)
  ok(session.phase === 'rom' && assetsEnd >= engineEnd, '真实阶段推进只前进，且资源阶段不倒退')
  const romEnd = session.accept({ phase: 'rom', loaded: 1_000_000, total: 1_000_000, ratio: 1 }, 300)
  ok(session.phase === 'starting', 'ROM 到达阶段上界时由实际状态机自动进入启动阶段')
  const startupTick = session.tick(45_300)
  ok(startupTick.phase === 'starting' && startupTick.ratio > romEnd, '没有启动回调时，视觉计时器继续向 99% 前进')
  ok(startupTick.ratio <= 0.99, '实际状态机永远不把加载进度推进到 100%')

  const weakNetwork = createLoadProgressSession(plan, { now: 0 })
  weakNetwork.accept({ phase: 'engine', ratio: 1 }, 0)
  weakNetwork.accept({ phase: 'assets', ratio: 1 }, 1)
  weakNetwork.accept({ phase: 'rom', loaded: 1, total: 100, ratio: 0.01 }, 2)
  const beforeStallTick = weakNetwork.shown
  const stalledTick = weakNetwork.tick(60_000)
  ok(stalledTick.phase === 'rom', '仍有真实 ROM 字节信号时，视觉预算不会谎报已经进入启动阶段')
  ok(stalledTick.ratio === beforeStallTick, '真实下载停顿时视觉计时不会越过可测下载进度')

  const retry = createLoadProgressSession(plan, { floor: 0.6, now: 0 })
  retry.accept({ phase: 'engine', loaded: 1_000_000, total: 2_000_000, ratio: 0.5 }, 1)
  ok(retry.shown > 0.6, '实际状态机在自动重试时从保留进度继续前进')
  ok(retry.tick(10_001).ratio > 0.6, '实际视觉计时器使用同一进度 floor，不会冻在旧百分比')
}

console.log('\n── 分段预算本身 ──')
{
  ok(startingSegmentMs(0, false) === 45_000, '非客体：整段 45 秒，和以前一样')
  ok(startingSegmentMs(0, true) === 90_000, 'Dos() → ci-ready 给 90 秒（冷启动实测 ~72 秒）')
  ok(startingSegmentMs(STARTING_MILESTONE.ci, true) === 30_000, 'ci-ready → 桌面给 30 秒')
  ok(
    startingSegmentMs(STARTING_MILESTONE.desktop, true, 24) === 39_000,
    '桌面 → 敲完命令 = dosLaunchDelay 上限 24 秒 + 按键链 15 秒',
  )
  ok(startingSegmentMs(STARTING_MILESTONE.launched, true) === 20_000, '敲完 → 第一帧 = 那段画面确认的 20 秒')
  ok(nextStartupMilestone(STARTING_MILESTONE.launched) === 1, '最后一个里程碑之后就是终点')
}

console.log('\n── 速度表 ──')
{
  const m = createSpeedMeter(3000)
  m.push(0, 0)
  m.push(100_000, 1000)
  ok(Math.abs(m.read(1000) - 100_000) < 1, '1 秒下了 100KB → 100000 B/s')

  // 换文件：loaded 从头开始数，不能算成负数
  const m2 = createSpeedMeter(3000)
  m2.push(0, 0)
  m2.push(500_000, 1000)
  m2.push(200_000, 2000) // 新文件，从 0 数到 200KB
  const v = m2.read(2000)
  ok(v > 0, `⭐ 换文件（loaded 回退）之后速度仍是正数：${Math.round(v)} B/s，不是负数`)
  ok(Math.abs(v - 350_000) < 1000, '两秒共 700KB，窗口内均速约 350KB/s')

  // 下载停了要衰减到 0 —— WASM 编译那几十秒必须停止显示速度
  const m3 = createSpeedMeter(3000)
  m3.push(0, 0)
  m3.push(1_000_000, 1000)
  ok(m3.read(1000) > 0, '刚下完时有速度')
  ok(m3.read(2500) > 0, '窗口内还没走完，仍有读数')
  ok(m3.read(10_000) === 0, '⭐ 停了 9 秒后衰减到 0 —— 界面据此把速度那一格藏掉，不挂着旧读数骗人')

  // 边界
  const m4 = createSpeedMeter(3000)
  ok(m4.read(0) === 0, '一个样本都没有时是 0，不是 NaN')
  m4.push(undefined, 0)
  m4.push(undefined, 1000)
  ok(m4.read(1000) === 0, '只有阶段、没有字节数（loaded 为空）时是 0')
  const m5 = createSpeedMeter(3000)
  m5.push(0, 5000)
  m5.push(100, 5000) // 同一毫秒
  ok(Number.isFinite(m5.read(5000)), '同一时刻的两个样本不会除出 Infinity')
}

console.log('\n── 自动重试 / 换引擎：保留百分比就必须抬 floor ──')
{
  /*
    ⚠️ 这一组盯的是「修好一个 80%，又造出一个 60%」。

    自动重试属于同一次开始游戏，播放器**刻意保留**玩家已经看到的百分比（不保留的话
    慢网上下到 60% 断一次，条子会当着他的面跳回 0%）。但第二轮的进度是从 0 重算的，
    显示取 `Math.max(已显示, 新算的)` —— engine 段最高 0.19、assets 0.39、rom 0.79
    全都输给那个 0.60，条子在整个第二次下载期间纹丝不动。
  */

  {
    // 复刻旧行为：保留了 0.60（Math.max 的另一半），但新一轮 floor=0 从头算
    const p = makePlayer({ autoAdvance: true, floor: 0 })
    p.onProgress({ phase: 'engine', ratio: 0.5 }, 0)
    p.tick(10_000)
    // 走完 engine 和 assets 两段的视觉预算，看它能爬到哪
    p.tick(30_000)
    p.tick(60_000)
    const badShown = Math.max(0.6, p.shown)
    ok(Math.abs(badShown - 0.6) < 1e-9, '⭐ 旧行为：重试整轮都卡在 60%，一个像素不动')
  }

  // 新行为：floor = 保留下来的百分比，第二轮压进 [0.6, 1]
  const good = makePlayer({ autoAdvance: true, floor: 0.6 })
  ok(Math.abs(good.shown - 0.6) < 1e-9, '起点就是保留下来的 60%')
  good.onProgress({ phase: 'engine', ratio: 0.5 }, 0)
  ok(good.shown > 0.6, '⭐ 第二轮一有进度条子就往前走，不再冻住')
  good.tick(10_000)
  ok(good.shown > 0.63, '视觉计时器也走在 floor 之上')
  // 一路跑完仍然不越天花板、也不倒退
  let last = good.shown
  for (const [phase, ratio] of [['engine', 1], ['assets', 1], ['rom', 1]]) {
    good.onProgress({ phase, ratio }, 20_000)
    ok(good.shown >= last, `${phase} 之后只进不退`)
    last = good.shown
  }
  for (let t = 20_000; t <= 80_000; t += 5_000) good.tick(t)
  ok(good.shown <= CEILING + 1e-9, '仍然不超过 99% 的天花板')
  ok(good.shown > 0.9, '最终爬到 90% 以上')

  // floor 为 0 的全新一局不受影响
  const fresh = makePlayer({ autoAdvance: true })
  ok(fresh.shown === 0, '玩家主动开的新一局仍然从 0 开始')

  // liftRatio 的边界
  ok(liftRatio(0, 0.5) === 0.5, 'floor=0 时是恒等映射')
  ok(liftRatio(0.6, 0) === 0.6, 'floor 就是新一轮的 0')
  ok(liftRatio(0.6, 1) === 1, '新一轮的 1 仍然是 1')
}

console.log('\n── 速度文案 ──')
{
  ok(formatSpeed(0) === '', '0 不显示（调用方据此整格不画）')
  ok(formatSpeed(-5) === '', '负数不显示')
  ok(formatSpeed(NaN) === '', 'NaN 不显示')
  ok(formatSpeed(512) === '512 B/s', '1KB 以下给 B/s')
  ok(formatSpeed(102_400) === '100 KB/s', '100KB/s')
  ok(formatSpeed(1024 * 1024 * 2.5) === '2.5 MB/s', '1MB 以上给一位小数的 MB/s')
  ok(formatSpeed(1024 * 1023) === '1023 KB/s', '刚好不到 1MB 仍用 KB/s，慢网络下看得出在变')
}

console.log('\n── ROM 下载退避等待可立即取消并清理监听 ──')
{
  const controller = new AbortController()
  const signal = controller.signal
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  let added = 0
  let removed = 0
  signal.addEventListener = (type, ...args) => {
    if (type === 'abort') added += 1
    return add(type, ...args)
  }
  signal.removeEventListener = (type, ...args) => {
    if (type === 'abort') removed += 1
    return remove(type, ...args)
  }
  const waiting = abortableDelay(5_000, signal)
  controller.abort()
  await assert.rejects(waiting, (error) => error?.name === 'AbortError')
  ok(added === removed, `⭐ 用户取消时退避立即结束且监听清理（注册 ${added} / 清理 ${removed}）`)

  controller.abort()
  await assert.rejects(abortableDelay(5_000, signal), (error) => error?.name === 'AbortError')
  ok(added === removed, '已取消的信号不会再创建等待或留下监听')
}

console.log('\n── ROM 分片遇到浏览器缓存读取故障后绕过坏缓存重试 ──')
{
  const requests = []
  const networkStages = []
  const fetchImpl = async (_url, init = {}) => {
    requests.push(init)
    if (requests.length === 1) {
      const body = new ReadableStream({
        start(controller) {
          controller.error(new DOMException('The requested file could not be read', 'NotReadableError'))
        },
      })
      return new Response(body, {
        status: 206,
        headers: {
          'Content-Range': 'bytes 0-3/4', 'Content-Length': '4',
          'CF-Cache-Status': 'MISS', 'X-8BitGo-Edge-Cache': 'HIT', 'EO-Cache-Status': 'MISS',
        },
      })
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 206,
      headers: {
        'Content-Range': 'bytes 0-3/4', 'Content-Length': '4',
        'CF-Cache-Status': 'HIT', 'X-8BitGo-Edge-Cache': 'MISS', 'EO-Cache-Status': 'HIT',
      },
    })
  }
  const blob = await fetchBlobWithProgress('https://assets.example/roms/arcade/demo.zip?romv=test', {
    chunkBytes: 4,
    retries: 1,
    fetchImpl,
    onNetworkStage: (...stage) => networkStages.push(stage),
  })
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3, 4])
  ok(requests.length === 2, '浏览器 Blob 读取错误触发一次分片重试')
  ok(requests[1]?.cache === 'reload', '⭐ 重试绕过可能损坏的 HTTP 206 磁盘缓存')
  const complete = networkStages.find(([stage]) => stage === 'complete')
  assert.equal(complete?.[2]?.cloudflare, 'hit')
  assert.equal(complete?.[2]?.worker, 'miss')
  assert.equal(complete?.[2]?.edgeOne, 'hit')
  ok(Boolean(complete), '⭐ 失败响应头不参与聚合，成功 Range 结束时回传匿名缓存状态')
}

console.log('\n── 单次 ROM 响应也回传固定缓存状态 ──')
{
  const networkStages = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { 'CF-Cache-Status': 'MISS', 'X-8BitGo-Edge-Cache': 'HIT', 'EO-Cache-Status': 'MISS' },
  })
  try {
    await fetchWithProgress('https://assets.example/roms/test.nes', {
      onNetworkStage: (...stage) => networkStages.push(stage),
    })
  } finally {
    globalThis.fetch = originalFetch
  }
  const complete = networkStages.find(([stage]) => stage === 'complete')
  assert.equal(complete?.[2]?.cloudflare, 'miss')
  assert.equal(complete?.[2]?.worker, 'hit')
  assert.equal(complete?.[2]?.edgeOne, 'miss')
  ok(Boolean(complete), '⭐ 单次 GET 的缓存标签在下载完成事件里保留')
}

console.log('\n── 错误的 Content-Range 不会赢线路竞速或留下未读响应 ──')
{
  const primary = 'https://bad-range.example/roms/demo.zip?romv=range-check-v1'
  const mirror = 'https://good-range.example/roms/demo.zip?romv=range-check-v1'
  const requests = []
  let invalidBodyCancelled = 0
  const fetchImpl = async (url) => {
    requests.push(url)
    if (url === primary) {
      const body = new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([9, 9, 9])) },
        cancel() { invalidBodyCancelled += 1 },
      })
      // 返回合法状态码，但少了一字节；这份响应不能被当作正确的首片。
      return new Response(body, {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-2/4', 'Content-Length': '3' },
      })
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-3/4', 'Content-Length': '4' },
    })
  }
  const blob = await fetchBlobWithProgress(primary, {
    chunkBytes: 4,
    retries: 0,
    fetchImpl,
    routeHealth: true,
    alternateUrls: [mirror],
    routeHedgeMs: 0,
  })
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3, 4])
  assert.ok(requests.includes(mirror), 'Content-Range 错误时应立刻尝试同对象备用线路')
  assert.equal(invalidBodyCancelled, 1, '无效 Range 正文要立即取消，不能继续白下')
  ok(true, '⭐ 错误的 206 在响应头竞速阶段被丢弃，正确备用线路直接接管')
}

console.log('\n── 备用测速的坏响应正文会立即取消 ──')
{
  const primary = 'https://slow-primary.example/roms/demo.zip?romv=alternate-check-v1'
  const mirror = 'https://bad-mirror.example/roms/demo.zip?romv=alternate-check-v1'
  const total = 512 * 1024
  let invalidProbeBodyCancelled = 0
  const fetchImpl = async (url) => {
    if (url === mirror) {
      const body = new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(64 * 1024)) },
        cancel() { invalidProbeBodyCancelled += 1 },
      })
      // 备用测速只需要读 64 KiB，但 Content-Range 声称的范围和首片请求不符。
      return new Response(body, {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${64 * 1024 - 1}/${total}`, 'Content-Length': String(64 * 1024) },
      })
    }
    const body = new ReadableStream({
      start(controller) {
        // 先让首片连续无字节超过测速门槛，再给足正确 ROM，确定走到备用探测分支。
        setTimeout(() => {
          controller.enqueue(new Uint8Array(total))
          controller.close()
        }, 2_000)
      },
    })
    return new Response(body, {
      status: 206,
      headers: { 'Content-Range': `bytes 0-${total - 1}/${total}`, 'Content-Length': String(total) },
    })
  }
  const blob = await fetchBlobWithProgress(primary, {
    chunkBytes: total,
    retries: 0,
    fetchImpl,
    alternateUrls: [mirror],
    routeHedgeMs: 10_000,
  })
  assert.equal(blob.size, total)
  assert.ok(invalidProbeBodyCancelled >= 1, '备用线路的错误正文要在校验失败后立即取消')
  ok(true, `⭐ 错误备用响应已取消（${invalidProbeBodyCancelled} 次），慢主线继续完成下载`)
}

console.log('\n── ROM 分片退避等待会释放取消监听 ──')
{
  const controller = new AbortController()
  const signal = controller.signal
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  let added = 0
  let removed = 0
  signal.addEventListener = (type, ...args) => {
    if (type === 'abort') added += 1
    return add(type, ...args)
  }
  signal.removeEventListener = (type, ...args) => {
    if (type === 'abort') removed += 1
    return remove(type, ...args)
  }
  const fetchImpl = (_url, init = {}) => new Promise((_resolve, reject) => {
    const fail = () => reject(new DOMException('aborted', 'AbortError'))
    if (init.signal.aborted) fail()
    else init.signal.addEventListener('abort', fail, { once: true })
  })
  await assert.rejects(fetchBlobWithProgress('https://assets.example/roms/slow.chd?romv=test', {
    chunkBytes: 4,
    retries: 1,
    stallMs: 5,
    fetchImpl,
    signal,
  }), /下载卡住了/)
  ok(added === removed, `⭐ 两轮卡死重试后取消监听全部释放（注册 ${added} / 清理 ${removed}）`)
}

console.log(`\n✅ 加载进度测试通过（${n} 项）`)
