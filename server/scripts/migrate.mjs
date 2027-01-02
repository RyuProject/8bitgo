/**
 * 建库建表 + 给已有库打补丁。
 * 用法：cd server && npm run migrate
 * 需要 .env 里的 DB_* 有建库权限（root 或有 CREATE 权限的账号）。
 *
 * 分三步：
 *   1. 建库并选中 —— 库名一律以 .env 的 DB_NAME 为准
 *   2. 执行 schema.sql —— 都是 CREATE TABLE IF NOT EXISTS，只对全新的库有效
 *   3. 打补丁 —— CREATE TABLE IF NOT EXISTS 不会给**已经建好**的表补上新增的列和索引，
 *      所以后来加的东西都要在这里逐条判断后执行。每条都是幂等的，重复跑没有副作用。
 *
 * ⚠️ schema.sql 里的 CREATE DATABASE / USE 写死了 `8bitgo`。以前是整个文件原样执行的，
 * 于是 DB_NAME 配成别的名字时，表建在 `8bitgo`，而后端和补丁检查连的是 DB_NAME 那个库 ——
 * 两边对不上，补丁会把「表根本不在这个库里」误判成「已是最新」，非常难查。
 * 现在把那两行剥掉，由本脚本按 DB_NAME 建库并 USE。
 */
import 'dotenv/config'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import mysql from 'mysql2/promise'
import { ensureDatabase } from '../src/db-ensure.js'
import { recomputeAllNetplay } from '../src/netplay-auto.js'

const DB_NAME = process.env.DB_NAME || '8bitgo'

/** 剥掉写死库名的 CREATE DATABASE / USE，库名统一由 DB_NAME 决定 */
async function loadSchema(file) {
  const raw = await readFile(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8')
  return raw
    .replace(/^\s*CREATE\s+DATABASE[\s\S]*?;\s*$/gim, '')
    .replace(/^\s*USE\s+[`'"]?[\w-]+[`'"]?\s*;\s*$/gim, '')
}

const conn = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  multipleStatements: true,
})

const one = async (q, p) => (await conn.query(q, p))[0][0]
const runRows = async (q, p) => (await conn.query(q, p))[0]

/** 用 DATABASE() 而不是变量，保证检查的就是当前真正选中的库 */
async function hasTable(table) {
  const r = await one(
    'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE table_schema = DATABASE() AND table_name = ?',
    [table],
  )
  return Number(r?.n ?? 0) > 0
}
/** email_verified_at 回填的截止日（含）。格式不对就拒绝，别让一个错字把整表洗成已验证 */
function emailVerifiedBackfillSince() {
  const v = String(process.env.EMAIL_VERIFIED_BACKFILL_SINCE || '2026-11-19').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || v < '2026-11-17') {
    throw new Error(`EMAIL_VERIFIED_BACKFILL_SINCE 必须是 2026-11-17 或之后的 YYYY-MM-DD，现在是「${v}」`)
  }
  return v
}

async function hasColumn(table, column) {
  const r = await one(
    'SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column],
  )
  return Number(r?.n ?? 0) > 0
}
/**
 * 列的完整定义（ENUM 要看的就是它：'enum(\'user\',\'admin\')'）。
 * 列不存在时返回空串，调用方按「不需要改」处理。
 */
async function columnType(table, column) {
  const r = await one(
    'SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column],
  )
  return String(r?.t ?? '')
}
async function hasIndex(table, index) {
  const r = await one(
    'SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?',
    [table, index],
  )
  return Number(r?.n ?? 0) > 0
}

/**
 * 补丁清单。每条给出 table，跑之前统一确认表在不在（table 为 null 表示这条自己建表）——
 * 「表不存在」和「已经是最新」是两回事，不能都报成 OK。
 * 新增补丁往后面追加，不要修改已有的。
 */
