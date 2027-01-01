#!/usr/bin/env node
// 从已校验的 v41 生成独立目录，避免浏览器混用新旧读盘桥。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants } from 'node:zlib'
import { installPspLateAssetWait } from './helpers/ppsspp-runtime-patch.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const base = join(root, 'public/ppsspp/v0dbfaca')
const source = join(base, 'v41')
const target = join(base, 'v42')
const read = path => readFileSync(path, 'utf8')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sri = text => 'sha256-' + createHash('sha256').update(text).digest('base64')
const once = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error('补丁锚点不唯一：' + from.slice(0, 60))
  return text.replace(from, typeof to === 'function' ? to : () => to)
}
if (existsSync(target)) throw new Error('不能覆盖已发布目录')
const manifest = JSON.parse(read(join(source, 'runtime.json')))
if (manifest.runtimeGeneration !== 'v41' || manifest.coreAssetGeneration !== 'v41') throw new Error('基线版本不匹配')
for (const [name, expected] of Object.entries(manifest.artifacts)) {
  const bytes = readFileSync(join(source, name))
  if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) throw new Error('基线校验失败 ' + name)
}
const temp = mkdtempSync(join(base, '.v42-stream-'))
const out = join(temp, 'v42')
try {
  cpSync(source, out, { recursive: true })
  // Wasm、读盘代理与 v41 逐字节相同；资源包拆成开机必需和后台三包，胶水只加「打开未到的文件时等待」。
  const oldData = readFileSync(join(out, 'PPSSPPSDL.data'))
  let script = read(join(out, 'PPSSPPSDL.js'))
  const oldScript = script
  const listed = /files:(\[\{filename:[^\]]+\]),remote_package_size:(\d+)/.exec(script)
  if (!listed || Number(listed[2]) !== oldData.length) throw new Error('资源包清单结构变了')
  const entries = [...listed[1].matchAll(/filename:"([^"]+)",start:([\de]+),end:([\de]+)/g)].map(m => ({ path: m[1], bytes: oldData.subarray(Number(m[2]), Number(m[3])) }))
  const assetRoot = /^(.*\/share\/ppsspp\/assets\/)/.exec(entries[0].path)[1]
  if (entries.some(entry => !entry.path.startsWith(assetRoot))) throw new Error('资源包里有资源目录之外的文件')
  // 开机必需名单来自 17 份线上镜像的实录（FS.open）；语言另带常用的几种，其余语言打开时再取。
  const BOOT = /^(?:compat\.ini|langregion\.ini|gamecontrollerdb\.txt|(?:font_atlas|ppge_atlas|asciifont_atlas)\.(?:meta|zim)|sfx_[a-z_]+\.wav|themes\/.+|ui_images\/(?:bg|drop_shadow|icon|icon_gold|psp_display|retroachievements_logo)\.png|ui_images\/(?:images|buttons)\.svg|lang\/(?:en_US|zh_CN|zh_TW|ja_JP|ko_KR|es_ES|es_LA|fr_FR|de_DE|pt_BR|ru_RU|it_IT|ar_AE)\.ini)$/
  const packOf = name => BOOT.test(name) ? 'boot' : name.startsWith('flash0/') ? 'fonts' : name.startsWith('vfpu/') ? 'vfpu' : 'extra'
  const groups = { boot: [], vfpu: [], fonts: [], extra: [] }
  for (const entry of entries) groups[packOf(entry.path.slice(assetRoot.length))].push(entry)
  const pack = list => {
    let at = 0
    const files = list.map(entry => { const from = at; at += entry.bytes.length; return [entry.path.slice(assetRoot.length), from, at] })
    return { files, bytes: Buffer.concat(list.map(entry => entry.bytes)) }
  }
  const integrity = JSON.parse(JSON.stringify(manifest.integrityBlocks))
  const packNames = { boot: 'PPSSPPSDL.data', vfpu: 'PPSSPPSDL.vfpu.data', fonts: 'PPSSPPSDL.fonts.data', extra: 'PPSSPPSDL.extra.data' }
  const late = { root: assetRoot, packs: [] }
  for (const [id, name] of Object.entries(packNames)) {
    const { files, bytes } = pack(groups[id])
    writeFileSync(join(out, name), bytes)
    const encoded = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } })
    writeFileSync(join(out, name + '.br'), encoded)
    console.log(name, files.length, '个文件', bytes.length, '→ br', encoded.length)
    const blocks = []
    for (let at = 0; at < bytes.length; at += manifest.blockBytes) blocks.push(hash(bytes.subarray(at, at + manifest.blockBytes)))
    integrity[name] = { bytes: bytes.length, blockBytes: manifest.blockBytes, blocks }
    if (id === 'boot') {
      script = once(script, listed[0], `files:[${files.map(([path, from, to]) => `{filename:${JSON.stringify(assetRoot + path)},start:${from},end:${to}}`).join(',')}],remote_package_size:${bytes.length}`)
    } else late.packs.push({ id, name, bytes: bytes.length, files })
  }
  manifest.integrityBlocks = integrity
  script = installPspLateAssetWait(script)
  writeFileSync(join(out, 'PPSSPPSDL.js'), script)

  const oldHost = read(join(out, 'host.js'))
  let host = once(oldHost, /const CORE_INTEGRITY = Object\.freeze\((.*)\)\n/.exec(oldHost)[1], JSON.stringify(integrity))
  host = once(host, "const CORE_EDGE_FILES = ['PPSSPPSDL.wasm', 'PPSSPPSDL.data']", `const CORE_EDGE_FILES = ${JSON.stringify(['PPSSPPSDL.wasm', ...Object.values(packNames)]).replaceAll('"', "'").replaceAll(',', ', ')}`)
  host = once(host, hash(oldScript), hash(script))
  host = once(host, sri(oldScript), sri(script))
  // 同一个下载器也给后台包用：不动状态文案，优先级压低。
  const from = host.indexOf('  const fetchCoreData = async'), to = host.indexOf('\n  }\n', from)
  let fetcher = host.slice(from, to)
  fetcher = once(fetcher, 'async (url, expectedSize) => {', "async (url, expectedSize, name = 'PPSSPPSDL.data', background = false) => {\n    const setStatus = background ? () => {} : showStatus")
  fetcher = fetcher.replaceAll("CORE_INTEGRITY['PPSSPPSDL.data']", 'CORE_INTEGRITY[name]').replaceAll(", 'PPSSPPSDL.data')", ', name)').replace("'PPSSPPSDL.data 下载长度", "name + ' 下载长度")
  fetcher = once(fetcher, "          credentials: 'same-origin',\n", "          credentials: 'same-origin',\n          ...(background ? { priority: 'low' } : {}),\n")
  host = host.slice(0, from) + '  const showStatus = (...args) => setStatus(...args)\n' + fetcher + host.slice(to)
  const lateSource = read(join(root, 'vendor/ppsspp/late-assets.js')).trimEnd().replace(/^(?=.)/gm, '  ')
  host = once(host, '  const MOBILE_TOUCH_CONFIG = ', () => `${lateSource}
  const LATE_ASSETS = ${JSON.stringify(late)}

  const MOBILE_TOUCH_CONFIG = `)
  host = once(host, '    window.Module.__ppssppNativeResult = ', `    const lateAssets = createLateAssets({
      manifest: LATE_ASSETS,
      load: (pack) => fetchCoreData(coreUrl(pack.name), pack.bytes, pack.name, true),
      warn: (name, error) => console.warn('[ppsspp] 后台资源包下载失败，按文件缺失处理', name, error),
    })
    window.__8bitgoPspLateAssets = lateAssets.shared
    window.Module.__ppssppNativeResult = `)
  host = once(host, "        runtimeInitialized = true\n        setStatus(", `        runtimeInitialized = true
        // callMain 紧跟在这个回调之后；占位必须先建好，核心一开机就会检查字体文件在不在。
        lateAssets.install(FS)
        setStatus(`)
  host = once(host, 'gameBootConfirmed = true\n', `gameBootConfirmed = true
        // 开机前带宽只给核心和必读盘块。手机流量 / 省流量模式等游戏真的打开时再取，多语言等杂项永远如此。
        if (eagerLateAssets(profile)) {
          const order = remote?.hot?.fonts ? ['fonts', 'vfpu'] : ['vfpu', 'fonts']
          void lateAssets.start(order[0]).then(() => wait(remote?.hot && !remote.hot.fonts ? 15_000 : 0)).then(() => lateAssets.start(order[1]))
        }
`)
  host = once(host, '  const hotBlocksToSend = (hot, profile) => {\n    const connection = navigator.connection\n', `  const meteredPhone = (profile) => (profile.id === 'mobile' ||
    (profile.id === 'qq-compat' && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent))) && navigator.connection?.type !== 'wifi'
  const eagerLateAssets = (profile) => navigator.connection?.saveData !== true && !meteredPhone(profile)
  const hotBlocksToSend = (hot, profile) => {
    const connection = navigator.connection
`)
  host = once(host, `    const phone = profile.id === 'mobile' || (profile.id === 'qq-compat' && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent))
    return phone && connection?.type !== 'wifi' ?`, '    return meteredPhone(profile) ?')
  writeFileSync(join(out, 'host.js'), host)
  const indexPath = join(out, 'index.html')
  writeFileSync(indexPath, once(read(indexPath), sri(oldHost), sri(host)))
  const sourcePath = join(out, 'SOURCE.txt')
  writeFileSync(sourcePath, read(sourcePath).trimEnd() + '\n\nv42 splits the asset package: boot files first, VFPU tables, fonts and extras in the background.\n')
  manifest.runtimeGeneration = 'v42'
  manifest.coreAssetGeneration = 'v42'
  manifest.assetSplitProfile = 'boot-first-blocking-open-v1'
  delete manifest.artifacts['PPSSPPSDL.wasm.br']
  for (const name of readdirSync(out)) {
    const path = join(out, name)
    if (!statSync(path).isFile() || name === 'runtime.json' || name === 'PPSSPPSDL.wasm.br' || name.endsWith('.br.json')) continue
    const bytes = readFileSync(path)
    manifest.artifacts[name] = { bytes: bytes.length, sha256: hash(bytes) }
  }
  writeFileSync(join(out, 'runtime.json'), JSON.stringify(manifest, null, 2) + '\n')
  renameSync(out, target)
} finally { rmSync(temp, { recursive: true, force: true }) }
