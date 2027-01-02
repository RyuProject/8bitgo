#!/usr/bin/env node
/**
 * 从线上那次固定部署生成新外壳：node prepare.mjs --manifest <pack.mjs 产出的 manifest.json> [--src 已下载的旧构建] [--out 目录]
 *
 * 这个页面的改版源码不在本仓库里，所以只在构建产物上做逐处替换：每处必须恰好命中一次，对不上就失败。
 * 模拟器核心不动；vmWorker 里只改「哪些文件按页读取」和页的大小。改过的文件一律换文件名——页面自带的 Service Worker
 * 对 /assets/ 是缓存优先，原名覆盖会让老访客继续拿到旧代码。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? '' : process.argv[i + 1] }
const release = JSON.parse(readFileSync(join(here, 'release.json'), 'utf8'))
const manifest = JSON.parse(readFileSync(resolve(arg('manifest') || join(here, 'manifest.json')), 'utf8'))
const out = resolve(arg('out') || join(here, '../../../.cloudflare-pages/ra2vm'))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

// —— 取旧构建，逐个核对指纹 ——
const files = new Map()
await Promise.all(Object.entries(release.files).map(async ([name, digest]) => {
  const local = arg('src') && join(resolve(arg('src')), name)
  let bytes
  if (local && existsSync(local)) bytes = readFileSync(local)
  else {
    const response = await fetch(release.base + name, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
    bytes = Buffer.from(await response.arrayBuffer())
  }
  if (sha(bytes) !== digest) throw new Error(`${name} 和固定部署的指纹不符`)
  files.set(name, bytes)
}))

const text = (name) => files.get(name).toString('utf8')
export function replaceOnce(source, from, to, label) {
  const first = source.indexOf(from)
  if (first < 0 || source.indexOf(from, first + 1) >= 0) throw new Error(`替换点「${label}」应恰好出现一次`)
  return source.slice(0, first) + to + source.slice(first + from.length)
}
/** 替换 [from, to) 之间的内容，两端标记都必须唯一。 */
function replaceBetween(source, from, to, body, label) {
  const a = source.indexOf(from), b = source.indexOf(to, a + 1)
  if (a < 0 || b < 0 || source.indexOf(from, a + 1) >= 0) throw new Error(`替换段「${label}」对不上`)
  return source.slice(0, a) + body + source.slice(b)
}
const cut = (source, from, to, label) => {
  const a = source.indexOf(from), b = source.indexOf(to, a + 1)
  if (a < 0 || b < 0 || source.indexOf(from, a + 1) >= 0) throw new Error(`截取段「${label}」对不上`)
  return source.slice(a, b)
}
const INDEX = 'assets/index-BEusX1IU.js', PICKER = 'assets/GameSourcePickerView-BdnwD7Js.js', PAGE = 'assets/page-Dw2UonbH.js', WORKER = 'assets/vmWorker-C3m1_-ie.js'

// —— 加载器 ——
const PREWARM = ['vmWorker-C3m1_-ie.js', 'v86-ByS5U2dn.wasm', 'boot-DInJCMfl.bin'].map((n) => `/assets/${n}`)
for (const n of PREWARM) if (!files.has(n.slice(1))) throw new Error(`预热清单里的 ${n} 不存在`)
let loader = replaceOnce(readFileSync(join(here, 'loader.js'), 'utf8'), '/*__MANIFEST__*/null/*__END__*/', JSON.stringify(manifest), '清单')
loader = replaceOnce(loader, '/*__PREWARM__*/[]/*__END__*/', JSON.stringify(PREWARM), '引擎预热')
const loaderName = `assets/ra2Loader-${sha(loader).slice(0, 8)}.js`
files.set(loaderName, Buffer.from(loader))

