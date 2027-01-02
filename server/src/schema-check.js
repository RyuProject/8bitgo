/**
 * 启动时对一遍表结构。
 *
 * 为什么需要这个：代码更新了、库没跟着迁移时，症状极具误导性 ——
 * 读接口一切正常（缺的列只是读不出来，不报错），但**所有写操作都 500**，
 * 报的是 `Unknown column 'xxx' in 'INSERT INTO'`。
 * 表现出来就是「后台点保存没反应 / 新功能像没做」，而真正的原因在数据库这一侧。
 *
 * 所以这里在启动时主动查一遍，缺什么直接把话说清楚，并给出该跑的命令。
 * 只警告、不退出：缺列不影响前台读，站点该服务还是要服务。
 */
/*
  db.js 用到时才加载：EXPECTED_TABLES / EXPECTED_COLUMNS 还要被构建期的
  server/scripts/check-schema-drift.mjs 静态读取，而构建机（Cloudflare Workers Builds）
  只装根目录依赖，没有 server/node_modules；静态 import db.js 会因找不到 mysql2 让整个构建失败
  （2026-09 起该 CI 一直红）。真正查库只在启动时的 runSchemaCheck 里发生。
*/
import { dosGameConfigError } from './dos-game-config.js'

/** 会随版本增加的列。新增迁移时同步往这里加一条 */
export const EXPECTED_COLUMNS = [
  { table: 'game_startup_diagnostics', column: 'hotfix_ids', why: '诊断包记录生效中的 AI 修补；缺列时诊断照存，但修补效果统计与自动撤销暂停' },
  { table: 'game_startup_diagnostics', column: 'cohort', why: '诊断包标记自动化客户端；缺列时诊断照存，但后台不能默认隐藏它们' },
  { table: 'games', column: 'home_rank', why: '首页精选位' },
  { table: 'games', column: 'submitted_by', why: '详情页「贡献者」的发布人；缺列时详情页不显示发布人，新建游戏照常' },
  { table: 'games', column: 'core', why: '按游戏覆盖模拟器核心' },
  { table: 'games', column: 'description_localized', why: '逐语言人工简介；缺列会导致后台 SEO 文案保存失败' },
  { table: 'games', column: 'dos_executable', why: 'DOS 启动程序覆盖' },
  { table: 'game_roms', column: 'dos_executable', why: '同一 DOS ZIP 按语言选择启动文件；缺列会让后台保存 500' },
  { table: 'game_roms', column: 'dos_startup_commands', why: '各语言 DOS 光盘挂载命令；缺列会让后台保存 500' },
  { table: 'game_roms', column: 'dos_sockdrive', why: '多语言 DOS / Windows 游戏逐语言绑定流式盘；缺列会让后台保存 500' },
  { table: 'game_roms', column: 'bundle_assets', why: 'Flash 多文件包的依赖资源清单；缺列会让 API 只提供入口 SWF' },
  { table: 'game_roms', column: 'bundle_entry', why: 'Flash 主 SWF 在包目录中的相对位置；缺列会让子目录入口的相对资源地址失效' },
  { table: 'game_roms', column: 'backup_key', why: '同语言 ROM 备用地址；缺列会让后台保存备用源 500' },
  { table: 'games', column: 'dos_backend', why: 'DOS / Windows 客体运行核心选择' },
  { table: 'games', column: 'dos_pc98', why: 'DOS 分类中的 PC-98 软盘模式开关' },
  { table: 'games', column: 'dos_system', why: '可复用的 Windows 客体系统镜像' },
  { table: 'games', column: 'dos_sockdrive', why: '大型 DOS / Windows 游戏的静态流式磁盘目录' },
  { table: 'sockdrive_conversion_jobs', column: 'lang', why: 'Sockdrive 转换任务精确绑定 ROM 语言槽' },
  { table: 'sockdrive_conversion_jobs', column: 'resolved_executable', why: '恢复 ZIP 内唯一定位的启动程序路径，避免发布后绑定错误 EXE' },
  { table: 'sockdrive_conversion_jobs', column: 'expected_object_key', why: '转换期间 ROM 换包时阻止误绑定旧流式盘' },
  { table: 'sockdrive_conversion_jobs', column: 'target_object_key', why: '完整回退包与流式盘原子绑定到同一语言槽' },
  { table: 'ai_game_import_jobs', column: 'staging_deleted_at', why: '标记 AI 入库私有暂存文件已清理，避免任务重试时误删或长期占用空间' },
  { table: 'ai_game_import_tokens', column: 'created_by_label', why: '记录后台口令签发凭据时的身份类型；created_by 为空时仍能审计来源' },
  { table: 'ai_game_import_jobs', column: 'reviewer_label', why: '后台口令审核没有用户主键时仍保留审核身份类型' },
  { table: 'ai_game_import_reviews', column: 'reviewer_label', why: '审核流水在后台口令路径下也保留身份说明' },
  { table: 'games', column: 'dos_extras', why: 'DOS 附加文件（资料片 / 补丁）清单；缺了后台保存的附加文件会静默丢失' },
  { table: 'games', column: 'dos_extras_label', why: '可选资料片在开始界面上的名字；缺了开关上只剩「加载扩展包」，玩家不知道那几百 MB 是什么' },
  { table: 'games', column: 'dos_extras_label_en', why: '资料片名字的英文版；缺了非中文界面的玩家会在一句英文里看到一个中文名' },
  { table: 'games', column: 'dos_windows_version', why: 'Windows 3.x / 9x 自启动方式' },
  { table: 'games', column: 'dos_launch_delay', why: '客体 Windows 自启动时机' },
  { table: 'games', column: 'dosbox_config_override', why: '逐游戏 DOSBox-X 启动配置覆盖' },
  { table: 'games', column: 'dos_save_hint', why: '逐游戏的 DOS 存档按键说明' },
  { table: 'games', column: 'arcade_romdata', why: '街机改版包的 FBNeo RomData' },
  { table: 'games', column: 'arcade_buttons', why: '逐游戏街机虚拟动作键数量' },
  { table: 'games', column: 'arcade_bios', why: '街机游戏需要的 BIOS 系统包（neogeo / pgm）；缺列会让后台保存游戏 500' },
  { table: 'games', column: 'arcade_dip', why: '街机 DIP 开关（麻将类游戏的摇杆 / 麻将那一档）；缺列会让后台保存游戏 500' },
  { table: 'games', column: 'flash_controls', why: '逐游戏 Flash 屏幕手柄与实体手柄键位' },
  { table: 'games', column: 'requires_network', why: 'Flash 外部网络依赖状态；NULL 表示尚未核实' },
  { table: 'games', column: 'adult', why: '成人游戏 18 岁验证' },
  { table: 'games', column: 'created_at', why: '真实入库时间' },
  { table: 'games', column: 'rating_sum', why: '好评人数聚合；缺了评分排序和详情页好评率无法读取' },
  { table: 'games', column: 'rating_weight', why: '投票总人数聚合；缺了按好评率排序和卡片摘要无法读取' },
  { table: 'games', column: 'rating_count', why: '投票人数，卡片上「N 评分」用' },
  { table: 'game_comments', column: 'post_id', why: '博客文章评论；缺了文章页发表评论会 500（评论表的宿主二选一，见 schema-v2.sql）' },
  { table: 'game_comments', column: 'pending_review', why: '游客评论审核状态；缺列时评论读取和发表会 500' },
  { table: 'game_comments', column: 'client_request_id', why: '弱网重复提交保护；缺列时评论发表会 500' },
  { table: 'game_comments', column: 'game_score', why: '评论发表时的游戏分数快照' },
  { table: 'game_comments', column: 'score_rom_sha256', why: '分数所属 ROM 版本，避免不同版本混榜' },
  { table: 'game_comments', column: 'game_tag', why: '玩家评论标签；缺列时评论发表与好评卡片的标签汇总会 500' },
  { table: 'game_ratings', column: 'review_comment_id', why: '评分必须绑定游戏评论；游客评论通过审核前不能进入公开评分' },
  { table: 'users', column: 'token_version', why: '退出所有设备 / 改完密码作废旧令牌' },
  { table: 'users', column: 'email_verified_at', why: '邮箱验证时刻；缺列时登录注册照常（只打一行警告），但 2026-11-17 前抢注老号的密码清不掉' },
  { table: 'users', column: 'title_slug', why: '个人中心选中的称号；缺列时评论显示名次最高的称号，选择保存会 500' },
  { table: 'users', column: 'birth_date', why: '成人内容年龄验证：出生日期记在账号上，缺了 PUT /api/me/birth-date 会 500，成人游戏谁也进不去' },
  /*
    2026-11-15 由 scripts/check-schema-drift.mjs 对账补登：下面这些列 migrate.mjs 一直在补，
    但启动自检从没查过 —— 生产库漏跑迁移时它们缺了也不会有任何提醒。以后新增迁移，
    check-schema-drift 会在构建时要求同步登记到这里。
  */
  { table: 'games', column: 'runtime', why: '按游戏覆盖运行时；缺列时后台保存 500' },
  { table: 'games', column: 'description_en', why: '英文简介基准；缺列时详情页与后台读写 500' },
  { table: 'games', column: 'description_i18n', why: '按需翻译的简介缓存；缺列时「翻译」按钮 500' },
  { table: 'games', column: 'title_i18n', why: '繁体中文游戏名的自动转换缓存；缺列时标题读取 500' },
  { table: 'games', column: 'title_localized', why: '人工校对的逐语言游戏标题；缺列时后台保存和游戏列表查询 500' },
  { table: 'posts', column: 'title_i18n', why: '文章逐语言标题；缺列时文章保存 500' },
  { table: 'posts', column: 'excerpt_i18n', why: '文章摘要翻译缓存；缺列时文章「翻译」500' },
  { table: 'posts', column: 'content_i18n', why: '文章正文翻译缓存；缺列时文章「翻译」500' },
  { table: 'games', column: 'arcade_mame_disks', why: 'mame-current 的 CHD 媒体盘绑定；缺列时后台保存 500' },
  { table: 'games', column: 'netplay_mode', why: '联机人数 auto / on / off 意图；缺列时写游戏 500' },
  { table: 'games', column: 'players_inferred', why: '自动推断的联机人数；缺列时写游戏 500' },
  { table: 'saves', column: 'revision', why: '云存档条件写入代次；缺列时 /api/saves 写入 500' },
  { table: 'saves', column: 'parent_revision', why: '云存档幂等重放需核对父版本；缺列时 /api/saves 写入 500' },
  { table: 'oauth_apps', column: 'review_state', why: '开放平台应用审核状态；缺列时 /open 控制台 500' },
  { table: 'oauth_apps', column: 'requested_scopes', why: '应用申请的权限范围；缺列时提交审核 500' },
  { table: 'oauth_apps', column: 'review_note', why: '审核备注；缺列时后台审核页 500' },
  { table: 'oauth_apps', column: 'review_reason', why: '审核驳回理由；缺列时后台审核页 500' },
  { table: 'oauth_apps', column: 'submitted_at', why: '提交审核时间；缺列时提交审核 500' },
  { table: 'oauth_apps', column: 'reviewed_by', why: '审核人；缺列时后台审核 500' },
  { table: 'oauth_apps', column: 'reviewed_at', why: '审核时间；缺列时后台审核 500' },
  { table: 'oauth_apps', column: 'suspended_from', why: '暂停前的状态（恢复时用）；缺列时暂停 / 恢复 500' },
  { table: 'psp_conversion_jobs', column: 'target_etag_before', why: '转换期间目标对象被替换时中止发布；缺列时建任务 500' },
  { table: 'psp_conversion_jobs', column: 'output_etag', why: '重启后凭输出 ETag 收尾；缺列时转换队列 500' },
  { table: 'psp_conversion_jobs', column: 'game_id', why: '按数字主键绑定游戏，防 slug 改名绑错；缺列时建任务 500' },
  { table: 'psp_conversion_jobs', column: 'disc_platform', why: '区分 PSP / PS1 转换；缺列时 PS1 ISO 上传无法建任务' },
]

