/**
 * 旧浏览器（legacy）产物恢复严格模式。
 *
 * ES 模块天生是严格模式；@vitejs/plugin-legacy 把它改写成 SystemJS 经典脚本后没有带上 'use strict'，
 * 而压缩器仍按模块语义改名：代码块里的函数声明只在块内有效，可以和外层变量重名。经典脚本的非严格模式会把它提升成
 * 整个函数的 var，遮住外层变量。2026-12-27～2027-01-02《以撒的结合》等 Flash 游戏在 Chrome 100 / WebView 91 /
 * vivo 浏览器上次次报「TypeError: s is not a function」：loadGameBytes 里的块内函数被压成 s，盖掉了导入的缓存读取函数。
 *
 * 压缩会删掉手写的指令，所以只能在 generateBundle 阶段补；那时文件名已定，用 augmentChunkHash 让文件名跟着换代，
 * 不然同名文件在 CDN 与浏览器里是一年缓存。
 */
export const LEGACY_WRAPPER = '(function(){System.register('
export const LEGACY_STRICT_WRAPPER = '(function(){"use strict";System.register('

const isLegacyFile = (fileName) => /-legacy-[^/]+\.js$/.test(fileName)

/** 认不出外壳时抛错：宁可构建失败，也不能悄悄发出非严格模式的包 */
export function makeLegacyChunkStrict(code, fileName) {
  if (code.startsWith(LEGACY_STRICT_WRAPPER)) return code
  if (!code.startsWith(LEGACY_WRAPPER)) {
    throw new Error(`${fileName} 不是预期的 SystemJS 外壳，无法补严格模式：${code.slice(0, 60)}`)
  }
  return LEGACY_STRICT_WRAPPER + code.slice(LEGACY_WRAPPER.length)
}

export function legacyStrictPlugin() {
  return {
    name: 'legacy-strict-mode',
    apply: 'build',
    enforce: 'post',
    augmentChunkHash() {
      return 'legacy-strict-1'
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          // polyfills-legacy 是 core-js + SystemJS 本体，原本就按经典脚本写，不动
          if (chunk.type !== 'chunk' || !isLegacyFile(chunk.fileName) || /(^|\/)polyfills-legacy-/.test(chunk.fileName)) continue
          chunk.code = makeLegacyChunkStrict(chunk.code, chunk.fileName)
        }
      },
    },
  }
}
