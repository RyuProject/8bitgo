#!/usr/bin/env node
/**
 * 编译隔离的文曲星 NC1020 网页试玩版。只打包模拟器与 LCD 素材，机器固件和游戏由玩家本机提供。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = resolve(root, 'vendor/wqx-nc2000')
const output = resolve(root, 'public/wqx/v1')
const upstream = readFileSync(resolve(source, 'README.md'), 'utf8')

if (!existsSync(resolve(source, 'LICENSE')) || !upstream.includes('NC2000/1020Emu')) {
  throw new Error('NC2000 模拟器源码或 GPL-3.0 许可文件缺失，拒绝编译。')
}

const sources = [
  'main.cpp', 'nc2000.cpp', 'misc/disassembler.cpp', 'cpu_loop.cpp', 'comm.cpp',
  'mem.cpp', 'rom.cpp', 'nor.cpp', 'nand.cpp', 'ram.cpp', 'dsp_new/dsp_core.cpp',
  'dsp_new/dsp_cmd.cpp', 'sound.cpp', 'cmd.cpp', 'ansi/w65c02cpu.cpp',
  'ansi/w65c02op.cpp', 'NekoDriverIO.cpp', 'key_new.cpp', 'compare/c6502.cpp',
  'cpu_loop_new.cpp', 'settings.cpp', 'display.cpp', 'io_new.cpp',
  'lcdstripe/json.cpp', 'lcdstripe/lcdpainter.cpp', 'cpu.cpp', 'console.cpp',
  'misc/disassembler_new.cpp', 'iv_uart.cpp', 'misc/convert.cpp',
  'misc/experiment.cpp', 'rtc.cpp', 'timer_ab.cpp',
]

mkdirSync(output, { recursive: true })
const args = [
  '-std=c++11', '-O2', '-DHANDYPSP', '-Wno-deprecated-declarations',
  '-sUSE_SDL=2', '-sALLOW_MEMORY_GROWTH=1', '-sINITIAL_MEMORY=67108864',
  '-sMAXIMUM_MEMORY=268435456', '-sSTACK_SIZE=1048576', '-sENVIRONMENT=web',
  '-sEXIT_RUNTIME=0', '-sEXPORTED_RUNTIME_METHODS=FS',
  '-sEXPORTED_FUNCTIONS=_main,_wqx_key_event,_wqx_input_text',
  '--preload-file', `${resolve(source, 'resource')}@resource`,
  '-I', source,
  ...sources.map((file) => resolve(source, file)),
  '-o', resolve(output, 'nc2000.js'),
]

const result = spawnSync('em++', args, { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)

console.log('NC1020 网页版已生成到 public/wqx/v1。固件和游戏文件未打包。')