/**
 * v2 才有的表。少一张不会让服务起不来，但会让**某一条接口**莫名其妙 500，
 * 而且只有真去点到那个功能才发现 —— 比如 game_plays 没建，站点一切正常，
 * 只有玩家真把游戏跑起来那一刻的 POST /api/games/:slug/play 会 500，
 * 表现是「游玩数永远是 0」，没人会想到是数据库缺表。所以宁可启动时全查一遍。
 *
 * 加新表的迁移时同步往这里补一条。
 */
export const EXPECTED_TABLES = [
  { table: 'ai_game_import_tokens', why: 'AI ROM 入库的可撤销服务凭据；缺表时无法安全签发 AI 上传权限' },
  { table: 'ai_game_import_jobs', why: 'AI ROM 入库任务状态与审核队列；缺表时任务无法恢复或安全发布' },
  { table: 'ai_game_import_assets', why: 'AI ROM / 封面暂存文件清单；缺表时无法核对摘要、续传或绑定对象' },
  { table: 'ai_game_import_reviews', why: 'AI 游戏发布审核流水；缺表时无法留存谁批准或驳回了内容' },
  { table: 'game_rom_submissions', why: '用户 ROM 投稿队列；缺表时个人中心投稿与后台审核不可用' },
  { table: 'nes_score_entries', why: '分数排行榜（NES / SNES / GBA / 街机）的个人最高分；缺表时分数提交会 500' },
  { table: 'game_score_profiles', why: '后台保存的分数布局；缺表时只剩内置布局，后台「分数识别」保存会 500' },
  { table: 'game_rom_submission_files', why: '用户 ROM 投稿文件清单；缺表时暂存对象无法完成上传或审核' },
  { table: 'game_rom_submission_reviews', why: '用户 ROM 审核留痕；缺表时管理员审核动作无法保存' },
  { table: 'platform_bios', why: '平台级 BIOS' },
  { table: 'game_players', why: '详情页「贡献者」的玩家头像名单；缺表时只显示总人数，不出头像' },
  { table: 'game_maintainers', why: '详情页「贡献者」的多语言维护人；缺表时维护人一格隐藏' },
  { table: 'game_plays', why: '游玩去重名单；缺了 POST /api/games/:slug/play 会 500，游玩数永远是 0' },
  { table: 'game_startup_events', why: '第一方启动漏斗；缺了详情页到首帧/首次操作的性能统计会全部 500' },
  { table: 'rom_upload_metrics', why: '匿名 ROM 上传性能基线；缺表时后台不能按网络、设备和文件大小调优' },
  { table: 'game_startup_diagnostics', why: '启动诊断包；缺了失败现场不入库，后台「错误诊断」页 503' },
  { table: 'ai_hotfixes', why: 'AI 临时修补记录；缺了 MiniMax 分诊不运行、/api/hotfixes 返回空、后台「AI 修补」页 503' },
  { table: 'game_roms', why: '按语言分槽的 ROM' },
  { table: 'game_asset_cleanup', why: '游戏删除后的 R2 清理任务与失败重试' },
  { table: 'psp_conversion_jobs', why: 'PSP / PS1 ISO → CHD 后台压缩队列；缺了上传 ISO 后无法创建转换任务' },
  { table: 'sockdrive_conversion_jobs', why: '大型 DOS / Windows ZIP → Sockdrive 后台队列；缺了后台上传后无法自动转换' },
  { table: 'open_rom_samples', why: '开放平台未审核应用的逐机型 ROM 测试样本；缺了沙箱领票和样本目录会 500' },
  { table: 'game_genres', why: '游戏分类' },
  { table: 'game_tags', why: '游戏标签' },
  { table: 'game_search_tokens', why: '搜索倒排索引' },
  { table: 'post_tags', why: '文章标签' },
  { table: 'volunteer_games', why: '志愿者独立游戏库；缺了志愿者的游戏列表和保存会 500' },
  { table: 'volunteer_posts', why: '志愿者独立文章库；缺了志愿者的文章列表和保存会 500' },
  { table: 'developers', why: '开发商的人工资料（logo / 简介）；缺了开发商列表仍然能看，只是后台那一页读写全 500' },
  { table: 'friend_links', why: '首页特别鸣谢；缺了首页会隐藏这一栏，后台友情链接管理读写会 500' },
  { table: 'saves', why: '云存档；schema-v2 早期漏了这张表，缺了的话 /api/saves 全 500，玩家点「云端存档」就报错' },
  { table: 'flash_save_slots', why: 'Flash 游戏内部的在线槽；缺了的话替代 AGI 接口会全部 500' },
  { table: 'flash_save_kv', why: 'AGI2 游戏（Kingdom Rush Frontiers）的 key→value 在线档；缺了的话那一款读写全 500' },
  { table: 'flash_save_seqs', why: '在线存档的写入代次；缺了的话条件更新与幂等重放全查不到（写入会 500）' },
  {
    table: 'game_comments',
    why: '游戏评论；缺了详情页评论区读不出来、发表全 500，而页面其它部分一切正常',
  },
  { table: 'game_guides', why: '游戏攻略投稿与发布状态；缺表时攻略读取、投稿和后台审核会 500' },
  { table: 'game_guide_reviews', why: '攻略审核留痕；缺表时管理员无法保存发布、驳回或隐藏记录' },
  { table: 'login_codes', why: '邮箱验证码；缺了会自动退回进程内存（重启丢码、多实例对不上），登录能用但不可靠' },
  { table: 'collections', why: '用户自建合集；缺了首页那一栏是空的，/collections 与「我的合集」全 500' },
  { table: 'collection_items', why: '合集里的游戏；缺了合集能建但加不进游戏、封面也取不出来' },
  { table: 'collection_items', column: 'position', why: '合集内手动排序；缺了合集详情整页 500（ORDER BY 找不到列）' },
  {
    table: 'collection_views',
    why: '合集浏览量；**缺了不影响任何页面**（读写两侧都容错，数字显示 0），但那个数字会一直是 0 —— 跑一次 migrate 就好',
  },
  {
    table: 'game_ratings',
    why: '游戏评分明细；缺了详情页的评分卡整块读不出来、打分全 500，而页面其它部分一切正常',
  },
  { table: 'game_ratings', column: 'vote', why: '二档好/差投票；缺列时详情页评价会 500' },
  /*
    开放平台那几张。⚠️ 它们的缺席**特别难联想到库**：

    开放平台是靠 .env 里的 OPEN_JWT_PRIVATE_KEY 开关的，而那个开关和建表是两件事。
    只配了密钥、没跑 migrate 的状态下：/v1/health 正常、/v1/games 正常、
    /.well-known/jwks.json 也正常 —— 看起来「开起来了」——
    但 /open 控制台里一点「创建应用」就 500，取令牌永远 invalid_client。
    查的人会去翻密钥、翻 scope、翻 bcrypt，因为「其它都好的」。
  */
  { table: 'oauth_apps', why: '开放平台的应用表；缺了 /open 控制台创建应用 500、取令牌永远 invalid_client' },
  { table: 'oauth_app_secrets', why: '应用密钥（只存 bcrypt 哈希）；缺了任何 AppID + key 都认不出来' },
  { table: 'oauth_authorizations', why: '用户长期授权与撤销记录；缺表会使已登录账号反复看到同意页' },
  { table: 'oauth_codes', why: 'OAuth 授权码（只存哈希）；缺了浏览器授权能到同意页，但换令牌时会 500' },
  { table: 'oauth_app_reviews', why: '应用审核流水；缺了后台的开放平台审核页整块 500' },
  { table: 'oauth_app_testers', why: '沙箱应用的测试账号白名单；缺了沙箱应用授权时 500' },
  { table: 'oauth_save_daily_usage', why: '开放平台云存档按应用每日计数；缺表时云存档写入 500' },
  /* oauth_tokens 仍为将来的 refresh-token 支持预建；当前 access token 是短时自包含 JWT。 */
  { table: 'apps', why: '应用中心：官方 SDK / APP 下载 / 社区上架；缺了 /apps 列表空、后台管理读写全 500' },
  { table: 'site_settings', why: '站点级热改配置（首页公告、翻译额度计数）；缺了首页照常、后台保存公告 500，火山翻译停用' },
  { table: 'friend_link_hits', why: '友情链接点击去重；缺了点击统计写入失败（首页照常）' },
]

