import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { guardPspViewportQuery } from './helpers/ppsspp-runtime-patch.mjs'

const needle = 'var prevViewport=canvas.GLctxObject.GLctx.getParameter(2978);autoResizeViewport=prevViewport[0]===0&&prevViewport[1]===0&&prevViewport[2]===canvas.width&&prevViewport[3]===canvas.height'
const fixture = `if(canvas.GLctxObject?.GLctx){${needle};}`
const patched = guardPspViewportQuery(fixture)
assert.match(patched, /prevViewport!=null&&prevViewport\.length>=4/)
assert.equal(guardPspViewportQuery(patched), patched, '保护补丁重复运行必须幂等')
assert.throws(() => guardPspViewportQuery('no locked WebGL viewport anchor'), /无法唯一定位/)

const expression = /autoResizeViewport=(.*?);}/.exec(patched)?.[1]
assert.ok(expression, '测试夹具必须仍然可执行')
const evaluate = (prevViewport, width = 640, height = 480) => vm.runInNewContext(expression, {
  prevViewport,
  canvas: { width, height },
})
assert.equal(evaluate(null), false, 'context 丢失时 getParameter 返回 null 不应抛错')
assert.equal(evaluate(undefined), false, '缺少 viewport 值时不应抛错')
assert.equal(evaluate(new Int32Array([0, 0, 640, 480])), true, '正常视口需保持自动尺寸判断')
assert.equal(evaluate(new Int32Array([0, 0, 320, 240])), false, '用户自定义视口不能被重置')

const currentRuntime = readFileSync(new URL('../public/ppsspp/v0dbfaca/v34/PPSSPPSDL.js', import.meta.url), 'utf8')
assert.ok(currentRuntime.includes('prevViewport!=null&&prevViewport.length>=4'), '当前发布的运行时必须带 context loss 保护')
assert.equal(currentRuntime.split(needle).length, 1, '当前发布的运行时不能残留未保护的 viewport 索引')

console.log('✓ PPSSPP WebGL context loss 下的空视口回归通过')