// —— 资源选择页：整包 7z → 分块加载，开局层到齐就进游戏 ——
let picker = text(PICKER)
picker = `import{loadRa2 as __load,VERSION as __version,ACCEPTED_VERSIONS as __accepted}from"./${loaderName.slice(7)}";` + picker
picker = replaceOnce(picker, 'if(g===X&&u.current.includes("ra2"))', 'if(__accepted.includes(g)&&u.current.includes("ra2"))', '已缓存判断')
picker = replaceBetween(picker, 'let y=0,C=0;const{file:T}=await De(', '}catch(g){if(c.signal.aborted)return;l.current=!1',
  `const y=await __load(G,{signal:c.signal,normalize:V,onProgress:M=>r({...H,...M,phase:"downloading"})});` +
  `r(M=>({...M,phase:"launching"}));const C=(await ue(y,"ra2"))[0];` +
  // 选择页一交出游戏就会卸载，它的清理会 abort 这一局；先脱钩，后台的音乐和地图才能继续下。
  `if(p.current!==c)return;p.current=null;ve(C.game.id);` +
  `y.completion.then(()=>de({original:{label:y.label,files:new Map(y.files)}})).then(()=>window.localStorage.setItem(J,__version)).catch(M=>console.warn("[红警2] 资源没有缓存，下次需要重新下载",M));o(C)`, '下载流程')
const zh = `const __t=(a,b)=>document.documentElement.lang.startsWith("zh")?a:b;`
picker = replaceBetween(picker, 'A=c=>`${(c/1024/1024).toFixed(1)} MB`', 'return S.jsxs("section",{className:"game-folder-panel game-source-picker"',
  `A=c=>(c/1048576).toFixed(c<104857600?1:0),R=a.total?Math.min(100,a.loaded/a.total*100):0,` +
  `B=a.phase==="downloading"?R:a.phase==="launching"?100:void 0,` +
  `I=a.phase==="error"?__t("资源没有下载完","Download interrupted"):a.phase==="launching"?__t("正在进入游戏","Starting the game"):a.phase==="downloading"?__t("正在下载游戏资源","Downloading game data"):__t("正在准备","Getting ready"),` +
  `N2=a.speed>0?Math.ceil((a.total-a.loaded)/a.speed):0,` +
  `i=a.phase==="error"?a.error:a.phase==="downloading"?\`\${A(a.loaded)} / \${A(a.total)} MB\`+(a.speed>0?\` · \${(a.speed/1048576).toFixed(1)} MB/s\`:"")+(N2>1?" · "+(N2<60?__t("约 "+N2+" 秒","about "+N2+"s"):__t("约 "+Math.ceil(N2/60)+" 分钟","about "+Math.ceil(N2/60)+" min")):""):__t("其余资源会在游戏里继续下载","The rest keeps downloading while you play"),` +
  `m=a.phase==="downloading"?Math.floor(R)+"%":"";`, '进度文案')
picker = replaceOnce(picker, 'title:h("正在准备红色警戒 2")', 'title:""', '标题')
picker = replaceOnce(picker, 'children:h("重试自动加载")', 'children:__t("继续下载","Resume")', '重试按钮')
picker = replaceOnce(picker, 'const H={phase:"waiting"', `${zh}const H={phase:"waiting"`, '语言')

// —— 主程序：加载画面、设置抽屉、去掉和游戏无关的浮层 ——
let index = text(INDEX)
index = replaceBetween(index, 'function U6({title:c,phase:l,detail:i', 'function _6(', // Ra2LoadingView
  `function U6({title:c,phase:l,detail:i,progressLabel:s="",progress:o,action:f}){return h.jsxs("div",{className:"r2-load",children:[` +
  `h.jsxs("div",{className:"r2-load-row",children:[h.jsx("strong",{role:"status",children:l}),h.jsx("span",{children:/%$/.test(s)?s:""})]}),` +
  `h.jsx("div",{className:"r2-bar"+(o===void 0?" r2-bar-wait":""),role:"progressbar","aria-label":l,"aria-valuemin":0,"aria-valuemax":100,"aria-valuenow":o===void 0?void 0:Math.round(o),children:h.jsx("i",{style:{width:(o??100)+"%"}})}),` +
  `h.jsxs("div",{className:"r2-load-row r2-load-foot",children:[h.jsx("span",{children:i}),f]}),` +
  `h.jsxs("p",{className:"r2-legal",children:[h.jsx("span",{lang:"en",children:"EA has not endorsed and does not support this product. "}),h.jsx("a",{href:"/licenses/",target:"_blank",rel:"noopener noreferrer",children:"GPL-3.0"})]})]})}`, '加载画面')
