/**
 * 把 freej2me-web 安装到 public/j2me/。
 *
 * 用法：
 *   npm run j2me              重新安装（已存在会先备份提示）
 *   npm run j2me -- --if-missing   已安装则跳过（构建前自动调用可用这个）
 *
 * 说明：
 *  - 上游把预构建的 JAR 单独发布在 zb3.me，Git 仓库只包含网页源码；
 *    这里按固定 SHA-256 下载并校验 JAR，再稀疏检出网页文件。
 *  - 装完会建好 jar/ 与 apps/ 两个空目录：
 *      jar/   放 .jar 游戏，用 run.html?jar=<文件名> 加载
 *      apps/  放预打包的 <app_id>.zip，用 run.html?app=<app_id> 加载
 *  - 产物不进 git（.gitignore 已忽略 public/j2me），换机器重新跑一次即可。
 *
 * 许可证：FreeJ2ME 为 GPL-3.0（另含 ObjectWeb ASM）。它在独立 iframe 里作为
 * 单独程序运行，仓库自带的 LICENSE 会一并复制过去。
 */
import { existsSync, mkdirSync, rmSync, cpSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const dest = path.join(root, 'public/j2me')
const REPO = 'https://github.com/zb3/freej2me-web.git'
// 上游 README 明确把预构建 JAR 放在 GitHub 仓库外；固定摘要避免下载到未审阅的新版本。
const JAR_URL = 'https://zb3.me/freej2me-web/web/freej2me-web.jar'
const JAR_SHA256 = '4b0bf929fd1bef8d3fd0c4d0f286ba9d1a7e7ba2b83914ec601f6c1559510130'
const MAX_JAR_BYTES = 32 * 1024 * 1024
const REQUIRED = ['run.html', 'freej2me-web.jar', 'src/main.js']

function verifyJar(bytes) {
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new Error('freej2me-web.jar 不是有效 ZIP/JAR 文件')
  }
  if (bytes.byteLength > MAX_JAR_BYTES) throw new Error(`freej2me-web.jar 超过 ${MAX_JAR_BYTES} 字节上限`)
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== JAR_SHA256) {
    throw new Error(`freej2me-web.jar 摘要不匹配：期望 ${JAR_SHA256}，实际 ${actual}；请审核上游更新后再改固定摘要`)
  }
}

async function ensurePinnedJar(file) {
  if (existsSync(file)) {
    verifyJar(readFileSync(file))
    return
  }
  const response = await fetch(JAR_URL, { signal: AbortSignal.timeout(90_000) })
  if (!response.ok) throw new Error(`下载 freej2me-web.jar 失败（HTTP ${response.status}）`)
  if (!response.url.startsWith('https://')) throw new Error('freej2me-web.jar 下载被重定向到非 HTTPS 地址')
  const declaredSize = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredSize) && declaredSize > MAX_JAR_BYTES) {
    throw new Error(`freej2me-web.jar 声明大小超过 ${MAX_JAR_BYTES} 字节上限`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (Number.isFinite(declaredSize) && declaredSize > 0 && bytes.byteLength !== declaredSize) {
    throw new Error(`freej2me-web.jar 下载长度不符：${bytes.byteLength}/${declaredSize}`)
  }
  verifyJar(bytes)
  writeFileSync(file, bytes, { flag: 'wx' })
}

function applyLocalRuntimePatches() {
  execFileSync(process.execPath, [path.join(root, 'scripts/patch-j2me-runtime.mjs')], {
    cwd: root,
    stdio: 'inherit',
  })
}

const ifMissing = process.argv.includes('--if-missing')

const missing = REQUIRED.filter((file) => !existsSync(path.join(dest, file)))
if (missing.length === 0) {
  if (ifMissing) {
    // 运行时目录被忽略提交，构建机已有缓存时也必须重复确认本地性能补丁。
    applyLocalRuntimePatches()
    console.log('✅ public/j2me/ 运行时完整，跳过')
    process.exit(0)
  }
  console.log('ℹ️  public/j2me/ 已存在，将重新安装')
} else if (existsSync(dest)) {
  // 上次构建若在下载中途被杀，可能留下只有 run.html 的半套产物。
  // 只检目录存在就跳过，会让后续每次构建都「成功」、线上却永远启动不了 JVM。
  console.log(`⚠️  public/j2me/ 不完整（缺 ${missing.join(', ')}），将自动修复`)
}

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: 'pipe' })
}

try {
  run('git', ['--version'])
} catch {
  console.error('❌ 需要 git。请先安装 git，或手动把 freej2me-web 的 web/ 目录复制到 public/j2me/')
  process.exit(1)
}

const tmp = path.join(root, '.j2me-tmp')
rmSync(tmp, { recursive: true, force: true })

try {
  console.log('正在拉取 freej2me-web（只取 web/ 目录）…')
  // 稀疏检出：只要 web/ 和 LICENSE，省掉几十 MB 的源码与资源
  run('git', ['clone', '--depth', '1', '--filter=blob:none', '--sparse', REPO, tmp], root)
  // --no-cone：cone 模式只接受目录，而我们还需要根目录下的 LICENSE 文件
  run('git', ['sparse-checkout', 'set', '--no-cone', '/web/', '/LICENSE'], tmp)

  const src = path.join(tmp, 'web')
  await ensurePinnedJar(path.join(src, 'freej2me-web.jar'))
  const missingSource = REQUIRED.filter((file) => !existsSync(path.join(src, file)))
  if (missingSource.length) throw new Error(`检出结果不完整，缺 ${missingSource.join(', ')}`)

  rmSync(dest, { recursive: true, force: true })
  mkdirSync(path.dirname(dest), { recursive: true })
  cpSync(src, dest, { recursive: true })

  // 保留上游许可证
  const lic = path.join(tmp, 'LICENSE')
  if (existsSync(lic)) cpSync(lic, path.join(dest, 'LICENSE'))

  // 游戏目录
  mkdirSync(path.join(dest, 'jar'), { recursive: true })
  mkdirSync(path.join(dest, 'apps'), { recursive: true })
  writeFileSync(
    path.join(dest, 'jar', 'README.txt'),
    '把 .jar 游戏放在这个目录，然后用 run.html?jar=<文件名> 加载。\n',
    'utf8',
  )
  writeFileSync(
    path.join(dest, 'apps', 'README.txt'),
    '把预打包的 <app_id>.zip 放在这个目录，然后用 run.html?app=<app_id> 加载。\n',
    'utf8',
  )

  applyLocalRuntimePatches()

  console.log('✅ 已安装到 public/j2me/')
  console.log('   下一步：.env 里设置 VITE_J2ME_PATH=/j2me/')
  console.log('   ⚠️ freej2me-web 依赖 CheerpJ（从 leaningtech 的 CDN 加载），离线环境无法运行')
} catch (e) {
  console.error('❌ 安装失败：', e.message)
  console.error('   可以手动操作：git clone https://github.com/zb3/freej2me-web.git')
  console.error('   然后把它的 web/ 目录复制成 public/j2me/')
  process.exit(1)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
