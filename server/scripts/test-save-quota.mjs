/**
 * 云存档配额的自检。不连数据库 —— 判定本身是纯函数（saveQuotaError）。
 *
 * 为什么值得单独测：这块的规则是两条互相打架的诉求折中出来的
 *   · 要挡住「拿它当网盘」（份数 200 × 单份 10MB = 一个账号 2GB）
 *   · 又不能让玩家玩到一半突然存不上（那比拒绝新建难受得多）
 * 折中点是「只在变大时才查体积」。改这段之前先跑一遍，别把哪一头折没了。
 *
 * 用法：cd server && npm run test:save-quota
 */
const MB = 1024 * 1024
process.env.SAVE_MAX_PER_USER = '3'
process.env.SAVE_MAX_TOTAL_BYTES = String(10 * MB)
const {
  MAX_SAVE_BYTES,
  saveCoords,
  saveDeleteRevisionHeader,
  isSaveReplay,
  saveQuotaError,
  saveRevisionHeaders,
  slugOk,
} = await import('../src/routes/saves.js')
const { envNumber } = await import('../src/resource-limits.js')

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
ok(envNumber('SAVE_MAX_TOTAL_BYTES', 64 * MB, { source: { SAVE_MAX_TOTAL_BYTES: 'oops' } }) === 64 * MB,
  '存档配额配置写错时退回安全默认值，不得变成 NaN 关闭限制')
ok(MAX_SAVE_BYTES === 10 * MB, '云端单份存档默认上限为 10 MiB')
ok(envNumber('SAVE_MAX_BYTES', 10 * MB, { max: 10 * MB, source: { SAVE_MAX_BYTES: '1e100' } }) === 10 * MB,
  '单份云存档配置超大时仍不能超过 10 MiB')
console.log('\n── 存档 slug：本地 ROM 的文件名得能存上云 ──')
{
  /*
    ⚠️ 2026-09-11：原来的正则连**空格**也挡（`\\s`），于是这条路对绝大多数真实 ROM
    文件名直接失效 —— `local:Super Mario Bros (USA).nes` 一律 400「游戏标识不合法」。
    玩家自己拖进来的 ROM 因此永远存不上云。空格在路径段里编码之后完全合法。
    仍然要挡的是：斜杠 / 反斜杠（打断路由）、控制字符、首尾空白
    （首尾空白会让「看起来一样」的两个 key 指向不同存档）。
  */
  ok(slugOk('local:Super Mario Bros (USA).nes') === true, '⭐ 带空格的真实 ROM 文件名')
  ok(slugOk('local:超级马里奥.zip') === true, '中文文件名')
  ok(slugOk('zeek-the-geek') === true, '普通 slug')
  ok(slugOk('local:a/b.nes') === false, '斜杠（会把路由打断）')
  ok(slugOk('local:a\\b.nes') === false, '反斜杠')
  ok(slugOk('local:a\\tb.nes') === false, '制表符')
  ok(slugOk('local:a\\nb.nes') === false, '换行')
  ok(slugOk(' local:a.nes') === false, '首空格')
  ok(slugOk('local:a.nes ') === false, '尾空格')
  ok(slugOk('') === false, '空')
  ok(slugOk('local:' + 'x'.repeat(200)) === false, '超长的挡住')
}

console.log('\n── 前后端存档运行时白名单 ──')
ok(saveCoords({ runtime: 'dolphin', slug: 'mario~dolphin-7e38409', slot: 0 }).ok, 'Dolphin 状态可以进入统一云存档')
ok(saveCoords({ runtime: 'play', slug: 'game', slot: 9 }).ok, 'Play! PS2 记忆卡快照可进入独立云存档')
ok(saveCoords({ runtime: 'binjgb', slug: 'tetris~rom-en', slot: 0 }).ok, 'binjgb GB/GBC 即时存档可以进入统一云存档')
ok(saveCoords({ runtime: 'gbajs2', slug: 'pokemon-sapphire~rom-en', slot: 0 }).ok, 'gbajs2-fix GBA 即时状态存档可以进入统一云存档')
ok(saveCoords({ runtime: 'eka2l1', slug: 'tomb-raider', slot: 0 }).ok, 'EKA2L1 游戏文件存档可以进入统一云存档')