// 雷达背景和标志沿用原来的矢量图，只取「显示器玻璃」里面那一块铺满画面。
index = replaceOnce(index, 'className:"ra2-console-art",viewBox:"0 0 800 600",preserveAspectRatio:"none"', 'className:"ra2-console-art",viewBox:"40 120 540 226",preserveAspectRatio:"xMidYMid meet"', '背景取景')
index = replaceOnce(index, 'document.title=`${x("红色警戒2 网页版")} · ${yp}`', 'document.title=x("红色警戒2 网页版")', '标题文字')
index = replaceOnce(index, 'h.jsx(K6,{}),h.jsx(lb,{}),', 'h.jsx(K6,{}),new URLSearchParams(location.search).has("ai")&&h.jsx(lb,{}),', 'AI 连接')

// 点回游戏画面就收起设置。
index = replaceOnce(index, 'h.jsx("canvas",{ref:o,id:"screen"', 'h.jsx("canvas",{onPointerDownCapture:()=>xp(!0),ref:o,id:"screen"', '点画面收起')
const bar = cut(index, 'h.jsx("button",{id:"vm-controls-toggle"', ',Ls.createPortal(h.jsxs(vs,{id:"vm-cheat-dialog"', '工具栏')
const part = (from, to, label) => cut(`${bar},`, from, to, label).replace(/,$/, '')
const el = {
  toggle: part('h.jsx("button",{id:"vm-controls-toggle"', 'h.jsx("span",{className:"brand"', '开关'),
  stats: part('h.jsx("output",{id:"vm-fps"', 'h.jsxs("div",{className:"resolution-controls",children:[h.jsx("span",{className:"label",children:x("超分")', '帧率'),
  upscale: part('h.jsxs("div",{className:"resolution-controls",children:[h.jsx("span",{className:"label",children:x("超分")', 'h.jsxs("div",{className:"resolution-controls reshade-controls"', '超分'),
  reshade: part('h.jsxs("div",{className:"resolution-controls reshade-controls"', 'h.jsxs("div",{className:"rate-controls vm-clock-controls"', '滤镜'),
  resolution: part('h.jsxs("div",{className:"resolution-controls",children:[h.jsx("span",{className:"label",children:x("分辨率")', 'h.jsxs("div",{className:"volume-controls slider-item"', '分辨率'),
  volume: part('h.jsxs("div",{className:"volume-controls slider-item"', 'h.jsxs("button",{id:"vm-quick-start"', '音量'),
  quick: part('h.jsxs("button",{id:"vm-quick-start"', 'l.onCollectPerformance&&', '快速开局'),
  perf: part('l.onCollectPerformance&&', 'C2,!1,h.jsxs("button",{id:"vm-cheat-guides"', '诊断'),
  cheats: part('h.jsxs("button",{id:"vm-cheat-guides"', 'h.jsx("button",{id:"vm-save-download"', '作弊码'),
  saves: part('h.jsx("button",{id:"vm-save-download"', 'h.jsxs("button",{id:"vm-custom-maps"', '存档'),
  maps: part('h.jsxs("button",{id:"vm-custom-maps"', 'h.jsx("button",{id:"vm-change-source"', '地图包'),
  source: part('h.jsx("a",{id:"vm-open-source"', 'Rp()&&h.jsx("button",{id:"vm-edge-notice"', '源码链接'),
  edge: part('Rp()&&h.jsx("button",{id:"vm-edge-notice"', 'h.jsx("button",{id:"vm-fullscreen"', 'Edge 提醒'),
  full: bar.slice(bar.indexOf('h.jsx("button",{id:"vm-fullscreen"')),
}
el.toggle = replaceOnce(el.toggle, 'children:f?"☰":"✕"', `children:h.jsx("svg",{viewBox:"0 0 24 24","aria-hidden":"true",children:h.jsx("path",{d:f?"M4 7h10M18 7h2M4 17h2M10 17h10M16 4.5v5M8 14.5v5":"M6 6l12 12M18 6L6 18"})})`, '开关图标')
el.source = replaceOnce(el.source, 'children:"GitHub"', 'children:__t("开源代码","Source code")', '源码文字')
el.reshade = replaceOnce(el.reshade, 'children:"ReShade"', 'children:__t("滤镜","Filter")', '滤镜文字')
const group = (title, name, items) => `h.jsxs("section",{className:"r2-group r2-${name}",children:[h.jsx("h4",{children:${title}}),${items.join(',')}]})`
const drawer = `${el.toggle},h.jsxs("div",{className:"r2-drawer",children:[` + [
  group('__t("画面","Display")', 'display', [el.full, el.resolution, el.upscale, el.reshade]),
  group('__t("声音","Sound")', 'sound', [el.volume]),
  group('__t("对局","Match")', 'match', [el.quick, el.maps, el.cheats]),
  group('__t("存档","Saves")', 'saves', [el.saves]),
  group('__t("运行状态","Status")', 'status', [el.stats, el.perf, el.edge, el.source]),
].join(',') + `]})`
index = index.replace(bar, () => drawer)
index = replaceOnce(index, 'function ky({model:c', `${zh}function ky({model:c`, '工具栏语言')
// 控制栏默认收起，游戏画面不被挡住。
const collapsedStore = /,_f=([\w$]+)\(!1\)/
if (!collapsedStore.test(index)) throw new Error('替换点「默认收起」对不上')
index = index.replace(collapsedStore, ',_f=$1(!0)')