/*
  最近一次自检的结论，给后台「站点健康」直接展示（见 admin-health.js）。
  以前这些只打在启动日志里：缺表缺列时后台保存 500，管理员看到的是「保存失败」，
  要登服务器翻 journalctl 才知道是没跑 migrate。null = 本进程还没跑完自检。
*/
let lastReport = null

/** 后台健康面板读取最近一次自检结果；不重新查库，自检只在启动时跑一次 */
export function schemaReport() {
  return lastReport
}

export async function checkSchema() {
  const ok = await runSchemaCheck()
  return ok
}

async function runSchemaCheck() {
  const report = { at: new Date().toISOString(), ok: false, missingTables: [], missingColumns: [], invalidDos: [], nonStreamingWindows: 0, error: null }
  lastReport = report
  try {
    const { query } = await import('./db.js')
    const cols = await query(
      `SELECT table_name AS t, column_name AS c
         FROM information_schema.COLUMNS
        WHERE table_schema = DATABASE()`,
    )
    const have = new Set(cols.map((r) => `${String(r.t).toLowerCase()}.${String(r.c).toLowerCase()}`))
    const tables = new Set(cols.map((r) => String(r.t).toLowerCase()))

    const missingCols = EXPECTED_COLUMNS.filter(
      // 表本身就不存在时不重复报（下面按表报一次就够了）
      (e) => tables.has(e.table) && !have.has(`${e.table}.${e.column}`),
    )
    const missingTables = EXPECTED_TABLES.filter((e) => !tables.has(e.table))

    report.missingTables = missingTables.map((e) => ({ table: e.table, why: e.why }))
    report.missingColumns = missingCols.map((e) => ({ table: e.table, column: e.column, why: e.why }))
    if (missingCols.length || missingTables.length) {
      console.warn('')
      console.warn('⚠️  数据库结构落后于代码，以下东西还没有：')
      for (const e of missingTables) console.warn(`     · 表 ${e.table}（${e.why}）`)
      for (const e of missingCols) console.warn(`     · 列 ${e.table}.${e.column}（${e.why}）`)
      console.warn('')
      console.warn('   现在的表现会是：前台读一切正常，但**写操作会 500** ——')
      console.warn('   缺列多半是后台保存报 Unknown column，看起来像「新功能没做」；')
      console.warn('   缺表则是某条接口单独 500（如 game_plays 之于游玩计数），更难联想到库。')
      console.warn('')
      console.warn('   补上：  cd server && npm run migrate')
      console.warn('')
      return false
    }

    /*
      结构齐全仍可能有「写得进去、永远启动不了」的数据。共享 Windows 模式最典型：
      少一个 EXE 路径不会触发数据库错误，玩家却要先下载系统镜像和游戏包，最后才收到报错。
      启动时只扫 DOSBox-X 的少量候选；另把所有填过 Sockdrive 的记录纳入，避免一条错误平台记录
      因为不满足“正确候选”条件反而逃过检查。新写入仍由路由同步阻止。
    */
    const rows = await query(
      `SELECT g.slug, g.platform, g.dos_backend, g.dos_pc98, g.dos_system, g.dos_sockdrive, g.dos_extras, g.dos_executable,
              gr.lang, gr.object_key, gr.dos_executable AS lang_dos_executable,
              gr.dos_sockdrive AS lang_dos_sockdrive
         FROM games g
         LEFT JOIN game_roms gr ON gr.game_id = g.id
        WHERE (
                g.platform = 'dos'
            AND g.dos_backend = 'dosboxX'
            AND g.dos_system IS NOT NULL
            AND g.dos_system <> ''
          )
           OR (g.platform = 'dos' AND COALESCE(g.dos_pc98, 0) = 1)
           OR (g.dos_sockdrive IS NOT NULL AND g.dos_sockdrive <> '')
           OR (gr.dos_sockdrive IS NOT NULL AND gr.dos_sockdrive <> '')`,
    )
    const games = new Map()
    for (const row of rows) {
      let game = games.get(row.slug)
      if (!game) {
        game = {
          slug: row.slug,
          platform: row.platform,
          dosBackend: row.dos_backend,
          dosPc98: Boolean(Number(row.dos_pc98)),
          dosSystem: row.dos_system,
          dosSockdrive: row.dos_sockdrive,
          dosExtras: row.dos_extras ? String(row.dos_extras).split('\n') : undefined,
          dosExecutable: row.dos_executable,
          roms: {},
          dosExecutables: {},
          dosSockdrives: {},
        }
        games.set(row.slug, game)
      }
      if (!row.object_key) continue
      if (row.lang === '*') game.rom = row.object_key
      else game.roms[row.lang] = row.object_key
      if (row.lang !== '*' && row.lang_dos_executable) {
        game.dosExecutables[row.lang] = row.lang_dos_executable
      }
      if (row.lang !== '*' && row.lang_dos_sockdrive) {
        game.dosSockdrives[row.lang] = row.lang_dos_sockdrive
      }
    }
    const invalid = [...games.values()]
      .map((game) => ({ slug: game.slug, error: dosGameConfigError(game) }))
      .filter((item) => item.error)
    report.invalidDos = invalid.slice(0, 20)
    if (invalid.length) {
      console.warn('')
      console.warn('⚠️  DOSBox-X / Windows 客体 / PC-98 配置有致命缺项：')
      for (const item of invalid) console.warn(`     · ${item.slug}：${item.error}`)
      console.warn('   请在后台补齐；这类游戏当前会在下载完成后直接启动失败。')
      console.warn('')
      return false
    }
    const nonStreamingWindows = [...games.values()]
      .filter((game) => (
        game.platform === 'dos' &&
        game.dosBackend === 'dosboxX' &&
        !game.dosPc98 &&
        String(game.dosSystem || '').trim()
      ))
      .map((game) => ({
        slug: game.slug,
        missing: [
          ...(game.rom && !String(game.dosSockdrive || '').trim() ? ['*'] : []),
          ...Object.keys(game.roms).filter((lang) => {
            if (String(game.dosSockdrives?.[lang] || '').trim()) return false
            // 完全没有逐语言配置的是历史数据，全局盘仍覆盖各语言；迁移一旦开始则不再跨语言兜底。
            return Object.values(game.dosSockdrives ?? {}).some((value) => String(value || '').trim()) ||
              !String(game.dosSockdrive || '').trim()
          }),
        ],
      }))
      .filter((item) => item.missing.length)
    report.nonStreamingWindows = nonStreamingWindows.length
    if (nonStreamingWindows.length) {
      console.warn('')
      console.warn('⚠️  Windows 客体仍在使用整包兼容模式（严重性能 / 存档风险）：')
      for (const item of nonStreamingWindows) console.warn(`     · ${item.slug}（缺少：${item.missing.join('、')}）`)
      console.warn('   玩家冷启动会完整下载并重打游戏 ZIP，且客体内的战役、档案和设置不能持久化。')
      console.warn('   请在后台把原始 ZIP 转成版本化 Sockdrive；完整 ZIP 继续保留作回退。')
      console.warn('')
    }
    report.ok = true
    return true
  } catch (e) {
    report.error = e instanceof Error ? e.message : String(e)
    // 连不上库之类：这里不是主流程，别把启动搞挂
    console.warn('⚠️  表结构自检没跑成：', e instanceof Error ? e.message : String(e))
    return false
  }
}
