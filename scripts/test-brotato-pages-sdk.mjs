import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const patcher = resolve(repo, 'scripts/patch-brotato-pages.mjs')
const fixture = mkdtempSync(resolve(tmpdir(), '8bitgo-brotato-sdk-'))

try {
  writeFileSync(resolve(fixture, 'index.js'), 'var GodotFS={sync:function(){return Promise.resolve(null)}};var GodotOS={request_quit:function()')
  writeFileSync(resolve(fixture, 'index.html'), `<!doctype html>
<html><head></head><body>
<canvas id='canvas'></canvas>
<script type='text/javascript' src='index.js'></script>
<script>
const GODOT_CONFIG = {"args":[],"canvasResizePolicy":2};
var engine = new Engine(GODOT_CONFIG);
function displayFailureNotice(err) { var msg = err.message || err; console.error(msg); }
engine.startGame({
\t\t\t\t\t'onProgress': function (current, total) {
\t\t\t\t\t\tif (total > 0) statusProgressInner.style.width = current / total * 100 + '%';
\t\t\t\t\t},
\t\t\t\t}).then(() => {
\t\t\t\t\tsetStatusMode('hidden');
\t\t\t\t\tinitializing = false;
\t\t\t\t}, displayFailureNotice);
</script></body></html>`)

  const run = () => spawnSync(process.execPath, [patcher, fixture], { encoding: 'utf8' })
  const first = run()
  assert.equal(first.status, 0, first.stderr || first.stdout)

  const html = readFileSync(resolve(fixture, 'index.html'), 'utf8')
  const engine = readFileSync(resolve(fixture, 'index.js'), 'utf8')
  const saveBridge = readFileSync(resolve(fixture, '8bitgo-save-bridge.js'), 'utf8')
  const media = html.indexOf('8bitgo-media-bridge.js?v=')
  const runtime = html.indexOf('8bitgo-runtime-bridge.js?v=')
  const sdk = html.indexOf('8bitgo-game-sdk.min.js?v=')
  const save = html.indexOf('8bitgo-save-bridge.js?v=')
  const godot = html.indexOf("src='index.js'")
  assert.ok(media >= 0 && media < godot, '媒体桥必须在 Godot 初始化前装好音频采集')
  assert.ok(runtime > media && sdk > runtime && save > sdk && save < godot, '运行桥、SDK 与云存档桥必须先于游戏引擎加载')
  assert.match(html, /data-canvas-selector="#canvas"/, 'SDK 必须绑定 Brotato 的游戏画布')
  assert.match(html, /BrotatoCloudSave\.initializeBeforeStart\(\)\.then\(\(\) => engine\.startGame/,
    '加载云端存档必须早于 Godot 初始化并读取 IDBFS')
  assert.match(html, /BrotatoCloudSave\.markStarted\(\);[\s\S]*EightBitGoGameSDK\?\.reportPlayable\(\)/,
    '游戏启动后必须启用自动存档并通知播放器开始直播')
  assert.match(html, /EightBitGoBridge\?\.reportProgress/, '大体积游戏启动必须持续喂进度看门狗')
  assert.match(engine, /Module\['8bitgoSyncPersistentFS'\]=function\(\)/, '存档快照前必须把 Godot 内存文件系统同步到 IDBFS')
  assert.match(saveBridge, /const DATABASE = '\/userfs';[\s\S]*const DATABASE_VERSION = 21;/,
    '云存档必须读写 Brotato 引擎实际使用的 IDBFS 数据库')
  assert.match(saveBridge, /const FORMAT = '8bitgo-brotato-idbfs';/, '云存档格式必须与其它 Godot 游戏隔离')
  assert.match(saveBridge, /window\.BrotatoCloudSave = Object\.freeze/)
  assert.match(saveBridge, /const engine = window\.engine;/)

  // 真的执行那一段：只有 WebGL1 时带上 GLES2 参数，有 WebGL2 时启动参数一个字都不能变。
  const boot = html.match(/const GODOT_CONFIG = [\s\S]*?var engine = new Engine\(GODOT_CONFIG\);/)?.[0]
  assert.ok(boot, '找不到引擎创建片段')
  const argsWith = (webgl2) => {
    class Engine { constructor(config) { this.args = config.args } }
    Engine.isWebGLAvailable = (version = 1) => version === 1 || webgl2
    return new Function('Engine', `${boot}; return engine.args`)(Engine)
  }
  assert.deepEqual(argsWith(false), ['--video-driver', 'GLES2'], '没有 WebGL2 时必须改用 GLES2，否则启动即崩')
  assert.deepEqual(argsWith(true), [], '有 WebGL2 时不得改变渲染方式')

  const second = run()
  assert.equal(second.status, 0, second.stderr || second.stdout)
  const htmlAgain = readFileSync(resolve(fixture, 'index.html'), 'utf8')
  const engineAgain = readFileSync(resolve(fixture, 'index.js'), 'utf8')
  assert.equal((htmlAgain.match(/8bitgo-game-sdk\.min\.js\?v=/g) || []).length, 1, '重复构建不能重复插入 SDK')
  assert.equal((htmlAgain.match(/BrotatoCloudSave\.initializeBeforeStart\(\)/g) || []).length, 1, '重复构建不能重复包裹启动流程')
  assert.equal((htmlAgain.match(/'--video-driver', 'GLES2'/g) || []).length, 1, '重复构建不能重复加渲染参数')
  assert.equal((engineAgain.match(/Module\['8bitgoSyncPersistentFS'\]/g) || []).length, 1, '重复构建不能重复注入同步出口')

  // Pages 单文件上限 25MB，资源包切片存放，由 Worker 按顺序拼回一份 index.pck。
  const { default: worker } = await import('../deploy/cloudflare-pages/brotato/_worker.js')
  const upstream = JSON.parse(readFileSync(resolve(repo, 'deploy/cloudflare-pages/brotato/upstream.json'), 'utf8'))
  const chunkCount = Object.keys(upstream.files).filter((name) => name.startsWith('/pck-chunks/')).length
  const asked = []
  const env = (missing) => ({ ASSETS: { fetch: async (input) => {
    const path = new URL(input.url ?? input).pathname
    asked.push(path)
    if (path === missing) return new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })
    return new Response(path.startsWith('/pck-chunks/') ? `${path.slice(17, 20)},` : 'asset', { headers: { 'content-type': 'application/octet-stream' } })
  } } })
  const pck = await worker.fetch(new Request('https://x/index.pck'), env())
  assert.equal(pck.status, 200)
  assert.equal(await pck.text(), Array.from({ length: chunkCount }, (_, i) => `${String(i).padStart(3, '0')},`).join(''), '切片必须齐全且按序拼接')
  const head = await worker.fetch(new Request('https://x/index.pck', { method: 'HEAD' }), env())
  assert.equal(head.headers.get('content-length'), String(upstream.pckBytes))
  assert.equal((await worker.fetch(new Request('https://x/index.pck'), env('/pck-chunks/part-000.bin'))).status, 502, '首片缺失时要报错，不能把网页当资源包')
  await assert.rejects((await worker.fetch(new Request('https://x/index.pck'), env('/pck-chunks/part-003.bin'))).text(), '中途缺片必须断开，不能交出残缺资源包')
  assert.equal(await (await worker.fetch(new Request('https://x/index.js'), env())).text(), 'asset')
} finally {
  rmSync(fixture, { recursive: true, force: true })
}

console.log('Brotato 8BitGo SDK、云存档与自动直播接线检查通过')
