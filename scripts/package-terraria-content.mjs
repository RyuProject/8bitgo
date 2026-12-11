#!/usr/bin/env node

/**
 * 从已获授权的 Terraria 安装包里只取 Content/ 游戏素材，生成供浏览器流式安装的 tar.gz。
 * Windows 启动程序、DLL 与其它安装文件不会进入素材包。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, lstatSync, linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const readArg = (name) => {
  const index = process.argv.indexOf(`--${name}`)
  return index < 0 ? '' : process.argv[index + 1] || ''
}
const archiveArg = readArg('archive')
const archive = archiveArg ? resolve(archiveArg) : ''
const contentArg = readArg('content-dir')
const contentSource = contentArg ? resolve(contentArg) : ''
const outputArg = readArg('output')
const outputDir = outputArg ? dirname(resolve(outputArg)) : join(repo, '.terraria-content')
const sevenZip = readArg('7z') || '7z'

if ((!archiveArg || !existsSync(archive)) && (!contentArg || !existsSync(contentSource))) {
  console.error('用法：node scripts/package-terraria-content.mjs (--archive <Terraria.rar> | --content-dir <Content目录>) [--output <tar.gz>] [--7z <解压命令>]')
  process.exit(2)
}

const scratch = archiveArg ? mkdtempSync(join(tmpdir(), '8bitgo-terraria-content-')) : ''
const extracted = contentArg ? contentSource : join(scratch, 'Terraria', 'Content')
let packagingScratch = ''
if (basename(extracted) !== 'Content') throw new Error('素材目录必须以 Content 命名')
process.once('exit', () => {
  if (packagingScratch) rmSync(packagingScratch, { recursive: true, force: true })
  if (scratch) rmSync(scratch, { recursive: true, force: true })
})

function linkOrCopy(source, destination) {
  try {
    linkSync(source, destination)
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'EACCES'].includes(error.code)) throw error
    copyFileSync(source, destination)
  }
}

function stageTree(source, destination) {
  mkdirSync(destination, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(destination, entry.name)
    if (entry.isDirectory()) stageTree(from, to)
    else linkOrCopy(from, to)
  }
}

try {
  if (archiveArg) {
    console.log('· 只解出 Terraria/Content；不执行也不复制安装程序')
    execFileSync(sevenZip, ['x', '-y', `-o${scratch}`, archive, 'Terraria/Content/*'], { stdio: 'inherit' })
  } else {
    console.log(`· 使用已解出的 Content/：${contentSource}`)
  }
  if (!existsSync(extracted)) throw new Error('归档里没有 Terraria/Content/')

  for (const required of ['Fonts', 'Images', 'Sounds']) {
    if (!existsSync(join(extracted, required)) || !lstatSync(join(extracted, required)).isDirectory()) {
      throw new Error(`Content/ 缺少 ${required}/`)
    }
  }

  let files = 0
  let unpackedBytes = 0
  let maxPathLength = 0
  const inspect = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      const rel = relative(extracted, path)
      if (rel.split(sep).some((part) => part === '.' || part === '..') || rel.startsWith(sep)) {
        throw new Error(`素材路径不安全：${rel}`)
      }
      const info = lstatSync(path)
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
        throw new Error(`素材包含不支持的文件类型：${rel}`)
      }
      maxPathLength = Math.max(maxPathLength, Buffer.byteLength(`Content/${rel.replaceAll(sep, '/')}`))
      if (info.isDirectory()) inspect(path)
      else {
        files++
        unpackedBytes += info.size
      }
    }
  }
  inspect(extracted)
  if (files < 1_000 || files > 20_000) throw new Error(`素材文件数异常：${files}`)
  if (unpackedBytes < 100 * 1024 * 1024 || unpackedBytes > 400 * 1024 * 1024) {
    throw new Error(`素材体积异常：${(unpackedBytes / 1048576).toFixed(1)} MiB`)
  }
  if (maxPathLength > 240) throw new Error(`素材路径过长，无法可靠导入浏览器：${maxPathLength} 字节`)

  // 网页移植版仍按旧版路径请求 Images/<文件名>；发行包把这批 UI 资源放到了 Images/UI/。
  // 在归档副本里补旧路径普通文件，兼容旧运行时，不改原素材目录。
  packagingScratch = mkdtempSync(join(tmpdir(), '8bitgo-terraria-pack-'))
  const stagedContent = join(packagingScratch, 'Content')
  stageTree(extracted, stagedContent)
  let compatibilityAliases = 0
  let compatibilityAliasBytes = 0
  const uiDirectory = join(stagedContent, 'Images', 'UI')
  if (existsSync(uiDirectory)) {
    for (const entry of readdirSync(uiDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.xnb')) continue
      const source = join(uiDirectory, entry.name)
      const destination = join(stagedContent, 'Images', entry.name)
      if (existsSync(destination)) continue
      // 不能硬链接：tar 会把重复 inode 写成 hardlink entry，而浏览器解包器只落普通文件。
      copyFileSync(source, destination)
      compatibilityAliases++
      compatibilityAliasBytes += statSync(destination).size
    }
  }
  // 浏览器移植版仍请求旧名 MiniMinotaur；当前官方素材改用 Projectile_398 编号保存同一宠物贴图。
  const legacyMinotaur = join(stagedContent, 'Images', 'MiniMinotaur.xnb')
  const numberedMinotaur = join(stagedContent, 'Images', 'Projectile_398.xnb')
  if (!existsSync(legacyMinotaur) && existsSync(numberedMinotaur)) {
    copyFileSync(numberedMinotaur, legacyMinotaur)
    compatibilityAliases++
    compatibilityAliasBytes += statSync(legacyMinotaur).size
  }
  // 旧运行时请求 Thunder_6，但获授权发行包的雷声样本止于 Thunder_5；用最后一个样本兜底该旧索引。
  const legacyThunder = join(stagedContent, 'Sounds', 'Thunder_6.xnb')
  const numberedThunder = join(stagedContent, 'Sounds', 'Thunder_5.xnb')
  if (!existsSync(legacyThunder) && existsSync(numberedThunder)) {
    copyFileSync(numberedThunder, legacyThunder)
    compatibilityAliases++
    compatibilityAliasBytes += statSync(legacyThunder).size
  }

  const output = outputArg ? resolve(outputArg) : join(outputDir, 'terraria-content.tar.gz')
  const finalDirectory = dirname(output)
  const staging = join(finalDirectory, `.${basename(output)}.partial.${process.pid}`)
  rmSync(staging, { force: true })
  mkdirSync(finalDirectory, { recursive: true })
  console.log(`· 打包 Content/：${(files + compatibilityAliases).toLocaleString()} 个文件（含 ${compatibilityAliases} 个旧版 UI 路径兼容项），${((unpackedBytes + compatibilityAliasBytes) / 1048576).toFixed(1)} MiB`)
  // macOS 解压器会给素材打 quarantine 扩展属性；BSD tar 默认把它们写进 PAX，浏览器解包器会多写无用的 ._ 文件。
  execFileSync('tar', ['--no-xattrs', '--no-acls', '--no-fflags', '--no-mac-metadata', '-czf', staging, '-C', packagingScratch, 'Content'], {
    stdio: 'inherit',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })

  const listed = execFileSync('tar', ['-tzf', staging], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    .split('\n').filter(Boolean)
  if (!listed.length || listed.some((path) => path !== 'Content' && !path.startsWith('Content/'))) {
    throw new Error('生成的归档包含 Content/ 以外的路径')
  }
  const verbose = execFileSync('tar', ['-tvzf', staging], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    .split('\n').filter(Boolean)
  const regularFiles = verbose.filter((line) => line.startsWith('-')).length
  const hardLinks = verbose.filter((line) => line.startsWith('h')).length
  if (regularFiles !== files + compatibilityAliases || hardLinks > 0 ||
      !listed.includes('Content/Images/ChestStack_0.xnb') || !listed.includes('Content/Images/MiniMinotaur.xnb') ||
      !listed.includes('Content/Sounds/Thunder_6.xnb')) {
    throw new Error(`归档没有完整写入普通文件或旧版 UI 兼容资源（普通文件 ${regularFiles}/${files + compatibilityAliases}，硬链接 ${hardLinks}）`)
  }
  const packedBytes = statSync(staging).size
  const hash = await new Promise((resolveHash, rejectHash) => {
    const digest = createHash('sha256')
    createReadStream(staging).on('data', (chunk) => digest.update(chunk))
      .on('error', rejectHash).on('end', () => resolveHash(digest.digest('hex')))
  })
  const finalOutput = outputArg ? output : join(finalDirectory, `terraria-content-${hash.slice(0, 16)}.tar.gz`)
  renameSync(staging, finalOutput)
  console.log(`✔ ${finalOutput}`)
  console.log(`✔ ${(files + compatibilityAliases).toLocaleString()} 个素材文件，展开 ${((unpackedBytes + compatibilityAliasBytes) / 1048576).toFixed(1)} MiB，下载 ${(packedBytes / 1048576).toFixed(1)} MiB`)
  console.log(`SHA-256 ${hash}`)
  rmSync(packagingScratch, { recursive: true, force: true })
  packagingScratch = ''
} catch (error) {
  console.error(`✖ Terraria 素材包生成失败：${error.message}`)
  process.exitCode = 1
}
