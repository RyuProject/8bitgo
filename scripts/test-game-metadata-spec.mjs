import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildGameMetadataTask, gameMetadataContextKey, GAME_METADATA_SCHEMA_ID, GAME_METADATA_SCHEMA_URL, parseGameMetadataResponse } from '../src/admin/gameMetadataSpec.ts'
import { genres } from '../src/data/genres.ts'

const descriptionLanguageCodes = ['zh-Hans', 'zh-Hant', 'en', 'es', 'fr', 'it', 'de', 'ja']
const titleLanguageCodes = ['ja', 'de']
const options = {
  slug: 'pokemon-fire-red',
  platform: 'gba',
  requestId: 'test-request-2026-11-29',
  genreIds: genres.map(({ id }) => id),
  descriptionLanguageCodes,
  titleLanguageCodes,
}

function fixture(overrides = {}) {
  return {
    $schema: GAME_METADATA_SCHEMA_URL,
    schema: GAME_METADATA_SCHEMA_ID,
    requestId: options.requestId,
    game: { slug: options.slug, platform: options.platform },
    allowed: {
      genres: genres.map(({ id, name }) => ({ id, name })),
      descriptionLanguages: descriptionLanguageCodes.map((code) => ({ code, label: code })),
      titleLanguages: titleLanguageCodes.map((code) => ({ code, label: code })),
    },
    metadata: {
      title: 'Pokémon FireRed Version',
      titleZh: '寶可夢 火紅',
      titleLocalized: { ja: 'ポケットモンスター ファイアレッド' },
      genres: ['rpg', 'adventure'],
      year: 2004,
      developers: ['Game Freak', 'Creatures'],
      descriptions: {
        'zh-Hans': '收集宝可梦并挑战关都地区的道馆。',
        en: 'Catch Pokémon and challenge the Kanto Gym Leaders.',
      },
      tags: ['宝可梦', '收集', '角色扮演'],
    },
    evidence: [
      { field: 'title', source: 'Official product page', url: 'https://example.org/title', confidence: 'high' },
      { field: 'titleZh', source: 'Official product page', url: 'https://example.org/title-zh', confidence: 'high' },
      { field: 'titleLocalized.ja', source: 'Official Japanese page', url: 'https://example.org/title-ja', confidence: 'high' },
      { field: 'genres', source: 'Official manual', url: 'https://example.org/genres', confidence: 'medium' },
      { field: 'year', source: 'Official release notice', url: 'https://example.org/year', confidence: 'high' },
      { field: 'developers', source: 'Game credits', url: 'https://example.org/credits', confidence: 'high' },
      { field: 'descriptions.zh-Hans', source: 'Official manual', url: 'https://example.org/zh', confidence: 'medium' },
      { field: 'descriptions.en', source: 'Official manual', url: 'https://example.org/en', confidence: 'medium' },
      { field: 'tags', source: 'Official manual', url: 'https://example.org/tags', confidence: 'medium' },
    ],
    ...overrides,
  }
}

