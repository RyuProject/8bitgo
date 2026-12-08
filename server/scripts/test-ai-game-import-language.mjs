#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { aiImportRomSlots, canonicalAiImportRomLanguage } from '../src/ai-game-import-language.js'

assert.equal(canonicalAiImportRomLanguage('*'), 'en')
assert.equal(canonicalAiImportRomLanguage(undefined), 'en')
assert.equal(canonicalAiImportRomLanguage(''), 'en')
assert.equal(canonicalAiImportRomLanguage('EN'), 'en')
assert.equal(canonicalAiImportRomLanguage('ja'), 'ja')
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
assert.throws(() => aiImportRomSlots([{ role: 'rom', language: 'invalid', final_key: 'bad' }]), /Unsupported ROM language/)

const service = readFileSync(new URL('../src/ai-game-import.js', import.meta.url), 'utf8')
assert.match(service, /canonicalAiImportRomLanguage\(raw\.language\)/, '新任务必须在校验边界将通用槽归入 en')
assert.ok(service.indexOf('canonicalAiImportRomLanguage(raw.language)') < service.indexOf('const slot = `${role}:${language || \'\'}`'),
  '归一化必须先于槽位去重，避免 * 与 en 绕过重复检查')
assert.match(service, /roms\/\$\{platform\}\/\$\{language\}\/\$\{id\}/, '暂存对象使用正式语言目录')
assert.match(service, /roms\/\$\{slug\}\/\$\{asset\.language\}\/\$\{asset\.id\}/, '正式对象使用正式语言目录')
assert.match(service, /aiImportRomSlots\(promotedAssets\)/, '旧任务发布时也必须折叠通用槽')
assert.match(service, /legacyGenericRequestHash/, '旧客户端重试时仍须匹配旧版通用槽幂等摘要')
assert.match(service, /prior\.request_hash !== legacyGenericRequestHash/, '旧通用任务应允许用原幂等键恢复')
assert.doesNotMatch(service, /language === '\*' \? 'shared'/, '新任务不能再写入 shared ROM 目录')
assert.match(service, /assets\.filter\(\(asset\) => asset\.role === 'rom'\)\.length !== 1/, '街机只校验单 ROM，不能强制通用语言槽')

console.log('[ok] AI ROM 通用语言归入 English，新旧任务发布映射及街机单 ROM 规则通过')
