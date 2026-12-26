#!/usr/bin/env node
/**
 * 从本站 legacy FBNeo 构建生成纯 JS 后备，保留同一核心的驱动和 RomData。
 * 需要 7z 和 Binaryen 的 wasm2js 133。生成后运行 npm run ejspatch 更新核心校验清单。
 * 核心升级时应重新核对 64 位导入映射并实测游戏画面与读档。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const temp = mkdtempSync(join(tmpdir(), '8bg-fbneo-js-'))
const source = join(root, 'public/emulatorjs/cores/fbneo-legacy-wasm.data')
const output = join(root, 'public/emulatorjs/cores/fbneo-js-legacy-wasm.data')
const run = (cmd, args, cwd = temp) => execFileSync(cmd, args, { cwd, stdio: 'inherit', maxBuffer: 16 * 1024 * 1024 })
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
try {
  if (sha(readFileSync(source)) !== '9dbb6242c028f4179549f324688b654353881beb552292f939bc6171a0828b5f') {
    throw new Error('原版 FBNeo 构建已变化，请先核对胶水映射和核心兼容性')
  }
  run('7z', ['x', '-y', source])
  const wasm = join(temp, 'fbneo_libretro.wasm')
  const converted = join(temp, 'converted.js')
  run('wasm2js', [wasm, '--all-features', '--emscripten', '-O', '-o', converted])
  let glue = readFileSync(join(temp, 'fbneo_libretro.js'), 'utf8')
  const start = glue.indexOf('async function createWasm()')
  const end = glue.indexOf('class ExitStatus', start)
  if (start < 0 || end < 0 || !glue.includes('wasmExports["vh"]') || !glue.includes('wasmExports["xh"]')) {
    throw new Error('核心胶水格式变化，请重新核对转换适配')
  }
  // wasm2js 把 i64 参数拆为两个 i32，原胶水仍以 BigInt 调用导出函数。
  if (!glue.includes('pb:_fd_seek') || !glue.includes('tb:___syscall_ftruncate64') ||
      !glue.includes('xb:_clock_time_get') || !glue.includes('lb:__mktime_js')) {
    throw new Error('核心的 64 位导入映射变化，请重新核对转换适配')
  }
  // 转换器把 i64 导入拆成低、高两个字；文件定位必须恢复完整偏移，否则 ZIP 无法打开。
  const bridge = `async function createWasm(){addRunDependency("wasm-instantiate");try{const info=getWasmImports(),a=info.a,seek=a.pb,truncate=a.tb,clock=a.xb,mktime=a.lb;let tempRet0=0;const join64=(lo,hi)=>(BigInt(hi)<<32n)|BigInt(lo>>>0);a.pb=(fd,lo,hi,whence,ptr)=>seek(fd,join64(lo,hi),whence,ptr);a.tb=(fd,lo,hi)=>truncate(fd,join64(lo,hi));a.xb=(id,lo,hi,ptr)=>clock(id,join64(lo,hi),ptr);a.lb=(...args)=>{const value=mktime(...args);tempRet0=Number(BigInt.asIntN(32,value>>32n));return Number(BigInt.asIntN(32,value))};const raw=instantiate({...info,env:{getTempRet0:()=>tempRet0}});for(const k of Object.keys(raw)){if(typeof raw[k]==="function"){const fn=raw[k];raw[k]=(...args)=>fn(...args.flatMap(v=>typeof v==="bigint"?[Number(BigInt.asIntN(32,v)),Number(BigInt.asIntN(32,v>>32n))]:[v]));}}wasmExports=Asyncify.instrumentWasmExports(raw);wasmMemory=wasmExports["vh"];updateMemoryViews();wasmTable=wasmExports["xh"];removeRunDependency("wasm-instantiate");return wasmExports}catch(e){readyPromiseReject(e);throw e}}`
  glue = glue.slice(0, start) + readFileSync(converted, 'utf8') + '\n' + bridge + glue.slice(end)
  glue = glue.replace('new WebAssembly.RuntimeError(what)', 'new Error(what)')
  // 部分浏览器连 WebGL 构造器都不提供，软件上下文仍可正常绘制。
  glue = glue.replaceAll('gl instanceof WebGLRenderingContext',
    '(typeof WebGLRenderingContext==="undefined" ? !!gl : gl instanceof WebGLRenderingContext)')
  // 软件画面可能返回 -1 属性位置，保留空槽以免模拟 GL 调用中断。
  glue = glue.replaceAll('var cb=GL.currentContext.clientBuffers[index];cb.enabled=',
    'var cb=GL.currentContext.clientBuffers[index]??(GL.currentContext.clientBuffers[index]={enabled:false,clientside:false});cb.enabled=')
  writeFileSync(join(temp, 'fbneo_libretro.js'), glue)
  unlinkSync(wasm)
  unlinkSync(converted)
  if (readdirSync(temp).some(n => n.endsWith('.wasm'))) throw new Error('后备包仍含 WASM')
  const archive = join(temp, 'fbneo-js.data')
  run('7z', ['a', '-t7z', '-mx=5', archive, 'fbneo_libretro.js', 'build.json', 'core.json', 'license.txt'])
  copyFileSync(archive, output)
  console.log(`✔ 纯 JS 核心 ${sha(readFileSync(output))}`)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
