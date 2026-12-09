#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { aiImportRomSlots, canonicalAiImportRomLanguage } from '../src/ai-game-import-language.js'

assert.equal(canonicalAiImportRomLanguage('*'), 'en')
assert.equal(canonicalAiImportRomLanguage(undefined), 'en')
assert.equal(canonicalAiImportRomLanguage(''), 'en')
assert.equal(canonicalAiImportRomLanguage('EN'), 'en')
assert.equal(canonicalAiImportRomLanguage('ja'), 'ja')
assert.equal(canonicalAiImportRomLanguage('*', { region: 'Europe' }), 'en')
assert.equal(canonicalAiImportRomLanguage('de', { region: 'EU / Australia' }), 'de', '显式德语槽不能被欧版地区覆盖')
assert.equal(canonicalAiImportRomLanguage('fr', { name: 'Game (Europe, Australia) (En,Fr).gba' }), 'fr', '显式法语槽不能被欧版地区覆盖')
assert.equal(canonicalAiImportRomLanguage('zh-Hans', { name: 'Aladdin (CN).nes', region: 'EU' }), 'zh-Hans', '显式中文槽不能被发行地区覆盖')
assert.equal(canonicalAiImportRomLanguage('*', { name: 'Game (Japan).nes' }), 'ja')
assert.equal(canonicalAiImportRomLanguage('*', { region: 'JP' }), 'ja')
assert.equal(canonicalAiImportRomLanguage('*', { region: 'JP', name: 'Game (Japan) (En).nes' }), 'en', '文件名里的英文版标签优先于日本地区')
assert.equal(canonicalAiImportRomLanguage('*', { region: 'JP', name: 'Game (Japan) (En,Fr).nes' }), 'en', '复合语言标签按文件名首个语言归槽')
assert.equal(canonicalAiImportRomLanguage('*', { region: 'World', name: 'Av poker (japan) (en) (rev 1) (unl (USA).nes' }), 'en', 'ROM 名称里的 Japan + En 标签必须保留英文版')
assert.equal(canonicalAiImportRomLanguage('*', { name: 'Game (World) (Fr).gba' }), 'fr', '通用 ROM 可按文件名补出明确的法语槽')
assert.equal(canonicalAiImportRomLanguage('en', { region: 'JP' }), 'en')
assert.equal(canonicalAiImportRomLanguage('fr', { region: 'JP', name: 'Game (Japan) (En).gba' }), 'fr', '显式语言码仍优先于文件名启发式')
assert.equal(canonicalAiImportRomLanguage('zh-Hans', { region: 'US' }), 'zh-Hans', '非欧版保留明确的 ROM 语言')
assert.equal(canonicalAiImportRomLanguage('fr', { name: 'Game (France).gba', region: 'France' }), 'fr')
assert.equal(canonicalAiImportRomLanguage('not-a-language'), null)

assert.deepEqual(aiImportRomSlots([
  { role: 'rom', language: '*', final_key: 'roms/slug/shared/legacy/generic.nes' },
]), { en: 'roms/slug/shared/legacy/generic.nes' }, '旧通用 ROM 发布到 English 槽')
assert.deepEqual(aiImportRomSlots([
  { role: 'rom', language: '*', final_key: 'roms/slug/shared/legacy/generic.nes' },
  { role: 'rom', language: 'en', final_key: 'roms/slug/en/explicit/english.nes' },
]), { en: 'roms/slug/en/explicit/english.nes' }, '旧通用 ROM 与 English 冲突时保留明确 English ROM')
assert.deepEqual(aiImportRomSlots([
  { role: 'rom', language: 'ja', final_key: 'roms/slug/ja/jp/game.nes' },
  { role: 'cover', final_key: 'covers/slug.webp' },
]), { ja: 'roms/slug/ja/jp/game.nes' })
assert.deepEqual(aiImportRomSlots([
  { role: 'rom', language: 'fr', region: 'Europe', original_name: 'Game (Europe).gba', final_key: 'roms/slug/fr/game.gba' },
]), { fr: 'roms/slug/fr/game.gba' }, '历史法语欧版任务保留 French 槽')
assert.deepEqual(aiImportRomSlots([
  { role: 'rom', language: '*', region: 'JP', original_name: 'Game (ROM).nes', final_key: 'roms/slug/shared/game.nes' },
]), { ja: 'roms/slug/shared/game.nes' }, '历史日本地区通用任务发布到 Japanese 槽')
assert.deepEqual(aiImportRomSlots([
  { role: 'rom', language: '*', region: 'JP', original_name: 'Game (Japan) (En).nes', final_key: 'roms/slug/en/game.nes' },
]), { en: 'roms/slug/en/game.nes' }, '历史日本发行英文 ROM 发布到 English 槽')
assert.throws(() => aiImportRomSlots([{ role: 'rom', language: 'invalid', final_key: 'bad' }]), /Unsupported ROM language/)

const service = readFileSync(new URL('../src/ai-game-import.js', import.meta.url), 'utf8')
const repair = readFileSync(new URL('./reclassify-ai-game-rom-slots.mjs', import.meta.url), 'utf8')
assert.match(service, /canonicalAiImportRomLanguage\(raw\.language, \{ region, name: originalName \}\)/, '新任务必须依据地区和文件名识别通用日本版 ROM')
assert.ok(service.indexOf('canonicalAiImportRomLanguage(raw.language, { region, name: originalName })') < service.indexOf('const slot = `${role}:${language || \'\'}`'),
  '归一化必须先于槽位去重，避免 * 与 en 绕过重复检查')
assert.match(service, /roms\/\$\{platform\}\/\$\{language\}\/\$\{id\}/, '暂存对象使用正式语言目录')
assert.match(service, /roms\/\$\{slug\}\/\$\{asset\.language\}\/\$\{asset\.id\}/, '正式对象使用正式语言目录')
assert.match(service, /aiImportRomSlots\(promotedAssets\)/, '旧任务发布时也必须折叠通用槽')
assert.match(service, /legacyGenericRequestHash/, '旧客户端重试时仍须匹配旧版通用槽幂等摘要')
assert.match(service, /prior\.request_hash !== legacyGenericRequestHash/, '旧通用任务应允许用原幂等键恢复')
assert.doesNotMatch(service, /language === '\*' \? 'shared'/, '新任务不能再写入 shared ROM 目录')
assert.match(service, /assets\.filter\(\(asset\) => asset\.role === 'rom'\)\.length !== 1/, '街机只校验单 ROM，不能强制通用语言槽')
assert.match(repair, /current_rom\.object_key = a\.final_key/, '旧游戏槽必须与 AI 导入文件对象完全匹配后才可迁移')
assert.match(repair, /targetConflicts/, '目标语言槽冲突必须报告并跳过')
assert.match(repair, /START TRANSACTION READ ONLY/, '默认预览使用只读事务')

console.log('[ok] AI ROM 通用槽归类、显式多语言槽保留、新旧任务映射及街机单 ROM 规则通过')
