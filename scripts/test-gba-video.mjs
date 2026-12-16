/** GBA 固定清晰像素画面、整数缩放和工具栏不再提供画质切换入口的回归守卫。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { configureGbaVideo } from '../src/emulator/gbaVideo.ts'

const before = [
  'video_vsync = true',
  'video_smooth = true',
  'video_scale_integer = false',
  'video_scale_integer = false',
  '',
].join('\n')
const once = configureGbaVideo(before)
assert.equal(once, [
  'video_vsync = true',
  'video_smooth = false',
  'video_scale_integer = true',
  '',
].join('\n'))
assert.equal(configureGbaVideo(once), once, '重复应用设置必须幂等')
assert.equal(
  configureGbaVideo('audio_latency = 64\n'),
  'audio_latency = 64\nvideo_smooth = false\nvideo_scale_integer = true\n',
  '缺少的画质配置项要补齐且保留其它配置',
)

const adapter = readFileSync(new URL('../src/emulator/adapters/emulatorjs.ts', import.meta.url), 'utf8')
const tools = readFileSync(new URL('../src/emulator/EmulatorTools.tsx', import.meta.url), 'utf8')
const types = readFileSync(new URL('../src/emulator/types.ts', import.meta.url), 'utf8')
assert.match(adapter, /options\.platform === 'gba' \? \{ shader: 'disabled' \} : \{\}/, 'GBA 应固定关闭额外 shader')
assert.match(adapter, /const applyGbaPixelMode = \(emu: EjsEmulator \| undefined\)[\s\S]*?enableShader\?\.\('disabled'\)/, '开局后覆盖旧模拟器 shader 偏好，固定清晰像素效果')
assert.match(adapter, /applyGbaPixelMode\(emuOf\(\)\)/, 'GBA 默认效果应在运行时就绪后再次应用')
assert.match(adapter, /configureGbaScaling[\s\S]{0,2000}configureGbaVideo\(before\)/, 'GBA 继续固定使用整数缩放和最近邻')
assert.match(adapter, /configureGbaScaling\?\.\(emu\)/)
assert.doesNotMatch(adapter, /readGbaVideoMode|writeGbaVideoMode|setGbaVideoMode|GBA_ADDITIONAL_SHADERS/, '运行时不能再读取或写入滤镜偏好')
assert.doesNotMatch(tools, /gbaVideo|GbaVideoMode|setGbaVideoMode/, '工具栏不再出现 GBA 画质按钮或选项面板')
assert.doesNotMatch(types, /gbaVideoMode|setGbaVideoMode/, '播放器能力接口不再暴露滤镜切换')

console.log('✅ GBA 固定清晰像素（推荐），整数缩放有效，画质菜单已移除')
