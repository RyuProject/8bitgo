/**
 * J2ME 这条路的第一份测试（2026-09-07）。
 *
 *   npm run test:j2me
 *
 * 之前这条路**一个测试都没有** —— 而它是全站唯一「不需要登录、还往磁盘写文件」的
 * 公开端点所在，也是唯一一条要把播放地址压成纯文件名的加载链。
 *
 * 只测能纯 node 测的三块（都不碰 DOM、不连库、不联网）：
 *   一、URL 规则（src/emulator/j2meUrl.ts）—— 含那条**曾经是死代码**的跨源判定
 *   二、文件名正则（server/src/j2me.js 的 SAFE_NAME / TMP_NAME）—— 路径穿越那道闸
 *   三、上传限流的额度算术（真的 rateLimit.js）
 */
import assert from 'node:assert/strict'
import './test-j2me-screen.mjs'
import './test-j2me-runtime-fetch.mjs'
import { readFileSync } from 'node:fs'
import { CHEERPJ_ORIGIN, buildJ2meUrl, cheerpjLoaderFromHtml, cheerpjLoaderMissing, cheerpjLoaderSrc, probeCheerpjCdn, summarizeCheerpjCdn, isCrossOriginBase, isJ2meMemoryJarUrl, j2meFileName, j2meWarmTargets, packedJarProxyName } from '../src/emulator/j2meUrl.ts'
import { isSafeJarName } from '../server/src/j2me-name.js'
import { take } from '../server/src/rateLimit.js'
import { patchJ2meStartup, patchJ2meMidiFetch } from './lib/j2me-startup-patch.mjs'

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

console.log('一、URL 规则')

check('本站 R2 的 8BG JAR 交给服务端解包，不再经浏览器上传', () => {
  const bases = ['https://assets.8bitgo.com', 'https://cn-assets.8bitgo.com', 'https://download.8bitgo.com', 'https://rom.8bitgo.com']
  assert.equal(packedJarProxyName('https://assets.8bitgo.com/roms/java/silent-hill-2.zh-Hans.jar.8bg?romv=abc', bases), 'silent-hill-2.zh-Hans.8bg.jar')
  assert.equal(packedJarProxyName('https://cn-assets.8bitgo.com/roms/java/sh2.jar.8bg', bases), 'sh2.8bg.jar', '大陆镜像也认')
  assert.equal(packedJarProxyName('https://download.8bitgo.com/roms/java/age-of-empires-iii-the-asian-dynasties.en.jar.8bg?romv=abc', bases), 'age-of-empires-iii-the-asian-dynasties.en.8bg.jar', '旧 ROM 根域也走服务端解包')
  assert.equal(packedJarProxyName('https://rom.8bitgo.com/roms/java/age-of-empires-iii-the-asian-dynasties.en.jar.8bg?romv=abc', bases), 'age-of-empires-iii-the-asian-dynasties.en.8bg.jar', '下载优选域也要走服务端解包')
  assert.equal(packedJarProxyName('https://elsewhere.example/roms/java/sh2.jar.8bg', bases), '', '外链服务端代理不了，仍走上传')
  assert.equal(packedJarProxyName('https://assets.8bitgo.com/roms/java/sub/sh2.jar.8bg', bases), '', '子目录不认')
  assert.equal(packedJarProxyName('https://assets.8bitgo.com/roms/nes/x.nes.8bg', bases), '')
  assert.equal(packedJarProxyName('https://assets.8bitgo.com/roms/java/x.jar', bases), '', '明文 JAR 原本就走代理')
  const adapter = readFileSync(new URL('../src/emulator/adapters/j2me.ts', import.meta.url), 'utf8')
  assert.match(adapter, /packedJarProxyName\(options\.game, \[ENV_ROM_BASE, ENV_ROM_MIRROR, ENV_ROM_DOWNLOAD\]\)/, '适配器必须把下载优选域传给代理识别')
})