files.set(PICKER, Buffer.from(picker)); files.set(INDEX, Buffer.from(index))

// —— 样式、入口 ——
const skin = readFileSync(join(here, 'skin.css'))
const skinName = `assets/skin-${sha(skin).slice(0, 8)}.css`
files.set(skinName, skin)
let html = text('index.html')
html = replaceOnce(html, '<title>Red Alert 2 in your browser · ra2.games</title>', '<title>红色警戒 2</title>', '标题')
html = replaceOnce(html, '<link rel="stylesheet" crossorigin href="/assets/index-BDvG8LVb.css">',
  ['page-Dw2UonbH', 'progressiveFiles-Cnl0bP5M', 'archiveExtract-C3Qiv1AZ', 'customMapPackage-6hk3Uppj', 'GameSourcePickerView-BdnwD7Js'].map((n) => `<link rel="modulepreload" crossorigin href="/assets/${n}.js">`).join('\n    ') +
  `\n    <link rel="modulepreload" crossorigin href="/${loaderName}">` +
  `\n    <link rel="preconnect" href="https://cn-assets.8bitgo.com" crossorigin>` +
  `\n    <link rel="stylesheet" crossorigin href="/assets/index-BDvG8LVb.css">\n    <link rel="stylesheet" crossorigin href="/assets/GameSourcePicker-BIVYqowk.css">\n    <link rel="stylesheet" crossorigin href="/${skinName}">`, '预加载')
// JS 执行前先有底色和进度条占位，不闪白。
html = replaceOnce(html, '<div id="root"></div>', '<div id="root"><div class="r2-load r2-load-first"><div class="r2-bar r2-bar-wait"><i style="width:100%"></i></div></div></div>', '首屏占位')
files.set('index.html', Buffer.from(html))
files.set('manifest.webmanifest', Buffer.from(text('manifest.webmanifest').replaceAll('ra2.games', '红色警戒 2')))
files.set('_headers', Buffer.from('/assets/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable\n'))

