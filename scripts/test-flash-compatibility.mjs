import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  flashCompatibilityIssue,
  flashCompatibilityIssueBlob,
  flashCompatibilityIssueForFingerprint,
} from '../src/emulator/flashCompatibility.ts'
import { flashLegacyBundleRulesForFingerprint } from '../src/emulator/flashLegacyBundle.ts'

const root = join(import.meta.dirname, '..')
const read = (path) => readFileSync(join(root, path), 'utf8')

console.log('── 已知 Armor Games 站点锁样本 ──')
const issue = flashCompatibilityIssueForFingerprint(
  4_443_526,
  '2A37D48DA5EE69B787C0D255A75C06E4EDEA6EA41ACB2925D016A8A2574A3763',
)
assert.equal(issue?.kind, 'site-lock')
assert.match(issue?.message ?? '', /Armor Games.*黑屏/)
assert.equal(flashCompatibilityIssueForFingerprint(4_443_525, '2a37d48da5ee69b787c0d255a75c06e4edea6ea41acb2925d016a8a2574a3763'), null)
assert.equal(flashCompatibilityIssueForFingerprint(4_443_526, '0'.repeat(64)), null)

console.log('── 普通 SWF 快速放行 ──')
assert.equal(await flashCompatibilityIssue(new Uint8Array([0x46, 0x57, 0x53, 0x0e]).buffer), null)
let ordinaryBlobReads = 0
assert.equal(await flashCompatibilityIssueBlob({
  size: 1024 * 1024,
  arrayBuffer: async () => { ordinaryBlobReads++; throw new Error('不应读取普通 SWF 正文') },
}), null)
assert.equal(ordinaryBlobReads, 0, '普通 SWF 兼容检查不应读取整份正文')

console.log('── 森林冰火人 4 的离线 Spil SDK ──')
const legacyRules = flashLegacyBundleRulesForFingerprint({
  bytes: 4_485_060,
  sha256: '2C4D050191E36179FB936D49AE591F3B14821B2DAF51B4621A55A67789F4BC9A',
  bundleBaseUrl: 'https://assets.example/roms/flash/crystal/',
})
assert.equal(legacyRules.length, 6)
assert.equal(
  'http://api.configar.org/cf/pb/1/settings/0/0/f3eea80c7627f4ee2b907453156f4fb1?type=live&nocache=1'
    .replace(legacyRules[0][0], legacyRules[0][1]),
  'https://assets.example/roms/flash/crystal/api.configar.org/cf/pb/1/settings/0/0/f3eea80c7627f4ee2b907453156f4fb1',
)
assert.equal(
  'http://files.cdn.spilcloud.com/flashapi_1_3_1_147/BrandSystem.swf'
    .replace(legacyRules[1][0], legacyRules[1][1]),
  'https://assets.example/roms/flash/crystal/files.cdn.spilcloud.com/flashapi_1_3_1_147/BrandSystem.swf',
)
assert.deepEqual(flashLegacyBundleRulesForFingerprint({
  bytes: 4_485_060,
  sha256: '0'.repeat(64),
  bundleBaseUrl: 'https://assets.example/roms/flash/crystal/',
}), [], '同尺寸的其它 SWF 不能误接 Spil SDK')

console.log('── 启动回退与上传守卫接线 ──')
const adapter = read('src/emulator/adapters/ruffle.ts')
const player = read('src/emulator/EmulatorPlayer.tsx')
const retryPolicy = read('src/emulator/startupRetryPolicy.ts')
const singleUpload = read('src/admin/GameForm.tsx')
const bundleUpload = read('src/admin/swfUpload.ts')
assert.match(adapter, /flashCompatibilityIssue\(loaded\.data\)/, 'Ruffle 启动前必须检查解密后的 SWF')
assert.match(adapter, /flashLegacyBundleRules\([\s\S]*loaded\.data/, 'Ruffle 必须在 load 前接入多 SWF 兼容资源')
assert.match(adapter, /new frameGlobal\.RegExp\(from\.source, from\.flags\)/,
  '正则必须在 Ruffle iframe realm 重建，否则 instanceof RegExp 会失效')
assert.match(player, /isDeterministicStartupFailure\(errorScope, message\)/,
  '启动失败应交给按错误 scope 分流的重试策略')
assert.match(retryPolicy, /Flash 站点锁/,
  'Flash 站点锁仍须按确定性内容错误处理，不能先原样重试')
// 单 SWF 先用 Blob 头校验；只有命中已知长度才读全文摘要，多 SWF 包复用已提取字节。
assert.match(
  singleUpload,
  /await assertSwfBlob\(file\)\s*const issue = await flashCompatibilityIssueBlob\(file\)/,
  '单 SWF 上传只读头部校验，已知站点锁样本才读全文摘要',
)
assert.match(
  bundleUpload,
  /const mainBlob = await extractZipEntryFromBlob\(zip, mainFile\.entry,[\s\S]*?await assertSwfBlob\(mainBlob\)\s*const compatibilityIssue = await flashCompatibilityIssueBlob\(mainBlob\)/,
  '多 SWF 包按 Blob 提取并在首个 PUT 前校验主文件',
)
assert.match(bundleUpload, /extractZipEntryFromBlob\(zip, f\.entry,[\s\S]*?await putOnce\(blob, key, reportPercent\)/,
  '多 SWF 成员直接按 Blob 解压上传，不创建 ArrayBuffer 副本')
assert.match(singleUpload, /const entries = await assertValidZipBlob\(file, file\.name, \{ cacheLocalHeaders: true \}\)[\s\S]*?const plan = planSwfBundle\(entries, slug\)[\s\S]*?setPending\(\{ zip: file,/,
  'Flash ZIP 只读取中央目录并在待上传状态保留原始 File，复用校验过的本地头')
assert.doesNotMatch(singleUpload, /const zip = await file\.arrayBuffer\(\)/,
  '打开 Flash ZIP 不得把整份压缩包读入 ArrayBuffer')
assert.match(singleUpload, /clearValidatedZipBlobLocalHeaders\(pending\.zip\)\s*setPending\(null\)/,
  'Flash 上传完成或取消后释放本地头缓存')
assert.match(
  bundleUpload,
  /const concurrencyTask = import\('@\/services\/romMultipart'\)[\s\S]*?adaptiveUploadConcurrency\(0,\s*0,\s*browserUploadNetworkHints\(\)\)[\s\S]*?\.catch\(\(\) => 1\)/,
  '整包上传要按现有网络自适应规则限并发，策略模块不可用时安全退到单路',
)
assert.match(
  bundleUpload,
  /await runBoundedUploadQueue\(picked, preferred,[\s\S]*?workingMemoryBudget\)/,
  '整包解压和上传必须共用有界队列与设备内存预算',
)
assert.match(singleUpload, /platform === 'flash'[\s\S]{0,260}?await assertSwfBlob\(unpacked\.blob\)/,
  '已打包的 8BG Flash 也必须校验内层 SWF')

console.log('Flash 站点锁兼容性测试全部通过。')
