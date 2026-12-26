/**
 * 一次把所有测试跑完，最后给一张汇总表。`npm test` 就是它。
 *
 * ── 为什么要有这个 ──────────────────────────────────────────
 * 这个仓库有 **90 多套**测试，而在此之前只有 `test:ejs-cores` 一套挂在 `prebuild` 上，
 * 没有 CI、没有 `npm test` —— 其余全部只有人**手动敲名字**才会跑。
 *
 * 后果在 2026-09-11 兑现了：`test:indexnow` 从 09-08 加语言门控那天起就一直是红的
 * （fixture 漏改，被门控正确地滤成了空 sitemap），**三天没人发现**。而它的 check()
 * 第一条炸了就整个退出，28 条里只跑到第 6 条，后面 22 条一条都没执行；
 * 另有 3 条变成了「空 sitemap 上自动成立」的假绿。
 *
 * 红了不要紧，**红了没人知道**才要命。这个文件解决的就是后者。
 *
 * 用法：
 *   npm test                  跑全部（跳过要外部服务的那几套）
 *   npm test -- --jobs 1      串行（排查互相干扰时用）
 *   npm test -- --only live   只跑名字里带 live 的
 *   npm test -- --all         连要数据库 / SMTP 的也跑
 *   npm test -- --list        只列出要跑哪些，不真跑
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 要真实外部服务才能跑的，默认跳过（--all 可以强跑） */
const NEEDS_SERVICE = {
  'server:test:db': '要连上数据库（本机是 SSH 隧道）',
  'server:test:search:db': '同上',
  'server:test:mail': '要真实 SMTP / Resend 凭据',
}

/**
 * 必须由人明确提供工具或本机合法资源的验收脚本，不属于 `npm test`。
 * `--all` 只表示连外部服务测试也跑，不能凭空补出 Playwright 浏览器和游戏资源路径。
 * 这些脚本仍可直接 `npm run <名字>`，避免为了让聚合测试变绿而削弱它们的真实验收条件。
 */
const MANUAL = {
  'test:psx-stream-browser': '需 Chrome，属于真实浏览器读盘验收，可单独运行',
  'test:arcade-browser-state': '需提供可用的本地街机 ROM 与 Chrome，属于真实浏览器验收',
  'test:arcade-adapter-browser': '需提供可用的本地街机 ROM 与 Chrome，属于真实浏览器验收',
  'test:pvz': '需单独安装 Playwright 与 Chromium，属于浏览器验收',
  'test:pvz-real': '需 Playwright，并显式提供 --main / --pack 本机合法资源',
  'test:lazy-imports-browser': '需 Playwright（Chromium + WebKit）与一份构建产物，属于浏览器验收',
}

/** 是别的套件的聚合，跑了等于重复 */
const AGGREGATES = new Set(['server:test:netplay:all'])

/**
 * 绑固定端口、压满 CPU / 磁盘或依赖真实墙钟的套件必须串行；HTTP 测试尽量用系统临时端口，
 * 避免并行争用把有效回归误报成超时或吞吐失败。
 */
const SERIAL = new Set([
  'test:critical-regressions', // 内含多套墙钟敏感的本机信令测试，和叶子套件并跑会争用事件循环并造成假红
  'server:test:netplay', // 9921
  'server:test:saves', // 9941
  'server:test:backup', // 隔离脚本要反复启动 shell / gzip 子进程，并行争 CPU 时会超出单项上限
  'server:test:presence', // 用真实本机 RTT 判断网络质量，并行负载会把样本推过阈值
  'server:test:netplay:hardening', // 信令突发用 ack 栅栏测真实 Socket.IO 排队，CPU 并发会让队列跨越测试的 2.5 秒确认窗
  'server:test:jsnes-netplay', // 全站字节令牌桶按真实 1 秒补充；并行调度会把刚好到期的合法包误判为被限流
  'server:test:mail:smtp', // 验证 SMTP 无响应的请求时限，并行调度会污染墙钟断言
  'server:test:ratelimit', // 检查亚毫秒级请求路径耗时，必须避免并行基准互相抢 CPU
  'test:cs15', // 流式校验约 870MB 的真实地图包
  'test:cs16', // 流式校验约 746MB 的真实地图包
  'test:r2-upload-client', // 异步指标发送与并发闸门对事件循环时序敏感，并行负载会扰动顺序断言
  'test:chunked-fetch', // 首片测速与续传调度按真实计时器验证，并行 CPU 负载会扭曲自适应并发样本
  'test:load-progress', // 线路吞吐样本有最小时长门槛，并行调度会把多个流片回调挤在同一轮
  'test:ppsspp', // 多个 Worker / Wasm 回归在并行读盘时会超过单项时限
  'test:ruffle-runtime', // 大型压缩 SWF 的流式扫描受并行 CPU 争用影响
  'server:test:ipx', // WebSocket close 回调负责回收房间；并行拥塞可能超过固定等待窗口
  'test:rompack', // AES-GCM 并发解包回归使用真实计时器；并行压缩任务会放大调度抖动并打乱故障先后
  'test:rom-probe', // 用真实计时器比较线路速度；并行 CPU 负载会把快慢响应挤进同一轮事件循环
  'test:rom-route-health', // 线路对冲有真实毫秒上限；并行 CPU 负载会把模拟线路延迟放大成假失败
  'test:cover-cdn', // 通过真实定时器模拟两条线路的响应先后；并行 CPU 负载会让快慢计时落到同一轮
])

/** 只在特定平台能跑的 */
const PLATFORM_ONLY = {
  'test:roms': {
    ok: () => process.platform === 'darwin',
    why: '要 esbuild 的原生二进制，而 node_modules 是 macOS 装的（Linux 侧跑不了）',
  },
}

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? (args[i + 1] ?? String(fallback)) : String(fallback)
}
const has = (name) => args.includes(`--${name}`)

