#!/usr/bin/env node

/*
  上传单独的 PvZ 语言 main.pak；共享 reanim 包仍由 pvz:upload 管理。

  上传前用本地文件 SHA-256 对照该语言清单，再通过仓库的 Wrangler R2 绑定写入；真写入必须显式加 --yes。
*/
import { createHash } from 'node:crypto'
import { resolve4 } from 'node:dns/promises'
import { spawn, spawnSync } from 'node:child_process'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const arg = (name) => {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 ? process.argv[at + 1] : ''
}
const dryRun = process.argv.includes('--dry-run')
const confirmed = process.argv.includes('--yes')

async function sha256File(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

const locale = arg('locale')
if (!locale || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(locale)) {
  throw new Error('用法：npm run pvz:upload-locale -- --locale de --file <main.pak> [--dry-run|--yes]')
}
const file = resolve(arg('file') || '')
if (!arg('file') || !existsSync(file) || !statSync(file).isFile()) throw new Error('请用 --file 指定存在的 main.pak 文件')

const manifestPath = resolve(repo, 'public/web/PvZ', locale, 'pvz-manifest.json')
if (!existsSync(manifestPath)) throw new Error(`缺少 ${locale} 语言资源清单`)
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const main = [...(manifest.files ?? []), ...(manifest.bundles ?? [])].find((entry) => entry.fs === 'main.pak')
if (!main || main.r2 !== `${locale}-main.pak` || !Number.isSafeInteger(main.size) || !/^[0-9a-f]{64}$/.test(main.sha256 || '')) {
  throw new Error(`${locale} 清单的 main.pak 必须映射到 ${locale}-main.pak 并包含大小与 SHA-256`)
}
const size = statSync(file).size
if (size !== main.size) throw new Error(`本地文件大小 ${size} 与 ${locale} 清单中的 ${main.size} 不一致`)
const digest = await sha256File(file)
if (digest !== main.sha256) throw new Error(`本地文件 SHA-256 ${digest} 与 ${locale} 清单不一致`)

const key = `PvZ/properties/${main.r2}`
console.log(`PvZ ${locale} main.pak 校验通过：${key}，${(size / 1048576).toFixed(1)} MB，SHA-256 ${digest}`)
if (dryRun) process.exit(0)
if (!confirmed) {
  console.error('这是对公开 R2 的写操作；确认后重跑并加 --yes')
  process.exit(2)
}

console.log(`开始上传 PvZ ${locale} main.pak…`)
const wrangler = resolve(repo, 'node_modules/wrangler/bin/wrangler.js')
if (!existsSync(wrangler)) throw new Error('缺少本地 Wrangler；请先安装项目依赖')
const result = await new Promise((done, reject) => {
  const child = spawn(process.execPath, [
    wrangler,
    'r2', 'object', 'put', `8bitgo/${key}`,
    '--file', file,
    '--remote',
    '--force',
    '--content-type', 'application/octet-stream',
    '--config', resolve(repo, 'worker/wrangler.toml'),
  ], { cwd: repo, stdio: 'inherit' })
  child.once('error', reject)
  child.once('exit', (code, signal) => {
    if (code === 0) done({ code })
    else reject(new Error(`Wrangler 上传失败${signal ? `：${signal}` : `：退出码 ${code}`}`))
  })
})
if (result.code !== 0) throw new Error('Wrangler 上传未完成')
const publicUrl = `https://download.8bitgo.com/${key}`
let verified = false
try {
  const response = await fetch(publicUrl, { method: 'HEAD', cache: 'no-store' })
  verified = response.ok && Number(response.headers.get('content-length')) === size
} catch {
  // 这个环境的 Node fetch 偶尔固定连到不可达的 Cloudflare anycast 地址；用 curl 逐个试解析地址。
}
if (!verified) {
  const addresses = await resolve4('download.8bitgo.com').catch(() => [])
  for (const address of addresses) {
    const check = spawnSync('curl', [
      '--silent', '--show-error', '--head', '--connect-timeout', '8', '--max-time', '25',
      '--resolve', `download.8bitgo.com:443:${address}`, publicUrl,
    ], { encoding: 'utf8' })
    const headers = check.stdout ?? ''
    const statuses = [...headers.matchAll(/^HTTP\/\S+\s+(\d{3})/gmi)]
    const lengths = [...headers.matchAll(/^content-length:\s*(\d+)\s*$/gmi)]
    const status = Number(statuses.at(-1)?.[1])
    const contentLength = Number(lengths.at(-1)?.[1])
    if (check.status === 0 && status === 200 && contentLength === size) {
      verified = true
      break
    }
  }
}
if (!verified) throw new Error('上传后公开 HEAD 状态或长度不符')
console.log(`PvZ ${locale} main.pak 已上传并通过公开地址 HEAD 验收`)
