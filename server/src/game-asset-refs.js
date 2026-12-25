/** 删除游戏时只处理明确关联的对象，目录型资源必须整组判断，避免拆坏共享文件包。 */
const RESERVED = ['roms/_route-probe/', 'roms/bios/', 'bios/', 'psp-staging/', 'sockdrive-staging/', '_uploads/', '_integrity/', 'user-submissions/']
const OWN_HOST = /^https?:\/\/(?:assets|cn-assets|roms|rom|download|image)\.8bitgo\.com\//i

export function assetKey(value) {
  if (typeof value !== 'string') return null
  let key = value.trim()
  if (OWN_HOST.test(key)) {
    try { key = decodeURIComponent(key.replace(OWN_HOST, '').split(/[?#]/)[0]) } catch { return null }
  } else if (/^[a-z][a-z\d+.-]*:/i.test(key) || key.startsWith('/')) return null
  if (!key || key.length > 1024 || new TextEncoder().encode(key).length > 1024 ||
      // eslint-disable-next-line no-control-regex
      key.includes('..') || /[\\\x00-\x1f\x7f]/.test(key) || key.startsWith('/') || key.endsWith('/')) return null
  return key
}

function jsonArray(value) {
  if (value == null || value === '') return []
  const parsed = typeof value === 'string' ? JSON.parse(value) : value
  if (!Array.isArray(parsed)) throw new Error('素材清单格式不正确')
  return parsed
}

function coverVariant(key) {
  const match = /^(.*?)(\.avif)$/i.exec(key)
  return match && !match[1].endsWith('-96') ? `${match[1]}-96${match[2]}` : null
}

/** 保存成功时只回收旧封面，外链和站内静态图片不属于 R2。 */
export function supersededCoverAssets(previous, next) {
  const oldKey = assetKey(previous)
  const newKey = assetKey(next)
  if (!oldKey || oldKey === newKey || (!oldKey.startsWith('covers/') && !/\.(?:png|jpe?g|webp|gif|avif)$/i.test(oldKey))) return null
  const keys = [oldKey, oldKey.startsWith('covers/') ? coverVariant(oldKey) : null].filter(Boolean)
  return { keys: [...new Set(keys)], prefixes: [] }
}

/** 清单随绑定变更一起提交，避免保存失败却删掉仍在使用的图片。 */
export async function queueSupersededCover(run, previous, next) {
  const assets = supersededCoverAssets(previous, next)
  if (assets) await run('INSERT INTO game_asset_cleanup (assets) VALUES (?)', [JSON.stringify(assets)])
}

/** 同一套提取逻辑同时用于待清理素材和其他条目的引用保护。 */
export function gameAssetRefs(game = {}, roms = []) {
  const keys = new Set()
  const prefixes = new Set()
  const add = (raw) => { const key = assetKey(raw); if (key) keys.add(key); return key }
  const directory = (raw) => {
    const key = assetKey(typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : raw)
    if (key) prefixes.add(`${key}/`)
  }
  const cover = add(game.cover)
  if (cover?.startsWith('covers/')) add(coverVariant(cover))
  add(game.video)
  add(game.dos_system ?? game.dosSystem)
  directory(game.dos_sockdrive ?? game.dosSockdrive)
  const extras = game.dos_extras ?? game.dosExtras
  for (let line of Array.isArray(extras) ? extras : String(extras ?? '').split('\n')) {
    line = String(line).trim().replace(/^\?\s*/, '').split('|')[0].trim()
    const key = add(line)
    if (key && !key.endsWith('.8bg')) add(`${key}.8bg`)
  }
  for (const disk of jsonArray(game.arcade_mame_disks ?? game.arcadeMameDisks)) add(disk?.key)
  for (const rom of roms) {
    directory(rom.dos_sockdrive)
    for (const raw of [rom.object_key, rom.backup_key]) {
      const key = add(raw)
      if (!key) continue
      if (!key.endsWith('.8bg')) add(`${key}.8bg`)
    }
    const main = assetKey(rom.object_key)
    if (!main) continue
    const entry = rom.bundle_entry || main.split('/').at(-1)
    const suffix = `/${entry}`
    if (!main.endsWith(suffix)) continue
    const base = main.slice(0, -suffix.length)
    const bundleAssets = jsonArray(rom.bundle_assets)
    // Flash 已有完整依赖清单，只删除登记的文件，避免扫到同目录的其他上传。
    for (const path of bundleAssets) {
      if (typeof path === 'string' && path.split('/').every(p => p && p !== '.' && p !== '..') && !/[\\?#]/.test(path)) {
        add(`${base}/${path}`)
      }
    }
  }
  return { keys: [...keys], prefixes: [...prefixes] }
}

export function isReservedAsset(key) {
  return RESERVED.some(prefix => key.startsWith(prefix))
}

/** 流式盘只在专用版本目录内清理，避免误把整个平台目录当作一款游戏。 */
export function isCleanupDirectory(prefix) {
  return /^sockdrives\/[^/]+\/$/.test(prefix)
}

/** 预先记录目录祖先，清理大文件包时不必为每个对象扫描全站清单。 */
export function assetIndex(refs) {
  const keys = new Set(refs.keys)
  for (const key of refs.keys) if (key.endsWith('.8bg')) keys.add(key.slice(0, -4))
  const prefixes = new Set(refs.prefixes)
  const parents = new Set()
  for (const key of [...keys, ...prefixes]) {
    for (let i = key.indexOf('/'); i >= 0; i = key.indexOf('/', i + 1)) parents.add(key.slice(0, i + 1))
  }
  return { keys, prefixes, parents }
}

/** 一个目录只要还有任意引用，就整组保留。精确 key 也受目录引用保护。 */
export function assetProtected(key, refs, directory = false) {
  if (isReservedAsset(key)) return true
  if (refs.keys instanceof Set) {
    if (refs.keys.has(key) || (directory && refs.parents.has(key))) return true
    for (let i = key.indexOf('/'); i >= 0; i = key.indexOf('/', i + 1)) {
      if (refs.prefixes.has(key.slice(0, i + 1))) return true
    }
    return directory && RESERVED.some(p => p.startsWith(key))
  }
  return refs.keys.some(k => k === key || (directory && k.startsWith(key))) ||
    refs.prefixes.some(p => key.startsWith(p) || (directory && p.startsWith(key))) ||
    (directory && RESERVED.some(p => p.startsWith(key)))
}

export function mergeAssetRefs(parts) {
  return { keys: [...new Set(parts.flatMap(p => p.keys))], prefixes: [...new Set(parts.flatMap(p => p.prefixes))] }
}

/** 志愿者资料库保存的是前端格式，仍可能引用主库使用的对象。 */
export function payloadAssetRefs(payload) {
  const game = typeof payload === 'string' ? JSON.parse(payload) : payload
  const langs = new Set([...Object.keys(game.roms ?? {}), ...Object.keys(game.romBackups ?? {}), ...Object.keys(game.dosSockdrives ?? {})])
  const roms = [...langs].map(lang => ({ object_key: game.roms?.[lang], backup_key: game.romBackups?.[lang],
    dos_sockdrive: game.dosSockdrives?.[lang], bundle_assets: game.romAssets?.[lang], bundle_entry: game.romBundleEntries?.[lang] }))
  if (game.rom) roms.push({ object_key: game.rom })
  return gameAssetRefs(game, roms)
}

/** 目录被其他条目引用时，不允许从该目录里单独删掉入口或依赖。 */
export function cleanupCandidates(assets, live) {
  const prefixes = assets.prefixes.filter(p => isCleanupDirectory(p) && !assetProtected(p, live, true))
  const keys = assets.keys.filter(k => !assetProtected(k, live) &&
    !assets.prefixes.some(p => isCleanupDirectory(p) && k.startsWith(p) && !prefixes.includes(p)))
  return { keys, prefixes }
}