const romUrl = 'https://rom.example/private/pokemon-firered.gba?token=must-not-leak'
const taskInput = {
  game: {
    slug: options.slug,
    title: '',
    titleZh: '',
    titleLocalized: {},
    platform: options.platform,
    genres: [],
    year: 0,
    developer: '',
    description: '',
    descriptionEn: '',
    descriptionLocalized: {},
    descriptionI18n: {},
    roms: { en: romUrl },
    rom: '',
  },
  tags: [],
  platformLabel: 'Game Boy Advance',
  genres: genres.map(({ id, name }) => ({ id, name })),
  descriptionLanguages: descriptionLanguageCodes.map((code) => ({ code, label: code })),
  titleLanguages: titleLanguageCodes.map((code) => ({ code, label: code })),
}
const task = buildGameMetadataTask(taskInput, options.requestId)
assert.ok(task.includes('pokemon-firered.gba'), 'AI 任务包含 ROM 文件名以帮助识别具体版本')
assert.ok(!task.includes('rom.example') && !task.includes('must-not-leak'), 'AI 任务不泄露 ROM 主机、路径或签名参数')
assert.ok(task.includes(`"requestId": "${options.requestId}"`), '任务标识必须被 AI 原样带回，以拒绝其它任务的结果')
assert.ok(gameMetadataContextKey(taskInput) !== gameMetadataContextKey({ ...taskInput, game: { ...taskInput.game, roms: { en: 'another-version.gba' } } }), 'ROM 换版本后旧任务上下文失效')
assert.ok(gameMetadataContextKey(taskInput) !== gameMetadataContextKey({ ...taskInput, game: { ...taskInput.game, roms: { en: 'https://other.example/private/pokemon-firered.gba?token=changed' } } }), '同名文件换了对象地址或版本标记时，旧任务仍失效')
assert.ok(!buildGameMetadataTask({ ...taskInput, game: { ...taskInput.game, roms: { en: 'https://private-host.example/' } } }, options.requestId).includes('private-host.example'), '没有文件名的 ROM URL 也不能泄露主机名')
assert.ok(task.includes('只接受 high/medium') || task.includes('high/medium'), '任务说明要求可审核的高 / 中置信来源')
const request = JSON.parse(task.split('机器规格与当前游戏信息：\n').at(-1))
assert.equal(request.schema, GAME_METADATA_SCHEMA_ID)
assert.ok(request.allowed.genres.some(({ id }) => id === 'beat-em-up'), '当前类型白名单随项目 taxonomy 生成')
assert.ok(request.allowed.genres.some(({ id }) => id === 'simulation'), '新增类型也进入 AI 任务')
assert.deepEqual(request.allowed.genres, taskInput.genres, 'AI 任务中的类型白名单必须与当前表单 taxonomy 完全一致')
const legacyGenericTask = JSON.parse(buildGameMetadataTask({
  ...taskInput,
  game: { ...taskInput.game, roms: { '*': 'generic.nes', en: 'english.nes', ja: 'japanese.nes' }, rom: '' },
}, options.requestId).split('机器规格与当前游戏信息：\n').at(-1))
assert.deepEqual(legacyGenericTask.game.romFiles, [
  { language: 'en', fileName: 'english.nes' },
  { language: 'ja', fileName: 'japanese.nes' },
], 'AI 元数据任务把旧通用 ROM 视作 English，且优先真实 English 槽')
assert.deepEqual(legacyGenericTask.game.romLanguages, ['en', 'ja'])
const extraGenre = { id: 'fixture-custom-genre', name: '测试临时分类' }
const taskWithExtraGenre = buildGameMetadataTask({ ...taskInput, genres: [...taskInput.genres, extraGenre] }, options.requestId)
const expandedRequest = JSON.parse(taskWithExtraGenre.split('机器规格与当前游戏信息：\n').at(-1))
assert.ok(expandedRequest.allowed.genres.some(({ id }) => id === extraGenre.id), '新增分类会自动进入 AI 任务')

const schema = JSON.parse(readFileSync(new URL('../public/schemas/game-metadata.v1.schema.json', import.meta.url), 'utf8'))
assert.equal(schema.properties.metadata.properties.genres.items.type, 'string', '正式 Schema 把动态类型白名单留给当前请求下发')
assert.equal(schema.properties.metadata.properties.genres.items.enum, undefined, 'Schema 不再锁死过时的类型枚举')
assert.deepEqual(schema.properties.metadata.properties.tags.anyOf, [{ maxItems: 0 }, { minItems: 3, maxItems: 8 }], 'Schema 允许不补标签或补 3–8 个，不与任务说明冲突')
assert.equal(schema.$id, GAME_METADATA_SCHEMA_URL, '公开 Schema 地址与代码常量一致')

const parsed = parseGameMetadataResponse(`\`\`\`json\n${JSON.stringify(fixture())}\n\`\`\``, options)
assert.deepEqual(parsed.metadata.genres, ['rpg', 'adventure'])
assert.deepEqual(parsed.metadata.developers, ['Game Freak', 'Creatures'])
assert.equal(parsed.metadata.descriptions['zh-Hans'], '收集宝可梦并挑战关都地区的道馆。')
assert.equal(parsed.evidence.length, 9)

