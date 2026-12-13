/**
 * 把 freej2me-web 安装到 public/j2me/。
 *
 * 用法：
 *   npm run j2me              重新安装（已存在会先备份提示）
 *   npm run j2me -- --if-missing   已安装则跳过（构建前自动调用可用这个）
 *
 * 说明：
 *  - freej2me-web 仓库里已经带了构建好的 web/freej2me-web.jar，
 *    所以这里只做「稀疏检出 web/ 目录」，不需要 Docker，也不需要跑 ant。
 *  - 装完会建好 jar/ 与 apps/ 两个空目录：
 *      jar/   放 .jar 游戏，用 run.html?jar=<文件名> 加载
 *      apps/  放预打包的 <app_id>.zip，用 run.html?app=<app_id> 加载
 *  - 产物不进 git（.gitignore 已忽略 public/j2me），换机器重新跑一次即可。
 *
 * 许可证：FreeJ2ME 为 GPL-3.0（另含 ObjectWeb ASM）。它在独立 iframe 里作为
 * 单独程序运行，仓库自带的 LICENSE 会一并复制过去。
 */
import { existsSync, mkdirSync, rmSync, cpSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const dest = path.join(root, 'public/j2me')
const REPO = 'https://github.com/zb3/freej2me-web.git'
const REQUIRED = ['run.html', 'freej2me-web.jar', 'src/main.js']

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

  /*
    Git 的稀疏检出在部分版本 / 部分 partial-clone 情况下会漏掉 web/ 下唯一被单独校验的 JAR，
    其余网页文件都在；GitHub 上该文件仍受版本控制。显式 checkout 这个路径会按需取回 blob，
    否则干净构建误报「上游没有 JAR」，本机已有运行时时又因 --if-missing 被掩盖。
  */
  if (!existsSync(path.join(tmp, 'web/freej2me-web.jar'))) {
    run('git', ['checkout', 'HEAD', '--', 'web/freej2me-web.jar'], tmp)
  }

  const src = path.join(tmp, 'web')
  const missingSource = REQUIRED.filter((file) => !existsSync(path.join(src, file)))
  if (missingSource.length) throw new Error(`检出结果不完整，缺 ${missingSource.join(', ')}`)
  const jarHeader = readFileSync(path.join(src, 'freej2me-web.jar')).subarray(0, 4)
  if (jarHeader[0] !== 0x50 || jarHeader[1] !== 0x4b) throw new Error('freej2me-web.jar 不是有效 ZIP/JAR 文件，拒绝安装不完整运行时')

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
