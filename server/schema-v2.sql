-- ============================================================
-- 8BitGo 数据库结构 v2（面向上千款游戏重新设计）
--
-- 与 v1 的主要区别：
--   1. games 用自增 id 做主键，slug 改为唯一键
--      —— 关联表不再背着 120 字节的 slug，索引小一个数量级；slug 也就能改了
--   2. 类型 / 标签 / ROM 从 JSON 列拆成关联表
--      —— JSON 列建不了索引，「按类型筛选」以前只能把全库拉到浏览器再用 JS 过滤
--   3. 日期用真实类型（DATE / TIMESTAMP），不再是 VARCHAR
--   4. favorites / recents 对游戏加了外键，删游戏自动级联，不用再手动清孤儿行
--   5. 保留投票聚合列；rating_sum / rating_weight 现在分别表示好评数 / 总票数
--
-- 刻意**没有**放进数据库的：平台表、类型表。
--   它们是配置不是内容 —— platform.runtime / core 直接对应模拟器适配器，
--   PlatformId / GenreId 还是 TypeScript 的联合类型。14 个平台、12 个类型是固定集合，
--   挪进库里会丢掉编译期检查，也省不下任何查询。games.platform 和 game_genres.genre_id
--   存的就是这些代码里定义好的 id（见 src/data/platforms.ts、src/data/genres.ts）。
--
-- 用法：mysql -u root -p < schema-v2.sql
-- 执行完是**空库**：一款游戏、一篇文章都没有，全部由后台自己添加。
-- ============================================================

SET NAMES utf8mb4;

CREATE DATABASE IF NOT EXISTS `8bitgo`
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE `8bitgo`;

