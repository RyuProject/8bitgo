import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const api = readFileSync(new URL('../server/src/ai-game-import.js', import.meta.url), 'utf8')
const routes = readFileSync(new URL('../server/src/routes/admin-ai-game-import.js', import.meta.url), 'utf8')
const gamesRoute = readFileSync(new URL('../server/src/routes/games.js', import.meta.url), 'utf8')
const gamesRepo = readFileSync(new URL('../server/src/games-repo.js', import.meta.url), 'utf8')
const gamesAdmin = readFileSync(new URL('../src/admin/AdminGames.tsx', import.meta.url), 'utf8')
const docs = readFileSync(new URL('../docs/ai-game-import.md', import.meta.url), 'utf8')
const schema = readFileSync(new URL('../server/schema-v2.sql', import.meta.url), 'utf8')
const migration = readFileSync(new URL('../server/scripts/migrate.mjs', import.meta.url), 'utf8')

assert.doesNotMatch(api, /job_quota_exceeded|daily_jobs|open_jobs/,
  '有效 AI 入库凭据不应再被每日任务数或待处理任务数拒绝')
assert.match(routes, /post\('\/jobs',\s*serviceOnly\(/,
  '创建任务仍必须经过有效 AI 凭据鉴权')
assert.match(api, /AI_IMPORT_MAX_ASSET_BYTES\s*=\s*5\s*\*\s*1024\s*\*\s*1024\s*\*\s*1024/,
  '移除任务数量封顶时仍须保留单文件大小限制')
assert.match(api, /AI_IMPORT_MAX_JOB_BYTES\s*=\s*20\s*\*\s*1024\s*\*\s*1024\s*\*\s*1024/,
  '移除任务数量封顶时仍须保留单任务总大小限制')
assert.match(routes, /requireAbility\('games:review'\)/,
  'AI 凭据不能取得人工审核权限')
assert.match(docs, /不受每日任务数或待处理任务数限制/,
  '接口文档必须清楚说明任务数不封顶')
assert.match(api, /cover: cover\?\.final_key, hidden: true/,
  'AI 自动入库后必须默认下架，等待管理员在游戏管理手动上架')
assert.doesNotMatch(api, /queueGameSearchPush/,
  '下架状态的 AI 入库游戏不能提前推送给外部搜索引擎')
assert.match(api, /status IN \('validating','publishing','ready'\)/,
  '旧任务的 ready 状态必须自动恢复入库，不再卡在单独审批接口')
assert.match(api, /errors\.length \? 'needs_review' : 'publishing'/,
  '资料和文件校验通过后必须自动开始入库')
assert.match(api, /status = 'imported'/,
  'AI 游戏进入后台但仍下架时必须使用不会误导的 imported 状态')
assert.match(schema, /status\s+ENUM\([^\n]*'imported'/,
  '新数据库必须支持 AI 自动入库完成状态')
assert.match(migration, /AI 入库任务的 imported 完成状态[\s\S]*?includes\("'imported'"\)[\s\S]*?MODIFY COLUMN `status` ENUM\([^\n]*'imported'/,
  '已有数据库必须通过幂等迁移支持 imported 状态')
assert.match(gamesRoute, /includeHidden:\s*wantAll/,
  '管理员全量游戏列表接口必须包含下架游戏')
assert.match(gamesRepo, /q\.status === 'hidden'\) where\.push\('g\.hidden = 1'\)/,
  '游戏管理的下架筛选必须能找到 AI 入库游戏')
assert.match(gamesAdmin, /useState<Status>\('all'\)/,
  '游戏管理默认显示全量上下架状态')
assert.match(gamesAdmin, /g\.hidden \? '上架' : '下架'/,
  '游戏管理需能直接手动上架下架')
assert.match(docs, /自动把游戏加入「游戏管理」列表并保持下架/,
  '入库文档必须说明自动显示、默认下架及手动上架流程')

console.log('AI 入库任务数无限制，校验通过后自动进入游戏管理并保持下架：权限、体积限制与手动上架流程通过')