check('播放地址压成纯文件名，查询串和 hash 都要剥掉', () => {
  assert.equal(j2meFileName('https://r2.example.com/roms/java/snake.jar'), 'snake.jar')
  // 全站别的平台靠 ?romv=<etag> 换缓存，而 freej2me 只能吃纯名字 —— 必须剥掉，
  // 不剥的话拼出来是 /jar/snake.jar%3Fromv%3D… 永远 404
  assert.equal(j2meFileName('https://r2.example.com/roms/java/snake.jar?romv=abc123'), 'snake.jar')
  assert.equal(j2meFileName('/j2me/jar/snake.jar#frag'), 'snake.jar')
  assert.equal(j2meFileName('snake.jar'), 'snake.jar')
  // 中文名要原样留着，编码交给 buildJ2meUrl
  assert.equal(j2meFileName('https://x/roms/java/贪吃蛇.jar?v=1'), '贪吃蛇.jar')
  // 线上中文仙剑的 ROM 地址本身已 percent-encode；备用运行时再 encode 一次会让
  // /j2me/jar 收到字面量 %E4… 并返回 400。提取文件名必须只解码这一层。
  const encodedChinese = 'https://assets.8bitgo.com/roms/java/%E4%BB%99%E5%89%91%E5%A5%87%E4%BE%A0%E4%BC%A0-2004.zh-Hans.jar?romv=1'
  const chineseName = '仙剑奇侠传-2004.zh-Hans.jar'
  assert.equal(j2meFileName(encodedChinese), chineseName)
  assert.equal(new URL(buildJ2meUrl('/j2me/', j2meFileName(encodedChinese)), 'https://8bitgo.com').searchParams.get('jar'), chineseName)
  assert.equal(isSafeJarName(j2meFileName(encodedChinese)), true)
  const fallbackPath = `/j2me/jar/${encodeURIComponent(j2meFileName(encodedChinese))}`
  const fallbackName = decodeURIComponent(fallbackPath.split('/').at(-1))
  assert.equal(fallbackName, chineseName, '备用运行时代理必须收到解码后且安全的中文文件名')
  assert.equal(isSafeJarName(fallbackName), true)
  assert.match(readFileSync(new URL('../src/emulator/adapters/j2me.ts', import.meta.url), 'utf8'),
    /new URL\(`\$\{J2ME_PATH\}jar\/\$\{encodeURIComponent\(jarName\)\}`/, '备用运行时代理 URL 只能编码一次中文文件名')
  // 不允许解码后的路径分隔符穿过后端单文件名安全闸。
  assert.equal(isSafeJarName(j2meFileName('https://x/%2e%2e%2Fescape.jar')), false)
  // 坏百分号序列明确变成空名，由后端安全闸拒绝，而不是被当成真实文件名发往 R2。
  assert.equal(j2meFileName('https://x/%E4%ZZ.jar'), '')
  assert.equal(isSafeJarName(j2meFileName('https://x/%E4%ZZ.jar')), false)
})

check('仅本站明文 Java 包使用内存加载', () => {
  const bases = ['https://download.8bitgo.com', 'https://cn-assets.8bitgo.com', 'https://rom.8bitgo.com']
  for (const base of bases) {
    assert.equal(isJ2meMemoryJarUrl(`${base}/roms/java/game.en.jar?romv=abc`, bases), true)
    assert.equal(isJ2meMemoryJarUrl(`${base}/roms/java/${encodeURIComponent('仙剑.jar')}`, bases), true)
  }
  for (const url of [
    'https://other.example/roms/java/game.jar',
    'https://rom.8bitgo.com.evil.example/roms/java/game.jar',
    'https://rom.8bitgo.com/roms/java/game.jar.8bg',
    'https://rom.8bitgo.com/roms/java/sub/game.jar',
    'https://rom.8bitgo.com/roms/java/game%2Fother.jar',
    'https://rom.8bitgo.com/roms/java/game.zip',
    '/roms/java/game.jar',
  ]) assert.equal(isJ2meMemoryJarUrl(url, bases), false, url)
  assert.equal(buildJ2meUrl('/j2me/', 'game.jar', { memory: true }), '/j2me/run.html?jar=game.jar&memory=1')
  assert.equal(buildJ2meUrl('/j2me/', 'game.zip', { memory: true }), '/j2me/run.html?app=game')
})

check('jar 模式与 app 模式分流（.zip 走 app 且要去后缀）', () => {
  assert.equal(buildJ2meUrl('/j2me/', 'snake.jar'), '/j2me/run.html?jar=snake.jar')
  assert.equal(buildJ2meUrl('/j2me/', 'pack.zip'), '/j2me/run.html?app=pack')
  // 大小写不敏感 —— 后缀是玩家的文件名带来的，不能假设小写
  assert.equal(buildJ2meUrl('/j2me/', 'PACK.ZIP'), '/j2me/run.html?app=PACK')
  // 只去**末尾**那个 .zip，名字里带 zip 字样的不许被吃掉
  assert.equal(buildJ2meUrl('/j2me/', 'zipzap.jar'), '/j2me/run.html?jar=zipzap.jar')
})

check('⭐ 竖屏游戏按比例放大；触屏设备获得内建数字键盘', () => {
  assert.equal(
    buildJ2meUrl('/j2me/', 'rally.jar', { fractionScale: true, mobile: true }),
    '/j2me/run.html?jar=rally.jar&fractionScale=1&mobile=1',
  )
  assert.equal(
    buildJ2meUrl('/j2me/', 'bundle.zip', { fractionScale: true }),
    '/j2me/run.html?app=bundle&fractionScale=1',
  )
})

check('名字要 encode —— 空格和中文不 encode 会把 query 拼坏', () => {
  assert.equal(buildJ2meUrl('/j2me/', 'my game.jar'), '/j2me/run.html?jar=my%20game.jar')
  assert.equal(buildJ2meUrl('/j2me/', '贪吃蛇.jar'), `/j2me/run.html?jar=${encodeURIComponent('贪吃蛇.jar')}`)
  // & 不 encode 会凭空多出一个查询参数
  assert.ok(buildJ2meUrl('/j2me/', 'a&b.jar').endsWith('?jar=a%26b.jar'))
})

console.log('\n二、⚠️ 跨源判定（这一条原来是死代码，跨源部署必然 120 秒超时）')

/*
  病因：原来靠「读 iframe.contentDocument 会不会抛异常」来判跨源。
  可跨源时它按规范**返回 null，不抛** —— 那个 catch 从来没为跨源命中过，
  判定函数永远返回 false（「文档还没建好，下一轮再看」），
  于是轮询永远等不到画面，两分钟后一律报「起不来」。
  现在从地址上算，确定、可测、不依赖异常。
*/
const ORIGIN = 'https://8bitgo.com'

check('相对路径（默认部署）判同源', () => {
  assert.equal(isCrossOriginBase('/j2me/', ORIGIN), false)
  assert.equal(isCrossOriginBase('j2me/', ORIGIN), false)
  assert.equal(isCrossOriginBase('/static/j2me/', ORIGIN), false)
})

check('同一域名写成绝对地址也是同源', () => {
  assert.equal(isCrossOriginBase('https://8bitgo.com/j2me/', ORIGIN), false)
})

check('⭐ 别的域名 / 协议 / 端口都要判成跨源', () => {
  assert.equal(isCrossOriginBase('https://cdn.example.com/j2me/', ORIGIN), true)
  // 协议不同就是不同 origin（http vs https）
  assert.equal(isCrossOriginBase('http://8bitgo.com/j2me/', ORIGIN), true)
  // 端口不同同理
  assert.equal(isCrossOriginBase('https://8bitgo.com:8443/j2me/', ORIGIN), true)
  // 协议相对地址：跟着页面的协议走，但域名变了
  assert.equal(isCrossOriginBase('//cdn.example.com/j2me/', ORIGIN), true)
  // 子域名不算同源
  assert.equal(isCrossOriginBase('https://www.8bitgo.com/j2me/', ORIGIN), true)
})

check('⭐ 解析不出来时偏向「跨源」，不能偏向「同源」', () => {
  /*
    这个方向是刻意的、不是随手写的：
      判成跨源 → 只是早几秒撤遮罩，玩家多看几秒 CheerpJ 自己的加载框
      判成同源 → 一路轮询到 120 秒然后报「起不来」，把一个本来能玩的局判死
    两边代价不对称，所以拿不准就往跨源偏。
  */
  assert.equal(isCrossOriginBase('/j2me/', 'null'), true)
  assert.equal(isCrossOriginBase('', 'not a url'), true)
})

console.log('\n三、JAR 文件名安全闸（允许原始语言，拒绝路径穿越）')

const serverSrc = readFileSync(new URL('../server/src/j2me.js', import.meta.url), 'utf8')
const reOf = (label) => {
  const m = new RegExp(`const ${label} = (/.*?/[a-z]*)\\n`).exec(serverSrc)
  assert.ok(m, `没在 server/src/j2me.js 里找到 ${label}`)
  // eslint-disable-next-line no-eval
  return eval(m[1])
}
const TMP_NAME = reOf('TMP_NAME')

check('⭐ 路径穿越和路径分隔符必须拒绝', () => {
  for (const bad of [
    '../../etc/passwd',
    'a/b.jar',
    'a\\b.jar',
    '/abs.jar',
    'no-ext',
    'x.jar.exe',
    '.jar',
  ]) {
    assert.equal(isSafeJarName(bad), false, `${bad} 不该通过 JAR 名称校验`)
  }
})

check('JAR / JAD 接受多语言标题与常见文件名', () => {
  for (const good of [
    'snake.jar', 'Snake.JAR', 'a-b_c.1.jad', 'tmp-0123456789abcdef0123456789abcdef.jar',
    '仙剑奇侠传-2004.zh-Hans.jar', "L'Épée de feu (France).jar", 'Cafe\u0301.jar',
  ]) {
    assert.equal(isSafeJarName(good), true, `${good} 该通过 JAR 名称校验`)
  }
})

check('⭐ TMP_NAME 只认「tmp- + 32 位十六进制 + .jar」—— 那个随机名就是删除凭据', () => {
  const ok = 'tmp-0123456789abcdef0123456789abcdef.jar'
  assert.equal(TMP_NAME.test(ok), true)
  // 长度差一位都不行（少一位就把爆破空间砍掉 16 倍）
  assert.equal(TMP_NAME.test('tmp-0123456789abcdef0123456789abcde.jar'), false)
  assert.equal(TMP_NAME.test('tmp-0123456789abcdef0123456789abcdef0.jar'), false)
  // 非十六进制字符不行
  assert.equal(TMP_NAME.test('tmp-0123456789abcdef0123456789abcdeg.jar'), false)
  // 正式 ROM 不能被当成临时文件（否则 release 就能删掉正式 ROM 的缓存路径）
  assert.equal(TMP_NAME.test('snake.jar'), false)
  // 前缀不能被绕过
  assert.equal(TMP_NAME.test('xtmp-0123456789abcdef0123456789abcdef.jar'), false)
})

console.log('\n四、上传限流的额度算术（真的 rateLimit.js）')

check('第 N+1 次才被拒，且给出 retryAfter', () => {
  const key = `test:j2me:${Math.random()}`
  for (let i = 0; i < 10; i++) assert.equal(take(key, 10, 60_000).ok, true, `第 ${i + 1} 次该放行`)
  const over = take(key, 10, 60_000)
  assert.equal(over.ok, false)
  assert.ok(over.retryAfter >= 1, 'retryAfter 要能告诉客户端等多久')
})

check('不同 key 各算各的（按 IP 分维度的前提）', () => {
  const a = `test:j2me:a:${Math.random()}`
  const b = `test:j2me:b:${Math.random()}`
  for (let i = 0; i < 10; i++) take(a, 10, 60_000)
  assert.equal(take(a, 10, 60_000).ok, false)
  assert.equal(take(b, 10, 60_000).ok, true, 'b 不该被 a 影响')
})

console.log('\n五、限流真的接在上传路径上了（源码断言，不是跑接口）')

/**
 * ⚠️ 源码断言必须**先剥注释**再搜。
 *
 * 第一版直接在裸源码上 `doesNotMatch(/writeFileSync/)`，当场被自己打败 ——
 * j2me.js 的注释里写着「原来是 writeFileSync，最大 20MB 的同步写会……」，
 * 而那正是解释这次改动**为什么**要做的那句话。同理 `max-age=86400`。
 *
 * 也就是说：越是把病因写清楚的代码，这种裸文本断言越容易误报。剥掉注释再看。
 * 剥法保守（只去块注释和整行 //），不去行尾注释 —— 够用，且不会误伤
 * 字符串里的 `https://`。
 */
const codeOnly = (src) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n')
const serverCode = codeOnly(serverSrc)
/**
 * index.js 的源码。上传路由的挂载顺序要在那儿看，不在 j2me.js 里。
 *
 * 注意这里**故意不过 codeOnly**。那个函数用正则去块注释，而 index.js 里有
 * `express.raw({ type: <星斜星> })` —— 字符串里那个「星号加斜杠」会被当成注释结束，
 * 把前面一整段代码连同它一起吃掉，拼出一行根本不存在的语句。
 * （实测：断言拿到的是 upload 那行的开头，接上了 release 那行的结尾。）
 *
 * 顺带一提，写这段注释时我自己也踩了同一个坑 —— 所以上面那个通配符是用中文写的。
 * 这里只去掉整行的行注释就够：要找的那一行本来就没有注释。
 */
const readIndex = () =>
  readFileSync(new URL('../server/src/index.js', import.meta.url), 'utf8')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n')

check('⭐ 上传有按 IP 和全站两道闸', () => {
  assert.match(serverCode, /j2me:up:ip:/, '缺按 IP 那道')
  assert.match(serverCode, /j2me:up:global/, '缺全站兜底那道')
  assert.match(serverCode, /isMeaningfulIp/, '拿不到真实 IP 时必须跳过按 IP 那道，否则误伤真实用户')
})

check('⚠️⭐ 闸是独立中间件，而且挂在 express.raw **之前**', () => {
  /*
    这一条 2026-09-12 改过，改之前它守的东西是错的。

    老断言是「限流要在 uploadJar 里、排在 assertJarBuffer 前面」。那句话在
    uploadJar 内部成立，但在**中间件顺序**上不成立 ——
        app.post(..., express.raw({ limit: 20MB }), uploadJar)
    express.raw 一跑完，20MB 就已经整个进内存了。也就是说被拒的那一次
    和被放行的那一次一样，各自先吃掉 20MB。未认证的内存放大器，而测试是绿的。

    现在闸拆成 uploadGate 挂在 raw 前面，这条改成守新的形状。
  */
  assert.match(serverCode, /export function uploadGate/, '闸没有拆成独立中间件')
  const idx = readIndex()
  const mount = idx.match(/app\.post\('\/api\/j2me\/upload'[^\n]*/)?.[0] ?? ''
  assert.ok(mount, '找不到上传路由的挂载点')
  assert.ok(
    mount.indexOf('uploadGate') < mount.indexOf('express.raw'),
    '闸排在 express.raw 后面 —— 那时 20MB 已经进内存了',
  )
  assert.ok(mount.indexOf('express.raw') < mount.indexOf('uploadJar'), '挂载顺序整个不对')
})

check('⚠️⭐ 限流别再被搬回 uploadJar 里', () => {
  // 搬回去就等于「先收 20MB 再说拒绝」，而且症状是零 —— 测试和界面都看不出来
  const up = serverCode.slice(serverCode.indexOf('export async function uploadJar'))
  const body = up.slice(0, up.indexOf('\n}\n'))
  assert.doesNotMatch(body, /j2me:up:global/, 'uploadJar 里又出现了限流 —— 它跑在 raw 之后')
})

check('⭐ 超大的请求体在读之前就被拒（Content-Length 预检）', () => {
  const gate = serverCode.slice(serverCode.indexOf('export function uploadGate'))
  assert.match(gate.slice(0, 800), /content-length/i, '没有预检，只能等 raw 收完再报 413')
  assert.match(gate.slice(0, 800), /req\.destroy\(\)/, '拒了不断连接，node 还会把剩下的字节收完')
})

check('⭐ 20MB 的写不能是同步的（这台进程同时在跑 SSR 和 socket.io）', () => {
  /*
    2026-09-20 改：落盘从 j2me.js 搬进了 TemporaryJarStore（F04 —— 配额检查、写临时文件、
    rename 提交必须串行化，否则多个请求会看到同一个旧总量一起超配额）。
    断言跟着搬，守的还是同一件事：20MB 不能同步写，否则整台进程（SSR + socket.io）一起卡住。
  */
  const storeCode = codeOnly(readFileSync(new URL('../server/src/temporary-jar-store.js', import.meta.url), 'utf8'))
  assert.doesNotMatch(serverCode, /writeFileSync/, 'j2me.js 里不能出现同步写')
  assert.doesNotMatch(storeCode, /writeFileSync/, '临时 jar 必须用异步 writeFile')
  assert.match(storeCode, /await writeFile\(/, '落盘要在 TemporaryJarStore 里异步完成')
})

check('⭐ 代理不能强缓存一天（重传 ROM 后玩家会一直拿旧包）', () => {
  assert.doesNotMatch(serverCode, /max-age=86400/, '强缓存一天 + 丢掉 ?romv= 戳 = 旧包最多留一天')
  assert.match(serverCode, /must-revalidate/)
  assert.match(serverCode, /if-none-match/, '要把条件请求转给上游，否则每次重验都得回源整包')
  assert.match(serverCode, /status === 304/, '304 要在 upstream.ok 判断之前处理，不能给它带 body')
})

console.log('\n六、适配器的 ready / error 契约（源码断言）')

/**
 * 这两条是这一轮改动里最要紧、又最难在纯 node 里跑起来的两处（要 iframe / CheerpJ）。
 * 所以用剥完注释的源码来盯住它们的**形状**：断言弱，但比没有强，而且能挡住
 * 「后人重构时顺手把早退删了」这一类回归。真正的行为验证只能在浏览器里做。
 */
const adapterCode = codeOnly(readFileSync(new URL('../src/emulator/adapters/j2me.ts', import.meta.url), 'utf8'))

check('⭐ 就绪之后 iframe 报 error 必须早退 —— onReady 之后的 onError 等于拆会话', () => {
  const at = adapterCode.indexOf("addEventListener('error'")
  assert.ok(at > 0, '找不到 iframe 的 error 监听')
  const handler = adapterCode.slice(at, at + 900)
  const guard = handler.indexOf('readySent')
  const report = handler.indexOf('onError')
  assert.ok(guard > 0, 'error 处理里没有 readySent 早退')
  assert.ok(report > 0 && guard < report, 'readySent 的早退必须排在 onError 之前')
})

check('⭐ 跨源部署要直接 sendReady，不能进轮询 —— 那条路以前一路轮到超时', () => {
  assert.match(adapterCode, /isCrossOriginBase\(/, '跨源判定没接上，displayShown() 只会一直抛跨源异常')
  const loadAt = adapterCode.indexOf("iframe.addEventListener('load'")
  const at = adapterCode.indexOf('if (crossOrigin) {', loadAt)
  assert.ok(at > 0, '缺跨源分支')
  const branch = adapterCode.slice(at, at + 500)
  assert.ok(branch.indexOf('sendReady()') > 0, '跨源分支里必须直接 sendReady()')
  assert.ok(
    branch.indexOf('sendReady()') < (branch.indexOf('setInterval') + 1 || 1e9),
    '跨源时不该再进轮询',
  )
})

check('⭐ 播放器重新交焦点时要聚焦 Java 画布，避免 iframe.focus 把键盘焦点退回 body', () => {
  const at = adapterCode.indexOf('const focusJ2me =')
  assert.ok(at > 0, '适配器缺少 Java 画布焦点恢复函数')
  const focus = adapterCode.slice(at, at + 360)
  assert.match(focus, /focusFrame\(iframe\)/, '先确保 iframe 文档获得焦点')
  assert.match(focus, /displayOf\(\)\?\.focus\(\{\s*preventScroll:\s*true\s*\}\)/, '同源时把焦点落到实际接收键盘事件的画布')
  assert.match(adapterCode, /focus:\s*focusJ2me/, '工具栏和启动后的焦点回收都必须走画布焦点恢复')
})

check('⭐ sendReady 要同时兜住 onStart —— 只发 onReady 的话计次和状态机会缺一拍', () => {
  const at = adapterCode.indexOf('const sendReady =')
  assert.ok(at > 0)
  const body = adapterCode.slice(at, at + 400)
  assert.ok(body.includes('onReady'), 'sendReady 里缺 onReady')
  assert.ok(body.includes('onStart'), 'sendReady 里缺 onStart')
})

check('⭐ JVM 起不来是运行时故障：超时 / 缺 loader 都带 runtime，不能逐个语言 ROM 各等一轮', () => {
  assert.match(adapterCode, /onError\?\.\(message, 'runtime'\)/, 'fail() 必须带 runtime scope')
  assert.match(adapterCode, /if \(result === 'down'\) \{\s+cheerpjConfirmedDown = true\s+maybeStartJ2meWebFallback\(\)/, 'CDN 确认不可达时要走备用运行时')
  assert.match(adapterCode, /fail\(rt\.j2meStartTimeout\)/, 'CDN 未确认 down 时启动超时要按运行时故障报出')
  const at = adapterCode.indexOf('cheerpjLoaderMissing(win)')
  assert.ok(at > 0, 'iframe load 时要检查 CheerpJ loader')
  const setup = adapterCode.indexOf('setupFrameCapabilities(win)', at)
  assert.ok(setup > at, '检测 loader 后才安装 CheerpJ 的音频和手柄能力')
})

check('⭐ loader 两次都没执行起来就换 j2me-web，不看 CDN 探测是不是 ok（2026-11-14《仙剑 2004》）', () => {
  const at = adapterCode.indexOf('cheerpjLoaderMissing(win)')
  const end = adapterCode.indexOf('setupFrameCapabilities(win)', at)
  const block = adapterCode.slice(at, end)
  assert.ok(block.includes('const loaderBroken'), '缺 loaderBroken')
  assert.match(block, /loaderBroken\(`CheerpJ loader 两次都没执行起来/, '第二次缺 loader 要切备用运行时')
  assert.match(block, /loaderBroken\(`CheerpJ loader 没执行起来，CDN 再探/, '再探不是 ok 也要切备用运行时')
  assert.ok(!block.includes('fail(rt.j2meStartTimeout)'), 'loader 缺失分支不能再直接报「CDN 连不上」')
  assert.match(adapterCode, /const startJ2meWebFallback = \(reason = /, '备用运行时要记下切换原因')
})

check('cheerpjLoaderMissing：只认 run.html，有 cheerpjInit 不算缺', () => {
  const doc = (type) => ({ querySelector: () => ({ getAttribute: () => type }) })
  const run = (extra, type = null) => ({ location: { pathname: '/j2me/run.html' }, document: doc(type), ...extra })
  assert.equal(cheerpjLoaderMissing(run({})), true)
  assert.equal(cheerpjLoaderMissing(run({}, 'text/javascript')), true)
  assert.equal(cheerpjLoaderMissing(run({ cheerpjInit: async () => {} })), false)
  assert.equal(cheerpjLoaderMissing({ location: { pathname: 'blank' } }), false, 'about:blank 的 load 不算')
  assert.equal(cheerpjLoaderMissing(null), false)
  assert.equal(cheerpjLoaderMissing({ get location() { throw new Error('x') } }), false, '读不到就交给看门狗')
})

check('⭐ Rocket Loader 改写过的 loader.js 不算缺（load 之后才执行，2026-11-14 全站误判）', () => {
  const run = (script) => ({
    location: { pathname: '/j2me/run.html' },
    document: { querySelector: () => script },
  })
  assert.equal(cheerpjLoaderMissing(run({ getAttribute: () => '843b7ee4f2a70ca5ad85b803-text/javascript' })), false)
  assert.equal(cheerpjLoaderMissing(run(null)), false, '找不到 loader 的 <script> 就不下结论')
})

check('⭐ run.html 与 j2me-web 都退出 Rocket Loader', () => {
  const patcher = readFileSync(new URL('../scripts/patch-j2me-runtime.mjs', import.meta.url), 'utf8')
  assert.match(patcher, /optOutRocketLoader\(source\)/, 'run.html 要补 data-cfasync="false"')
  assert.match(patcher, /throw new Error\('FreeJ2ME run\.html 结构变化/, '找不到 loader 的 <script> 要让构建失败')
  const webConfig = readFileSync(new URL('../vite.j2me-web.config.ts', import.meta.url), 'utf8')
  assert.match(webConfig, /transformIndexHtml: \(html\) => optOutRocketLoader\(html\)/, 'embed.html 也要退出')
  let runHtml = ''
  try { runHtml = readFileSync(new URL('../public/j2me/run.html', import.meta.url), 'utf8') } catch { /* 未安装运行时 */ }
  if (runHtml) {
    assert.match(runHtml, /<script data-cfasync="false" src="https:\/\/cjrtnc\.leaningtech\.com\//, '本地 run.html 未打补丁，跑 npm run j2me')
    assert.match(runHtml, /<script data-cfasync="false" type="module" src="src\/main\.js">/)
  }
})

console.log('\n七、冷启动预热：清单与「什么时候才能预取 ROM」')

/*
  这一节守的是 2026-09-18 那轮 J2ME 冷启动优化。freej2me-web 的启动是串行的
  （libmidi.wasm 3.4 MB → CheerpJ 几十秒 → freej2me-web.jar 952 KB → 游戏 jar），
  预热的意义就是把前两段塞进 HTTP 缓存、把最后那段提前到 CheerpJ 引导期间下载。

  清单本身在 j2meUrl.ts 里（纯函数），所以能在这里逐条钉住：路径一改就红，
  而不是等到线上「怎么感觉还是那么慢」。
*/
check('预热清单正好是那三个引擎文件，且跟 base 的斜杠无关', () => {
  const want = ['/j2me/freej2me-web.jar', '/j2me/libmidi/libmidi.wasm', '/j2me/libmidi/worklet.js']
  assert.deepEqual(j2meWarmTargets('/j2me/'), want)
  // 没写结尾斜杠时不能拼出 /j2me/freej2me-web.jar 变成 /j2mefreej2me-web.jar
  assert.deepEqual(j2meWarmTargets('/j2me'), want)
  // 绝对地址也要拼对（跨源部署时会走到这一支）
  assert.deepEqual(j2meWarmTargets('https://cdn.example.com/j2me/')[1], 'https://cdn.example.com/j2me/libmidi/libmidi.wasm')
})

check('⭐ 预热清单里不能出现游戏 jar —— 那属于「玩家还没下决心」时不该碰的东西', () => {
  for (const url of j2meWarmTargets('/j2me/')) {
    assert.ok(!/\/jar\//.test(url), `${url} 看着像是游戏文件，引擎预热不该碰它`)
  }
})

check('⭐ CheerpJ 只预热「源」，不能把版本路径抄进来', () => {
  /*
    run.html 里的真实地址是 https://cjrtnc.leaningtech.com/<版本>/loader.js，
    版本号跟着上游升级走（当前 20260317_2978）。抄一份到这里，上游一升级就静默过期 ——
    预连接连到一个没人用的地址，不报错、也没收益。
    只连源就能拿到 DNS + TCP + TLS 那几跳，正是最贵的部分。
  */
  const u = new URL(CHEERPJ_ORIGIN)
  assert.equal(u.pathname, '/', `${CHEERPJ_ORIGIN} 带了路径 —— 版本号请留在 run.html 里`)
  assert.equal(u.protocol, 'https:')
})

check('⭐ 正式 ROM 使用本局加载任务，临时上传不重复预取', () => {
  /*
    临时 jar 是我们刚 POST 上去的（字节就在内存里），再预取一遍等于同样的字节上下载两次，
    而代理对临时文件发的是 no-store，预取下来也留不住。
    这条断言用源码形状钉住那个判断不能被顺手删掉。
  */
  const at = adapterCode.indexOf('const memoryJarTask')
  assert.ok(at > 0, '适配器里没有正式 JAR 预热 —— 游戏 jar 又回到「CheerpJ 起完才开始下」了')
  assert.match(adapterCode, /const directName = !needsTempJar/, '临时 JAR 已在内存里')
  const src = adapterCode.indexOf('iframe.src = buildJ2meUrl')
  assert.ok(at < src, '预热要排在设 iframe.src 之前，越早开始越好')
})

check('⭐ 预热不阻塞 CheerpJ，正式 JAR 通过本局消息交给运行时', () => {
  /*
    2026-11-13 大陆《帝国时代 2》：libmidi.wasm 预热走 Cloudflare 48 秒，iframe 到那时才设 src，
    CheerpJ 自己的 CDN 一路闲着。实测 Chrome 会把同一 URL 的在途请求合并
    （iframe 那次 transferSize=0，与预热同时完成），所以并行不会下两遍。
  */
  const warm = adapterCode.indexOf('void Promise.all(j2meWarmTargets')
  const upload = adapterCode.indexOf('const loaded = await loadGameBytes')
  const src = adapterCode.indexOf('iframe.src = buildJ2meUrl')
  assert.ok(warm >= 0 && warm < upload, '运行时预热必须先于 ROM 解密/上传开始')
  assert.ok(adapterCode.includes('const warmAbort = new AbortController()'), '本局必须有独立的预热取消信号')
  assert.ok(adapterCode.includes('warmHttpCache(warmUrl(url), warmAbort.signal)'), '运行时预热必须持有本局取消信号')
  assert.ok(adapterCode.includes('warmHttpCache(warmUrl(`${J2ME_PATH}jar/${encodeURIComponent(directName)}`), warmAbort.signal)'), '旧加载路径的预热必须编码文件名并支持取消')
  assert.match(adapterCode.slice(adapterCode.indexOf('const destroy = ()')), /warmAbort\.abort\(\)/,
    '播放器销毁必须释放 J2ME 预热租约')
  assert.match(adapterCode, /fetch\(`\$\{J2ME_PATH\}jar\/\$\{packedName\}`,[\s\S]{0,120}?signal: probe\.signal/,
    '8BG 服务端 JAR 探测必须可取消')
  assert.match(adapterCode, /probe\.abort\(\)[\s\S]{0,100}?\},\s*2_000\)/,
    '8BG 服务端 JAR 探测最多等 2 秒，超时后转浏览器解包退路')
  assert.match(adapterCode, /loadGameBytes\(options\.game, options\.onProgress, loadAbort\.signal/,
    '本地 / 8BG JAR 解包必须跟随播放器生命周期取消')
  assert.match(adapterCode, /uploadTempJar\(data, loadAbort\.signal\)/,
    '玩家离开时停止还未完成的临时 JAR 上传')
  assert.ok(warm < src && !adapterCode.includes('await runtimeWarmup'), '预热不能阻塞 iframe')
  assert.match(adapterCode, /memoryJarTask[\s\S]*?loadGameBytes\(/)
  assert.match(adapterCode, /event\.source === iframe\.contentWindow && event\.origin === window\.location\.origin/)
  assert.match(adapterCode, /type: '8bitgo-j2me-jar', bytes/)
  assert.match(adapterCode, /jarBytesForScan \?\? memoryJarBytes/, '备用运行时判定复用已下载的 JAR')
})

check('⭐ 起不来的判定只数前台，且 iframe 每完成一个请求就重新计时', () => {
  assert.match(adapterCode, /if \(document\.visibilityState === 'hidden'\) return/)
  assert.match(adapterCode, /if \(count > seenResources\) \{\s+seenResources = count\s+stalledMs = 0/)
  assert.match(adapterCode, /stalledMs < stallLimit && foregroundMs < J2ME_READY_HARD_CAP_MS/)
  assert.match(adapterCode, /stopFramePerf = watchFramePerformance\(iframe\.contentWindow\)/, 'CheerpJ 在 iframe 里下的东西要进诊断包')
  assert.match(adapterCode, /__8bitgoResourceCount/, '启动看门狗使用单调请求计数，不受 Resource Timing 上限影响')
  assert.doesNotMatch(readFileSync(new URL('../src/services/startupDiagnostics.ts', import.meta.url), 'utf8'), /clearResourceTimings\(/,
    '诊断采样不能清除自修复和运行时看门狗使用的 Resource Timing 历史')
  assert.match(adapterCode, /destroyed = true\s+warmAbort\.abort\(\)\s+loadAbort\.abort\(\)\s+probeAbort\.abort\(\)\s+stopReadyWatch\(\)\s+stopCdnSnapshot\(\)\s+stopFramePerf\?\.\(\)/, '销毁时收掉资源下载、预热、计时器、CDN 现场和诊断观察')
  assert.match(adapterCode, /const stopReadyWatch = \(\) => \{[\s\S]{0,200}?window\.clearInterval\(readyTimer\)[\s\S]{0,200}?removeEventListener\('visibilitychange', onReadyVisibilityChange\)/, 'stopReadyWatch 要同时收计时器和 visibilitychange 监听')
})

check('⭐ CheerpJ CDN 连通性进诊断包：loader.js 有没有回来、之后的 CDN 请求快不快', () => {
  const loaderSrc = `${CHEERPJ_ORIGIN}/20260317_2978/loader.js`
  // loader.js 根本没完成：这才是「CDN 连不上」
  assert.match(summarizeCheerpjCdn([], loaderSrc, 60_000), /loader\.js 未完成[\s\S]*之后没有任何 CDN 请求完成/)
  // 跨源不带 TAO：字节和状态码都是 0，耗时照写、不能写成「0KB」
  const opaque = summarizeCheerpjCdn([{ name: loaderSrc, startTime: 100, duration: 8_400, transferSize: 0, encodedBodySize: 0, responseStatus: 0 }], loaderSrc, 60_000)
  assert.match(opaque, /loader\.js 耗时 8\.4s；/)
  assert.doesNotMatch(opaque, /0KB|HTTP 0/)
  // 之后的请求：数量、字节、最慢的那个、最后一个完成后又等了多久、HTTP 错误数
  const rest = summarizeCheerpjCdn([
    { name: loaderSrc, startTime: 0, duration: 900 },
    { name: `${CHEERPJ_ORIGIN}/20260317_2978/rt/a.jar?x=1`, startTime: 1_000, duration: 2_000, encodedBodySize: 2 * 1024 * 1024 },
    { name: `${CHEERPJ_ORIGIN}/20260317_2978/rt/b.jar`, startTime: 1_500, duration: 30_000, encodedBodySize: 1024 * 1024, responseStatus: 200 },
    { name: `${CHEERPJ_ORIGIN}/20260317_2978/rt/c.jar`, startTime: 2_000, duration: 500, responseStatus: 503 },
    { name: 'https://8bitgo.com/j2me/freej2me-web.jar', startTime: 0, duration: 99_000 },
  ], loaderSrc, 61_500)
  assert.match(rest, /其余 3 个完成，共 3\.0MB，最慢 \/20260317_2978\/rt\/b\.jar 30\.0s，最后一个完成后又过了 30\.0s，1 个 HTTP 错误/)
  assert.doesNotMatch(rest, /freej2me-web/, '本站的请求不算 CDN')
  assert.match(summarizeCheerpjCdn([], '', 0), /loader\.js 地址未知/)
  // 地址从 run.html 读，不在代码里抄版本号
  assert.equal(cheerpjLoaderSrc({ querySelector: () => ({ src: loaderSrc }) }), loaderSrc)
  assert.equal(cheerpjLoaderSrc(null), '')
  assert.doesNotMatch(readFileSync('src/emulator/j2meUrl.ts', 'utf8').split('CheerpJ CDN 连通性')[1], /\d{8}_\d{4}/, '版本号不能抄进代码')
  // 接线：run.html load 时记一行、打包时取一次、放弃时写进原因
  assert.match(adapterCode, /const cdnAtLoad = cheerpjCdnSummary\(\)/)
  assert.match(adapterCode, /registerDiagnosticSnapshot\(\(\) => \(readySent \? null : cheerpjCdnSummary\(\)\)\)/)
  assert.match(adapterCode, /\$\{cheerpjCdnSummary\(\) \?\? 'CheerpJ CDN 读不到'\}/)
})

check('⚠️ 没有 hover 提前量的设备不预拉那几个大文件', () => {
  /*
    触摸设备上 prewarmRuntime 是被按钮的 onFocus 叫起来的 —— 那是点击的同一下，
    而 iframe 自己一两秒后就会去拉同一份 3.4 MB。两个在途请求撞在一起不一定被合并，
    最坏是同一份下两遍，比不预热更糟。所以只有真有 hover 提前量时才预拉
    （预连接不受此限，它不发请求）。
  */
  const prewarmCode = codeOnly(readFileSync(new URL('../src/emulator/prewarm.ts', import.meta.url), 'utf8'))
  const fn = prewarmCode.slice(prewarmCode.indexOf('function prewarmJ2me'))
  assert.match(fn, /preconnectOrigin\(CHEERPJ_ORIGIN\)/, '预连接不该被设备判断挡掉')
  assert.match(fn, /if \(!aggressive \|\| !hasHoverIntent\(\)\) return/, '键盘 focus 不能启动不可撤销的大文件预热')
  const guard = fn.indexOf('hasHoverIntent')
  const warm = fn.indexOf('warmHttpCache')
  assert.ok(guard > 0 && warm > guard, '预拉引擎文件必须排在 hasHoverIntent 之后')
})

check('⭐ 构建时补掉上游高频按键日志，且运行时重新安装后仍会生效', () => {
  const patcher = readFileSync(new URL('../scripts/patch-j2me-runtime.mjs', import.meta.url), 'utf8')
  assert.match(patcher, /console\.log\('queuin event'\)/, '缺少按键重复日志补丁')
  assert.match(patcher, /console\.log\('refocus'\)/, '缺少焦点抖动日志补丁')
  assert.match(patcher, /console\.log\('duration', duration\)/, '缺少 MIDI 调试输出补丁')
  assert.match(patcher, /includes\(marker\)/, '补丁必须幂等，不能每次构建重复改文件')

  const setup = readFileSync(new URL('../scripts/setup-j2me.mjs', import.meta.url), 'utf8')
  assert.equal((setup.match(/applyLocalRuntimePatches\(\)/g) ?? []).length, 3,
    '已安装跳过分支和全新安装分支都必须应用补丁')
})

check('启动补丁幂等，运行时并行初始化且保留读取失败退路', () => {
  const upstream = `
async function init() {
    window.libmidi = new LibMidi(createUnlockingAudioContext());
    await window.libmidi.init();
    window.libmidi.midiPlayer.addEventListener('end-of-media', e => {
        window.evtQueue.queueEvent({kind: 'player-eom', player: e.target});
    })
    window.libmedia = new LibMedia();
    await cheerpjInit({
    });
    document.getElementById("loading").textContent = "Loading...";
    const lib = await cheerpjRunLibrary(cheerpjWebRoot+"/freej2me-web.jar");
        args = ['jar', cheerpjWebRoot+"/jar/" + (sp.get('jar') || "game.jar")];
}`
  const patched = patchJ2meStartup(upstream)
  assert.equal(patchJ2meStartup(patched), patched)
  assert.throws(() => patchJ2meStartup(upstream.replace('await cheerpjInit', 'changed')), /结构变化/)
  assert.match(patched, /Promise\.all\(\[javaReady, midiReady\]\)/)
  assert.match(patched, /cheerpOSAddStringFile\('\/str\/8bitgo-freej2me-web.jar'/)
  assert.match(patched, /cheerpOSAddStringFile\('\/str\/' \+ name, bytes\)/)
  assert.match(patched, /event\.source !== window\.parent \|\| event\.origin !== location\.origin/)
  assert.match(patched, /args = \['jar', cheerpjWebRoot\+"\/jar\/" \+ name\]/)
  const midi = patchJ2meMidiFetch("WebAssembly.compileStreaming(fetch(new URL('libmidi.wasm', import.meta.url)))")
  assert.equal(patchJ2meMidiFetch(midi), midi)
  assert.match(midi, /compileStreaming\(fetchJ2meRuntime\(/)
  assert.throws(() => patchJ2meMidiFetch('changed'), /结构变化/)
})

console.log('\n八、CheerpJ CDN 兜底：探测、抖动重载、快速失败')

const asyncCheck = async (name, fn) => {
  try {
    await fn()
    console.log(`  ✅ ${name}`)
  } catch (e) {
    failed++
    console.error(`  ❌ ${name}\n     ${e.message}`)
  }
}
const RUN_HTML = `<html><script src="${CHEERPJ_ORIGIN}/20260317_2978/loader.js"></script></html>`
const fakeFetch = (loaderOutcomes) => {
  const calls = []
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith('run.html')) return { ok: true, text: async () => RUN_HTML }
    const outcome = loaderOutcomes.shift() ?? 'ok'
    if (outcome === 'ok') return { ok: false, status: 0, type: 'opaque' }
    if (outcome === 'hang') {
      return await new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    }
    throw new TypeError('Failed to fetch')
  }
  return { impl, calls }
}

check('cheerpjLoaderFromHtml：从 run.html 读版本路径，不在代码里抄', () => {
  assert.equal(cheerpjLoaderFromHtml(RUN_HTML), `${CHEERPJ_ORIGIN}/20260317_2978/loader.js`)
  assert.equal(cheerpjLoaderFromHtml('<script src="/j2me/src/main.js"></script>'), '')
  assert.equal(cheerpjLoaderFromHtml('<script src="https://evil.example/loader.js"></script>'), '')
})

await asyncCheck('连得上 = ok，且用 no-cors + include（与 <script> 共用 HTTP 缓存）', async () => {
  const f = fakeFetch(['ok'])
  assert.equal(await probeCheerpjCdn({ runHtmlUrl: '/j2me/run.html', fetchImpl: f.impl }), 'ok')
  const loader = f.calls.find((c) => c.url.includes('loader.js'))
  assert.equal(loader.init.mode, 'no-cors')
  assert.equal(loader.init.credentials, 'include')
})

await asyncCheck('⭐ 一次网络抖动不判死：失败一次、第二次连上 = ok', async () => {
  const f = fakeFetch(['fail', 'ok'])
  assert.equal(await probeCheerpjCdn({ runHtmlUrl: '/j2me/run.html', fetchImpl: f.impl, retryDelayMs: 1 }), 'ok')
})

await asyncCheck('⭐ 两次网络层失败才判 down', async () => {
  const f = fakeFetch(['fail', 'fail'])
  assert.equal(await probeCheerpjCdn({ runHtmlUrl: '/j2me/run.html', fetchImpl: f.impl, retryDelayMs: 1 }), 'down')
})

await asyncCheck('⭐ 超时只算 slow，不算 down（慢不等于死）', async () => {
  const f = fakeFetch(['hang'])
  assert.equal(await probeCheerpjCdn({ runHtmlUrl: '/j2me/run.html', fetchImpl: f.impl, timeoutMs: 5 }), 'slow')
})

await asyncCheck('读不到 run.html / 播放器销毁 = unknown，不能当 down 报错', async () => {
  const broken = async () => { throw new TypeError('x') }
  assert.equal(await probeCheerpjCdn({ runHtmlUrl: '/j2me/run.html', fetchImpl: broken }), 'unknown')
  const ac = new AbortController()
  const f = fakeFetch(['fail', 'fail'])
  const pending = probeCheerpjCdn({ runHtmlUrl: '/j2me/run.html', fetchImpl: f.impl, retryDelayMs: 50, signal: ac.signal })
  ac.abort()
  assert.equal(await pending, 'unknown')
})

check('⭐ 适配器接线：开局确认 CDN down 后启用备用运行时、loader 缺失先再探并只重载一次、销毁时中止探测', () => {
  assert.match(adapterCode, /if \(result === 'down'\) \{\s+cheerpjConfirmedDown = true\s+maybeStartJ2meWebFallback\(\)/, '开局探测确认 CDN down 要启动备用运行时')
  assert.match(adapterCode, /cdnReloaded = true/, 'loader 缺失要先再探一次')
  assert.match(adapterCode, /win\.location\.reload\(\)/, '再探连得上要原地重载 run.html')
  assert.match(adapterCode, /resetStartWatch\(\)\s*\n\s*try \{\s*\n\s*win\.location\.reload/, '重载前看门狗要从头计')
  assert.match(adapterCode, /probeAbort\.abort\(\)/, '销毁时要中止探测')
  assert.match(adapterCode, /if \(destroyed \|\| failed \|\| fallbackActive\) return\s*\n\s*diagLog\('j2me', 'info', memoryMode[\s\S]{0,200}?srcSet = true/, '探测已判死或已切备用运行时就不要再设 CheerpJ iframe.src')
})

check('⭐ CheerpJ 起来后卡住（探测 ok）也换 j2me-web，不再等满两分钟报 CDN 连不上（2026-11-14《帝国时代 2》）', () => {
  assert.match(adapterCode, /const J2ME_FALLBACK_STALL_MS = 45_000/)
  assert.match(adapterCode, /const stallLimit = canFallback \? J2ME_FALLBACK_STALL_MS : J2ME_STALL_TIMEOUT_MS/)
  const at = adapterCode.indexOf('if (canFallback) {')
  assert.ok(at > 0, '看门狗要有换备用运行时的分支')
  const branch = adapterCode.slice(at, at + 700)
  assert.match(branch, /startJ2meWebFallback\(why\)/, '卡住要直接换，不看探测结果')
  assert.ok(branch.indexOf('startJ2meWebFallback(why)') < branch.indexOf('runCdnProbe'), '探测只记日志，不能挡在换运行时前面')
  assert.match(adapterCode, /const canFallback = !crossOrigin && Boolean\(jarName\)/, '跨源或没有 JAR 名时仍按原超时报错')
})

console.log(failed ? `\n${failed} 项失败` : `\nJ2ME 测试全部通过 ✅`)
process.exit(failed ? 1 : 0)