-- ---------- 游戏 ----------
CREATE TABLE IF NOT EXISTS games (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  slug          VARCHAR(120)  NOT NULL,
  title         VARCHAR(200)  NOT NULL,
  title_zh      VARCHAR(200)  NULL,
  -- OpenCC 自动转换的繁体中文名：{"zh-Hant":"..."}；其它人工校对标题单独存 title_localized。
  -- 由 server/scripts/pretranslate.mjs 用 OpenCC 离线生成，改 title_zh 时清空。
  title_i18n    JSON          NULL,
  -- 管理员校对的其它语言游戏名；英文 / 简体中文仍分别使用 title / title_zh。
  title_localized JSON       NULL,
  -- 平台 id，取值见 src/data/platforms.ts（'nes' / 'snes' / 'psx' …）
  platform      VARCHAR(20)   NOT NULL,
  `year`        SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  -- 开发商用字符串而不是单独一张表：站内没有开发商详情页，
  -- /developers 只需要 GROUP BY 出个数，有索引就够了
  developer     VARCHAR(200)  NOT NULL DEFAULT '',
  -- 真实游玩次数，由玩家把游戏跑起来时累加（POST /api/games/:slug/play）
  plays         INT UNSIGNED  NOT NULL DEFAULT 0,
  players       TINYINT UNSIGNED NOT NULL DEFAULT 1,
  multiplayer   TINYINT(1)    NOT NULL DEFAULT 0,
  netplay_mode  VARCHAR(4)    NOT NULL DEFAULT 'auto',  -- auto / on / off，见 server/src/netplay-auto.js
  players_inferred TINYINT UNSIGNED NULL,               -- 按 ROM 推断的人数（FBNeo 驱动表）
  -- G 币奖励。功能未开放时一律为 0
  coin_reward   INT UNSIGNED  NOT NULL DEFAULT 0,
  -- 没有封面图时的兜底 emoji
  icon          VARCHAR(16)   NOT NULL DEFAULT '🎮',
  cover         VARCHAR(500)  NULL,
  video         VARCHAR(500)  NULL,
  -- 基准简介。后台写什么语言就是什么语言（本站是中文），其余语言拿不到译文时也用它兜底
  description   TEXT          NULL,
  -- 英文简介。非中文访客优先看这个，和 title / title_zh 是同一套路数：
  -- 一个基准 + 一个译文，而不是给八种语言各开一列
  description_en TEXT         NULL,
  -- 按需缓存的其余六种语言的译文（zh-Hans 走 description，en 走 description_en）。
  -- 形状：{"zh-Hant":"…","es":"…","fr":"…","it":"…","de":"…","ja":"…"}。
  -- 每次翻译都用 JSON_SET 增量写，不会因为翻 fr 把已有的 es 覆盖掉。
  -- 后台改写 description / description_en 时清空（mappers.js 的游戏改名回写），
  -- 否则旧译文会和新的基准对不上。来自火山引擎 TranslateText，见 server/src/translate.js
  description_i18n JSON         NULL,
  -- 后台人工校对的逐语言简介，与自动翻译缓存分离；只在该语言 ROM 已绑定时用于独立 SEO 页面。
  description_localized JSON    NULL,
  body_control  TINYINT(1)    NOT NULL DEFAULT 0,
  -- 成人内容标记。前台据此在挂载模拟器之前要求输入出生日期并验证年满 18 岁。
  adult         TINYINT(1)    NOT NULL DEFAULT 0,
  -- 好评聚合（见 game_ratings）。冗余在这里是为了让游戏库直接按好评率排序，
  -- 卡片也不用每次 join 一张会越来越大的明细表。
  -- rating_sum = 好评人数，rating_weight = 总投票人数；匿名半权只用于反刷，不改展示比例。
  -- rating_count 也是总投票人数，保留旧列名以兼容已有游戏列表。
  rating_sum    DECIMAL(12,1)   NOT NULL DEFAULT 0,
  rating_weight DECIMAL(12,1)   NOT NULL DEFAULT 0,
  rating_count  INT UNSIGNED    NOT NULL DEFAULT 0,
  hidden        TINYINT(1)    NOT NULL DEFAULT 0,
  -- 模拟器核心覆盖。NULL = 用平台默认（src/data/platforms.ts 的 core 字段）。
  -- 街机尤其需要：同一个「街机」平台底下，拳皇要 fbneo、街霸2 要 fbalpha2012_cps2、
  -- 有些老游戏只有 mame2003_plus 跑得动，一个平台默认值盖不住。
  core          VARCHAR(32)   NULL,
  -- 逐游戏覆盖运行时（引擎）。NULL = 用平台默认引擎。
  -- 例如 NES 平台默认 jsnes，但某些 ROM 用 EmulatorJS 更兼容，可在此逐游戏指定。
  -- 不是 ENUM：合法性交给 src/emulator/registry.ts 在解析时校验，加新引擎不必改表结构。
  runtime       VARCHAR(32)   NULL,
  -- DOS 启动程序（zip 内相对路径，如 NFS/TNFS.EXE）。
  -- NULL = 交给前端启发式去猜（src/lib/jsdosBundle.ts 的 pickExecutable）
  dos_executable VARCHAR(255)  NULL,
  -- Windows 3.x / 9x 的完整 .jsdos 磁盘镜像需要 DOSBox-X；NULL = 普通 DOSBox。
  dos_backend    VARCHAR(16)   NULL,
  -- PC-98 仍归 DOS 分类；开启后运行时固定以 machine=pc98 从 .fdi 软盘启动。
  dos_pc98       TINYINT(1)    NOT NULL DEFAULT 0,
  -- 可复用的 Windows 客体系统 .jsdos。游戏 ROM 仍是独立 ZIP，运行时作为另一块 FAT 盘挂入。
  -- NULL 保留旧模式：ROM 自己就是已经装好系统与游戏的完整 .jsdos。
  dos_system     VARCHAR(500)  NULL,
  -- 静态 Sockdrive 目录；有值时游戏盘按扇区读取，rom / roms 只作为可回退的完整包保留。
  dos_sockdrive  VARCHAR(500)  NULL,
  dos_extras     TEXT             NULL,  -- 附加文件：一行一个对象 key，加载时并进游戏目录
  dos_extras_label VARCHAR(60)  NULL,  -- 可选附加文件在开始界面上的名字（「隐秘行动」）
  dos_extras_label_en VARCHAR(60) NULL, -- 同上的英文名（Covert Operations）；非中文界面用它
  -- 3x = Program Manager 的 File > Run；9x = 开始菜单的 Run；NULL 兼容旧数据并按 9x 处理。
  dos_windows_version VARCHAR(8) NULL,
  -- 客体系统切入图形模式后等待多少秒再自动运行 dos_executable；不同系统镜像速度不同，不能写死。
  dos_launch_delay SMALLINT UNSIGNED NULL,
  -- 只保存允许的硬件 / 性能 INI 覆盖；[autoexec] 与挂载参数由应用层拒绝。
  dosbox_config_override TEXT NULL,
  -- 这款 DOS 游戏怎么存档（如「按 F2 存档、F3 读档」）。
  -- js-dos 存的是盘上被改过的文件，玩家得先在游戏里存盘；各家存档键不同，只能逐游戏填。
  dos_save_hint  VARCHAR(160)  NULL,
  -- 街机改版包（汉化、修改版）的 FBNeo RomData：写明包名、借用的驱动和整份 ROM 清单，
  -- 让不在驱动表里的 romset 也能跑。见 src/emulator/adapters/emulatorjs.ts。
  arcade_romdata TEXT NULL,
  -- 2 / 4 / 6：触屏只画游戏真正使用的动作键；NULL 按六键兼容旧数据。
  arcade_buttons TINYINT UNSIGNED NULL,
  -- 这款街机游戏需要哪个 BIOS 系统包（neogeo / pgm / …），也就是核心要找的那个 set 名。
  -- 空 = 不知道或不需要。识别不出来时管理员可以手工填；列排在 arcade_buttons
  -- 之后是为了和 migrate 出来的老库列顺序一致（顺序不影响读，但两边不一样会让人怀疑漏了迁移）。
  arcade_bios VARCHAR(32) NULL,
  -- 街机 DIP 开关：实机那组拨码。麻将类游戏出厂是「摇杆」档，不拨到麻将面板就收不到键。
  -- 写法是 `mahjong` 或 `组名=值`（多条逗号分隔），见 src/emulator/dipPlan.ts。
  arcade_dip VARCHAR(200) NULL,
  -- MAME 某些街机的游戏专属 CHD（如 taiko2/nm-002）。它是内容媒体而不是平台 BIOS，
  -- 需要随 ROM 挂到 /roms/<romset>/，所以单独保存为受校验的 JSON 清单。
  arcade_mame_disks JSON NULL,
  -- Flash 的原始舞台显示模式和逐游戏键位；纯鼠标游戏也可以只保存显示模式。
  flash_controls JSON NULL,
  -- Flash 资源是否依赖外部网络。NULL = 尚未核实，不可以当作离线可玩。
  requires_network TINYINT(1) NULL DEFAULT NULL,
  -- 首页「精选」位的排序号。NULL = 不上首页，数字小的排前面。
  -- 一款都没设时，首页那一栏退回按 plays 自动排（见 server/src/content.js 的 loadHome）
  home_rank     SMALLINT UNSIGNED NULL,
  -- 对外的「上线日期」。留空时后端用 created_at 兜底，不用人工编日期
  -- 发布人：后台新建这款游戏的账号，或被导入的玩家投稿的投稿人（users.id）。
  -- 不加外键：games 建在 users 之前（全新库按文件顺序建表）。账号删除后 JOIN 不到就不显示，
  -- 详情页「贡献者」只展示昵称与头像，不下发 id。管理员口令登录没有账号 id，这列留空。
  submitted_by  VARCHAR(40)   NULL,
  added_at      DATE          NULL,
  created_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  UNIQUE KEY uniq_slug (slug),
  -- 下面这几条复合索引对应前台真实的列表查询：
  -- 「最多人玩」「最新上架」「按名称」，以及带平台筛选的同样三种排序。
  -- 把 hidden 放在第一列，是因为前台**每一条**查询都带 hidden = 0。
  KEY idx_pub_plays    (hidden, plays DESC),
  KEY idx_pub_added    (hidden, added_at DESC),
  KEY idx_pub_title    (hidden, title),
  KEY idx_platform     (hidden, platform, plays DESC),
  KEY idx_developer    (hidden, developer),
  KEY idx_multiplayer  (hidden, multiplayer, plays DESC),
  KEY idx_coin         (hidden, coin_reward),
  -- 首页精选位：只有寥寥几行 home_rank 非空，这条索引让首页那一次查询不用扫全表
  KEY idx_home_rank    (hidden, home_rank)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 平台级 BIOS ----------
-- Neo Geo 这类平台必须有 BIOS 才能启动（拳皇、合金弹头都要 neogeo.zip），
-- 而同一个 BIOS 是整个平台共用的，挂在每一款游戏上纯属重复。
-- 这里只存对象存储的 key，文件本身和 ROM 一样放在 R2。
CREATE TABLE IF NOT EXISTS platform_bios (
  platform    VARCHAR(20)  NOT NULL,
  object_key  VARCHAR(500) NOT NULL,
  updated_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (platform)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 站点设置（按 name 保存少量站点级数据库状态） ----------
-- notice 是 JSON 文本；翻译额度计数等键按各自消费者约定保存，不把表级 schema 绑到单一格式。
CREATE TABLE IF NOT EXISTS site_settings (
  name       VARCHAR(64) NOT NULL,
  value      TEXT        NOT NULL,
  updated_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 开发商资料 ----------
-- 开发商本身不是独立实体：名单是从 games.developer 那一列 GROUP BY 出来的
-- （一款游戏可以写多家，用逗号分隔）。这张表只存**人工补充**的那部分资料，
-- 一行都没有也不影响开发商列表页 —— 那时每家仍旧显示代表作封面。
--
-- 主键就用开发商名字本身，跟 games.developer 里写的完全一致（大小写与排序
-- 走 utf8mb4_unicode_ci，和那一列同一套规则，JOIN 才对得上）。不另发 id 的原因：
-- games 那边存的就是名字，多一层 id 就要多一张映射表和一套改名同步逻辑。
-- 代价是改名等于换主键，所以后台的改名做成「新建一行 + 删旧行」。
CREATE TABLE IF NOT EXISTS developers (
  name            VARCHAR(120)  NOT NULL,
  -- 对象存储 key 或完整 URL，语义和 games.cover 一致（见 romUrlForKey）
  logo            VARCHAR(500)  NOT NULL DEFAULT '',
  description     TEXT          NULL,
  -- 留空时所有非中文语种回退到上面那段中文，和 games.description_en 同一套规则
  description_en  TEXT          NULL,
  homepage        VARCHAR(300)  NOT NULL DEFAULT '',
  updated_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 首页特别鸣谢 / 友情链接 ----------
-- 图片友链沿用经典 88×31 比例；这里存对象存储 key 或完整 URL，真正的图片仍放 R2。
-- image 为空就是文字友链。保留 enabled 而不是靠删除下线，临时撤下后可以原样恢复。
CREATE TABLE IF NOT EXISTS friend_links (
  id          BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(80)      NOT NULL,
  url         VARCHAR(500)     NOT NULL,
  image       VARCHAR(500)     NOT NULL DEFAULT '',
  sort_order  SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  enabled     TINYINT(1)       NOT NULL DEFAULT 1,
  created_at  TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  -- 首页一次只取启用项，并按人工顺序稳定排列
  KEY idx_friend_links_public (enabled, sort_order, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 友情链接埋点（双向：我们带出去 / 对方带进来） ----------
-- 记的是「人」不是「次」：主键带 day + identity，每人每天每条链接每个方向只记一次。
-- 身份是 HMAC 摘要，不存明文 IP（同 game_plays，见 src/playcount.js）。
CREATE TABLE IF NOT EXISTS friend_link_hits (
  link_id   BIGINT UNSIGNED NOT NULL,
  -- 'o' = 出站（首页鸣谢位被点），'i' = 入站（从对方站点过来）
  direction CHAR(1)  CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  day       DATE     NOT NULL,
  -- HMAC-SHA256 的 base64url，固定 43 个字符
  identity  CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  hit_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (link_id, direction, day, identity),
  -- 按天清理旧数据用；不建的话 DELETE ... WHERE day < ? 会全表扫
  KEY idx_flh_day (day),
  CONSTRAINT fk_flh_link FOREIGN KEY (link_id) REFERENCES friend_links(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ---------- 游戏 × 类型 ----------
-- genre_id 取值见 src/data/genres.ts（'action' / 'rpg' / 'puzzle' …）
-- 两个方向的索引都要：按游戏取它的类型（主键），按类型筛游戏（idx_genre）
CREATE TABLE IF NOT EXISTS game_genres (
  game_id   BIGINT UNSIGNED NOT NULL,
  genre_id  VARCHAR(20)     NOT NULL,
  PRIMARY KEY (game_id, genre_id),
  KEY idx_genre (genre_id, game_id),
  CONSTRAINT fk_gg_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 游戏 × 标签 ----------
-- 标签是后台自由填写的，不做成独立的 tags 表：没有标签详情页，
-- 也不需要重命名标签，一张关联表足够，还省一次 join
CREATE TABLE IF NOT EXISTS game_tags (
  game_id  BIGINT UNSIGNED NOT NULL,
  tag      VARCHAR(60)     NOT NULL,
  PRIMARY KEY (game_id, tag),
  KEY idx_tag (tag, game_id),
  CONSTRAINT fk_gt_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 搜索倒排索引 ----------
-- token -> 游戏，带来源权重。由 server/src/search.js 生成，后台增删改游戏时同步维护，
-- 全量重建用 `npm run backfill-search`。
--
-- 为什么不用 FULLTEXT：中文得靠 ngram 解析器，那是 MySQL 5.7+ 独有的（MariaDB 没有），
-- 用了就把部署绑死在特定数据库上；而且拼音、首字母、繁简互通塞不进 FULLTEXT。
-- 主键放 (token, game_id)，查询按 token 前缀走主键，几万款游戏也是毫秒级。
CREATE TABLE IF NOT EXISTS game_search_tokens (
  token    VARCHAR(32)     NOT NULL,
  game_id  BIGINT UNSIGNED NOT NULL,
  -- 来源权重：原名/译名 100、别名 80、拼音 60、开发商 40、标签 30
  weight   SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  PRIMARY KEY (token, game_id),
  KEY idx_game (game_id),
  CONSTRAINT fk_gst_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 游戏 × ROM 文件 ----------
-- lang 为语言代码（'zh-Hans' / 'zh-Hant' / 'en' / 'ja'），
-- 特殊值 '*' 表示不分语言的通用 ROM —— v1 里这是 games.rom 那一列，
-- 和按语言的 roms JSON 各存一半，两边判断逻辑经常对不上，这里合成一张表。
-- object_key 是 R2 里的对象键，如 roms/nes/contra.zip
-- 游戏删除后保留清理清单，R2 暂时不可用时仍可在重启后继续处理。
CREATE TABLE IF NOT EXISTS game_asset_cleanup (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  assets       JSON NOT NULL,
  attempts     INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  lease        CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lease_until  DATETIME NULL,
  created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_game_asset_cleanup_due (next_attempt, lease_until)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS game_roms (
  game_id    BIGINT UNSIGNED NOT NULL,
  lang       VARCHAR(10)     NOT NULL DEFAULT '*',
  object_key VARCHAR(500)    NOT NULL,
  -- 同语言备用地址；主地址失效或暂时不可达时先切到这里，再考虑跨语言回退。
  backup_key VARCHAR(500)    NULL,
  -- 同一 ZIP 可绑定多个语言槽，各槽从自己的 BAT / EXE 等入口启动；NULL 回退 games.dos_executable。
  dos_executable VARCHAR(255) NULL,
  -- 各语言光盘校验不同，挂盘命令必须跟着 ROM 语言槽保存，不能共用 games 上的配置。
  dos_startup_commands TEXT NULL,
  -- 多语言 Windows 游戏各自的流式盘；不能共用 games.dos_sockdrive 后误挂另一语言内容。
  dos_sockdrive VARCHAR(500) NULL,
  -- Flash 多文件包的相对依赖路径；入口 SWF 用 object_key，客户端按目录相对路径取其余文件。
  bundle_assets JSON NULL,
  -- 主 SWF 在包目录中的相对路径；主文件在子目录时，API 需用它重建正确的相对资源基准。
  bundle_entry VARCHAR(500) NULL,
  PRIMARY KEY (game_id, lang),
  -- 后台「ROM 存储」页要反查「这个文件绑给了哪款游戏」
  KEY idx_object_key (object_key(191)),
  CONSTRAINT fk_gr_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- PSP / PS1 ISO → CHD 后台转换任务 ----------
-- 源 ISO 已由浏览器分片上传到 R2；这里只记对象身份和状态，不把大文件塞进数据库。
-- source_etag 是防拼包护栏：任务真正下载时用 If-Match 钉住创建任务时看到的那一代对象。
CREATE TABLE IF NOT EXISTS psp_conversion_jobs (
  id                   CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  -- 沿用已上线的任务表，旧任务默认 PSP；PS1 必须单独用 createcd，不能误走 createdvd。
  disc_platform        VARCHAR(8) NOT NULL DEFAULT 'psp',
  source_key           VARCHAR(500) NOT NULL,
  target_key           VARCHAR(500) NOT NULL,
  source_size          BIGINT UNSIGNED NOT NULL,
  source_etag          VARCHAR(160) NOT NULL,
  -- 创建任务时目标对象的 ETag；空串表示当时不存在。发布前后二次比较，避免覆盖并发上传。
  target_etag_before   VARCHAR(160) NOT NULL DEFAULT '',
  output_size          BIGINT UNSIGNED NULL,
  -- complete 成功后立即记住最终对象身份；服务重启可直接收尾，不必重新压缩覆盖一遍。
  output_etag          VARCHAR(160) NULL,
  -- slug 能改，真正自动绑定必须钉住创建任务时解析到的数字主键。
  game_id              BIGINT UNSIGNED NULL,
  game_slug            VARCHAR(120) NULL,
  lang                 VARCHAR(10) NULL,
  expected_current_key VARCHAR(500) NOT NULL DEFAULT '',
  allow_overwrite      TINYINT(1) NOT NULL DEFAULT 0,
  actor_id             VARCHAR(40) NULL,
  status               VARCHAR(24) NOT NULL DEFAULT 'queued',
  progress             TINYINT UNSIGNED NOT NULL DEFAULT 0,
  bound                TINYINT(1) NOT NULL DEFAULT 0,
  -- 0=保留、1=已删、2=清扫器已领取；2 防止“点击重试”和 24 小时清扫同时动同一份源。
  source_deleted       TINYINT UNSIGNED NOT NULL DEFAULT 0,
  message              VARCHAR(500) NULL,
  error                VARCHAR(1000) NULL,
  -- 未完成的 R2 multipart 也要落盘；进程崩溃后先 abort，不能默默留下收费分片。
  upload_id            VARCHAR(2048) NULL,
  upload_marker        VARCHAR(500) NULL,
  upload_parts         JSON NULL,
  created_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  completed_at         TIMESTAMP NULL,
  UNIQUE KEY uniq_psp_source (source_key(191)),
  KEY idx_psp_jobs_queue (status, created_at),
  KEY idx_psp_jobs_target (target_key(191)),
  KEY idx_psp_jobs_game_id (game_id, lang, created_at),
  KEY idx_psp_jobs_game (game_slug, lang, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 大型 Windows ZIP → Sockdrive 后台转换任务 ----------
-- 元数据文件最后发布，所以 publish_started + 公开 sockdrive.metaj 可以在进程重启后安全恢复收尾。
CREATE TABLE IF NOT EXISTS sockdrive_conversion_jobs (
  id                  CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  source_key          VARCHAR(500) NOT NULL,
  source_size         BIGINT UNSIGNED NOT NULL,
  source_etag         VARCHAR(160) NOT NULL,
  game_id             BIGINT UNSIGNED NOT NULL,
  game_slug           VARCHAR(120) NOT NULL,
  -- NULL 是升级前的全局任务；新任务按 game_roms.lang 精确绑定对应语言槽。
  lang                VARCHAR(10) NULL,
  executable          VARCHAR(500) NOT NULL,
  -- 用户提交的入口保持不变以便创建请求幂等；这里保存 ZIP 中唯一解析出的实际相对路径，供重启恢复和最终绑定。
  resolved_executable VARCHAR(500) NULL,
  -- 转换开始时的默认 EXE；最终绑定时与 Sockdrive 目录一起 CAS，避免覆盖管理员中途改的新配置。
  expected_executable VARCHAR(500) NOT NULL DEFAULT '',
  -- 语言槽在转换期间换了完整回退包时拒绝自动绑定，避免新 ROM 误配旧流式盘。
  expected_object_key VARCHAR(500) NOT NULL DEFAULT '',
  -- 浏览器已经上传并校验过的完整 ROM 回退包（新内容为明文，历史包可仍是 8BG）；完成时与流式盘一起原子绑定。
  target_object_key   VARCHAR(500) NOT NULL DEFAULT '',
  version             VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  target_prefix       VARCHAR(500) NOT NULL,
  expected_sockdrive  VARCHAR(500) NOT NULL DEFAULT '',
  encoding            VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'br',
  actor_id            VARCHAR(40) NULL,
  status              VARCHAR(24) NOT NULL DEFAULT 'queued',
  progress            TINYINT UNSIGNED NOT NULL DEFAULT 0,
  output_bytes        BIGINT UNSIGNED NULL,
  output_files        INT UNSIGNED NULL,
  metadata_etag       VARCHAR(160) NULL,
  range_count         INT UNSIGNED NULL,
  publish_started     TINYINT(1) NOT NULL DEFAULT 0,
  bound               TINYINT(1) NOT NULL DEFAULT 0,
  -- 0=保留、1=已删、2=清扫器已领取；失败源保留 24 小时供重试。
  source_deleted      TINYINT UNSIGNED NOT NULL DEFAULT 0,
  message             VARCHAR(500) NULL,
  error               VARCHAR(1000) NULL,
  created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  completed_at        TIMESTAMP NULL,
  UNIQUE KEY uniq_sockdrive_source (source_key(191)),
  UNIQUE KEY uniq_sockdrive_target (target_prefix(191)),
  KEY idx_sockdrive_jobs_queue (status, created_at),
  KEY idx_sockdrive_jobs_game_lang (game_id, lang, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 开放平台沙箱 ROM 样本 ----------
-- 每个平台至多一款，且只由站长选可供第三方测试的游戏。
-- 不按应用分别选：否则反复建应用就能把整库拼出来。
CREATE TABLE IF NOT EXISTS open_rom_samples (
  platform VARCHAR(20) NOT NULL PRIMARY KEY,
  game_id  BIGINT UNSIGNED NOT NULL,
  UNIQUE KEY uniq_sample_game (game_id),
  CONSTRAINT fk_ors_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 游玩去重名单 ----------
-- games.plays 这个数字的来源。一个身份对一款游戏只有一行，主键就是去重规则本身：
-- 重复上报会撞唯一键，直接被数据库挡掉，不需要应用层「先查再写」（那中间有并发窗口）。
--
--   kind = 'u'  identity = HMAC(账号 id)    已登录：换设备换 IP 都算同一个人
--   kind = 'i'  identity = HMAC(客户端 IP)  未登录
--
-- identity 存的是摘要不是明文 —— 库被拖走也反查不回具体 IP（密钥在 .env 里）。
-- ⚠️ 必须是 ascii_bin：base64url 区分大小写，用默认的 utf8mb4_unicode_ci 的话
--    'aB…' 和 'Ab…' 会被当成同一个人，不同的人互相顶掉。
CREATE TABLE IF NOT EXISTS game_plays (
  game_id   BIGINT UNSIGNED NOT NULL,
  -- 'u' = 账号，'i' = IP
  kind      CHAR(1)  CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  -- HMAC-SHA256 的 base64url，固定 43 个字符
  identity  CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  played_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (game_id, kind, identity),
  CONSTRAINT fk_gp_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 游戏启动漏斗（第一方、90 天） ----------
-- 一次详情页访问用 visit_id 串起来；每次点「开始」再生成 attempt_id。
-- 不保存 IP / UA：国家由后端在写入时解析，足够定位区域性 CDN / R2 故障。
-- 唯一键既挡浏览器重试，也避免 StrictMode 或重复回调把同一阶段算两遍。
CREATE TABLE IF NOT EXISTS game_startup_events (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  game_id     BIGINT UNSIGNED NOT NULL,
  visit_id    VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt_id  VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  event       VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  runtime     VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  platform    VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  country     CHAR(2) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'XX',
  elapsed_ms  INT UNSIGNED NULL,
  detail      VARCHAR(160) NULL,
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_startup_event (visit_id, attempt_id, event),
  KEY idx_startup_time (created_at),
  KEY idx_startup_game_time (game_id, created_at),
  KEY idx_startup_runtime_time (runtime, created_at),
  KEY idx_startup_country_time (country, created_at),
  CONSTRAINT fk_startup_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ROM 上传阶段聚合样本，保留 30 天；不记录账号、IP、UA、文件名、ROM key 或精确文件大小。
CREATE TABLE IF NOT EXISTS rom_upload_metrics (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  upload_id         CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  size_band         VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  upload_mode       VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  outcome           VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  error_class       VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'other',
  device_class      VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'unknown',
  network_type      VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'unknown',
  region            VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'UNKNOWN',
  duration_ms       INT UNSIGNED NOT NULL,
  prepare_ms        INT UNSIGNED NULL,
  first_part_ms     INT UNSIGNED NULL,
  transfer_ms       INT UNSIGNED NULL,
  finalize_ms       INT UNSIGNED NULL,
  measured_mbps     DECIMAL(9,2) NULL,
  concurrency       TINYINT UNSIGNED NULL,
  server_wait_ms    DECIMAL(8,1) NULL,
  hash_wait_ms      DECIMAL(8,1) NULL,
  resumed           TINYINT UNSIGNED NOT NULL DEFAULT 0,
  created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_rom_upload_metric (upload_id),
  KEY idx_rom_upload_time (created_at),
  KEY idx_rom_upload_group (created_at, size_band, upload_mode, region)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 启动失败 / 超时 / 慢启动的诊断包（后台「错误诊断」页），保留 30 天，不存 IP / 完整 UA / ROM 地址
CREATE TABLE IF NOT EXISTS game_startup_diagnostics (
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
  hotfix_ids VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  -- 来源：'' 普通访客；bot 确认是自动化客户端；suspect 疑似（server/src/startup-diagnostics.js classifyAutomation）
  cohort VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_startup_diag (visit_id, attempt_id, event),
  KEY idx_diag_time (created_at),
  KEY idx_diag_sig_time (signature, created_at),
  KEY idx_diag_game_time (game_id, created_at),
  CONSTRAINT fk_startup_diag_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- AI 临时修补（server/src/ai-hotfix.js） ----------
-- MiniMax 对聚集的启动故障分诊后，只能从 shared/hotfix.js 的白名单里挑退路（换核心、改走主站、关引擎缓存……）；
-- 动作与作用范围存 JSON 文本，生效中的由 /api/hotfixes 下发给浏览器。到期 / 撤销 / 已固化都留着记录。
CREATE TABLE IF NOT EXISTS ai_hotfixes (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 合集浏览量（多少人看过，按人去重） ----------
-- 和 game_plays 是同一套身份规则（见 src/playcount.js）：
--   kind = 'u'  identity = HMAC(账号 id)    已登录：换设备换 IP 都算同一个人
--   kind = 'i'  identity = HMAC(客户端 IP)  未登录
--
-- 为什么是「多少人看过」而不是累计次数：合集没有「游戏跑起来」那种硬信号，
-- 浏览就是打开页面 —— 不去重的话刷新、预取和爬虫就能把数字堆到四位数。
-- 站长 2026-09-07 拍板取去重语义。
--
-- ⚠️ identity 必须是 ascii_bin，理由同 game_plays：base64url 区分大小写，
--    用 utf8mb4_unicode_ci 的话 'aB…' 和 'Ab…' 会被当成同一个人、互相顶掉。
--
-- ⚠️ **作者本人的浏览不入库**（在 routes/collections.js 里拦掉），所以这张表的
--    行数就是「除作者以外多少人看过」。别在读的时候再去减作者，减不出来 ——
--    表里根本没有那一行。

-- ---------- 博客文章 ----------
CREATE TABLE IF NOT EXISTS posts (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  slug        VARCHAR(120)  NOT NULL,
  title       VARCHAR(300)  NOT NULL,
  -- 标题的七种非简体语言译文。文章标题只有中文一份（games 还有个英文原名 title 可用，
  -- 文章没有），不存这一列的话八种语言的博客列表标题会完全相同 —— 那正是 GSC 把
  -- /fr/blog 判成重复页的原因。zh-Hant 走 OpenCC，其余走火山，都在发布时预生成。
  title_i18n  JSON          NULL,
  excerpt     TEXT          NULL,
  -- 文章没有英文版（和游戏不同，post 整个就没出过多语言），按需翻译缓存全在这两个 JSON 列里。
  -- excerpt 用作列表卡片预览，content 是详情页 Markdown 正文。后台改 excerpt / content 时清空缓存
  -- （见 posts-repo.js），否则旧译文会和新的基准对不上。
  -- 翻译按段落（双换行）分块写到 content_i18n[lang]（详见 server/src/translate.js 的 translateMarkdown）。
  excerpt_i18n JSON         NULL,
  content     MEDIUMTEXT    NOT NULL,
  content_i18n JSON         NULL,
  icon        VARCHAR(16)   NOT NULL DEFAULT '📝',
  author      VARCHAR(120)  NOT NULL DEFAULT '',
  `date`      DATE          NULL,
  published   TINYINT(1)    NOT NULL DEFAULT 0,
  created_at  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_post_slug (slug),
  -- 前台列表：已发布的按日期倒序
  KEY idx_pub_date (published, `date` DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS post_tags (
  post_id  BIGINT UNSIGNED NOT NULL,
  tag      VARCHAR(60)     NOT NULL,
  PRIMARY KEY (post_id, tag),
  KEY idx_post_tag (tag, post_id),
  CONSTRAINT fk_pt_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 用户 ----------
CREATE TABLE IF NOT EXISTS users (
  id            VARCHAR(40)   NOT NULL PRIMARY KEY,
  email         VARCHAR(200)  NOT NULL,
  nickname      VARCHAR(60)   NOT NULL,
  avatar        VARCHAR(16)   NOT NULL DEFAULT '🕹️',
  password_hash VARCHAR(200)  NOT NULL,
  coins         INT UNSIGNED  NOT NULL DEFAULT 0,
  role          ENUM('user','volunteer','admin')    NOT NULL DEFAULT 'user',
  status        ENUM('active','banned') NOT NULL DEFAULT 'active',
  -- 出生日期（成人内容年龄验证）。填一次就锁定：应用层只在 birth_date IS NULL 时写入，
  -- 填错由管理员在后台清掉再重填。满不满 18 不另存布尔列 —— 每次按今天现算，
  -- 到生日当天自动放行，不需要定时任务。
  birth_date    DATE          NULL DEFAULT NULL,
  -- 令牌版本。JWT 是无状态的，签出去就收不回来 —— 「退出所有设备」和「改完密码踢掉旧会话」
  -- 都靠把这个数 +1 实现：带旧版本号的令牌在 requireUser 里当场作废。
  -- 详见 src/auth.js 的 signToken 注释。
  token_version INT UNSIGNED  NOT NULL DEFAULT 0,
  -- 邮箱最近一次被证明归本人的时刻（验证码 / Google / Microsoft / Apple / 换绑验码）。
  -- NULL = 不知道：2026-11-17 之前 /register 不验邮箱就建带密码的号，攻击者可以抢注别人的邮箱。
  -- 这种行的主人第一次用验证码或第三方登录时，应用层清掉那份来历不明的密码并作废旧令牌（routes/auth.js）。
  -- 老库加列时 migrate.mjs 只回填能证明验过的行（无密码 / 注册验码上线后新建的），其余留 NULL。
  email_verified_at DATETIME  NULL DEFAULT NULL,
  -- 个人中心选中的称号（游戏 slug）；NULL 或已失去该称号时，评论显示名次最高的一个。
  title_slug    VARCHAR(120)  NULL DEFAULT NULL,
  created_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_email (email),
  KEY idx_role (role, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 志愿者独立内容库 ----------
-- 不往 games / posts 主表加 owner_id：公开站点有很多条主库查询，任何一条漏条件都会泄漏草稿。
-- 独立表让公开读取从结构上碰不到志愿者内容；同一个 slug 也能同时存在于主库和不同志愿者库。
CREATE TABLE IF NOT EXISTS volunteer_games (
  owner_id  VARCHAR(40)  NOT NULL,
  slug      VARCHAR(120) NOT NULL,
  payload   JSON         NOT NULL,
  created_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (owner_id, slug),
  KEY idx_volunteer_games_owner_time (owner_id, updated_at DESC),
  CONSTRAINT fk_volunteer_games_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS volunteer_posts (
  owner_id  VARCHAR(40)  NOT NULL,
  slug      VARCHAR(120) NOT NULL,
  payload   JSON         NOT NULL,
  created_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (owner_id, slug),
  KEY idx_volunteer_posts_owner_time (owner_id, updated_at DESC),
  CONSTRAINT fk_volunteer_posts_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 应用中心 ----------
-- 一张表管三个模块：kind=sdk 官方 SDK、kind=app APP 下载、kind=community 社区上架。
-- 下载方式二选一：download_url 填外链，或把安装包传 R2 后把 key 存进同一列。
-- submitter_name / submitter_contact 只给社区条目用（上架时记一笔是谁提交的）。
CREATE TABLE IF NOT EXISTS apps (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind            ENUM('sdk','app','community') NOT NULL,
  name            VARCHAR(120)  NOT NULL,
  platform        VARCHAR(40)   NOT NULL DEFAULT '',
  version         VARCHAR(40)   NULL,
  description     TEXT           NULL,
  download_url    VARCHAR(500)  NULL,
  icon            VARCHAR(200)  NULL,
  sort_order      SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  published       TINYINT(1)    NOT NULL DEFAULT 1,
  submitter_name  VARCHAR(80)   NULL,
  submitter_contact VARCHAR(200) NULL,
  created_at      TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_apps_kind_published (kind, published, sort_order)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 稍后玩（v1 叫「收藏」）----------
-- 改用 game_id 外键：删游戏时数据库自己级联，不再需要应用层去清孤儿行
CREATE TABLE IF NOT EXISTS favorites (
  user_id    VARCHAR(40)     NOT NULL,
  game_id    BIGINT UNSIGNED NOT NULL,
  -- 毫秒精度。秒级 TIMESTAMP 会让同一秒里连点几款游戏的记录时间戳完全相同，
  -- 「最新在前」的排序就变成随机的了
  created_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, game_id),
  KEY idx_fav_user_time (user_id, created_at DESC),
  KEY idx_fav_game (game_id),
  CONSTRAINT fk_fav_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_fav_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 最近游玩 ----------
CREATE TABLE IF NOT EXISTS recents (
  user_id   VARCHAR(40)     NOT NULL,
  game_id   BIGINT UNSIGNED NOT NULL,
  -- 同 favorites：秒级精度下，快速连开几款游戏会挤在同一个时间戳上，
  -- 结果既排不出先后，「只保留最近 12 条」还会把刚玩的那款当成旧记录删掉
  played_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, game_id),
  KEY idx_recent_user_time (user_id, played_at DESC),
  KEY idx_recent_game (game_id),
  CONSTRAINT fk_recent_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_recent_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 游戏贡献者：有账号的玩家（详情页「贡献者」） ----------
-- game_plays 只存 HMAC 摘要，反查不出是谁 —— 那是刻意的（见 playcount.js），总人数仍以它为准。
-- 这张表只记**登录玩家**对某款游戏的首玩 / 最近一次，用来在详情页画玩家头像
-- （有分数排行时按排行，没有就按最近游玩）。recents 每人只留 12 条，不能拿来当名单。
CREATE TABLE IF NOT EXISTS game_players (
  game_id         BIGINT UNSIGNED NOT NULL,
  user_id         VARCHAR(40)     NOT NULL,
  first_played_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_played_at  TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (game_id, user_id),
  KEY idx_game_players_recent (game_id, last_played_at DESC),
  KEY idx_game_players_user (user_id),
  CONSTRAINT fk_game_players_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
  CONSTRAINT fk_game_players_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 游戏贡献者：多语言维护人 ----------
-- 有账号的后台成员新增或更换了某个 ROM 语言槽时记一笔（games-repo.js 的 writeRelations）。
-- 一人一语言一行；同一个人维护多种语言就有多行。槽位被删掉不回收记录：做过的维护仍算数。
CREATE TABLE IF NOT EXISTS game_maintainers (
  game_id    BIGINT UNSIGNED NOT NULL,
  lang       VARCHAR(16)     NOT NULL,
  user_id    VARCHAR(40)     NOT NULL,
  created_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (game_id, lang, user_id),
  KEY idx_game_maintainers_user (user_id),
  CONSTRAINT fk_game_maintainers_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
  CONSTRAINT fk_game_maintainers_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================================================
-- 完成。库是空的，自检：
--   SELECT table_name, table_rows FROM information_schema.TABLES
--     WHERE table_schema = '8bitgo' ORDER BY table_name;
--
-- 管理员账号建不了（需要 bcrypt 哈希）：先在网站上注册，然后
--   UPDATE users SET role='admin' WHERE email='你的邮箱';
-- ============================================================

-- ---------- 云存档 ----------
-- ⚠️ 这张表以前只写在 schema.sql（v1 那份）里，v2 漏了 —— 于是任何按 v2 建的新库都没有它，
-- 症状是站点一切正常，只有玩家点「云端存档」的那一刻 /api/saves 全部 500，
-- 而后台和前台都看不出任何异常。补在这里，老库靠 scripts/migrate.mjs 的同名补丁补上。
--
-- 存档跟着账号走（必须登录）。没登录的用户不进这张表 —— 他们的存档在浏览器里或者是下载的文件。
-- runtime 区分引擎：emulatorjs 是内存快照，jsdos 是 DOS 文件系统的变更包，两者不能互换。
-- game_slug 允许 `local:文件名` 这种形式（玩家自己上传的 ROM 没有 slug），所以不做外键。
CREATE TABLE IF NOT EXISTS saves (
  user_id    VARCHAR(40)      NOT NULL,
  runtime    VARCHAR(24)      NOT NULL,
  game_slug  VARCHAR(160)     NOT NULL,
  -- 存档位。0 是主存档，DOS 只用 0；快照式引擎以后可以做多格
  slot       TINYINT UNSIGNED NOT NULL DEFAULT 0,
  size       INT UNSIGNED     NOT NULL,
  -- MEDIUMBLOB 上限 16MB，接口层再卡到 SAVE_MAX_BYTES（默认 10MB）
  data       MEDIUMBLOB       NOT NULL,
  -- 客户端生成的不可预测版本；PUT 带父版本，防止两台设备把新进度互相覆盖
  revision   VARCHAR(80)      NULL,
  -- 记下当前版本基于哪个版本生成；同版本重试还要匹配父版本和内容才算幂等
  parent_revision VARCHAR(80) NULL,
  created_at TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, runtime, game_slug, slot),
  INDEX idx_saves_user_time (user_id, updated_at),
  CONSTRAINT fk_saves_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Flash 游戏自己的在线存档 ----------
-- 这和上面的 Ruffle SharedObject 快照是两套东西：旧游戏会分别提交 profile/data，
-- 但读取页只要看见 profile 就允许点击。把两半拆成两行会暴露“只有人物信息、没有进度”的坏档，
-- 所以一槽一行、两份 JSON 在同一个事务里覆盖，读取时永远只会拿到完整的一对。
CREATE TABLE IF NOT EXISTS flash_save_slots (
  user_id       VARCHAR(40)      NOT NULL,
  game_slug     VARCHAR(160)     NOT NULL,
  slot          TINYINT UNSIGNED NOT NULL,
  profile_json  JSON             NOT NULL,
  data_json     JSON             NOT NULL,
  size          INT UNSIGNED     NOT NULL,
  revision      INT UNSIGNED     NOT NULL DEFAULT 1,
  created_at    TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, game_slug, slot),
  INDEX idx_flash_save_user_time (user_id, updated_at),
  CONSTRAINT fk_flash_save_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- AGI2 游戏的在线存档（key → value） ----------
-- 第二代兼容桥（Kingdom Rush Frontiers 那种）一次写一个 key→value，key 固定 slot1~3。
-- 和上面 flash_save_slots 分表：成对槽要求「两个 JSON 一起覆盖」，key→value 是
-- 「一个对象就是一份完整档」，硬塞进一张表会让两条读路径都长出方言分支。
-- ⚠️ 读取时必须只输出 slot1~3：真 Armor 服务当年会在 keys 里塞
-- kingdomRushPremiumContentEnabled，等于 2 就解锁付费内容，白名单是唯一不会忘的防法。
CREATE TABLE IF NOT EXISTS flash_save_kv (
  user_id       VARCHAR(40)      NOT NULL,
  game_slug     VARCHAR(160)     NOT NULL,
  save_key      VARCHAR(64)      NOT NULL,
  value_json    JSON             NOT NULL,
  size          INT UNSIGNED     NOT NULL,
  revision      INT UNSIGNED     NOT NULL DEFAULT 1,
  created_at    TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, game_slug, save_key),
  INDEX idx_flash_save_kv_user_time (user_id, updated_at),
  CONSTRAINT fk_flash_save_kv_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 在线存档的写入代次（写入并发控制） ----------
-- R01 的落点：存档请求可能被网络拖到「更晚的一次保存之后」才到达，而 upsert 只认
-- 「谁来谁覆盖」—— 于是一份基于旧状态的档会把新档盖掉，玩家看到进度倒退。
--
-- 这张表记两件事：
--   revision   —— 这个槽**历史最高**的版本号。写和删都 +1，所以删除不会让版本号回到 1
--                 （ABA：删掉再存，旧的 expectedRevision 依然对不上，迟到的写照样被拒）。
--   last_op_id —— 最后一次成功应用的客户端操作 ID。同一个 ID 再送一次 = 重试，
--                 直接回当前版本、不重复写（客户端超时重试是常态，不能变成双写）。
--
-- 每 (账号, 游戏, 槽) 一行，一个账号最多几行，可以忽略体量。
-- save_key 复用以兼容两代方言：AGI1 是 "0"/"1"/"2"，AGI2 是 "slot1"~"slot3"。
CREATE TABLE IF NOT EXISTS flash_save_seqs (
  user_id       VARCHAR(40)      NOT NULL,
  game_slug     VARCHAR(160)     NOT NULL,
  save_key      VARCHAR(64)      NOT NULL,
  revision      INT UNSIGNED     NOT NULL DEFAULT 0,
  last_op_id    VARCHAR(64)      NULL,
  updated_at    TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, game_slug, save_key),
  CONSTRAINT fk_flash_save_seqs_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 邮箱验证码 ----------
-- 登录 / 换绑邮箱 / 注销账号共用这张表，purpose 区分用途，逻辑全在 src/codes.js。
--
-- 为什么不放内存：pm2 重启会把所有待验证的码清空，用户刚收到信、回来填却被告知「已过期」；
-- 多实例部署时发码的实例和验码的实例不是同一个，登录会随机失败一半。
--
-- 为什么存哈希不存明文：一次 mysqldump 泄露就等于把所有人（含管理员）的账号送出去。
-- 哈希拌了 email + purpose，单看哈希值没法拿去别的邮箱或用途上重放。
--
-- 时间用 epoch 毫秒的 BIGINT，不用 TIMESTAMP：应用层判过期、数据库判清理，
-- 两边各用各的时钟 / 时区是很容易踩的坑，统一交给应用时钟最省心。
CREATE TABLE IF NOT EXISTS login_codes (
  email      VARCHAR(200)     NOT NULL,
  purpose    VARCHAR(16)      NOT NULL,
  -- 换绑 / 注销时绑到具体用户：不绑的话，A 拿自己那封「换绑到 x@y」的码
  -- 就能去把 B 的账号也换绑成 x@y。登录用途下为 NULL（那会儿还没有用户）。
  -- 不设外键：登录码没有用户可指，而删用户时也不该因为这张表而失败。
  user_id    VARCHAR(40)      NULL,
  code_hash  CHAR(64)         NOT NULL,
  -- 错误次数。6 位数字共 100 万种，不限次数等于可以直接爆破进任意账号
  tries      TINYINT UNSIGNED NOT NULL DEFAULT 0,
  expires_at BIGINT UNSIGNED  NOT NULL,
  sent_at    BIGINT UNSIGNED  NOT NULL,
  PRIMARY KEY (email, purpose),
  KEY idx_codes_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 评论（游戏 + 博客文章共用一张表） ----------
-- 登录评论关联用户；游客评论 user_id 为空且必须先经后台审核，账号注销时只级联删除登录评论。
--
-- 宿主是**游戏或文章二选一**，所以 game_id / post_id 都可空，恰好有一个非空：
--   game_id 非空 = 挂在某款游戏下（游戏详情页侧栏）
--   post_id 非空 = 挂在某篇博客文章下（文章详情页右侧栏）
-- 表名仍叫 game_comments（历史原因），但语义已经是「站内评论」——
-- 两个宿主的读写走同一套路由（见 routes/comments.js），后台也在同一个列表里审。
-- ⚠️ 应用层必须保证恰好设一个，数据库这一层没有 CHECK（MySQL 5.7 会忽略它）。
--
-- 三种「不可见」是三件不同的事，不能合成一个状态位：
--   hidden     后台隐藏 —— 管理员判断内容不合适，前台不再显示，随时能恢复
--   pending_review 游客评论待审核 —— 后台通过后才公开
--   deleted_at 作者自己删的（或管理员清理）—— 软删除，后台仍看得到原文，方便处理纠纷
--   三个状态都没有 = 正常可见
-- 真删除只在「删游戏 / 删文章 / 删账号」时由外键级联发生。
--
-- country 是**发表那一刻的快照**，不是用户资料的一部分：
-- 取自 Cloudflare 的 CF-IPCountry 请求头（ISO 3166-1 alpha-2），拿不到时是 'XX'。
-- 存快照而不是每次现查，是因为同一个人换个网络再进来，历史评论上的国家不该跟着变。
--
-- parent_id 是「引用回复」。外键用 ON DELETE SET NULL 而不是 CASCADE ——
-- 父评论真被删掉时只应该断开引用关系，不能把底下整串回复连坐删掉。
CREATE TABLE IF NOT EXISTS game_comments (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  -- 宿主二选一：游戏评论填 game_id，文章评论填 post_id，另一个为 NULL
  game_id    BIGINT UNSIGNED NULL,
  post_id    BIGINT UNSIGNED NULL,
  user_id    VARCHAR(40)     NULL,
  parent_id  BIGINT UNSIGNED NULL,
  content    VARCHAR(2000)   NOT NULL,
  -- 玩家可给游戏评论附一个词语标签；文章评论必须为空
  game_tag   VARCHAR(24)     NULL,
  -- 发表时的游戏分数及对应 ROM 版本；普通评论没有快照。
  game_score DECIMAL(39,0)   NULL,
  score_rom_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  country    CHAR(2)         NOT NULL DEFAULT 'XX',
  -- 同一次发表的弱网重试键；NULL 兼容旧客户端和后台导入
  client_request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  hidden     TINYINT(1)      NOT NULL DEFAULT 0,
  pending_review TINYINT(1)  NOT NULL DEFAULT 0,
  -- 编辑过的时间；NULL = 从没编辑过（前台据此显示「已编辑」）
  edited_at  TIMESTAMP(3)    NULL DEFAULT NULL,
  deleted_at TIMESTAMP(3)    NULL DEFAULT NULL,
  -- 毫秒精度：同 favorites / recents，秒级会让同一秒里的连续发言排不出先后
  created_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  -- 前台：某款游戏 / 某篇文章的评论，最新在前
  KEY idx_cmt_game_time (game_id, created_at DESC),
  -- 标签聚合只扫描当前游戏及标签状态，避免打开详情页时扫整张评论表
  KEY idx_cmt_game_tag (game_id, game_tag, pending_review, hidden, deleted_at),
  KEY idx_cmt_post_time (post_id, created_at DESC),
  -- 后台：按用户查某个人发过什么
  KEY idx_cmt_user_time (user_id, created_at DESC),
  KEY idx_cmt_parent (parent_id),
  -- 后台审核：先按状态过滤再按时间排
  KEY idx_cmt_hidden_time (hidden, created_at DESC),
  KEY idx_cmt_review_time (pending_review, created_at DESC),
  UNIQUE KEY uq_cmt_client_request_id (client_request_id),
  CONSTRAINT fk_cmt_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
  CONSTRAINT fk_cmt_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
  CONSTRAINT fk_cmt_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_cmt_parent FOREIGN KEY (parent_id) REFERENCES game_comments(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 玩家游戏攻略 ----------
-- 正文始终按纯文本输出；HTML 不进入数据库渲染路径。公开接口只取 published 状态。
-- 投稿编号用于弱网重试幂等；deleted_at 保留撤稿记录，避免删除后失去审核留痕。
CREATE TABLE IF NOT EXISTS game_guides (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  game_id    BIGINT UNSIGNED NOT NULL,
  user_id    VARCHAR(40)     NOT NULL,
  title      VARCHAR(160)    NOT NULL,
  content    MEDIUMTEXT      NOT NULL,
  status     ENUM('pending','published','rejected','hidden') NOT NULL DEFAULT 'pending',
  review_note VARCHAR(1000)  NULL,
  reviewed_by VARCHAR(40)    NULL,
  reviewed_at TIMESTAMP(3)  NULL DEFAULT NULL,
  client_request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  deleted_at TIMESTAMP(3)   NULL DEFAULT NULL,
  created_at TIMESTAMP(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_guide_public (game_id, status, deleted_at, created_at DESC, id DESC),
  KEY idx_guide_user (user_id, deleted_at, created_at DESC, id DESC),
  KEY idx_guide_review (status, deleted_at, updated_at DESC, id DESC),
  UNIQUE KEY uq_guide_user_request (user_id, client_request_id),
  CONSTRAINT fk_guide_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
  CONSTRAINT fk_guide_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_guide_reviewer FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 每次审核都留流水，方便追溯发布、驳回、隐藏与恢复操作。
CREATE TABLE IF NOT EXISTS game_guide_reviews (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  guide_id    BIGINT UNSIGNED NOT NULL,
  reviewer_id VARCHAR(40)     NULL,
  action      ENUM('publish','reject','hide','restore','author_edit','author_delete') NOT NULL,
  note        VARCHAR(1000)   NULL,
  created_at  TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_guide_review_history (guide_id, created_at DESC, id DESC),
  KEY idx_guide_reviewer_time (reviewer_id, created_at DESC),
  CONSTRAINT fk_guide_review_guide FOREIGN KEY (guide_id) REFERENCES game_guides(id) ON DELETE CASCADE,
  CONSTRAINT fk_guide_review_user FOREIGN KEY (reviewer_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- 游戏评价：好评 / 差评二选一，每个身份一票
--
-- 匿名访客也能参与；好评率按票数计算。旧权重仅保留作历史诊断，不参与比例和排序。
--
-- 身份与去重（这是这张表最需要小心的地方）：
--   登录用户  user_id 有值、anon_id 与 anon_ip 都是 NULL，靠 uniq_rating_user 保证一人一票
--   匿名用户  user_id 为 NULL，anon_id 是浏览器本地生成的长期标识，anon_ip 是发起时的 IP
--
-- ⚠️ IP 的唯一约束**只能约束匿名行**，所以登录行的 anon_ip 必须写 NULL 而不是空串：
--    MySQL 的唯一索引允许多个 NULL，于是同一个 NAT 后面的多个登录用户互不影响；
--    要是把登录用户的 IP 也存进去，学校/公司里第二个人就再也评不了分。
--
-- ⚠️ anon_id 是客户端自己生成的，换个无痕窗口就能变 —— 它的作用**不是防刷**
--    （防刷靠 anon_ip 那条唯一约束），而是让同一个浏览器能**改自己的分**，
--    以及换了网络（手机切基站）之后还认得出是同一个人。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS game_ratings (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  game_id    BIGINT UNSIGNED NOT NULL,
  -- 登录用户的 id；匿名投票为 NULL
  user_id    VARCHAR(40)     NULL,
  -- 匿名身份：浏览器本地生成并长期保存的随机串。登录投票为 NULL
  anon_id    CHAR(32)        NULL,
  -- 匿名投票发起时的 IP。**登录投票必须为 NULL**，见上面的说明
  anon_ip    VARCHAR(45)     NULL,
  score      TINYINT UNSIGNED NOT NULL,
  -- 0 = 差评，1 = 好评；score 保留为 1/5 供旧版客户端兼容
  vote       TINYINT UNSIGNED NOT NULL DEFAULT 0,
  -- 1.0 = 登录，0.5 = 匿名。存下来而不是每次按 user_id 现推：
  -- 历史来源权重，仅用于诊断；页面比例和排序严格按投票人数计算
  weight     DECIMAL(2,1)    NOT NULL,
  -- 发表时的国家快照，和评论同源（CF-IPCountry）。用于事后分析刷分，不对外展示
  country    CHAR(2)         NOT NULL DEFAULT 'XX',
  -- 评分正文必须是游戏评论；游客评论审核通过后，该评分才进入公开统计
  review_comment_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  -- 一个登录用户对一款游戏只有一票（改票是 UPDATE 这一行）
  UNIQUE KEY uniq_rating_user (game_id, user_id),
  -- 同一浏览器同理。登录行 anon_id 是 NULL，不受这条约束
  UNIQUE KEY uniq_rating_anon (game_id, anon_id),
  -- 同一 IP 的匿名票只算一张。登录行 anon_ip 是 NULL，不受影响
  UNIQUE KEY uniq_rating_ip (game_id, anon_ip),
  KEY idx_rating_game_time (game_id, created_at DESC),
  KEY idx_rating_user_time (user_id, created_at DESC),
  KEY idx_rating_review_comment (review_comment_id),
  CONSTRAINT fk_rating_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
  CONSTRAINT fk_rating_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_rating_score CHECK (score BETWEEN 1 AND 5),
  CONSTRAINT chk_rating_vote CHECK (vote IN (0, 1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 分数社区榜（NES / SNES / GBA / 街机共用）：成绩只按已核实的裸 ROM SHA-256 配置开放，每个账号 / ROM 只保留个人最高分。
-- 浏览器提交的 RAM 分数属于玩家自报；若未来需要认证榜，必须在服务器重放输入或验证回放。
CREATE TABLE IF NOT EXISTS nes_score_entries (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  game_id       BIGINT UNSIGNED NOT NULL,
  rom_sha256    CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id       VARCHAR(40) NOT NULL,
  score         DECIMAL(39,0) NOT NULL,
  score_display VARCHAR(39) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_nes_score_user_rom (game_id, rom_sha256, user_id),
  KEY idx_nes_score_ranking (game_id, rom_sha256, score DESC, id ASC),
  CONSTRAINT fk_nse_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
  CONSTRAINT fk_nse_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_nse_score_nonnegative CHECK (score >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 分数布局（NES / SNES / GBA / 街机）：后台「分数识别」工作台保存后立即生效，不用改代码发版。
-- rom_sha256 = '' 表示对这款游戏的所有 ROM 版本生效；有确切指纹的行优先。成绩仍按玩家实际 ROM
-- 指纹分榜（nes_score_entries，表名沿用旧的 NES 榜，结构本来就与平台无关）。
CREATE TABLE IF NOT EXISTS game_score_profiles (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  game_id     BIGINT UNSIGNED NOT NULL,
  rom_sha256  VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  profile     JSON NOT NULL,
  updated_by  VARCHAR(40) NULL,
  created_at  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_score_profile_rom (game_id, rom_sha256),
  CONSTRAINT fk_gsp_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- 合集：注册用户自己建的游戏清单，目前一律公开
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS collections (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id     VARCHAR(40)     NOT NULL,
  title       VARCHAR(80)     NOT NULL,
  -- 「类型」是作者自己填的一行字（产品上就叫「可自定义」），**不是枚举**。
  -- 建表时定成枚举的话，以后想加一种就要改表；而这一格本来就允许天马行空
  -- （「小时候的暑假」「通关向」都是合理的类型）。前端会给几个常用建议，仅仅是建议。
  kind        VARCHAR(30)     NOT NULL DEFAULT '',
  description VARCHAR(500)    NOT NULL DEFAULT '',
  -- 管理员用的下架开关。作者自己看不到这一格 —— 违规内容按「谁能改」的约定只允许管理员删/藏，
  -- 不允许他替作者改内容
  hidden      TINYINT(1)      NOT NULL DEFAULT 0,
  -- 最后一次「有动静」的时间：改资料、加游戏、移除游戏都要往前推。
  -- 列表默认按它排，所以**不能**用 ON UPDATE CURRENT_TIMESTAMP —— 那样任何一次
  -- 无关的 UPDATE（比如将来加个浏览计数）都会把合集顶到最前面。由各处显式写。
  updated_at  TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  created_at  TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  -- 个人中心「我的合集」：某个人的，最新建的在前
  KEY idx_col_user_time (user_id, created_at DESC),
  -- 首页与 /collections：先滤掉下架的，再按最近更新排
  KEY idx_col_pub_time (hidden, updated_at DESC),
  CONSTRAINT fk_col_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS collection_items (
  collection_id BIGINT UNSIGNED NOT NULL,
  game_id       BIGINT UNSIGNED NOT NULL,
  -- 毫秒精度。封面取的是「最新放入的四款」，秒级 TIMESTAMP 会让同一秒里连加几款的
  -- 先后变成随机的，封面每次刷新都换一批（和 favorites 那条是同一个理由）
  created_at    TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  -- 作者手动排的位置（0 起）。NULL = 没排过：排过的在前按 position 升序，没排过的垫在后面按加入时间倒序。
  -- 作者从没拖过时全是 NULL，顺序就和以前一样是「最新放入的在前」
  position      INT           NULL,
  -- 同一款游戏在一个合集里只能有一条：主键直接把重复加入挡掉，不用先查后插
  PRIMARY KEY (collection_id, game_id),
  KEY idx_ci_col_time (collection_id, created_at DESC),
  KEY idx_ci_col_pos  (collection_id, position),
  -- 删游戏时要按 game_id 清理
  KEY idx_ci_game (game_id),
  CONSTRAINT fk_ci_col FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE,
  CONSTRAINT fk_ci_game FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS collection_views (
  collection_id BIGINT UNSIGNED NOT NULL,
  -- 'u' = 账号，'i' = IP
  kind          CHAR(1)  CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  -- HMAC-SHA256 的 base64url，固定 43 个字符
  identity      CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  viewed_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (collection_id, kind, identity),
  CONSTRAINT fk_cv_collection FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 开放平台（第三方用 AppID + key 接入） ----------
-- 设计稿：docs/open-platform.md。五张表，users 表不动。
--
-- ⚠️ 授权码和 refresh token **都只存哈希**：库被读走时，里面的东西不能直接拿去换令牌。
--    access token 本身不落库（自包含的 JWT，15 分钟寿命，见 server/src/open/tokens.js）。

CREATE TABLE IF NOT EXISTS oauth_apps (
  -- = OIDC 的 client_id，形如 app_ + 24 位十六进制
  id              VARCHAR(40)   NOT NULL PRIMARY KEY,
  owner_id        VARCHAR(40)   NOT NULL,
  name            VARCHAR(60)   NOT NULL,
  description     TEXT          NULL,
  homepage        VARCHAR(300)  NULL,
  -- 对象 key，渲染前过 assetPublicUrl（和 games.cover 同一套）
  logo            VARCHAR(500)  NULL,
  privacy_url     VARCHAR(300)  NULL,
  -- confidential = 有 key 的服务端应用；public = 纯前端，不发 key，只靠 PKCE
  client_type     ENUM('confidential','public') NOT NULL DEFAULT 'confidential',
  -- JSON 数组。回调地址**精确匹配**，差一个斜杠都不行
  redirect_uris   TEXT          NULL,
  -- JSON 数组。嵌入播放器的 frame-ancestors 白名单，和回调地址分开登记
  embed_origins   TEXT          NULL,
  -- 空白分隔。games.rom / saves.write 这类敏感 scope 要人工审核才会出现在这里
  approved_scopes TEXT          NULL,
  status          ENUM('sandbox','live','suspended') NOT NULL DEFAULT 'sandbox',
  -- 上产申请的流转。和 status 分开的理由见 server/src/open/review.js 的文件头：
  -- 正在申请上产的应用**仍然是可用的沙箱应用**，合成一个枚举会丢掉这件事
  review_state    ENUM('none','pending','rejected') NOT NULL DEFAULT 'none',
  -- 申请人**申请**的 scope。和 approved_scopes 分开是这套审核的基础：
  -- 同一个字段既存申请又存批准，等于「提交即生效」
  requested_scopes TEXT         NULL,
  -- 申请人填的用途说明（审核人读这个）
  review_note     TEXT          NULL,
  -- 审核人给的打回 / 停用理由。**会原样显示给申请人**，所以必填
  review_reason   VARCHAR(500)  NULL,
  submitted_at    TIMESTAMP     NULL,
  reviewed_by     VARCHAR(40)   NULL,
  reviewed_at     TIMESTAMP     NULL,
  -- 停用前是哪一档。恢复时回到这一档而不是一律回 live ——
  -- 否则一个从沙箱被停用的应用，恢复之后就绕过了审核
  suspended_from  ENUM('sandbox','live') NULL,
  rate_tier       VARCHAR(16)   NOT NULL DEFAULT 'sandbox',
  created_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_owner (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 密钥。**允许同时有两把有效**：新建一把 -> 两边都能用 -> 接入方换完 -> 撤销旧的。
-- 不支持轮换的后果别处见过：密钥一到期，所有接入方同时挂，而且没有回退路径。
CREATE TABLE IF NOT EXISTS oauth_app_secrets (
  id           VARCHAR(40)  NOT NULL PRIMARY KEY,
  app_id       VARCHAR(40)  NOT NULL,
  -- bcrypt。明文只在创建/轮换时显示一次
  secret_hash  VARCHAR(200) NOT NULL,
  -- 末 6 位，仅用于在列表里认出「这是哪一把」
  hint         CHAR(6)      NOT NULL,
  created_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at   TIMESTAMP    NULL,
  revoked_at   TIMESTAMP    NULL,
  last_used_at TIMESTAMP    NULL,
  KEY idx_app (app_id),
  CONSTRAINT fk_oas_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 用户对应用的长期授权。/me/authorized-apps 那一页读它，用户一键解除也是删这里。
CREATE TABLE IF NOT EXISTS oauth_authorizations (
  user_id    VARCHAR(40) NOT NULL,
  app_id     VARCHAR(40) NOT NULL,
  scopes     TEXT        NULL,
  created_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, app_id),
  KEY idx_auth_app (app_id),
  CONSTRAINT fk_oauth_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 授权码：一次性、60 秒。只存 sha256，明文不入库。
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      CHAR(64)     NOT NULL PRIMARY KEY,
  app_id         VARCHAR(40)  NOT NULL,
  user_id        VARCHAR(40)  NOT NULL,
  scopes         TEXT         NULL,
  -- 换 token 时必须和当初那次**完全一致**（RFC 6749 的要求，也是防重定向劫持的关键）
  redirect_uri   VARCHAR(500) NOT NULL,
  -- PKCE，只接受 S256。plain 一律拒绝
  code_challenge VARCHAR(128) NOT NULL,
  nonce          VARCHAR(128) NULL,
  expires_at     TIMESTAMP    NOT NULL,
  -- 用过的码再用一次 = 被偷了：按 RFC 9700 要把该用户在该应用下的 refresh token 全废掉
  used_at        TIMESTAMP    NULL,
  KEY idx_codes_expire (expires_at),
  CONSTRAINT fk_oc_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- refresh token：轮换 + 重放检测。同样只存哈希。
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash   CHAR(64)    NOT NULL PRIMARY KEY,
  app_id       VARCHAR(40) NOT NULL,
  user_id      VARCHAR(40) NOT NULL,
  scopes       TEXT        NULL,
  -- 上一枚。拿已经轮换掉的那枚来刷新 = 有人在重放，整条链一起吊销
  rotated_from CHAR(64)    NULL,
  expires_at   TIMESTAMP   NOT NULL,
  revoked_at   TIMESTAMP   NULL,
  last_used_at TIMESTAMP   NULL,
  created_at   TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_tok_user_app (user_id, app_id),
  KEY idx_tok_expire (expires_at),
  CONSTRAINT fk_ot_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 开放平台：申请与审核（2026-09-11 追加） ----------
-- 状态机在 server/src/open/review.js，那份文件的头部解释了为什么
-- status（能力）和 review_state（流转）是两个字段而不是一个枚举。

-- 审核流水。**必须留痕**：「这把 key 当初凭什么发的」是事后唯一能查的东西，
-- 而 oauth_apps 上只存得下最后一次的结果。
CREATE TABLE IF NOT EXISTS oauth_app_reviews (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  app_id     VARCHAR(40) NOT NULL,
  -- 谁做的。申请人自己提交/撤回时是他，批准/打回/停用时是审核人
  actor_id   VARCHAR(40) NOT NULL,
  action     ENUM('submit','withdraw','approve','reject','suspend','restore') NOT NULL,
  -- 提交时是用途说明，批准时是最终批的 scope，打回/停用时是理由
  detail     TEXT        NULL,
  created_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_oar_app (app_id, created_at),
  CONSTRAINT fk_oar_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 沙箱期的授权白名单。**这张表是「先沙箱后审核」这个模型成立的关键**：
-- 沙箱应用只能授权给申请人自己和这里的几个测试号，所以「拿 key 去钓鱼」
-- 在审核之前压根走不通。上产之后这张表不再生效（见 review.js 的 limitsFor）。
CREATE TABLE IF NOT EXISTS oauth_app_testers (
  app_id   VARCHAR(40) NOT NULL,
  user_id  VARCHAR(40) NOT NULL,
  added_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (app_id, user_id),
  CONSTRAINT fk_oat_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 开放平台云存档每日写入额度。以应用 + UTC 日期为粒度，事务行锁保证多用户并发时不超额。
CREATE TABLE IF NOT EXISTS oauth_save_daily_usage (
  app_id      VARCHAR(40)      NOT NULL,
  usage_date  DATE             NOT NULL,
  write_count INT UNSIGNED     NOT NULL DEFAULT 0,
  updated_at  TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (app_id, usage_date),
  CONSTRAINT fk_osdu_app FOREIGN KEY (app_id) REFERENCES oauth_apps(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- 用户 ROM 投稿（私有暂存 + 管理员审核） ----------
CREATE TABLE IF NOT EXISTS game_rom_submissions (
  id                 CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  user_id            VARCHAR(40) NULL,
  request_id         CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_hash       CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  title              VARCHAR(120) NOT NULL,
  platform           VARCHAR(32) NOT NULL,
  release_year       SMALLINT UNSIGNED NULL,
  description        TEXT NULL,
  source_url         VARCHAR(500) NULL,
  rights_confirmed   TINYINT(1) NOT NULL DEFAULT 0,
  status             VARCHAR(16) NOT NULL DEFAULT 'uploading',
  review_note        TEXT NULL,
  reviewer_id        VARCHAR(40) NULL,
  imported_game_slug VARCHAR(120) NULL,
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  submitted_at       DATETIME NULL,
  reviewed_at        DATETIME NULL,
  expires_at         DATETIME NOT NULL,
  UNIQUE KEY uq_game_rom_submission_request (user_id, request_id),
  KEY idx_game_rom_submission_queue (status, created_at),
  KEY idx_game_rom_submission_owner (user_id, created_at),
  KEY idx_game_rom_submission_expiry (status, expires_at),
  CONSTRAINT fk_game_rom_submission_owner FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_game_rom_submission_reviewer FOREIGN KEY (reviewer_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS game_rom_submission_files (
  id            CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  submission_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  position      TINYINT UNSIGNED NOT NULL,
  original_name VARCHAR(200) NOT NULL,
  extension     VARCHAR(8) NOT NULL,
  size_bytes    BIGINT UNSIGNED NOT NULL,
  object_key    VARCHAR(500) NOT NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_game_rom_submission_position (submission_id, position),
  UNIQUE KEY uq_game_rom_submission_object (object_key),
  CONSTRAINT fk_game_rom_submission_file FOREIGN KEY (submission_id) REFERENCES game_rom_submissions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS game_rom_submission_reviews (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  submission_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reviewer_id   VARCHAR(40) NULL,
  action        VARCHAR(16) NOT NULL,
  note          TEXT NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_game_rom_submission_review (submission_id, created_at),
  CONSTRAINT fk_game_rom_submission_review FOREIGN KEY (submission_id) REFERENCES game_rom_submissions(id) ON DELETE CASCADE,
  CONSTRAINT fk_game_rom_submission_review_user FOREIGN KEY (reviewer_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- AI 游戏 ROM 入库（私有暂存、流式校验、人工发布） ----------
-- 服务凭据只存 SHA-256 摘要；ROM 上传授权由服务端针对单一 asset 签发，不能读、列举或发布内容。
CREATE TABLE IF NOT EXISTS ai_game_import_tokens (
  id          CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  name        VARCHAR(100) NOT NULL,
  token_hash  CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  scopes      JSON NOT NULL,
  created_by  VARCHAR(40) NULL,
  created_by_label VARCHAR(100) NOT NULL DEFAULT '',
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at  DATETIME NOT NULL,
  revoked_at  DATETIME NULL,
  last_used_at DATETIME NULL,
  UNIQUE KEY uq_ai_game_import_token_hash (token_hash),
  KEY idx_ai_game_import_token_expiry (revoked_at, expires_at),
  CONSTRAINT fk_ai_game_import_token_owner FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_game_import_jobs (
  id                CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  actor_key         VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  idempotency_key   VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_hash      CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  slug              VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  platform          VARCHAR(32) NOT NULL,
  status            ENUM('draft','uploading','validating','needs_review','ready','publishing','imported','published','rejected','failed','expired') NOT NULL DEFAULT 'draft',
  metadata          JSON NOT NULL,
  evidence          JSON NOT NULL,
  validation_report JSON NULL,
  revision          INT UNSIGNED NOT NULL DEFAULT 1,
  validation_attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  lease_owner       CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lease_until       DATETIME NULL,
  reviewer_id       VARCHAR(40) NULL,
  reviewer_label    VARCHAR(100) NOT NULL DEFAULT '',
  review_note       TEXT NULL,
  published_at      DATETIME NULL,
  staging_deleted_at DATETIME NULL,
  created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  expires_at        DATETIME NOT NULL,
  UNIQUE KEY uq_ai_game_import_idempotency (actor_key, idempotency_key),
  KEY idx_ai_game_import_queue (status, lease_until, created_at),
  KEY idx_ai_game_import_slug (slug, status),
  KEY idx_ai_game_import_expiry (status, expires_at),
  CONSTRAINT fk_ai_game_import_reviewer FOREIGN KEY (reviewer_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_game_import_assets (
  id            CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  job_id        CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  role          ENUM('rom','cover') NOT NULL,
  language      VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NULL,
  region        VARCHAR(32) NULL,
  original_name VARCHAR(180) NOT NULL,
  extension     VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  content_type  VARCHAR(100) NOT NULL,
  size_bytes    BIGINT UNSIGNED NOT NULL,
  expected_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source        JSON NULL,
  status        ENUM('planned','uploading','uploaded','verified','failed','promoted') NOT NULL DEFAULT 'planned',
  staging_key   VARCHAR(500) NOT NULL,
  final_key     VARCHAR(500) NOT NULL,
  upload_id     VARCHAR(2048) NULL,
  upload_marker VARCHAR(500) NULL,
  request_signature CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  etag          VARCHAR(160) NULL,
  integrity_manifest JSON NULL,
  image_width   SMALLINT UNSIGNED NULL,
  image_height  SMALLINT UNSIGNED NULL,
  error_code    VARCHAR(64) NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ai_game_import_asset_key (staging_key),
  UNIQUE KEY uq_ai_game_import_asset_slot (job_id, role, language),
  KEY idx_ai_game_import_asset_job (job_id, status),
  CONSTRAINT fk_ai_game_import_asset_job FOREIGN KEY (job_id) REFERENCES ai_game_import_jobs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_game_import_reviews (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  job_id     CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reviewer_id VARCHAR(40) NULL,
  reviewer_label VARCHAR(100) NOT NULL DEFAULT '',
  action     ENUM('approve','reject') NOT NULL,
  note       TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_ai_game_import_review_job (job_id, created_at),
  CONSTRAINT fk_ai_game_import_review_job FOREIGN KEY (job_id) REFERENCES ai_game_import_jobs(id) ON DELETE CASCADE,
  CONSTRAINT fk_ai_game_import_review_user FOREIGN KEY (reviewer_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