// —— 没选过分辨率时按画面形状给默认值：矮屏触控设备用 800×600，界面和文字才看得清 ——
let page = text(PAGE)
page = replaceOnce(page, 'function P2(t){try{return Un(window.localStorage.getItem(`${Bn}${t}`))}catch{return null}}',
  'function P2(t){let e=null;try{e=window.localStorage.getItem(`${Bn}${t}`)}catch{}if(!e){const s=innerWidth/Math.max(1,innerHeight);e=innerHeight<520&&matchMedia("(pointer:coarse)").matches?"800x600":s<1.45?"1024x768":"1280x720"}return Un(e)}', '默认分辨率')
page = replaceOnce(page, 'L("启动层已就绪 · 其他资源 {0}/{1}：{2}",at.loaded,at.total,at.detail)', '(document.documentElement.lang.startsWith("zh")?"其余资源正在后台下载":"Downloading the rest in the background")', '后台提示')
page = replaceOnce(page, 'return`ra2.games-${t}`', 'return`8bitgo-${t}`', '默认玩家名')
files.set(PAGE, Buffer.from(page))

// —— 四个大文件改用过场动画那套按页读取：打开时只读目录，用到哪读到哪。主线程和 Worker 各有一份游戏配置 ——
const SPARSE = 'sparseFilePrefixes:{"movies01.mix":1024*1024,"movies02.mix":1024*1024}'
for (const name of [INDEX, WORKER]) files.set(name, Buffer.from(replaceOnce(text(name), SPARSE, SPARSE.replace('}', ',"theme.mix":65536,"ra2.mix":65536,"language.mix":65536,"multi.mix":65536}'), `按页读取 ${name}`)))

// 原来 2MB 一页，启动时扫一遍 15 首曲子的文件头就等于把整个音乐包都等下来；改成 64KB，和 pack.mjs 的页一致。
let vm = text(WORKER)
vm = replaceOnce(vm, 'const n=2*1024*1024,o=Math.floor(i.position/n)*n', 'const n=65536,o=Math.floor(i.position/n)*n', '读取页')
vm = replaceOnce(vm, 'Math.min(2097152,n-d);this.speculating=!0', 'Math.min(65536,n-d);this.speculating=!0', '顺序预读页')
files.set(WORKER, Buffer.from(vm))

// —— 改过内容的 /assets/ 换名，并让所有引用跟着换；换名会连带改到引用者，直到稳定 ——
const renamed = new Map()
const dirty = new Set([INDEX, PICKER, PAGE, WORKER])
for (let grew = true; grew;) {
  grew = false
  for (const [name, bytes] of files) {
    if (!/^assets\/.*\.js$/.test(name) || dirty.has(name)) continue
    if ([...dirty].some((d) => bytes.includes(d.slice(7)))) { dirty.add(name); grew = true }
  }
}
const stamp = sha([...dirty].sort().map((n) => sha(files.get(n))).join()).slice(0, 8)
for (const name of dirty) renamed.set(name.slice(7), name.slice(7).replace(/-[\w-]{8}\.js$/, `-${stamp}.js`))
if (new Set(renamed.values()).size !== renamed.size) throw new Error('换名后重名')
const result = new Map()
for (const [name, bytes] of files) {
  let body = bytes
  if (/\.(js|html)$/.test(name) && [...renamed.keys()].some((old) => body.includes(old))) {
    let s = body.toString('utf8')
    for (const [old, next] of renamed) s = s.replaceAll(old, next)
    body = Buffer.from(s)
  }
  const base = name.startsWith('assets/') ? name.slice(7) : ''
  result.set(renamed.has(base) ? `assets/${renamed.get(base)}` : name, body)
}
// 整包 7z 不再使用，但「附加地图包」仍要靠它解压，所以相关文件保留。
rmSync(out, { recursive: true, force: true })
for (const [name, bytes] of result) { mkdirSync(dirname(join(out, name)), { recursive: true }); writeFileSync(join(out, name), bytes) }
console.log(`已生成 ${result.size} 个文件：${out}`)