const jobs = Math.max(1, Number(flag('jobs', 4)) || 4)
const only = args.includes('--only') ? flag('only', '') : ''
const timeoutMs = Math.max(5000, Number(flag('timeout', 120000)) || 120000)
/** 大型核心归档逐个解压校验，单独运行也超过默认两分钟；不能被聚合器提前杀掉。 */
const TIMEOUT_BY_TEST = new Map([['test:psx-lowmem', 300_000]])

/**
 * npm 还会再起一层真正的 node 测试进程。只 `child.kill()` 会留下孙进程继续占端口、握着
 * stdout 管道，聚合器于是既收不到 close，也永远打印不出是哪套超时。Unix 下让每套测试
 * 单独成为进程组，超时时整组清掉；Windows 用 taskkill /T 做同一件事。
 */
const running = new Set()
function killTree(child) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    killer.unref()
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    for (const child of running) killTree(child)
    process.exit(128 + (signal === 'SIGINT' ? 2 : 15))
  })
}

const scriptsOf = (pkg) => Object.keys(JSON.parse(readFileSync(join(root, pkg), 'utf8')).scripts ?? {})

/** 全部候选：前端的 test:*，加上服务端的（带 server: 前缀区分） */
const all = [
  ...scriptsOf('package.json')
    .filter((k) => k.startsWith('test:'))
    .map((k) => ({ id: k, script: k, cwd: root, label: k })),
  ...scriptsOf('server/package.json')
    .filter((k) => k.startsWith('test:'))
    .map((k) => ({ id: `server:${k}`, script: k, cwd: join(root, 'server'), label: `server ${k}` })),
]

const skipped = []
const queue = []
for (const t of all) {
  if (MANUAL[t.id]) {
    skipped.push({ ...t, why: MANUAL[t.id] })
    continue
  }
  if (AGGREGATES.has(t.id)) {
    skipped.push({ ...t, why: '是别的套件的聚合' })
    continue
  }
  if (!has('all') && NEEDS_SERVICE[t.id]) {
    skipped.push({ ...t, why: NEEDS_SERVICE[t.id] })
    continue
  }
  const p = PLATFORM_ONLY[t.id]
  if (p && !p.ok()) {
    skipped.push({ ...t, why: p.why })
    continue
  }
  if (only && !t.id.includes(only)) continue
  queue.push(t)
}

if (has('list')) {
  for (const t of queue) console.log(`${SERIAL.has(t.id) ? '串行' : '并行'}  ${t.label}`)
  for (const t of skipped) console.log(`跳过  ${t.label}  —— ${t.why}`)
  process.exit(0)
}

const run = (t) =>
  new Promise((resolve) => {
    const started = Date.now()
    const testTimeoutMs = has('timeout') ? timeoutMs : (TIMEOUT_BY_TEST.get(t.id) ?? timeoutMs)
    const child = spawn('npm', ['run', '--silent', t.script], {
      cwd: t.cwd,
      env: { ...process.env, FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    running.add(child)
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const killer = setTimeout(() => {
      out += `\n[run-tests] 超过 ${Math.round(testTimeoutMs / 1000)}s，强制结束`
      killTree(child)
    }, testTimeoutMs)
    child.on('close', (code) => {
      clearTimeout(killer)
      running.delete(child)
      resolve({ ...t, code, ms: Date.now() - started, out })
    })
  })

/** 并行跑一批，最多 n 个同时在跑 */
async function pool(items, n) {
  const results = []
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      for (;;) {
        const idx = i++
        if (idx >= items.length) return
        const r = await run(items[idx])
        results.push(r)
        process.stdout.write(r.code === 0 ? '.' : 'F')
      }
    }),
  )
  return results
}

const parallel = queue.filter((t) => !SERIAL.has(t.id))
const serial = queue.filter((t) => SERIAL.has(t.id))

console.log(`跑 ${queue.length} 套（并行 ${parallel.length} / 串行 ${serial.length}，并发 ${jobs}），跳过 ${skipped.length} 套\n`)
const t0 = Date.now()
const results = [...(await pool(parallel, jobs)), ...(await pool(serial, 1))]
process.stdout.write('\n\n')

const failed = results.filter((r) => r.code !== 0).sort((a, b) => a.label.localeCompare(b.label))
const passed = results.length - failed.length

for (const r of failed) {
  console.log(`❌ ${r.label}`)
  // 只摘要：整段输出太长，想看全的自己单跑那一套
  const lines = r.out.split('\n').filter((l) => l.trim() && !l.startsWith('npm error'))
  const gist = lines.filter((l) => /AssertionError|Error:|❌|✖|not match|expected/i.test(l)).slice(0, 3)
  for (const l of (gist.length ? gist : lines.slice(-3))) console.log(`     ${l.trim().slice(0, 150)}`)
  console.log(`     ↳ 单跑看全文：npm run ${r.script}${r.cwd === root ? '' : '（在 server/ 下）'}`)
}

if (skipped.length) {
  console.log(`\n跳过 ${skipped.length} 套：`)
  for (const t of skipped) console.log(`   ${t.label} —— ${t.why}`)
}

const slow = [...results].sort((a, b) => b.ms - a.ms).slice(0, 3)
console.log(`\n最慢：${slow.map((r) => `${r.label} ${(r.ms / 1000).toFixed(1)}s`).join('  ')}`)
console.log(
  `\n${failed.length ? '❌' : '✅'} ${passed}/${results.length} 通过，用时 ${((Date.now() - t0) / 1000).toFixed(0)}s`,
)
process.exit(failed.length ? 1 : 0)
