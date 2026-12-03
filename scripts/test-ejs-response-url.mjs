#!/usr/bin/env node
/**
 * 回归：EmulatorJS iframe 里替换过的下载响应必须保留原地址。
 *
 * 引擎下载器在流读取失败 / 20 秒失速后用 XHR 按 response.url 重取。我们的进度计数、首字节观测和
 * SHA-256 校验都会 `new Response(stream)`，默认 url 是空串；XHR 打开空串取到的是当前游戏页 HTML，
 * 核心 / ROM / BIOS 全部报「XHR fallback incomplete response … text/html」（2026-11-26～12-02 诊断包）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { preserveResponseUrl } from '../src/services/romIntegrity.ts'

const plain = new Response('x')
assert.equal(plain.url, '', '前提：重建的 Response 默认没有地址')
const kept = preserveResponseUrl(new Response('x'), 'https://8bitgo.com/emulatorjs/cores/fbneo-legacy-wasm.data?v=1')
assert.equal(kept.url, 'https://8bitgo.com/emulatorjs/cores/fbneo-legacy-wasm.data?v=1')
assert.equal(await kept.text(), 'x', '保留地址不能影响正文')
assert.equal(preserveResponseUrl(new Response('y'), '').url, '', '没有地址时不编造')

const adapter = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
const start = adapter.indexOf('win.fetch = async function')
const end = adapter.indexOf('/* ---------------- XHR', start)
assert.ok(start > 0 && end > start, '找不到 EJS fetch 拦截器')
const body = adapter.slice(start, end)
const rebuilt = [...body.matchAll(/new W\.Response!\((?!'')/g)].length
const wrapped = [...body.matchAll(/preserveResponseUrl\(new W\.Response!\(/g)].length
assert.ok(rebuilt >= 2, '拦截器结构变了，更新本测试')
assert.equal(wrapped, rebuilt, '拦截器里每个重建的响应都必须经 preserveResponseUrl 带回原地址')
assert.match(body, /res = await verifyRomResponse\(url, res, undefined, integrityTask\)\s*res = preserveResponseUrl\(res, responseUrl\)/, 'SHA-256 校验后的响应也要保留地址')
assert.match(body, /new URL\(url, win\.document\.baseURI\)\.href/, '相对地址要按 iframe 文档解析成绝对地址')

const integrity = readFileSync(new URL('../src/services/romIntegrity.ts', import.meta.url), 'utf8')
const verifyStart = integrity.indexOf('export async function verifyRomResponse')
const verifyEnd = integrity.indexOf('export async function verifyMarkedRomResponse')
const verify = integrity.slice(verifyStart, verifyEnd)
assert.equal([...verify.matchAll(/return new Response\(/g)].length, 0, 'verifyRomResponse 不能返回没有地址的新 Response')
// 引擎直取的小卡带 / BIOS：网络层失败换同一对象的另一条线路（2026-11-30～12-01 香港 iOS、澳洲 Edge）
const hookStart = adapter.indexOf('const romFailoverUrls')
const hook = adapter.slice(hookStart, adapter.indexOf('win.fetch = async function', hookStart))
assert.ok(hookStart > 0, '缺少引擎直取 ROM 的换线逻辑')
assert.match(hook, /\?\.name !== 'TypeError'\) return \[\]/, '只有网络层失败才换线（取消、HTTP 错误不换）')
assert.doesNotMatch(hook.replace(/\/\/.*$/gm, ''), /instanceof Error/, 'iframe 抛的 TypeError 跨 realm，不能用 instanceof Error 判断')
assert.match(hook, /init\?\.signal\?\.aborted\) return \[\]/, '外部取消不换线')
assert.match(hook, /method !== 'GET' \|\| init\?\.body/, '只换 GET')
assert.match(hook, /!critical\(url\) \|\| !isHttpRequest\(url\)/, '只给 ROM / BIOS 这类开局必需的文件')
assert.match(hook, /alternateRomUrls\(absolute\)/, '候选必须是同一对象的另一条线路')
assert.match(hook, /res\.status >= 400[\s\S]*continue/, '备用线路返回 HTTP 错误时继续试下一条')
assert.match(body, /ctx\.live\(\) && !coreDataKey \? romFailoverUrls/, '核心文件不走 ROM 线路换线')
console.log('test-ejs-response-url: ok')