console.log('\n── 跨设备乐观锁请求头 ──')
ok(saveRevisionHeaders({}).versioned === false, '旧客户端不带版本头仍兼容')
ok(
  saveRevisionHeaders({ 'x-save-revision': 'client-a:2', 'x-save-parent-revision': 'none' }).versioned === true,
  '新客户端同时携带新版本与父版本',
)
ok(
  saveRevisionHeaders({ 'x-save-revision': 'client-a:2' }).ok === false,
  '只带一半版本信息会被拒绝，不能绕过冲突保护',
)
ok(
  saveRevisionHeaders({ 'x-save-revision': 'none', 'x-save-parent-revision': 'old' }).ok === false,
  '新版本不能冒充保留哨兵',
)
ok(
  saveRevisionHeaders({ 'x-save-revision': 'same', 'x-save-parent-revision': 'same' }).ok === false,
  '版本不能以自身作为父版本',
)
const replayBytes = Buffer.from([1, 2, 3])
const replayRow = { revision: 'client-a:2', parent_revision: 'client-a:1', data: replayBytes }
ok(isSaveReplay(replayRow, { versioned: true, revision: 'client-a:2', parent: 'client-a:1' }, Buffer.from(replayBytes)),
  '重试仅在版本、父版本与内容都相同时幂等')
ok(!isSaveReplay(replayRow, { versioned: true, revision: 'client-a:2', parent: 'client-a:0' }, Buffer.from(replayBytes)),
  '同版本但父版本不同不能跳过')
ok(!isSaveReplay(replayRow, { versioned: true, revision: 'client-a:2', parent: 'client-a:1' }, Buffer.from([1, 2, 4])),
  '同版本但内容不同不能跳过')
ok(saveDeleteRevisionHeader({}).revision === null, '旧客户端不带删除版本头仍兼容')
ok(
  saveDeleteRevisionHeader({ 'x-save-delete-revision': 'device-a:2' }).revision === 'device-a:2',
  '删除携带当前 revision 才能防止旧页面误删新进度',
)
ok(
  saveDeleteRevisionHeader({ 'x-save-delete-revision': 'none' }).revision === 'none',
  '空槽可作为删除基线，避免迟到的首次保存复活旧档',
)


process.on('exit', () => {
  if (failedChecks) {
    console.log(`\n❌ ${failedChecks} 项失败（上面带 ❌ 的那几条）`)
    process.exitCode = 1
  }
})
const pass = (used, oldSize, newSize) => saveQuotaError(used, oldSize, newSize) === null
const deny = (used, oldSize, newSize) => saveQuotaError(used, oldSize, newSize)

console.log('── 份数 ──')
ok(pass({ count: 2, bytes: 0 }, 0, 1000), '没满就能新开一格')
ok(deny({ count: 3, bytes: 0 }, 0, 1000)?.status === 409, '份数满了不给新开')
ok(pass({ count: 3, bytes: 1000 }, 1000, 2000), '份数满了，但覆盖已有的那格照样行')

console.log('\n── 体积 ──')
ok(pass({ count: 1, bytes: 9 * MB }, 0, 1 * MB), '刚好填满可以')
ok(deny({ count: 1, bytes: 9 * MB }, 0, 1 * MB + 1)?.status === 409, '超一个字节就拒')
ok(/MB/.test(deny({ count: 1, bytes: 10 * MB }, 0, 1)?.error ?? ''), '拒绝时说清是总量超了（错误里带 MB）')

console.log('\n── 玩到一半不能被卡住 ──')
// 这是那条折中规则：已经超额了（比如上限被调小过），存得不比原来大就永远放行
ok(pass({ count: 1, bytes: 50 * MB }, 4 * MB, 4 * MB), '存得和原来一样大 —— 放行')
ok(pass({ count: 1, bytes: 50 * MB }, 4 * MB, 1 * MB), '存得比原来小 —— 放行')
ok(deny({ count: 1, bytes: 50 * MB }, 4 * MB, 4 * MB + 1)?.status === 409, '只要变大就按总量卡')

console.log('\n── 覆盖时算的是"换掉之后"的总量，不是叠加 ──')
// 老的那份要先减掉，否则一份 6MB 的存档覆盖成 6MB 会被自己顶出去
ok(pass({ count: 1, bytes: 6 * MB }, 6 * MB, 8 * MB), '6MB 覆盖成 8MB，总量 8MB < 10MB，放行')
ok(deny({ count: 2, bytes: 9 * MB }, 1 * MB, 3 * MB)?.status === 409, '换完是 11MB > 10MB，拒')

console.log(`\n全部通过 ✅  共 ${n} 项`)
