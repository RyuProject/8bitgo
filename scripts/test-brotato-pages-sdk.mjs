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

  const second = run()
  assert.equal(second.status, 0, second.stderr || second.stdout)
  const htmlAgain = readFileSync(resolve(fixture, 'index.html'), 'utf8')
  const engineAgain = readFileSync(resolve(fixture, 'index.js'), 'utf8')
  assert.equal((htmlAgain.match(/8bitgo-game-sdk\.min\.js\?v=/g) || []).length, 1, '重复构建不能重复插入 SDK')
  assert.equal((htmlAgain.match(/BrotatoCloudSave\.initializeBeforeStart\(\)/g) || []).length, 1, '重复构建不能重复包裹启动流程')
  assert.equal((engineAgain.match(/Module\['8bitgoSyncPersistentFS'\]/g) || []).length, 1, '重复构建不能重复注入同步出口')
} finally {
  rmSync(fixture, { recursive: true, force: true })
}

console.log('Brotato 8BitGo SDK、云存档与自动直播接线检查通过')