const dynamicTaxonomyGenre = parseGameMetadataResponse(JSON.stringify(fixture({ metadata: { genres: ['beat-em-up'] }, evidence: [{ field: 'genres', source: 'Official manual', url: 'https://example.org/genre', confidence: 'high' }] })), options)
assert.deepEqual(dynamicTaxonomyGenre.metadata.genres, ['beat-em-up'], '当前新增类型可通过 AI 导入')
const extraGenreId = 'fixture-custom-genre'
const dynamicExtraGenre = parseGameMetadataResponse(JSON.stringify(fixture({ metadata: { genres: [extraGenreId] }, evidence: [{ field: 'genres', source: 'Official manual', url: 'https://example.org/genre', confidence: 'high' }] })), { ...options, genreIds: [...options.genreIds, extraGenreId] })
assert.deepEqual(dynamicExtraGenre.metadata.genres, [extraGenreId], '请求中动态下发的新类型可通过 AI 导入')

const rejected = (payload, pattern, message) => {
  assert.throws(() => parseGameMetadataResponse(JSON.stringify(payload), options), pattern, message)
}
rejected(fixture({ game: { slug: 'another-game', platform: options.platform } }), /slug 或平台/, '不能把其它游戏的 AI 结果贴进当前弹窗')
rejected(fixture({ metadata: { genres: ['made-up'] }, evidence: [{ field: 'genres', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /未知类型/, '未知类型必须失败关闭')
rejected(fixture({ metadata: { year: 1949 }, evidence: [{ field: 'year', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /1950–2100/, '年份范围外不能落表')
rejected(fixture({ metadata: { year: 2000.5 }, evidence: [{ field: 'year', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /1950–2100/, '年份必须是整数')
rejected(fixture({ metadata: { descriptions: { ko: '한국어 소개' } }, evidence: [{ field: 'descriptions.ko', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /未开放的语言代码/, '不支持的语言代码不能进入隐藏字段')
rejected(fixture({ metadata: { title: 'TBD' }, evidence: [{ field: 'title', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /不能用.*占位/, '占位标题不能作为已填资料保存')
rejected(fixture({ metadata: { developers: ['Unknown'] }, evidence: [{ field: 'developers', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /没有可应用的非空元数据/, '未知开发商必须留空而不是写成名称')
rejected(fixture({ metadata: { developers: ['Acme, Inc.'] }, evidence: [{ field: 'developers', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /单个开发商名称不能包含逗号/, 'CSV 开发商列不能被逗号公司名拆坏')
rejected(fixture({ metadata: { year: 2004 }, evidence: [] }), /缺少对应来源证据/, '每项导入信息都必须能对应到来源')
rejected(fixture({ metadata: { year: 2004 }, evidence: [{ field: 'genres', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /引用了未导入的字段/, '不能拿无关来源字段替代年份来源')
rejected(fixture({ metadata: { year: 2004 }, evidence: [{ field: 'year', source: 'x', url: 'https://example.org', confidence: 'low' }] }), /缺少 field、source/, '低置信来源不能用于写入')
rejected(fixture({ metadata: { title: 'Valid title' }, evidence: [{ field: 'title', source: 'x', url: 'javascript:alert(1)', confidence: 'high' }] }), /只允许 HTTP\(S\)/, '来源链接不能使用脚本协议')
rejected(fixture({ metadata: { title: 'Valid title' }, extraAdminAction: true, evidence: [{ field: 'title', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /顶层含有不支持的字段/, '不认识的外层属性应拒绝，避免格式悄悄漂移')
rejected(fixture({ metadata: { title: 'Valid title' }, evidence: [{ field: 'year', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /引用了未导入的字段/, '不应展示与导入值无关的来源')
rejected(fixture({ requestId: 'older-task' }), /另一份或已过期/, '必须拒绝另一轮任务的旧结果')
rejected(fixture({ metadata: { tags: ['one', 'two'] }, evidence: [{ field: 'tags', source: 'x', url: 'https://example.org', confidence: 'high' }] }), /3–8 个/, '标签数量必须符合任务规格')
rejected(fixture({ metadata: { title: 'Valid title' }, evidence: [{ field: 'title', source: 'x', url: 'https://user:secret@example.org', confidence: 'high' }] }), /不能包含账号或口令/, '来源链接不能把账号口令作为可点击地址')
rejected(fixture({ metadata: { title: 'Valid title' }, evidence: [{ field: 'title', source: 'x', url: 'https://example.org', confidence: 'high', untrusted: true }] }), /含有不支持的字段/, '来源对象也必须遵守封闭 Schema')

console.log('AI 游戏元数据规格、准确性边界与 ROM 隐私回归通过')