const patches = [
  {
    name: 'games.created_at（真实入库时间，用于自动生成上线日期）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'created_at')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP AFTER `roms`'),
  },
  {
    name: 'games.home_rank（首页精选位的排序号）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'home_rank')),
    run: async () => {
      await conn.query('ALTER TABLE `games` ADD COLUMN `home_rank` SMALLINT UNSIGNED NULL AFTER `hidden`')
      // 索引单独一条语句：老库可能已经手动加过列但没加索引
      if (!(await hasIndex('games', 'idx_home_rank'))) {
        await conn.query('ALTER TABLE `games` ADD INDEX `idx_home_rank` (`hidden`, `home_rank`)')
      }
    },
  },
  {
    name: 'games.core（按游戏覆盖模拟器核心）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'core')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `core` VARCHAR(32) NULL AFTER `hidden`'),
  },
  {
    name: 'games.runtime（逐游戏覆盖运行时：NES 可在 jsnes 与 emulatorjs 间切换）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'runtime')),
    /**
     * 不是 ENUM：以后会接入更多运行时（如 SNES 的某款），而 ENUM 加值只能整列 MODIFY，
     * 不如存自由字符串、合法性交给运行时注册表校验。空 = 平台默认引擎（见 src/emulator/registry.ts）。
     */
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `runtime` VARCHAR(32) NULL AFTER `core`'),
  },
  {
    name: 'games.description_en（英文简介）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'description_en')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `description_en` TEXT NULL AFTER `description`'),
  },
  {
    name: 'games.description_i18n（其它六种语言按需翻译的译文缓存）',
    // 形状：{ "zh-Hant": "...", "es": "...", "fr": "...", "it": "...", "de": "...", "ja": "..." }
    // 翻译接口写的时候用 JSON_SET 增量写，已经有的语种不会被覆盖掉。
    // 后台改 description / description_en 时清空（见 mappers.js 的 partial row 逻辑），
    // 否则旧译文会和改过的新基准对不上。
    table: 'games',
    needed: async () => !(await hasColumn('games', 'description_i18n')),
    /**
     * 用 GENERATED 列做只读视图行不通：MySQL 的 GENERATED 只能基于本行其它列计算，
     * 不能存「外部 API 调用结果」这种东西。直接 JSON 列 + 显式 UPDATE 即可。
     * MySQL 5.7.8 起 JSON 是原生类型，server 最低支持版本是 5.7，所以不用走 TEXT 模拟。
     */
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `description_i18n` JSON NULL AFTER `description_en`'),
  },
  {
    name: 'games.description_localized（人工校对的逐语言简介）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'description_localized')),
    // 单独存放，避免改中英文基准时清空人工 SEO 文案；SQLite 用 TEXT 保存同一 JSON 形状。
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `description_localized` JSON NULL AFTER `description_i18n`'),
  },
  {
    name: 'games.title_i18n（游戏中文译名的繁体版）',
    /**
     * 形状：`{ "zh-Hant": "合金彈頭 3" }` —— **只有繁体这一个键**，而且只有 title_zh
     * 填了的游戏才有。
     *
     * 这张表只放 OpenCC 自动生成的繁体名；管理员校对的其它语言名另存在下方
     * `title_localized`。非中文界面没有人工译名时仍显示原名，避免把中文机翻硬塞进英文标题。
     *
     * 为什么不直接加一个 `title_zh_hant VARCHAR(200)`：形状跟其它语言映射保持一致，
     * 读写复用同一套 readI18nMap / JSON_SET 代码，也和人工标题列明确分开。
     */
    table: 'games',
    needed: async () => !(await hasColumn('games', 'title_i18n')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `title_i18n` JSON NULL AFTER `title_zh`'),
  },
  {
    name: 'games.title_localized（人工校对的逐语言游戏标题）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'title_localized')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `title_localized` JSON NULL AFTER `title_i18n`'),
  },
  {
    name: 'posts.title_i18n（文章标题的各语言译文）',
    /**
     * 形状同 games.title_i18n，但**键是全部七种非简体语言**（含 en）。
     *
     * posts 和 games 在这里根本不同：games 有 `title`（原名，通常是英文）可以给非中文界面用，
     * 而文章标题只有中文一份 —— 2026-09-07 之前 BlogPage 直接渲染 `post.title`，
     * 于是八种语言的博客列表标题一模一样，Search Console 把 /fr/blog 判成重复页。
     */
    table: 'posts',
    needed: async () => !(await hasColumn('posts', 'title_i18n')),
    run: () => conn.query('ALTER TABLE `posts` ADD COLUMN `title_i18n` JSON NULL AFTER `title`'),
  },
  {
    name: 'posts.excerpt_i18n（文章摘要的按需翻译缓存）',
    // 形状同 games.description_i18n —— 站点八种语言里有两种已经有基准字段
    // （games 是 description / description_en；posts 是 excerpt 一份、母语基准），
    // 所以 i18n 里只存**其余六种**。zh-Hans / en 都不进 JSON：zh-Hans 看 excerpt，en 也退回 excerpt
    // （post 没有 description_en —— 摘要被没填英文版时本来就该显示母语，不强制翻译）。
    table: 'posts',
    needed: async () => !(await hasColumn('posts', 'excerpt_i18n')),
    run: () => conn.query('ALTER TABLE `posts` ADD COLUMN `excerpt_i18n` JSON NULL AFTER `excerpt`'),
  },
  {
    name: 'posts.content_i18n（文章正文 Markdown 的按需翻译缓存）',
    // 形状同上，但内容是分块翻译的（按段落\n\n切，每块单独调火山再拼回去），
    // 所以存的是「整段拼好的 Markdown」。改 content 时清空（posts-repo.js 里的 patchPost），
    // 否则用旧译文 + 新原文混着就乱套了。
    table: 'posts',
    needed: async () => !(await hasColumn('posts', 'content_i18n')),
    run: () => conn.query('ALTER TABLE `posts` ADD COLUMN `content_i18n` JSON NULL AFTER `content`'),
  },
  {
    name: 'games.dos_executable（DOS 启动程序，zip 内相对路径）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'dos_executable')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `dos_executable` VARCHAR(255) NULL AFTER `core`'),
  },
  {
    name: 'games.dos_backend（DOSBox / DOSBox-X 运行核心）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'dos_backend')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `dos_backend` VARCHAR(16) NULL AFTER `dos_executable`'),
  },
  {
    name: 'games.dos_system（可复用的 Windows 客体系统镜像）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'dos_system')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `dos_system` VARCHAR(500) NULL AFTER `dos_backend`'),
  },
  {
    name: 'games.dos_sockdrive（大型 Windows 游戏的流式磁盘目录）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'dos_sockdrive')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `dos_sockdrive` VARCHAR(500) NULL AFTER `dos_system`'),
  },
  {
    name: 'games.dos_windows_version（Windows 3.x / 9x 自启动方式）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'dos_windows_version')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `dos_windows_version` VARCHAR(8) NULL AFTER `dos_system`'),
  },
  {
    name: 'games.dos_launch_delay（客体 Windows 自启动等待秒数）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'dos_launch_delay')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `dos_launch_delay` SMALLINT UNSIGNED NULL AFTER `dos_windows_version`'),
  },
  {
    name: 'games.dosbox_config_override（逐游戏 DOSBox-X 启动配置覆盖）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'dosbox_config_override')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `dosbox_config_override` TEXT NULL AFTER `dos_launch_delay`'),
  },
  {
    name: 'games.dos_save_hint（这款 DOS 游戏怎么存档）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'dos_save_hint')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `dos_save_hint` VARCHAR(160) NULL AFTER `dosbox_config_override`'),
  },
  {
    name: 'games.arcade_romdata（街机改版包的 FBNeo RomData）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'arcade_romdata')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `arcade_romdata` TEXT NULL AFTER `dos_save_hint`'),
  },
  {
    name: 'games.arcade_buttons（逐游戏街机虚拟动作键数量）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'arcade_buttons')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `arcade_buttons` TINYINT UNSIGNED NULL AFTER `arcade_romdata`'),
  },
  {
    name: 'games.arcade_bios（这款街机游戏需要哪个 BIOS 系统包）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'arcade_bios')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `arcade_bios` VARCHAR(32) NULL AFTER `arcade_buttons`'),
  },
  {
    name: 'games.arcade_dip（街机 DIP 开关：麻将类游戏要拨的那一档）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'arcade_dip')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `arcade_dip` VARCHAR(200) NULL AFTER `arcade_bios`'),
  },
  {
    name: 'games.arcade_mame_disks（MAME 游戏专属 CHD 媒体盘，不是 BIOS）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'arcade_mame_disks')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `arcade_mame_disks` JSON NULL AFTER `arcade_bios`'),
  },
  {
    name: 'games.flash_controls（逐游戏 Flash 键位）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'flash_controls')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `flash_controls` JSON NULL AFTER `arcade_buttons`'),
  },
  {
    name: 'games.requires_network（Flash 外部网络依赖状态）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'requires_network')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `requires_network` TINYINT(1) NULL DEFAULT NULL AFTER `flash_controls`'),
  },
  {
    name: 'games.adult（成人游戏，前台启动前验证年满 18 岁）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'adult')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `adult` TINYINT(1) NOT NULL DEFAULT 0 AFTER `body_control`'),
  },
  {
    name: 'platform_bios（平台级 BIOS，Neo Geo 这类必须有）',
    table: null,
    needed: async () => !(await hasTable('platform_bios')),
    run: () =>
      conn.query(
        'CREATE TABLE IF NOT EXISTS `platform_bios` (' +
          '`platform` VARCHAR(20) NOT NULL,' +
          '`object_key` VARCHAR(500) NOT NULL,' +
          '`updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,' +
          'PRIMARY KEY (`platform`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      ),
  },
  {
    name: 'site_settings（后台能热改的站点级配置：目前是首页公告条）',
    table: null,
    needed: async () => !(await hasTable('site_settings')),
    run: () =>
      conn.query(
        'CREATE TABLE IF NOT EXISTS `site_settings` (' +
          '`name` VARCHAR(64) NOT NULL,' +
          '`value` TEXT NOT NULL,' +
          '`updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,' +
          'PRIMARY KEY (`name`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      ),
  },
  {
    name: 'developers（开发商的人工资料：logo / 简介 / 官网）',
    table: null,
    needed: async () => !(await hasTable('developers')),
    run: () =>
      conn.query(
        'CREATE TABLE IF NOT EXISTS `developers` (' +
          '`name` VARCHAR(120) NOT NULL,' +
          "`logo` VARCHAR(500) NOT NULL DEFAULT ''," +
          '`description` TEXT NULL,' +
          '`description_en` TEXT NULL,' +
          "`homepage` VARCHAR(300) NOT NULL DEFAULT ''," +
          '`updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,' +
          'PRIMARY KEY (`name`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      ),
  },
  {
    name: 'apps（应用中心：官方 SDK / APP 下载 / 社区上架，靠 kind 区分三个模块）',
    table: null,
    needed: async () => !(await hasTable('apps')),
    run: () =>
      conn.query(
        'CREATE TABLE IF NOT EXISTS `apps` (' +
          '`id` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,' +
          "`kind` ENUM('sdk','app','community') NOT NULL," +
          '`name` VARCHAR(120) NOT NULL,' +
          "`platform` VARCHAR(40) NOT NULL DEFAULT ''," +
          '`version` VARCHAR(40) NULL,' +
          '`description` TEXT NULL,' +
          '`download_url` VARCHAR(500) NULL,' +
          '`icon` VARCHAR(200) NULL,' +
          '`sort_order` SMALLINT UNSIGNED NOT NULL DEFAULT 0,' +
          '`published` TINYINT(1) NOT NULL DEFAULT 1,' +
          '`submitter_name` VARCHAR(80) NULL,' +
          '`submitter_contact` VARCHAR(200) NULL,' +
          '`created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
          '`updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,' +
          'KEY `idx_apps_kind_published` (`kind`, `published`, `sort_order`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      ),
  },
  {
    name: 'game_search_tokens（搜索倒排索引：多词、拼音、繁简）',
    table: null,
    // 只在 v2 库上建：索引维护要读 game_tags，v1 库上建出来也是个永远空着的表。
    // 用 skip 而不是在 needed 里返回 false —— 「跳过」和「已是最新」得说清楚，
    // 否则 v1 用户会以为索引已经建好了，然后困惑于为什么一个字都搜不出来
    skip: async () => (!(await hasTable('game_tags')) ? '这个库还是 v1 结构，搜索索引要 v2 才有意义' : null),
    needed: async () => !(await hasTable('game_search_tokens')),
    run: async () => {
      await conn.query(
        'CREATE TABLE IF NOT EXISTS `game_search_tokens` (' +
          '`token` VARCHAR(32) NOT NULL,' +
          '`game_id` BIGINT UNSIGNED NOT NULL,' +
          '`weight` SMALLINT UNSIGNED NOT NULL DEFAULT 1,' +
          'PRIMARY KEY (`token`, `game_id`),' +
          'KEY `idx_game` (`game_id`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
      // 外键单独加：v1 的库里 games.id 可能是别的类型，加不上也不该让整个迁移失败
      try {
        await conn.query(
          'ALTER TABLE `game_search_tokens` ADD CONSTRAINT `fk_gst_game` ' +
            'FOREIGN KEY (`game_id`) REFERENCES `games`(`id`) ON DELETE CASCADE',
        )
      } catch (e) {
        console.log(`   （外键没加上，不影响使用：${e.message}）`)
      }
      console.log('   建好了，但还是空的 —— 跑 `npm run backfill-search` 把现有游戏灌进去')
    },
  },
  {
    name: 'game_plays（游玩去重名单：一个人对一款游戏只算一次）',
    table: null,
    skip: async () => (!(await hasTable('games')) ? '还没有 games 表' : null),
    needed: async () => !(await hasTable('game_plays')),
    run: async () => {
      await conn.query(
        'CREATE TABLE IF NOT EXISTS `game_plays` (' +
          '`game_id` BIGINT UNSIGNED NOT NULL,' +
          // ascii_bin 不能省：base64url 区分大小写，默认的 utf8mb4_unicode_ci
          // 会把 'aB…' 和 'Ab…' 当成同一个人，不同的人互相顶掉
          "`kind` CHAR(1) CHARACTER SET ascii COLLATE ascii_bin NOT NULL," +
          "`identity` CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL," +
          '`played_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
          'PRIMARY KEY (`game_id`, `kind`, `identity`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
      // 外键单独加：v1 的库里 games.id 可能是别的类型，加不上也不该让整个迁移失败
      try {
        await conn.query(
          'ALTER TABLE `game_plays` ADD CONSTRAINT `fk_gp_game` ' +
            'FOREIGN KEY (`game_id`) REFERENCES `games`(`id`) ON DELETE CASCADE',
        )
      } catch (e) {
        console.log(`   （外键没加上，不影响使用：${e.message}）`)
      }
      console.log('   建好了，但还是空的 —— 现有的 plays 数字原样保留，从现在起按新规则去重累加。')
      console.log('   也就是说老玩家回来还会被算一次，此后就不会再重复计了。')
    },
  },
  {
    name: 'favorites.idx_fav_game（删游戏时按 game_slug 清理）',
    table: 'favorites',
    needed: async () => !(await hasIndex('favorites', 'idx_fav_game')),
    run: () => conn.query('ALTER TABLE `favorites` ADD INDEX `idx_fav_game` (`game_slug`)'),
  },
  {
    name: 'recents.idx_recent_game（同上）',
    table: 'recents',
    needed: async () => !(await hasIndex('recents', 'idx_recent_game')),
    run: () => conn.query('ALTER TABLE `recents` ADD INDEX `idx_recent_game` (`game_slug`)'),
  },
  {
    name: 'users.token_version（退出所有设备 / 改密码后作废旧令牌）',
    table: 'users',
    needed: async () => !(await hasColumn('users', 'token_version')),
    run: () =>
      conn.query('ALTER TABLE `users` ADD COLUMN `token_version` INT UNSIGNED NOT NULL DEFAULT 0 AFTER `status`'),
  },
  {
    /**
     * 加列时老行全是 NULL（= 邮箱是否归本人未知）。紧跟着的下一条只回填「能证明验过」的行，
     * 其余留 NULL —— 不能整表标成已验证，那会把抢注者的密码永久洗白。见 routes/auth.js 的 markEmailVerified。
     */
    name: 'users.email_verified_at（邮箱验证时刻；NULL 的带密码老号在主人首次验码登录时清密码）',
    table: 'users',
    needed: async () => !(await hasColumn('users', 'email_verified_at')),
    run: () =>
      conn.query('ALTER TABLE `users` ADD COLUMN `email_verified_at` DATETIME NULL DEFAULT NULL AFTER `token_version`'),
  },
  {
    /**
     * ⚠️ 不回填的话，e161dfa（2026-11-17）之后正常注册的人会**静默丢密码**：那之后 /register 必须先验注册码，
     * 但这一列是后来才加的，他们的行也是 NULL + 有密码，下次用验证码 / 第三方登录时会被当成抢注号清掉。
     *
     * 只回填两类「库里就能证明」的行：
     *   1. 没有密码（password_hash = ''）：这种行只可能由验证码 / Google / Microsoft / Apple 建出来，
     *      而且只能靠这些方式登录 —— 建号和每次登录都证明过邮箱。不标的话，他们以后在个人中心设的密码
     *      会在下一次验码登录时被当成来历不明的密码清掉。
     *   2. created_at 不早于 EMAIL_VERIFIED_BACKFILL_SINCE（默认 2026-11-19）：那之后所有建号路径都验过邮箱。
     *      默认值故意比 e161dfa 的提交日晚两天：生产首次部署它的确切时刻没有记录（§2.7.2 提到 11-18 有两次部署），
     *      截止日早于真实部署时刻就会把部署前不验邮箱注册的号一起洗白；晚了只是让那一两天注册的人重设一次密码
     *      （登录时会提示）。查到部署日志后可用环境变量改成部署当天的次日。
     *   created_at 写入时是 UTC 日期串（'YYYY-MM-DD'），这里按同样的串比较。
     *   换绑邮箱（/me/email 一直要验新邮箱的码）证明过的行没有留下记录，只能留 NULL。
     *
     * 判据对重跑是安全的：部署后新建的行在建号时就写了这一列，清过密码的行也写了，
     * 满足这两个条件又仍是 NULL 的只会是部署前的老行。所以不靠「只在加列那一步跑」也能幂等。
     */
    name: 'users.email_verified_at 回填（无密码账号 + 注册验码上线之后建的账号）',
    table: 'users',
    needed: async () => {
      if (!(await hasColumn('users', 'email_verified_at'))) return false
      const r = await one(
        "SELECT COUNT(*) AS n FROM users WHERE email_verified_at IS NULL AND (password_hash = '' OR created_at >= ?)",
        [emailVerifiedBackfillSince()],
      )
      return Number(r?.n ?? 0) > 0
    },
    run: () =>
      conn.query(
        "UPDATE users SET email_verified_at = NOW() WHERE email_verified_at IS NULL AND (password_hash = '' OR created_at >= ?)",
        [emailVerifiedBackfillSince()],
      ),
  },
  {
    name: 'users.title_slug（个人中心选中的称号，评论只显示这一个）',
    table: 'users',
    needed: async () => !(await hasColumn('users', 'title_slug')),
    run: () => conn.query('ALTER TABLE `users` ADD COLUMN `title_slug` VARCHAR(120) NULL DEFAULT NULL'),
  },
  {
    name: 'users.birth_date（成人内容年龄验证：出生日期记在账号上，填一次锁定）',
    table: 'users',
    needed: async () => !(await hasColumn('users', 'birth_date')),
    /**
     * 可空、不设默认值：NULL 就是「还没填」，应用层只在 IS NULL 时写入，这就是「填一次锁定」的全部实现。
     * 不另加「已验证成人」布尔列 —— 满不满 18 每次按今天现算（shared/age.js），
     * 到生日当天自动放行，省掉一个要靠定时任务维护的状态。
     */
    run: () => conn.query('ALTER TABLE `users` ADD COLUMN `birth_date` DATE NULL DEFAULT NULL AFTER `status`'),
  },
  {
    name: "users.role 加上 'volunteer'（权限分级：管理员 / 志愿者 / 玩家）",
    table: 'users',
    /**
     * ENUM 加值只能整列 MODIFY，没有 ADD VALUE 那种写法。
     * 判据用 COLUMN_TYPE 里有没有 'volunteer' —— 比记「改过没有」可靠，
     * 也让这条补丁天然幂等。
     *
     * 新值排在 user 和 admin **中间**：ENUM 的隐式序号就是权限从小到大的顺序，
     * 以后想按 role 排序或者比大小时不会得到反直觉的结果。
     * 已有数据不受影响 —— MySQL 是按字符串值存的，重排不动现有行。
     */
    needed: async () => {
      const t = await columnType('users', 'role')
      return Boolean(t) && !t.includes("'volunteer'")
    },
    run: () =>
      conn.query(
        "ALTER TABLE `users` MODIFY `role` ENUM('user','volunteer','admin') NOT NULL DEFAULT 'user'",
      ),
  },
  {
    name: 'login_codes（邮箱验证码落库，替掉原来的内存 Map）',
    table: null,
    needed: async () => !(await hasTable('login_codes')),
    run: async () => {
      await conn.query(
        'CREATE TABLE IF NOT EXISTS `login_codes` (' +
          '`email` VARCHAR(200) NOT NULL,' +
          '`purpose` VARCHAR(16) NOT NULL,' +
          '`user_id` VARCHAR(40) NULL,' +
          '`code_hash` CHAR(64) NOT NULL,' +
          '`tries` TINYINT UNSIGNED NOT NULL DEFAULT 0,' +
          // epoch 毫秒。应用层判过期、数据库判清理，统一用应用时钟，省掉时区/时钟差的坑
          '`expires_at` BIGINT UNSIGNED NOT NULL,' +
          '`sent_at` BIGINT UNSIGNED NOT NULL,' +
          'PRIMARY KEY (`email`, `purpose`),' +
          'KEY `idx_codes_expires` (`expires_at`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
      console.log('   建好之前验证码走的是进程内存：重启会丢、多实例会对不上。现在两个问题都没了。')
    },
  },
  {
    name: 'saves（云存档；schema-v2.sql 早期漏了这张表）',
    table: null,
    // ⚠️ 这张表原来只写在 schema.sql（v1）里，v2 那份漏了 —— 按 v2 建的新库压根没有它。
    // 症状极具误导性：站点一切正常，只有玩家点「云端存档」那一刻 /api/saves 全部 500。
    skip: async () => (!(await hasTable('users')) ? '还没有 users 表' : null),
    needed: async () => !(await hasTable('saves')),
    run: async () => {
      await conn.query(
        'CREATE TABLE IF NOT EXISTS `saves` (' +
          '`user_id` VARCHAR(40) NOT NULL,' +
          '`runtime` VARCHAR(24) NOT NULL,' +
          '`game_slug` VARCHAR(160) NOT NULL,' +
          '`slot` TINYINT UNSIGNED NOT NULL DEFAULT 0,' +
          '`size` INT UNSIGNED NOT NULL,' +
          // MEDIUMBLOB 上限 16MB，接口层再卡到 SAVE_MAX_BYTES（默认 10MB）
          '`data` MEDIUMBLOB NOT NULL,' +
          '`revision` VARCHAR(80) NULL,' +
          '`created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
          '`updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,' +
          'PRIMARY KEY (`user_id`, `runtime`, `game_slug`, `slot`),' +
          'KEY `idx_saves_user_time` (`user_id`, `updated_at`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
      // 外键单独加：老库的 users.id 类型可能对不上，加不上也不该让整个迁移失败
      try {
        await conn.query(
          'ALTER TABLE `saves` ADD CONSTRAINT `fk_saves_user` ' +
            'FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE',
        )
      } catch (e) {
        console.log(`   （外键没加上，注销账号时要自己清存档：${e.message}）`)
      }
    },
  },
  {
    name: 'saves.revision（跨设备存档乐观锁）',
    table: 'saves',
    needed: async () => !(await hasColumn('saves', 'revision')),
    // 旧行先保留 NULL，接口把它映射为 legacy；第一次新版写入后自然换成真正 UUID。
    run: () => conn.query('ALTER TABLE `saves` ADD COLUMN `revision` VARCHAR(80) NULL AFTER `data`'),
  },
  {
    name: 'saves.parent_revision（验证幂等重放的父版本）',
    table: 'saves',
    needed: async () => !(await hasColumn('saves', 'parent_revision')),
    run: () => conn.query('ALTER TABLE `saves` ADD COLUMN `parent_revision` VARCHAR(80) NULL AFTER `revision`'),
  },
  {
    name: 'flash_save_slots（Flash 游戏内部的在线存档槽）',
    table: null,
    // profile/data 必须原子覆盖；拆成两行会让游戏读到一半新、一半旧的坏档。
    skip: async () => (!(await hasTable('users')) ? '还没有 users 表' : null),
    needed: async () => !(await hasTable('flash_save_slots')),
    run: async () => {
      await conn.query(
        'CREATE TABLE IF NOT EXISTS `flash_save_slots` (' +
          '`user_id` VARCHAR(40) NOT NULL,' +
          '`game_slug` VARCHAR(160) NOT NULL,' +
          '`slot` TINYINT UNSIGNED NOT NULL,' +
          '`profile_json` JSON NOT NULL,' +
          '`data_json` JSON NOT NULL,' +
          '`size` INT UNSIGNED NOT NULL,' +
          '`revision` INT UNSIGNED NOT NULL DEFAULT 1,' +
          '`created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
          '`updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,' +
          'PRIMARY KEY (`user_id`, `game_slug`, `slot`),' +
          'KEY `idx_flash_save_user_time` (`user_id`, `updated_at`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
      try {
        await conn.query(
          'ALTER TABLE `flash_save_slots` ADD CONSTRAINT `fk_flash_save_user` ' +
            'FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE',
        )
      } catch (e) {
        console.log(`   （外键没加上，注销账号时要自己清 Flash 在线档：${e.message}）`)
      }
    },
  },
  {
    name: 'flash_save_kv（AGI2 游戏的 key→value 在线存档）',
    table: null,
    /*
      和第二代兼容桥（Kingdom Rush Frontiers 那种 AGI2）配套：一次写一个 key→value，
      key 固定 slot1~3。它和 flash_save_slots 分表，是因为两套语义不同 ——
      成对槽是「两个 JSON 必须一起覆盖」，key→value 是「一个对象就是一份档」，
      硬塞进同一张表会让两条读路径都长出方言分支。
    */
    skip: async () => (!(await hasTable('users')) ? '还没有 users 表' : null),
    needed: async () => !(await hasTable('flash_save_kv')),
    run: async () => {
      await conn.query(
        'CREATE TABLE IF NOT EXISTS `flash_save_kv` (' +
          '`user_id` VARCHAR(40) NOT NULL,' +
          '`game_slug` VARCHAR(160) NOT NULL,' +
          '`save_key` VARCHAR(64) NOT NULL,' +
          '`value_json` JSON NOT NULL,' +
          '`size` INT UNSIGNED NOT NULL,' +
          '`revision` INT UNSIGNED NOT NULL DEFAULT 1,' +
          '`created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
          '`updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,' +
          'PRIMARY KEY (`user_id`, `game_slug`, `save_key`),' +
          'KEY `idx_flash_save_kv_user_time` (`user_id`, `updated_at`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
      try {
        await conn.query(
          'ALTER TABLE `flash_save_kv` ADD CONSTRAINT `fk_flash_save_kv_user` ' +
            'FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE',
        )
      } catch (e) {
        console.log(`   （外键没加上，注销账号时要自己清 Flash 在线档：${e.message}）`)
      }
    },
  },
  {
    name: 'flash_save_seqs（在线存档的写入代次）',
    table: null,
    /*
      R01：迟到的旧请求不许覆盖新存档。代次表记「这个槽历史最高的版本号」+「最后一次
      成功应用的操作 ID」，于是：
        · 写和删都推进版本号 —— 删掉再存不会让版本号回到 1，旧的 expectedRevision 依然对不上；
        · 同一个 opId 再送一次是重试，直接回当前版本，不重复写。
      和存档本体分表，是因为**删除**（hard delete）之后本体行就没了，版本号必须留在别处。
    */
    skip: async () => (!(await hasTable('users')) ? '还没有 users 表' : null),
    needed: async () => !(await hasTable('flash_save_seqs')),
    run: async () => {
      await conn.query(
        'CREATE TABLE IF NOT EXISTS `flash_save_seqs` (' +
          '`user_id` VARCHAR(40) NOT NULL,' +
          '`game_slug` VARCHAR(160) NOT NULL,' +
          '`save_key` VARCHAR(64) NOT NULL,' +
          '`revision` INT UNSIGNED NOT NULL DEFAULT 0,' +
          '`last_op_id` VARCHAR(64) NULL,' +
          '`updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,' +
          'PRIMARY KEY (`user_id`, `game_slug`, `save_key`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
      try {
        await conn.query(
          'ALTER TABLE `flash_save_seqs` ADD CONSTRAINT `fk_flash_save_seqs_user` ' +
            'FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE',
        )
      } catch (e) {
        console.log(`   （外键没加上，注销账号时要自己清 Flash 在线档代次：${e.message}）`)
      }
    },
  },
  {
    name: '清理孤儿收藏（指向已删除游戏的记录）',
    table: 'favorites',
    needed: async () => {
      if (!(await hasTable('games'))) return false
      // 这条是 v1 遗留：v1 的 favorites 用 game_slug 关联，v2 改成了 game_id 外键，
      // 由数据库 ON DELETE CASCADE 兜着，压根不会有孤儿。
      // v2 的库里没有 game_slug 这一列，不挡的话整个迁移会在这里崩掉，
      // 后面的补丁全都跑不到。
      if (!(await hasColumn('favorites', 'game_slug'))) return false
      const r = await one('SELECT COUNT(*) AS n FROM favorites f LEFT JOIN games g ON g.slug = f.game_slug WHERE g.slug IS NULL')
      return Number(r?.n ?? 0) > 0
    },
    run: () => conn.query('DELETE f FROM favorites f LEFT JOIN games g ON g.slug = f.game_slug WHERE g.slug IS NULL'),
  },
  {
    name: '清理孤儿最近游玩',
    table: 'recents',
    needed: async () => {
      if (!(await hasTable('games'))) return false
      // 同上：v2 的 recents 用 game_id 外键，没有 game_slug 这一列
      if (!(await hasColumn('recents', 'game_slug'))) return false
      const r = await one('SELECT COUNT(*) AS n FROM recents r LEFT JOIN games g ON g.slug = r.game_slug WHERE g.slug IS NULL')
      return Number(r?.n ?? 0) > 0
    },
    run: () => conn.query('DELETE r FROM recents r LEFT JOIN games g ON g.slug = r.game_slug WHERE g.slug IS NULL'),
  },
  {
    name: '修复超级马力欧兄弟联机人数（联机已开启却配置成 1 人）',
    table: 'games',
    needed: async () => {
      const r = await one(
        'SELECT COUNT(*) AS n FROM games WHERE slug = ? AND multiplayer = 1 AND COALESCE(players, 0) < 2',
        ['super-mario-bros'],
      )
      return Number(r?.n ?? 0) > 0
    },
    // 只修「已经明确开启联机」的这一条脏记录；若运营以后主动关闭联机，迁移不会替他重新打开。
    run: () => conn.query(
      'UPDATE games SET players = 2 WHERE slug = ? AND multiplayer = 1 AND COALESCE(players, 0) < 2',
      ['super-mario-bros'],
    ),
  },
  {
    name: 'game_comments（游戏评论：登录用户直显、游客审核、后台可隐藏、支持引用回复）',
    // table: null —— 这条补丁自己就是建表，不能拿「表不存在」当跳过理由
    table: null,
    needed: async () => !(await hasTable('game_comments')),
    /**
     * 只在 v2 库上建：外键指向 games(id)，而 v1 的 games 主键是 slug，
     * 在 v1 库上跑会直接报 errno 150。
     */
    skip: async () => ((await hasColumn('games', 'id')) ? '' : '这个库是 v1 结构（games 没有 id 主键），评论表的外键挂不上去'),
    run: () =>
      conn.query(`CREATE TABLE IF NOT EXISTS game_comments (
        id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        game_id    BIGINT UNSIGNED NOT NULL,
        user_id    VARCHAR(40)     NULL,
        parent_id  BIGINT UNSIGNED NULL,
        content    VARCHAR(2000)   NOT NULL,
        game_tag   VARCHAR(24)     NULL,
        country    CHAR(2)         NOT NULL DEFAULT 'XX',
        client_request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
        hidden     TINYINT(1)      NOT NULL DEFAULT 0,
        pending_review TINYINT(1)  NOT NULL DEFAULT 0,
        edited_at  TIMESTAMP(3)    NULL DEFAULT NULL,
        deleted_at TIMESTAMP(3)    NULL DEFAULT NULL,
        created_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        KEY idx_cmt_game_time (game_id, created_at DESC),
        KEY idx_cmt_game_tag (game_id, game_tag, pending_review, hidden, deleted_at),
        KEY idx_cmt_user_time (user_id, created_at DESC),
        KEY idx_cmt_parent (parent_id),
        KEY idx_cmt_hidden_time (hidden, created_at DESC),
        KEY idx_cmt_review_time (pending_review, created_at DESC),
        UNIQUE KEY uq_cmt_client_request_id (client_request_id),
        CONSTRAINT fk_cmt_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
        CONSTRAINT fk_cmt_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        CONSTRAINT fk_cmt_parent FOREIGN KEY (parent_id) REFERENCES game_comments(id) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'collections + collection_items（用户自建的游戏合集）',
    table: null,
    skip: async () => {
      if (!(await hasTable('users'))) return '还没有 users 表'
      if (!(await hasTable('games'))) return '还没有 games 表'
      return null
    },
    needed: async () => !(await hasTable('collections')) || !(await hasTable('collection_items')),
    run: async () => {
      await conn.query(
        'CREATE TABLE IF NOT EXISTS `collections` (' +
          '`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,' +
          '`user_id` VARCHAR(40) NOT NULL,' +
          '`title` VARCHAR(80) NOT NULL,' +
          // 「类型」是作者自己填的一行字，不是枚举 —— 见 schema-v2.sql 里的说明
          "`kind` VARCHAR(30) NOT NULL DEFAULT ''," +
          "`description` VARCHAR(500) NOT NULL DEFAULT ''," +
          '`hidden` TINYINT(1) NOT NULL DEFAULT 0,' +
          // 不带 ON UPDATE：什么时候算「有动静」由代码显式决定，否则任何无关的
          // UPDATE 都会把合集顶到列表最前面
          '`updated_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),' +
          '`created_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),' +
          'KEY `idx_col_user_time` (`user_id`, `created_at` DESC),' +
          'KEY `idx_col_pub_time` (`hidden`, `updated_at` DESC)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
      await conn.query(
        'CREATE TABLE IF NOT EXISTS `collection_items` (' +
          '`collection_id` BIGINT UNSIGNED NOT NULL,' +
          '`game_id` BIGINT UNSIGNED NOT NULL,' +
          // 毫秒精度：封面取「最新放入的四款」，秒级会让同一秒连加的几款排不出先后
          '`created_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),' +
          'PRIMARY KEY (`collection_id`, `game_id`),' +
          'KEY `idx_ci_col_time` (`collection_id`, `created_at` DESC),' +
          'KEY `idx_ci_game` (`game_id`)' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
      // 外键单独加：老库里 users.id / games.id 的类型可能对不上，加不上也不该让整个迁移失败
      for (const [table, name, sql] of [
        ['collections', 'fk_col_user', 'FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE'],
        ['collection_items', 'fk_ci_col', 'FOREIGN KEY (`collection_id`) REFERENCES `collections`(`id`) ON DELETE CASCADE'],
        ['collection_items', 'fk_ci_game', 'FOREIGN KEY (`game_id`) REFERENCES `games`(`id`) ON DELETE CASCADE'],
      ]) {
        try {
          await conn.query(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` ${sql}`)
        } catch (e) {
          console.log(`   （外键 ${name} 没加上，不影响使用：${e.message}）`)
        }
      }
    },
  },
  {
    name: 'collection_items.position（合集内手动排序）',
    table: 'collection_items',
    needed: async () => !(await hasColumn('collection_items', 'position')),
    // NULL = 作者没排过，顺序退回「最新放入的在前」；所以老数据不用回填
    run: () =>
      conn.query(`ALTER TABLE \`collection_items\`
        ADD COLUMN \`position\` INT NULL,
        ADD KEY \`idx_ci_col_pos\` (\`collection_id\`, \`position\`)`),
  },
  {
    name: 'collection_views（合集浏览量，按人去重）',
    table: null,
    needed: async () => !(await hasTable('collection_views')),
    // 老数据不用回填：没有历史浏览记录可考，从上线那一刻开始数
    run: () =>
      conn.query(
        'CREATE TABLE IF NOT EXISTS `collection_views` (' +
          '`collection_id` BIGINT UNSIGNED NOT NULL,' +
          '`kind` CHAR(1) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,' +
          // ⚠️ ascii_bin，理由同 game_plays：base64url 区分大小写
          '`identity` CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,' +
          '`viewed_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
          'PRIMARY KEY (`collection_id`, `kind`, `identity`),' +
          'CONSTRAINT `fk_cv_collection` FOREIGN KEY (`collection_id`) REFERENCES `collections`(`id`) ON DELETE CASCADE' +
          ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      ),
  },
  {
    name: 'games 的评分聚合列（rating_sum / rating_weight / rating_count）',
    table: 'games',
    needed: async () => !(await hasColumn('games', 'rating_sum')),
    run: () =>
      conn.query(`ALTER TABLE \`games\`
        ADD COLUMN \`rating_sum\`    DECIMAL(12,1) NOT NULL DEFAULT 0,
        ADD COLUMN \`rating_weight\` DECIMAL(12,1) NOT NULL DEFAULT 0,
        ADD COLUMN \`rating_count\`  INT UNSIGNED  NOT NULL DEFAULT 0`),
  },
  {
    name: 'game_ratings（游戏好评/差评投票）',
    // table: null —— 这条补丁自己就是建表，不能拿「表不存在」当跳过理由
    table: null,
    needed: async () => !(await hasTable('game_ratings')),
    /** 同 game_comments：外键指向 games(id)，v1 库的 games 主键是 slug，挂不上去 */
    skip: async () => ((await hasColumn('games', 'id')) ? '' : '这个库是 v1 结构（games 没有 id 主键），评分表的外键挂不上去'),
    run: () =>
      conn.query(`CREATE TABLE IF NOT EXISTS game_ratings (
        id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        game_id    BIGINT UNSIGNED NOT NULL,
        user_id    VARCHAR(40)     NULL,
        anon_id    CHAR(32)        NULL,
        anon_ip    VARCHAR(45)     NULL,
        score      TINYINT UNSIGNED NOT NULL,
        vote       TINYINT UNSIGNED NOT NULL DEFAULT 0,
        weight     DECIMAL(2,1)    NOT NULL,
        country    CHAR(2)         NOT NULL DEFAULT 'XX',
        review_comment_id BIGINT UNSIGNED NULL,
        created_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        UNIQUE KEY uniq_rating_user (game_id, user_id),
        UNIQUE KEY uniq_rating_anon (game_id, anon_id),
        UNIQUE KEY uniq_rating_ip (game_id, anon_ip),
        KEY idx_rating_game_time (game_id, created_at DESC),
        KEY idx_rating_user_time (user_id, created_at DESC),
        KEY idx_rating_review_comment (review_comment_id),
        CONSTRAINT fk_rating_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
        CONSTRAINT fk_rating_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        CONSTRAINT chk_rating_score CHECK (score BETWEEN 1 AND 5),
        CONSTRAINT chk_rating_vote CHECK (vote IN (0, 1))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'game_ratings.review_comment_id（评分必须关联游戏评论）',
    table: 'game_ratings',
    needed: async () => !(await hasColumn('game_ratings', 'review_comment_id')) || !(await hasIndex('game_ratings', 'idx_rating_review_comment')),
    run: async () => {
      if (!(await hasColumn('game_ratings', 'review_comment_id'))) {
        // 旧评分先留空，统计只纳入新规则下有公开评论关联的评分；避免伪造历史评论正文。
        await conn.query('ALTER TABLE `game_ratings` ADD COLUMN `review_comment_id` BIGINT UNSIGNED NULL AFTER `country`')
      }
      if (!(await hasIndex('game_ratings', 'idx_rating_review_comment'))) {
        await conn.query('ALTER TABLE `game_ratings` ADD INDEX `idx_rating_review_comment` (`review_comment_id`)')
      }
    },
  },
  {
    name: 'friend_links（首页特别鸣谢 / 友情链接）',
    // 这张表不依赖用户或游戏，v1 / v2 库都可以安全创建。
    table: null,
    needed: async () => !(await hasTable('friend_links')),
    run: () =>
      conn.query(`CREATE TABLE IF NOT EXISTS friend_links (
        id          BIGINT UNSIGNED   NOT NULL AUTO_INCREMENT PRIMARY KEY,
        name        VARCHAR(80)       NOT NULL,
        url         VARCHAR(500)      NOT NULL,
        image       VARCHAR(500)      NOT NULL DEFAULT '',
        sort_order  SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        enabled     TINYINT(1)        NOT NULL DEFAULT 1,
        created_at  TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at  TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_friend_links_public (enabled, sort_order, id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },

  {
    name: '开放平台五张表（oauth_apps / _app_secrets / _authorizations / _codes / _tokens）',
    table: null,
    /*
      设计稿：docs/open-platform.md。这五张一起建、一起判：
      少建一张的后果不是「某个功能没有」，而是**授权流程走到一半才炸** ——
      换 token 那一步查不到 oauth_codes，接入方看到的是一个 500，无从下手。

      ⚠️ 外键指向 oauth_apps，所以建表顺序不能变（apps 必须最先）。
    */
    skip: async () => (!(await hasTable('users')) ? '还没有 users 表' : null),
    needed: async () => {
      for (const t of ['oauth_apps', 'oauth_app_secrets', 'oauth_authorizations', 'oauth_codes', 'oauth_tokens']) {
        if (!(await hasTable(t))) return true
      }
      return false
    },
    run: async () => {
      await conn.query('CREATE TABLE IF NOT EXISTS oauth_apps ( id              VARCHAR(40)   NOT NULL PRIMARY KEY, owner_id        VARCHAR(40)   NOT NULL, name            VARCHAR(60)   NOT NULL, description     TEXT          NULL, homepage        VARCHAR(300)  NULL, logo            VARCHAR(500)  NULL, privacy_url     VARCHAR(300)  NULL, client_type     ENUM(\'confidential\',\'public\') NOT NULL DEFAULT \'confidential\', redirect_uris   TEXT          NULL, embed_origins   TEXT          NULL, approved_scopes TEXT          NULL, status          ENUM(\'sandbox\',\'live\',\'suspended\') NOT NULL DEFAULT \'sandbox\', rate_tier       VARCHAR(16)   NOT NULL DEFAULT \'sandbox\', created_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, KEY idx_owner (owner_id) ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
      await conn.query('CREATE TABLE IF NOT EXISTS oauth_app_secrets ( id           VARCHAR(40)  NOT NULL PRIMARY KEY, app_id       VARCHAR(40)  NOT NULL, secret_hash  VARCHAR(200) NOT NULL, hint         CHAR(6)      NOT NULL, created_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at   TIMESTAMP    NULL, revoked_at   TIMESTAMP    NULL, last_used_at TIMESTAMP    NULL, KEY idx_app (app_id), CONSTRAINT fk_oas_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
      await conn.query('CREATE TABLE IF NOT EXISTS oauth_authorizations ( user_id    VARCHAR(40) NOT NULL, app_id     VARCHAR(40) NOT NULL, scopes     TEXT        NULL, created_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (user_id, app_id), KEY idx_auth_app (app_id), CONSTRAINT fk_oauth_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
      await conn.query('CREATE TABLE IF NOT EXISTS oauth_codes ( code_hash      CHAR(64)     NOT NULL PRIMARY KEY, app_id         VARCHAR(40)  NOT NULL, user_id        VARCHAR(40)  NOT NULL, scopes         TEXT         NULL, redirect_uri   VARCHAR(500) NOT NULL, code_challenge VARCHAR(128) NOT NULL, nonce          VARCHAR(128) NULL, expires_at     TIMESTAMP    NOT NULL, used_at        TIMESTAMP    NULL, KEY idx_codes_expire (expires_at), CONSTRAINT fk_oc_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
      await conn.query('CREATE TABLE IF NOT EXISTS oauth_tokens ( token_hash   CHAR(64)    NOT NULL PRIMARY KEY, app_id       VARCHAR(40) NOT NULL, user_id      VARCHAR(40) NOT NULL, scopes       TEXT        NULL, rotated_from CHAR(64)    NULL, expires_at   TIMESTAMP   NOT NULL, revoked_at   TIMESTAMP   NULL, last_used_at TIMESTAMP   NULL, created_at   TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP, KEY idx_tok_user_app (user_id, app_id), KEY idx_tok_expire (expires_at), CONSTRAINT fk_ot_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
    },
  },
  {
    name: '开放平台的申请与审核（oauth_apps 加 8 列 + 流水表 + 沙箱测试账号白名单）',
    table: null,
    /*
      状态机见 server/src/open/review.js。
      ⚠️ 逐列判断而不是一条 ALTER 加八列：这张表是 09-11 当天建的，
      有的库可能已经有了其中几列（比如先手工加过 requested_scopes），
      一条 ALTER 会整条失败，于是后面七列一个都加不上。
    */
    skip: async () => (!(await hasTable('oauth_apps')) ? '还没有 oauth_apps 表（先跑上一条补丁）' : null),
    needed: async () =>
      !(await hasColumn('oauth_apps', 'review_state')) ||
      !(await hasTable('oauth_app_reviews')) ||
      !(await hasTable('oauth_app_testers')),
    run: async () => {
      if (!(await hasColumn('oauth_apps', 'review_state'))) {
        await conn.query('ALTER TABLE `oauth_apps` ADD COLUMN `review_state` ENUM(\'none\',\'pending\',\'rejected\') NOT NULL DEFAULT \'none\' AFTER `status`')
      }
      if (!(await hasColumn('oauth_apps', 'requested_scopes'))) {
        await conn.query('ALTER TABLE `oauth_apps` ADD COLUMN `requested_scopes` TEXT NULL AFTER `approved_scopes`')
      }
      if (!(await hasColumn('oauth_apps', 'review_note'))) {
        await conn.query('ALTER TABLE `oauth_apps` ADD COLUMN `review_note` TEXT NULL AFTER `review_state`')
      }
      if (!(await hasColumn('oauth_apps', 'review_reason'))) {
        await conn.query('ALTER TABLE `oauth_apps` ADD COLUMN `review_reason` VARCHAR(500) NULL AFTER `review_note`')
      }
      if (!(await hasColumn('oauth_apps', 'submitted_at'))) {
        await conn.query('ALTER TABLE `oauth_apps` ADD COLUMN `submitted_at` TIMESTAMP NULL AFTER `review_reason`')
      }
      if (!(await hasColumn('oauth_apps', 'reviewed_by'))) {
        await conn.query('ALTER TABLE `oauth_apps` ADD COLUMN `reviewed_by` VARCHAR(40) NULL AFTER `submitted_at`')
      }
      if (!(await hasColumn('oauth_apps', 'reviewed_at'))) {
        await conn.query('ALTER TABLE `oauth_apps` ADD COLUMN `reviewed_at` TIMESTAMP NULL AFTER `reviewed_by`')
      }
      if (!(await hasColumn('oauth_apps', 'suspended_from'))) {
        await conn.query('ALTER TABLE `oauth_apps` ADD COLUMN `suspended_from` ENUM(\'sandbox\',\'live\') NULL AFTER `reviewed_at`')
      }
      await conn.query('CREATE TABLE IF NOT EXISTS oauth_app_reviews ( id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, app_id     VARCHAR(40) NOT NULL, actor_id   VARCHAR(40) NOT NULL, action     ENUM(\'submit\',\'withdraw\',\'approve\',\'reject\',\'suspend\',\'restore\') NOT NULL, detail     TEXT        NULL, created_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP, KEY idx_oar_app (app_id, created_at), CONSTRAINT fk_oar_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
      await conn.query('CREATE TABLE IF NOT EXISTS oauth_app_testers ( app_id   VARCHAR(40) NOT NULL, user_id  VARCHAR(40) NOT NULL, added_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (app_id, user_id), CONSTRAINT fk_oat_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci')
    },
  },
  {
    name: '友情链接双向埋点（friend_link_hits）',
    /*
      站长 2026-09-11 要「监控从友情链接来了多少人」。两个方向都记：
        direction 'o' 出站 —— 首页鸣谢位上的链接被点了（前端 sendBeacon）
        direction 'i' 入站 —— 有人从对方站点点进来了（服务端读 Referer）
      主键带 day + identity = 每人每天每条链接每个方向只记一次，记的是「人」不是「次」。
      identity 是 HMAC 摘要，不存明文 IP（同 game_plays，见 src/playcount.js）。
    */
    needed: async () => !(await hasTable('friend_link_hits')),
    run: async () => {
      await conn.query(
        'CREATE TABLE IF NOT EXISTS friend_link_hits ( link_id BIGINT UNSIGNED NOT NULL, direction CHAR(1) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, day DATE NOT NULL, identity CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, hit_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (link_id, direction, day, identity), KEY idx_flh_day (day), CONSTRAINT fk_flh_link FOREIGN KEY (link_id) REFERENCES friend_links(id) ON DELETE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
      )
    },
  },
  {
    name: 'DOS 游戏的附加文件（games.dos_extras）',
    /*
      站长 2026-09-11：扩展包 / 补丁这类「只要和本体躺在同一个目录里」的纯数据，
      不该为了加一个几十 KB 的文件去重打一份十几 MB 的 ROM —— 尤其上传的常常是
      不会用命令行的运维。存一行一个对象 key，加载时由 lib/jsdosBundle 的
      mergeExtraFiles 并进游戏 ZIP。
    */
    needed: async () => (await hasTable('games')) && !(await hasColumn('games', 'dos_extras')),
    run: async () => {
      await conn.query('ALTER TABLE `games` ADD COLUMN `dos_extras` TEXT NULL AFTER `dos_system`')
    },
  },
  {
    name: '可选附加文件的名字（games.dos_extras_label / _en）',
    /*
      站长 2026-09-11：《命令与征服》的隐秘行动资料片有 500MB，不能让每个路过点开的人
      都先把它下一遍。所以附加文件可以逐条标成「可选」（行首一个 `?`），开始界面上给一个
      开关、默认不加载 —— 而开关上总得写清楚那 500MB 到底是什么，这一列存的就是那个名字。
      体积由前端现场 HEAD 测，不存库：换一份文件自动跟着变，没有对不上的风险。
    */
    needed: async () =>
      (await hasTable('games')) &&
      (!(await hasColumn('games', 'dos_extras_label')) || !(await hasColumn('games', 'dos_extras_label_en'))),
    // 逐列判断：英文名是后补的，已经跑过上一版迁移的库只缺后面那一列
    run: async () => {
      if (!(await hasColumn('games', 'dos_extras_label'))) {
        await conn.query('ALTER TABLE `games` ADD COLUMN `dos_extras_label` VARCHAR(60) NULL AFTER `dos_extras`')
      }
      if (!(await hasColumn('games', 'dos_extras_label_en'))) {
        await conn.query('ALTER TABLE `games` ADD COLUMN `dos_extras_label_en` VARCHAR(60) NULL AFTER `dos_extras_label`')
      }
    },
  },
  {
    name: 'game_comments.post_id（评论表兼作博客文章评论：宿主二选一）',
    table: 'game_comments',
    /**
     * 给已有的评论表补上「文章」这一种宿主。三件事一起做：
     *   1. game_id 放开为可空 —— 文章评论这一行只有 post_id
     *   2. 加 post_id 列（可空）+ 索引
     *   3. 加指向 posts(id) 的外键
     * 一个补丁里做完而不是拆三条：只补到一半（比如列加了、game_id 还 NOT NULL）
     * 会让文章评论的 INSERT 永远失败，而那看起来和「功能没做」一模一样。
     */
    skip: async () => (!(await hasTable('posts')) ? '还没有 posts 表' : null),
    needed: async () => !(await hasColumn('game_comments', 'post_id')),
    run: async () => {
      // 放开 game_id 之前先确认它当前是 NOT NULL，避免重复 MODIFY
      await conn.query('ALTER TABLE `game_comments` MODIFY `game_id` BIGINT UNSIGNED NULL')
      await conn.query('ALTER TABLE `game_comments` ADD COLUMN `post_id` BIGINT UNSIGNED NULL AFTER `game_id`')
      if (!(await hasIndex('game_comments', 'idx_cmt_post_time'))) {
        await conn.query('ALTER TABLE `game_comments` ADD INDEX `idx_cmt_post_time` (`post_id`, `created_at` DESC)')
      }
      // 外键单独加：老库里 posts.id 的类型可能对不上，加不上也不该让整个迁移失败
      try {
        await conn.query(
          'ALTER TABLE `game_comments` ADD CONSTRAINT `fk_cmt_post` ' +
            'FOREIGN KEY (`post_id`) REFERENCES `posts`(`id`) ON DELETE CASCADE',
        )
      } catch (e) {
        console.log(`   （外键没加上，删文章时要自己清评论：${e.message}）`)
      }
    },
  },
  {
    name: 'game_roms.dos_executable（各语言 ROM 的 ZIP 内启动文件）',
    table: 'game_roms',
    needed: async () => !(await hasColumn('game_roms', 'dos_executable')),
    run: () => conn.query('ALTER TABLE `game_roms` ADD COLUMN `dos_executable` VARCHAR(255) NULL AFTER `object_key`'),
  },
  {
    name: 'game_roms.backup_key（同语言 ROM 备用地址）',
    table: 'game_roms',
    needed: async () => !(await hasColumn('game_roms', 'backup_key')),
    run: () => conn.query('ALTER TABLE `game_roms` ADD COLUMN `backup_key` VARCHAR(500) NULL AFTER `object_key`'),
  },
  {
    name: 'game_roms.dos_startup_commands（各语言 DOS 启动前命令）',
    table: 'game_roms',
    needed: async () => !(await hasColumn('game_roms', 'dos_startup_commands')),
    run: () => conn.query('ALTER TABLE `game_roms` ADD COLUMN `dos_startup_commands` TEXT NULL AFTER `dos_executable`'),
  },
  {
    name: 'game_roms.dos_sockdrive（各语言 Windows 流式游戏盘）',
    table: 'game_roms',
    needed: async () => !(await hasColumn('game_roms', 'dos_sockdrive')),
    run: () => conn.query('ALTER TABLE `game_roms` ADD COLUMN `dos_sockdrive` VARCHAR(500) NULL AFTER `dos_startup_commands`'),
  },
  {
    name: 'game_roms.bundle_assets（Flash 多文件包的相对资源清单）',
    table: 'game_roms',
    needed: async () => !(await hasColumn('game_roms', 'bundle_assets')),
    run: () => conn.query('ALTER TABLE `game_roms` ADD COLUMN `bundle_assets` JSON NULL AFTER `dos_sockdrive`'),
  },
  {
    name: 'game_roms.bundle_entry（Flash 主 SWF 在包目录中的相对路径）',
    table: 'game_roms',
    needed: async () => !(await hasColumn('game_roms', 'bundle_entry')),
    run: () => conn.query('ALTER TABLE `game_roms` ADD COLUMN `bundle_entry` VARCHAR(500) NULL AFTER `bundle_assets`'),
  },
  {
    name: 'open_rom_samples（开放平台每机型一款沙箱测试 ROM）',
    table: null,
    skip: async () => (!(await hasTable('game_roms')) ? '还没有 v2 的 game_roms 表' : null),
    needed: async () => !(await hasTable('open_rom_samples')),
    run: () => conn.query(`CREATE TABLE IF NOT EXISTS open_rom_samples (
      platform VARCHAR(20) NOT NULL PRIMARY KEY,
      game_id BIGINT UNSIGNED NOT NULL,
      UNIQUE KEY uniq_sample_game (game_id),
      CONSTRAINT fk_ors_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'oauth_save_daily_usage（开放平台云存档每日写入额度）',
    table: null,
    skip: async () => (!(await hasTable('oauth_apps')) ? '还没有 oauth_apps 表（先启用开放平台）' : null),
    needed: async () => !(await hasTable('oauth_save_daily_usage')),
    run: () => conn.query(
      'CREATE TABLE IF NOT EXISTS `oauth_save_daily_usage` (' +
        '`app_id` VARCHAR(40) NOT NULL,' +
        '`usage_date` DATE NOT NULL,' +
        '`write_count` INT UNSIGNED NOT NULL DEFAULT 0,' +
        '`updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,' +
        'PRIMARY KEY (`app_id`, `usage_date`),' +
        'CONSTRAINT `fk_osdu_app` FOREIGN KEY (`app_id`) REFERENCES `oauth_apps`(`id`) ON DELETE CASCADE' +
        ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
    ),
  },
  {
    name: 'volunteer_games（每位志愿者隔离的个人游戏库）',
    table: null,
    skip: async () => (!(await hasTable('users')) ? '还没有 users 表' : !(await hasTable('game_tags')) ? '不是 v2 数据库' : null),
    needed: async () => !(await hasTable('volunteer_games')),
    run: () => conn.query(`CREATE TABLE IF NOT EXISTS volunteer_games (
      owner_id VARCHAR(40) NOT NULL,
      slug VARCHAR(120) NOT NULL,
      payload JSON NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (owner_id, slug),
      KEY idx_volunteer_games_owner_time (owner_id, updated_at DESC),
      CONSTRAINT fk_volunteer_games_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'volunteer_posts（每位志愿者隔离的个人文章库）',
    table: null,
    skip: async () => (!(await hasTable('users')) ? '还没有 users 表' : !(await hasTable('game_tags')) ? '不是 v2 数据库' : null),
    needed: async () => !(await hasTable('volunteer_posts')),
    run: () => conn.query(`CREATE TABLE IF NOT EXISTS volunteer_posts (
      owner_id VARCHAR(40) NOT NULL,
      slug VARCHAR(120) NOT NULL,
      payload JSON NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (owner_id, slug),
      KEY idx_volunteer_posts_owner_time (owner_id, updated_at DESC),
      CONSTRAINT fk_volunteer_posts_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'game_startup_events（第一方启动漏斗与 20 秒性能告警）',
    table: null,
    skip: async () => (!(await hasTable('game_roms')) ? '不是 v2 数据库' : null),
    needed: async () => !(await hasTable('game_startup_events')),
    run: () => conn.query(`CREATE TABLE IF NOT EXISTS game_startup_events (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      game_id BIGINT UNSIGNED NOT NULL,
      visit_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      attempt_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      event VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      runtime VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      platform VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      country CHAR(2) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'XX',
      elapsed_ms INT UNSIGNED NULL,
      detail VARCHAR(160) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_startup_event (visit_id, attempt_id, event),
      KEY idx_startup_time (created_at),
      KEY idx_startup_game_time (game_id, created_at),
      KEY idx_startup_runtime_time (runtime, created_at),
      KEY idx_startup_country_time (country, created_at),
      CONSTRAINT fk_startup_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'rom_upload_metrics（匿名 ROM 上传性能基线，保留 30 天）',
    table: null,
    skip: async () => (!(await hasTable('game_roms')) ? '不是 v2 数据库' : null),
    needed: async () => !(await hasTable('rom_upload_metrics')),
    run: () => conn.query(`CREATE TABLE IF NOT EXISTS rom_upload_metrics (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      upload_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      size_band VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      upload_mode VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      outcome VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      error_class VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'other',
      device_class VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'unknown',
      network_type VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'unknown',
      region VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'UNKNOWN',
      duration_ms INT UNSIGNED NOT NULL,
      prepare_ms INT UNSIGNED NULL,
      first_part_ms INT UNSIGNED NULL,
      transfer_ms INT UNSIGNED NULL,
      finalize_ms INT UNSIGNED NULL,
      measured_mbps DECIMAL(9,2) NULL,
      concurrency TINYINT UNSIGNED NULL,
      server_wait_ms DECIMAL(8,1) NULL,
      hash_wait_ms DECIMAL(8,1) NULL,
      resumed TINYINT UNSIGNED NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_rom_upload_metric (upload_id),
      KEY idx_rom_upload_time (created_at),
      KEY idx_rom_upload_group (created_at, size_band, upload_mode, region)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'game_startup_diagnostics（启动失败 / 超时 / 慢启动的诊断包，保留 30 天）',
    table: null,
    skip: async () => (!(await hasTable('game_roms')) ? '不是 v2 数据库' : null),
    needed: async () => !(await hasTable('game_startup_diagnostics')),
    run: () => conn.query(`CREATE TABLE IF NOT EXISTS game_startup_diagnostics (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      game_id BIGINT UNSIGNED NOT NULL,
      visit_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      attempt_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      event VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      runtime VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      platform VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      country CHAR(2) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'XX',
      elapsed_ms INT UNSIGNED NULL,
      signature CHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      signature_text VARCHAR(200) NOT NULL,
      browser VARCHAR(40) NOT NULL DEFAULT '',
      os VARCHAR(40) NOT NULL DEFAULT '',
      device VARCHAR(16) NOT NULL DEFAULT '',
      payload MEDIUMTEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_startup_diag (visit_id, attempt_id, event),
      KEY idx_diag_time (created_at),
      KEY idx_diag_sig_time (signature, created_at),
      KEY idx_diag_game_time (game_id, created_at),
      CONSTRAINT fk_startup_diag_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'ai_hotfixes（AI 临时修补：MiniMax 分诊结果、生效中的白名单退路、留给人固化的记录）',
    table: null,
    skip: async () => (!(await hasTable('game_roms')) ? '不是 v2 数据库' : null),
    needed: async () => !(await hasTable('ai_hotfixes')),
    run: () => conn.query(`CREATE TABLE IF NOT EXISTS ai_hotfixes (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      signature CHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      signature_text VARCHAR(200) NOT NULL DEFAULT '',
      source VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'ai',
      status VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      risk VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'safe',
      confidence DECIMAL(3,2) NULL,
      scope TEXT NULL,
      actions TEXT NULL,
      diagnosis TEXT NULL,
      permanent_fix TEXT NULL,
      player_impact VARCHAR(400) NULL,
      dropped TEXT NULL,
      model VARCHAR(64) NULL,
      error VARCHAR(400) NULL,
      ttl_hours SMALLINT UNSIGNED NOT NULL DEFAULT 24,
      visits_at_trigger INT UNSIGNED NOT NULL DEFAULT 0,
      status_note VARCHAR(400) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      applied_at TIMESTAMP NULL DEFAULT NULL,
      expires_at TIMESTAMP NULL DEFAULT NULL,
      closed_at TIMESTAMP NULL DEFAULT NULL,
      KEY idx_hotfix_status (status, expires_at),
      KEY idx_hotfix_sig (signature, created_at),
      KEY idx_hotfix_time (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'game_startup_diagnostics.hotfix_ids（这一局生效着哪些 AI 修补；效果统计与自动撤销用）',
    table: 'game_startup_diagnostics',
    skip: async () => (!(await hasTable('game_startup_diagnostics')) ? '缺 game_startup_diagnostics 表' : null),
    needed: async () => !(await hasColumn('game_startup_diagnostics', 'hotfix_ids')),
    run: () => conn.query("ALTER TABLE `game_startup_diagnostics` ADD COLUMN `hotfix_ids` VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' AFTER `payload`"),
  },
  {
    name: 'game_startup_diagnostics.cohort（自动化客户端 / 疑似自动化；后台默认隐藏、不报警）',
    table: 'game_startup_diagnostics',
    skip: async () => (!(await hasTable('game_startup_diagnostics')) ? '缺 game_startup_diagnostics 表' : null),
    needed: async () => !(await hasColumn('game_startup_diagnostics', 'cohort')),
    run: () => conn.query("ALTER TABLE `game_startup_diagnostics` ADD COLUMN `cohort` VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' AFTER `hotfix_ids`"),
  },
  {
    name: 'psp_conversion_jobs（PSP ISO → CHD 后台压缩队列）',
    table: null,
    skip: async () => (!(await hasTable('game_roms')) ? '不是 v2 数据库' : null),
    needed: async () => !(await hasTable('psp_conversion_jobs')),
    run: () => conn.query(`CREATE TABLE IF NOT EXISTS psp_conversion_jobs (
      id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
      disc_platform VARCHAR(8) NOT NULL DEFAULT 'psp',
      source_key VARCHAR(500) NOT NULL,
      target_key VARCHAR(500) NOT NULL,
      source_size BIGINT UNSIGNED NOT NULL,
      source_etag VARCHAR(160) NOT NULL,
      target_etag_before VARCHAR(160) NOT NULL DEFAULT '',
      output_size BIGINT UNSIGNED NULL,
      output_etag VARCHAR(160) NULL,
      game_id BIGINT UNSIGNED NULL,
      game_slug VARCHAR(120) NULL,
      lang VARCHAR(10) NULL,
      expected_current_key VARCHAR(500) NOT NULL DEFAULT '',
      allow_overwrite TINYINT(1) NOT NULL DEFAULT 0,
      actor_id VARCHAR(40) NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'queued',
      progress TINYINT UNSIGNED NOT NULL DEFAULT 0,
      bound TINYINT(1) NOT NULL DEFAULT 0,
      source_deleted TINYINT UNSIGNED NOT NULL DEFAULT 0,
      message VARCHAR(500) NULL,
      error VARCHAR(1000) NULL,
      upload_id VARCHAR(2048) NULL,
      upload_marker VARCHAR(500) NULL,
      upload_parts JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      completed_at TIMESTAMP NULL,
      UNIQUE KEY uniq_psp_source (source_key(191)),
      KEY idx_psp_jobs_queue (status, created_at),
      KEY idx_psp_jobs_target (target_key(191)),
      KEY idx_psp_jobs_game_id (game_id, lang, created_at),
      KEY idx_psp_jobs_game (game_slug, lang, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'psp_conversion_jobs（目标对象版本锁 + 稳定游戏主键 + 发布恢复）',
    table: 'psp_conversion_jobs',
    needed: async () =>
      !(await hasColumn('psp_conversion_jobs', 'target_etag_before')) ||
      !(await hasColumn('psp_conversion_jobs', 'output_etag')) ||
      !(await hasColumn('psp_conversion_jobs', 'game_id')) ||
      !(await hasIndex('psp_conversion_jobs', 'idx_psp_jobs_game_id')),
    run: async () => {
      if (!(await hasColumn('psp_conversion_jobs', 'target_etag_before'))) {
        await conn.query("ALTER TABLE `psp_conversion_jobs` ADD COLUMN `target_etag_before` VARCHAR(160) NOT NULL DEFAULT '' AFTER `source_etag`")
      }
      if (!(await hasColumn('psp_conversion_jobs', 'output_etag'))) {
        await conn.query('ALTER TABLE `psp_conversion_jobs` ADD COLUMN `output_etag` VARCHAR(160) NULL AFTER `output_size`')
      }
      if (!(await hasColumn('psp_conversion_jobs', 'game_id'))) {
        await conn.query('ALTER TABLE `psp_conversion_jobs` ADD COLUMN `game_id` BIGINT UNSIGNED NULL AFTER `output_etag`')
      }
      if (!(await hasIndex('psp_conversion_jobs', 'idx_psp_jobs_game_id'))) {
        await conn.query('ALTER TABLE `psp_conversion_jobs` ADD INDEX `idx_psp_jobs_game_id` (`game_id`, `lang`, `created_at`)')
      }
    },
  },
  {
    name: 'psp_conversion_jobs（PS1 共用持久队列的平台字段）',
    table: 'psp_conversion_jobs',
    needed: async () => !(await hasColumn('psp_conversion_jobs', 'disc_platform')),
    run: () => conn.query("ALTER TABLE `psp_conversion_jobs` ADD COLUMN `disc_platform` VARCHAR(8) NOT NULL DEFAULT 'psp' AFTER `id`"),
  },
  {
    name: 'sockdrive_conversion_jobs（大型 Windows ZIP → Sockdrive 后台队列）',
    table: null,
    skip: async () => (!(await hasTable('game_roms')) ? '不是 v2 数据库' : null),
    needed: async () => !(await hasTable('sockdrive_conversion_jobs')),
    run: () => conn.query(`CREATE TABLE IF NOT EXISTS sockdrive_conversion_jobs (
      id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
      source_key VARCHAR(500) NOT NULL,
      source_size BIGINT UNSIGNED NOT NULL,
      source_etag VARCHAR(160) NOT NULL,
      game_id BIGINT UNSIGNED NOT NULL,
      game_slug VARCHAR(120) NOT NULL,
      lang VARCHAR(10) NULL,
      executable VARCHAR(500) NOT NULL,
      resolved_executable VARCHAR(500) NULL,
      expected_executable VARCHAR(500) NOT NULL DEFAULT '',
      expected_object_key VARCHAR(500) NOT NULL DEFAULT '',
      target_object_key VARCHAR(500) NOT NULL DEFAULT '',
      version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      target_prefix VARCHAR(500) NOT NULL,
      expected_sockdrive VARCHAR(500) NOT NULL DEFAULT '',
      encoding VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'br',
      actor_id VARCHAR(40) NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'queued',
      progress TINYINT UNSIGNED NOT NULL DEFAULT 0,
      output_bytes BIGINT UNSIGNED NULL,
      output_files INT UNSIGNED NULL,
      metadata_etag VARCHAR(160) NULL,
      range_count INT UNSIGNED NULL,
      publish_started TINYINT(1) NOT NULL DEFAULT 0,
      bound TINYINT(1) NOT NULL DEFAULT 0,
      source_deleted TINYINT UNSIGNED NOT NULL DEFAULT 0,
      message VARCHAR(500) NULL,
      error VARCHAR(1000) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      completed_at TIMESTAMP NULL,
      UNIQUE KEY uniq_sockdrive_source (source_key(191)),
      UNIQUE KEY uniq_sockdrive_target (target_prefix(191)),
      KEY idx_sockdrive_jobs_queue (status, created_at),
      KEY idx_sockdrive_jobs_game_lang (game_id, lang, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`),
  },
  {
    name: 'sockdrive_conversion_jobs 多语言绑定列',
    table: 'sockdrive_conversion_jobs',
    needed: async () => !(await hasColumn('sockdrive_conversion_jobs', 'lang')) || !(await hasColumn('sockdrive_conversion_jobs', 'expected_object_key')) || !(await hasColumn('sockdrive_conversion_jobs', 'target_object_key')) || !(await hasIndex('sockdrive_conversion_jobs', 'idx_sockdrive_jobs_game_lang')),
    run: async () => {
      if (!(await hasColumn('sockdrive_conversion_jobs', 'lang'))) {
        await conn.query('ALTER TABLE `sockdrive_conversion_jobs` ADD COLUMN `lang` VARCHAR(10) NULL AFTER `game_slug`')
      }
      if (!(await hasColumn('sockdrive_conversion_jobs', 'expected_object_key'))) {
        await conn.query("ALTER TABLE `sockdrive_conversion_jobs` ADD COLUMN `expected_object_key` VARCHAR(500) NOT NULL DEFAULT '' AFTER `expected_executable`")
      }
      if (!(await hasColumn('sockdrive_conversion_jobs', 'target_object_key'))) {
        await conn.query("ALTER TABLE `sockdrive_conversion_jobs` ADD COLUMN `target_object_key` VARCHAR(500) NOT NULL DEFAULT '' AFTER `expected_object_key`")
      }
      if (!(await hasIndex('sockdrive_conversion_jobs', 'idx_sockdrive_jobs_game_lang'))) {
        await conn.query('ALTER TABLE `sockdrive_conversion_jobs` ADD INDEX `idx_sockdrive_jobs_game_lang` (`game_id`, `lang`, `created_at`)')
      }
    },
  },
  {
    name: 'sockdrive_conversion_jobs 实际启动路径列',
    table: 'sockdrive_conversion_jobs',
    needed: async () => !(await hasColumn('sockdrive_conversion_jobs', 'resolved_executable')),
    run: () => conn.query('ALTER TABLE `sockdrive_conversion_jobs` ADD COLUMN `resolved_executable` VARCHAR(500) NULL AFTER `executable`'),
  },
  {
    name: 'games.dos_pc98（DOS 分类中的 PC-98 FDI 软盘模式）',
    /*
      PC-98 没有拆成新平台：游戏目录、存档和后台入口仍沿用 DOS，只多一个运行时开关。
      放在补丁表尾保证已部署数据库可幂等升级；AFTER 只影响展示顺序，不影响已有数据。
    */
    table: 'games',
    needed: async () => !(await hasColumn('games', 'dos_pc98')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `dos_pc98` TINYINT(1) NOT NULL DEFAULT 0 AFTER `dos_backend`'),
  },
  {
    name: 'game_comments（游客评论待审核 + 可空作者）',
    table: 'game_comments',
    needed: async () => {
      const column = await one(
        'SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
        ['game_comments', 'user_id'],
      )
      return !(await hasColumn('game_comments', 'pending_review')) || column?.nullable !== 'YES' || !(await hasIndex('game_comments', 'idx_cmt_review_time'))
    },
    run: async () => {
      if (!(await hasColumn('game_comments', 'pending_review'))) {
        // 旧评论默认 0：不改变现有登录评论的公开状态。
        await conn.query('ALTER TABLE `game_comments` ADD COLUMN `pending_review` TINYINT(1) NOT NULL DEFAULT 0 AFTER `hidden`')
      }
      const column = await one(
        'SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
        ['game_comments', 'user_id'],
      )
      if (column?.nullable !== 'YES') {
        await conn.query('ALTER TABLE `game_comments` MODIFY `user_id` VARCHAR(40) NULL')
      }
      if (!(await hasIndex('game_comments', 'idx_cmt_review_time'))) {
        await conn.query('ALTER TABLE `game_comments` ADD INDEX `idx_cmt_review_time` (`pending_review`, `created_at` DESC)')
      }
    },
  },
  {
    name: 'game_comments 游戏分数快照',
    table: 'game_comments',
    needed: async () => !(await hasColumn('game_comments', 'game_score')) || !(await hasColumn('game_comments', 'score_rom_sha256')),
    run: async () => {
      if (!(await hasColumn('game_comments', 'game_score'))) {
        await conn.query('ALTER TABLE `game_comments` ADD COLUMN `game_score` DECIMAL(39,0) NULL')
      }
      if (!(await hasColumn('game_comments', 'score_rom_sha256'))) {
        await conn.query('ALTER TABLE `game_comments` ADD COLUMN `score_rom_sha256` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL')
      }
    },
  },
  {
    name: 'game_comments.client_request_id（弱网发表幂等键）',
    table: 'game_comments',
    needed: async () => !(await hasColumn('game_comments', 'client_request_id')) || !(await hasIndex('game_comments', 'uq_cmt_client_request_id')),
    run: async () => {
      if (!(await hasColumn('game_comments', 'client_request_id'))) {
        await conn.query('ALTER TABLE `game_comments` ADD COLUMN `client_request_id` CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER `country`')
      }
      if (!(await hasIndex('game_comments', 'uq_cmt_client_request_id'))) {
        await conn.query('ALTER TABLE `game_comments` ADD UNIQUE INDEX `uq_cmt_client_request_id` (`client_request_id`)')
      }
    },
  },
  {
    name: 'game_comments.game_tag（玩家评论标签）',
    table: 'game_comments',
    needed: async () => !(await hasColumn('game_comments', 'game_tag')) || !(await hasIndex('game_comments', 'idx_cmt_game_tag')),
    run: async () => {
      if (!(await hasColumn('game_comments', 'game_tag'))) {
        await conn.query('ALTER TABLE `game_comments` ADD COLUMN `game_tag` VARCHAR(24) NULL AFTER `content`')
      }
      if (!(await hasIndex('game_comments', 'idx_cmt_game_tag'))) {
        await conn.query('ALTER TABLE `game_comments` ADD INDEX `idx_cmt_game_tag` (`game_id`, `game_tag`, `pending_review`, `hidden`, `deleted_at`)')
      }
    },
  },
  {
    name: 'game_ratings.vote（好评/差评二档投票）',
    table: 'game_ratings',
    needed: async () => {
      if (!(await hasColumn('game_ratings', 'vote'))) return true
      const nullable = await one(
        'SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
        ['game_ratings', 'vote'],
      )
      if (nullable?.nullable === 'YES') return true
      const invalid = await one(`SELECT COUNT(*) AS n FROM game_ratings
        WHERE vote IS NULL OR vote NOT IN (0, 1) OR score NOT IN (1, 5)
           OR (score = 5 AND vote <> 1) OR (score = 1 AND vote <> 0)`)
      if (Number(invalid?.n ?? 0) > 0) return true
      // 上次迁移若在回填缓存前中断，下次启动继续修复，不把旧加权平均误当成百分比。
      const drift = await one(`SELECT COUNT(*) AS n FROM games g
        WHERE g.rating_sum <> COALESCE((SELECT SUM(r.vote) FROM game_ratings r JOIN game_comments c ON c.id = r.review_comment_id WHERE r.game_id = g.id AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL), 0)
           OR g.rating_weight <> COALESCE((SELECT COUNT(*) FROM game_ratings r JOIN game_comments c ON c.id = r.review_comment_id WHERE r.game_id = g.id AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL), 0)
           OR g.rating_count <> COALESCE((SELECT COUNT(*) FROM game_ratings r JOIN game_comments c ON c.id = r.review_comment_id WHERE r.game_id = g.id AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL), 0)`)
      return Number(drift?.n ?? 0) > 0
    },
    run: async () => {
      // 旧版 4–5 星折成好评，其余折成差评；保留 score 列供部署窗口里的旧客户端读取。
      if (!(await hasColumn('game_ratings', 'vote'))) {
        await conn.query('ALTER TABLE `game_ratings` ADD COLUMN `vote` TINYINT UNSIGNED NULL AFTER `score`')
      }
      await conn.query(`UPDATE game_ratings SET vote = IF(score >= 4, 1, 0)
        WHERE vote IS NULL OR vote NOT IN (0, 1) OR score NOT IN (1, 5)
           OR (score = 5 AND vote <> 1) OR (score = 1 AND vote <> 0)`)
      const nullable = await one(
        'SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
        ['game_ratings', 'vote'],
      )
      if (nullable?.nullable === 'YES') {
        await conn.query('ALTER TABLE `game_ratings` MODIFY `vote` TINYINT UNSIGNED NOT NULL DEFAULT 0')
      }
      await conn.query('UPDATE `game_ratings` SET `score` = IF(`vote` = 1, 5, 1)')
      // 列表缓存切换为好评人数 / 总票数，不能继续把匿名半权混进用户看到的比例。
      await conn.query(`UPDATE games g SET
        g.rating_sum = COALESCE((SELECT SUM(r.vote) FROM game_ratings r JOIN game_comments c ON c.id = r.review_comment_id WHERE r.game_id = g.id AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL), 0),
        g.rating_weight = COALESCE((SELECT COUNT(*) FROM game_ratings r JOIN game_comments c ON c.id = r.review_comment_id WHERE r.game_id = g.id AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL), 0),
        g.rating_count = COALESCE((SELECT COUNT(*) FROM game_ratings r JOIN game_comments c ON c.id = r.review_comment_id WHERE r.game_id = g.id AND c.pending_review = 0 AND c.hidden = 0 AND c.deleted_at IS NULL), 0)`)
    },
  },
  {
    name: 'games.netplay_mode / players_inferred（联机人数自动推断）',
    /*
      以前联机全靠后台勾选 + 填人数；现在默认 auto，按 ROM 推断（server/src/netplay-auto.js）。
      已经被管理员明确开过联机的游戏（multiplayer=1 且 ≥2 人）记成 on，保留他们填的人数；
      其余都交给自动推断。只在**刚加列**的这一次做映射，以后运营改成 auto 不会被迁移改回去。
    */
    table: 'games',
    needed: async () => !(await hasColumn('games', 'netplay_mode')) || !(await hasColumn('games', 'players_inferred')),
    run: async () => {
      if (!(await hasColumn('games', 'netplay_mode'))) {
        await conn.query("ALTER TABLE `games` ADD COLUMN `netplay_mode` VARCHAR(4) NOT NULL DEFAULT 'auto' AFTER `multiplayer`")
        await conn.query("UPDATE `games` SET `netplay_mode` = 'on' WHERE `multiplayer` = 1 AND `players` >= 2")
      }
      if (!(await hasColumn('games', 'players_inferred'))) {
        await conn.query('ALTER TABLE `games` ADD COLUMN `players_inferred` TINYINT UNSIGNED NULL AFTER `netplay_mode`')
      }
    },
  },
  {
    name: '按 ROM 重算 auto 模式的联机人数（FBNeo 人数表更新后会再次执行）',
    table: 'games',
    skip: async () => ((await hasColumn('games', 'netplay_mode')) ? '' : '缺 netplay_mode 列'),
    needed: async () => (await recomputeAllNetplay(runRows, { dryRun: true })).length > 0,
    run: async () => {
      const changed = await recomputeAllNetplay(runRows)
      for (const c of changed.slice(0, 40)) {
        console.log(`    · ${c.slug}: ${c.from.multiplayer ? c.from.players + ' 人联机' : '不联机'} → ${c.to.multiplayer ? c.to.players + ' 人联机' : '不联机'}${c.inferred != null ? `（FBNeo ${c.inferred} 人）` : ''}`)
      }
      if (changed.length > 40) console.log(`    … 共 ${changed.length} 款`)
    },
  },
  {
    name: 'AI 入库任务的暂存清理标记',
    table: 'ai_game_import_jobs',
    needed: async () => !(await hasColumn('ai_game_import_jobs', 'staging_deleted_at')),
    run: () => conn.query('ALTER TABLE `ai_game_import_jobs` ADD COLUMN `staging_deleted_at` DATETIME NULL AFTER `published_at`'),
  },
  {
    name: 'AI 入库凭据签发身份标签',
    table: 'ai_game_import_tokens',
    needed: async () => !(await hasColumn('ai_game_import_tokens', 'created_by_label')),
    run: () => conn.query("ALTER TABLE `ai_game_import_tokens` ADD COLUMN `created_by_label` VARCHAR(100) NOT NULL DEFAULT '' AFTER `created_by`"),
  },
  {
    name: 'AI 入库任务审核身份标签',
    table: 'ai_game_import_jobs',
    needed: async () => !(await hasColumn('ai_game_import_jobs', 'reviewer_label')),
    run: () => conn.query("ALTER TABLE `ai_game_import_jobs` ADD COLUMN `reviewer_label` VARCHAR(100) NOT NULL DEFAULT '' AFTER `reviewer_id`"),
  },
  {
    name: 'AI 入库审核流水身份标签',
    table: 'ai_game_import_reviews',
    needed: async () => !(await hasColumn('ai_game_import_reviews', 'reviewer_label')),
    run: () => conn.query("ALTER TABLE `ai_game_import_reviews` ADD COLUMN `reviewer_label` VARCHAR(100) NOT NULL DEFAULT '' AFTER `reviewer_id`"),
  },
  {
    name: 'AI 入库任务的 imported 完成状态',
    table: 'ai_game_import_jobs',
    needed: async () => !(await columnType('ai_game_import_jobs', 'status')).includes("'imported'"),
    run: () => conn.query("ALTER TABLE `ai_game_import_jobs` MODIFY COLUMN `status` ENUM('draft','uploading','validating','needs_review','ready','publishing','imported','published','rejected','failed','expired') NOT NULL DEFAULT 'draft'"),
  },
  {
    name: 'games.submitted_by（详情页「贡献者」的发布人）',
    table: 'games',
    skip: async () => (!(await hasTable('game_roms')) ? '不是 v2 数据库' : null),
    needed: async () => !(await hasColumn('games', 'submitted_by')),
    run: () => conn.query('ALTER TABLE `games` ADD COLUMN `submitted_by` VARCHAR(40) NULL'),
  },
  {
    name: 'games.submitted_by 回填：已导入的玩家投稿记为投稿人',
    table: 'game_rom_submissions',
    skip: async () => (!(await hasColumn('games', 'submitted_by')) ? '缺 games.submitted_by 列' : null),
    needed: async () => Number((await one(`SELECT COUNT(*) AS n FROM game_rom_submissions s
      JOIN games g ON g.slug = s.imported_game_slug
      WHERE s.status = 'imported' AND s.user_id IS NOT NULL AND g.submitted_by IS NULL`))?.n ?? 0) > 0,
    // 同一款游戏有多份已导入投稿时取最早那份：先投稿的人才是发布人
    run: () => conn.query(`UPDATE games g JOIN (
        SELECT s.imported_game_slug AS slug, SUBSTRING_INDEX(GROUP_CONCAT(s.user_id ORDER BY s.created_at, s.id), ',', 1) AS user_id
          FROM game_rom_submissions s
         WHERE s.status = 'imported' AND s.user_id IS NOT NULL AND s.imported_game_slug IS NOT NULL
         GROUP BY s.imported_game_slug
      ) first_sub ON first_sub.slug = g.slug
      SET g.submitted_by = first_sub.user_id
      WHERE g.submitted_by IS NULL`),
  },
  {
    name: 'game_players 回填：从 recents 带入已登录玩家的最近游玩',
    table: 'game_players',
    needed: async () => Number((await one(`SELECT COUNT(*) AS n FROM recents r
      LEFT JOIN game_players p ON p.game_id = r.game_id AND p.user_id = r.user_id
      WHERE p.user_id IS NULL`))?.n ?? 0) > 0,
    run: () => conn.query(`INSERT IGNORE INTO game_players (game_id, user_id, first_played_at, last_played_at)
      SELECT game_id, user_id, played_at, played_at FROM recents`),
  },
]

const TABLES = ['games', 'posts', 'users', 'volunteer_games', 'volunteer_posts', 'favorites', 'recents', 'game_players', 'game_maintainers', 'saves', 'flash_save_slots', 'flash_save_kv', 'flash_save_seqs', 'login_codes', 'platform_bios', 'game_plays', 'game_startup_events', 'game_startup_diagnostics', 'ai_hotfixes', 'psp_conversion_jobs', 'sockdrive_conversion_jobs', 'developers', 'friend_links', 'friend_link_hits', 'game_comments', 'game_guides', 'game_guide_reviews', 'game_ratings', 'nes_score_entries', 'game_score_profiles', 'oauth_apps', 'open_rom_samples', 'oauth_save_daily_usage', 'game_rom_submissions', 'game_rom_submission_files', 'game_rom_submission_reviews', 'ai_game_import_tokens', 'ai_game_import_jobs', 'ai_game_import_assets', 'ai_game_import_reviews']

try {
  /*
    ⚠️ 这里**不要求**全局 CREATE 权限。库早就存在时，`CREATE DATABASE IF NOT EXISTS`
    是纯空转，却会让一个只有 `GRANT ALL ON 某库.*` 的应用账号在第一句就被拒 ——
    于是每加一张表都要去翻 root 口令，而「用 root 跑迁移」本身是个坏习惯。
    详见 src/db-ensure.js。
  */
  const dbState = await ensureDatabase(conn, DB_NAME)
  if (dbState === 'no-create-privilege') {
    console.log(`（这个账号没有全局 CREATE 权限，但 \`${DB_NAME}\` 已经存在且连得进去 —— 继续）`)
  }

  const server = await one('SELECT VERSION() AS v')
  console.log(`数据库：${DB_NAME} @ ${process.env.DB_HOST || '127.0.0.1'}:${process.env.DB_PORT || 3306}（${server?.v ?? '?'}）`)

  /**
   * 先认清这个库是什么结构再动手 —— 以前是无条件执行 schema.sql（**v1** 那份），
   * 于是在一个空库上跑 migrate 会建出一套 v1 表，而现在的服务端代码是 v2
   * （games 主键是 id、类型/标签/ROM 各自一张关联表）。表面上「建表完成」，
   * 实际上后端一条查询都跑不通，排查起来极其费劲。
   *
   * 判据用 game_tags：v2 有、v1 没有（v1 的标签存在 games.tags 这个 JSON 列里）。
   */
  const version = !(await hasTable('games')) ? 'fresh' : (await hasTable('game_tags')) ? 'v2' : 'v1'
  console.log(`库结构：${version === 'fresh' ? '空库（还没建过表）' : version}\n`)

  if (version === 'v1') {
    console.log('⚠️  这个库是 **v1** 结构，而当前代码是 v2。')
    console.log('   v1 的 games 主键是 slug、标签存 JSON 列，和 v2 不兼容，没法靠 ALTER 补上去。')
    console.log('   要升到 v2 得执行 8bitgo-v2-install.sql —— 那个脚本会**删表重建**，')
    console.log('   ⚠️ 连带后果：saves 表虽然不删，但里面所有云存档的 user_id 会全部悬空、永久失效。')
    console.log('      先看一眼有多少：SELECT COUNT(*) FROM saves;')
    console.log('   games / posts / users / favorites / recents 里的数据全部丢失，执行前务必先 mysqldump 备份。')
    console.log('   下面只会跑那些对 v1 也安全的补丁，v2 专属的会跳过。\n')
  } else {
    // 空库和 v2 库都用 v2 结构。schema-v2.sql 全是 CREATE TABLE IF NOT EXISTS，
    // 对已经建好的表不会有任何动作，所以在 v2 库上重复执行也是安全的
    await conn.query(await loadSchema('schema-v2.sql'))
    console.log('✅ 建表完成（schema-v2.sql 已执行）')
  }

  let applied = 0
  let missing = 0
  let skipped = 0
  for (const p of patches) {
    // table: null = 这条补丁自己就是「建表」，不能拿「表不存在」当跳过理由，
    // 否则新表永远建不出来
    if (p.table && !(await hasTable(p.table))) {
      console.log(`⚠️  ${p.name}：${p.table} 表不存在，已跳过`)
      missing++
      continue
    }
    if (p.skip) {
      const why = await p.skip()
      if (why) {
        console.log(`⏭  ${p.name}：已跳过 —— ${why}`)
        skipped++
        continue
      }
    }
    if (!(await p.needed())) {
      console.log(`· ${p.name}：已是最新`)
      continue
    }
    await p.run()
    console.log(`✅ ${p.name}：已应用`)
    applied++
  }

  // 收尾报告：把库里到底有什么摊开说清楚，省得再出现「说已是最新其实查错了库」这种事
  console.log('\n当前库内容：')
  for (const t of TABLES) {
    if (!(await hasTable(t))) {
      console.log(`  ${t.padEnd(13)} 不存在`)
      continue
    }
    const r = await one(`SELECT COUNT(*) AS n FROM \`${t}\``)
    console.log(`  ${t.padEnd(13)} ${String(r?.n ?? 0).padStart(6)} 行`)
  }

  if (skipped) console.log(`\n⏭  有 ${skipped} 条补丁按库结构跳过了（见上面的说明）。`)
  if (missing) console.log(`\n⚠️  有 ${missing} 条补丁因为表不存在被跳过。表建好之后再跑一次 npm run migrate。`)
  else console.log(applied ? `\n共应用 ${applied} 条补丁。` : '\n数据库结构已是最新，无需改动。')
} catch (e) {
  console.error('❌ 迁移失败：', e.message)
  process.exitCode = 1
} finally {
  await conn.end()
}
