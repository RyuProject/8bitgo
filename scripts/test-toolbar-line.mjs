/**
 * 模拟器工具栏「只占一行」的回归测试。跑：npm run test:toolbar
 *
 * ## 这一份在守什么
 *
 * 桌面端工具栏是**绝对定位压在画面底部**的（EmulatorPlayer 里的 overlayBar），
 * 所以它多折一行不是「界面丑一点」，而是**直接盖住游戏画面**。
 * 而它折行的门槛低得出乎意料 —— 只要有人往里加一段长度不定的文字。
 *
 * ## 那个反直觉的原因：truncate 在 flex-wrap 里是不生效的
 *
 * 工具栏是 `flex-wrap`。flex 的**换行判定用的是压缩前的尺寸**
 * （hypothetical main size），压缩只在换完行、每一行内部才发生。
 * 于是一个挂了 truncate 的长文本 span 根本走不到截断那一步 ——
 * 它先把自己（和它后面的按钮）顶到第二行去了。
 *
 * /play-local 上真实发生过：`📄 rusty-lake-hotel.swf · 21.1 MB` 加一句
 * `识别为 Flash 网页游戏（文件头为 SWF 标识）`，把「更换 ROM / 沉浸模式 / 全屏」
 * 挤成第二行盖在画面上。三个 span 当时**都**挂着 truncate，一个都没生效。
 *
 * ## 因此定下的规矩，也就是下面在查的东西
 *
 *   1. 长度不定的文字**只能**待在那一个 `flex-1`（= flex: 1 1 0%，basis 0）的区块里。
 *      basis 0 意味着换行判定时它算 0 宽 —— 永远不会把别人挤下去，只吃剩下的空隙。
 *   2. 工具栏的直接子节点里不许再出现 truncate —— 那就是「以为自己会截断、其实会折行」。
 *   3. 工具栏默认保留 flex-wrap：联机 + 直播 + 观众那几个纯文字徽章压不动，
 *      游戏画面上的浮动栏必须允许折行；详情页手机端文档流工具栏则锁一行并横向滚动，
 *      因为外层只预留一行高度，折行会把下方内容推移。
 *   4. 右侧控件组要 shrink-0 —— 里面有 <select>，表单控件在 flex 里是会被压扁的。
 *
 * 数值验证（headless Chromium 量的行高，320–1400px 两种形态）不在这里跑：
 * 那需要 playwright，进不了这套 node 脚本。这一份守的是**结构**，
 * 结构一旦守住，那个数值结论就一直成立。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
/**
 * 去注释再扫。
 *
 * 这一步是被自己的注释坑出来的：下面那条「不许出现 truncate」第一次跑就红了，
 * 3 处命中全部来自本文件解释这个坑的**注释文字**里的 "truncate"。
 * `(^|[^:])` 那道前置是为了别把 https:// 当成行注释。
 */
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const src = strip(readFileSync(path.join(root, 'src/emulator/EmulatorPlayer.tsx'), 'utf8'))
const tools = strip(readFileSync(path.join(root, 'src/emulator/EmulatorTools.tsx'), 'utf8'))
const touchPad = strip(readFileSync(path.join(root, 'src/emulator/TouchPad.tsx'), 'utf8'))
const css = strip(readFileSync(path.join(root, 'src/index.css'), 'utf8'))

let n = 0
const check = (name, fn) => {
  n++
  try {
    fn()
    console.log('  ✓ ' + name)
  } catch (e) {
    console.log('  ✗ ' + name)
    throw e
  }
}

/* ---------------- 切出工具栏那一段，再切出里面的文字区块 ---------------- */

const barAt = src.indexOf('data-testid="emulator-toolbar"')
assert.ok(barAt > 0, '找不到 emulator-toolbar —— data-testid 被改了？')
// 工具栏的收尾：紧跟其后的「感应条」那一块
const barEnd = src.indexOf('overlayBar && barHidden && (', barAt)
assert.ok(barEnd > barAt, '找不到工具栏的结尾锚点')
const bar = src.slice(barAt, barEnd)

const REGION_CLASS = 'className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-muted"'
const regionAt = bar.indexOf(REGION_CLASS)
// 开标签在 8 个空格的缩进上，闭合标签同缩进 —— 取第一个同缩进的 </div>
const regionEnd = regionAt < 0 ? -1 : bar.indexOf('\n        </div>', regionAt)
const region = regionAt < 0 ? '' : bar.slice(regionAt, regionEnd)
/** 工具栏里除文字区块以外的部分 —— 也就是那些「直接子节点」所在的地方 */
const outside = regionAt < 0 ? bar : bar.slice(0, regionAt) + bar.slice(regionEnd)

console.log('\n一、可压缩的文字区块')

check('⭐ 区块存在，且是 min-w-0 + flex-1 + overflow-hidden 三件套', () => {
  assert.ok(regionAt > 0, '找不到那个 flex-1 的文字区块 —— 三个类名齐全才算')
  assert.ok(regionEnd > regionAt, '切不出区块的范围')
  /*
    三个都不能少：
      flex-1        -> flex: 1 1 0%，basis 0 才不会触发换行（换成 flex-auto 就是 basis auto，白干）
      min-w-0       -> 抵掉 flex 项默认的 min-width: auto
      overflow-hidden -> 自动最小尺寸归零 + 让子元素的 ellipsis 有地方生效
  */
  assert.ok(!/flex-auto|flex-\[1_1_auto\]/.test(region.slice(0, 200)), 'flex-auto 是 basis auto，起不到作用')
})

check('⭐ 三段长度不定的文字全都在区块**里面**', () => {
  for (const [what, token] of [
    ['文件名', '{file.name}'],
    ['检测 / 回退提示', 'data-testid="detect-notice"'],
    ['没有运行时的提示', '{t.player.noRuntimeShort}'],
  ]) {
    assert.ok(region.includes(token), `${what} 跑到区块外面去了 —— 它会把工具栏顶成两行`)
    assert.ok(!outside.includes(token), `${what} 在区块外还有一处`)
  }
})

check('⭐ 工具栏的直接子节点里不许再出现 truncate', () => {
  // 直接子项出现 truncate 就会在 flex-wrap 判定时折行；盘片菜单内部的单行标签有自己的限宽盒。
  const nestedDiscLabel = '{label && <span className="min-w-0 flex-1 truncate text-muted" title={label}>{label}</span>}'
  assert.equal(outside.split(nestedDiscLabel).length - 1, 1, '盘片菜单标签的截断必须留在菜单项内部')
  const direct = outside.replace(nestedDiscLabel, '')
  const stray = [...direct.matchAll(/\btruncate\b/g)]
  assert.equal(
    stray.length,
    0,
    `工具栏里有 ${stray.length} 处区块外的 truncate —— 在 flex-wrap 里那是折行，不是截断`,
  )
})

check('⭐ 区块里每个文字子节点都必须 nowrap', () => {
  /*
    只把文字收进 overflow-hidden 的区块**还不够**。
    区块是 flex 容器，里面的 span 默认 min-width:auto（= min-content，对可换行的文本
    就是最长的那个词），于是文本会在**区块内部**折成两行，把工具栏一样顶高 ——
    这个洞是变异校验里的对照组暴露出来的：当时删掉文件名的 truncate，测试还是绿的。

    truncate 自带 whitespace-nowrap，所以两者认一个就行。
  */
  const spans = [...region.matchAll(/<span([^>]*)>/g)].map((m) => m[1])
  assert.ok(spans.length >= 2, `区块里只找到 ${spans.length} 个 span，切片可能出错了`)
  for (const attrs of spans) {
    assert.match(
      attrs,
      /\btruncate\b|\bwhitespace-nowrap\b/,
      `区块里有个 span 没锁单行，会在内部折行：<span${attrs}>`,
    )
  }
})

check('被截断的文字要留 title，鼠标悬停能看到全文', () => {
  assert.match(region, /title=\{file\.name\}/, '文件名没留 title')
  assert.match(region, /data-testid="detect-notice"[^>]*title=\{notice\}/, '检测提示没留 title')
})

console.log('\n二、工具栏本体')

check('⭐ 画面叠加工具栏保留换行；详情页单行策略限定在文档流', () => {
  /*
    只取工具栏自己那一段 className 表达式。
    ⚠️ 别拿 'overlayBar' 当结束锚点 —— 去注释之后第一处 overlayBar 是
    className 之前的 data-overlay={...}，切出来的一段里什么类名都没有（踩过）。
  */
  const cls = bar.slice(bar.indexOf('className={cx('), bar.indexOf('onPointerEnter'))
  assert.ok(cls.length > 100, '切不出工具栏的 className')
  const overlayClasses = cls.match(/'z-20 flex shrink-0 flex-wrap[^']*'/)
  assert.ok(overlayClasses, '画面叠加工具栏必须保留 flex-wrap 作为窄屏兜底')
  assert.ok(!/\bflex-nowrap\b/.test(overlayClasses[0]), '画面叠加工具栏不能禁止换行，否则联机 + 直播 + 观众徽章会横向溢出')
  const nowrapBranches = [...cls.matchAll(/\bflex-nowrap\b/g)]
  if (nowrapBranches.length) {
    assert.equal(nowrapBranches.length, 1, '横向滚动单行样式只允许出现于详情页文档流分支')
    assert.match(
      cls,
      /pagePresentation\s*&&\s*!playMode\s*&&\s*!overlayBar\s*&&\s*'[^']*flex-nowrap/,
      '详情页文档流的单行策略必须明确排除画面叠加状态',
    )
  }
  assert.match(cls, /pagePresentation && !playMode && !overlayBar && 'max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:scrollbar-none'/,
    '只在详情页手机文档流工具栏里锁定一行，并提供横向滚动')
})

check('⭐ 右侧控件组必须 shrink-0（里面有 select，表单控件会被压扁）', () => {
  const at = bar.indexOf('ml-auto')
  assert.ok(at > 0, '找不到右侧控件组')
  const cls = bar.slice(at, bar.indexOf('>', at))
  assert.match(cls, /\bshrink-0\b/, '右侧控件组没锁 shrink —— 沉浸 / 全屏会被挤扁')
})

check('叠加形态仍然是绝对定位压在画面上（这正是折行代价高的原因）', () => {
  // 这条不是在守布局，是在守**前提**：哪天工具栏不再叠在画面上了，
  // 上面那些规矩的理由就变了，应该有人来重新想一遍，而不是继续照抄
  assert.match(bar, /absolute inset-x-0 bottom-0/, '叠加工具栏不再绝对定位了？这一份的前提需要重审')
})

check('原生下拉菜单打开时，焦点仍在工具栏就不能触发自动收起', () => {
  assert.match(src, /if \(!barPinned\.current\) setBarHidden\(true\)/, '自动收起没有检查工具栏是否仍被钉住')
  assert.match(
    bar,
    /onPointerLeave=\{\(e\) => \{[\s\S]*?barPinned\.current = e\.currentTarget\.contains\(document\.activeElement\)/,
    '指针离开时没有保留仍在工具栏内的焦点；原生 select 弹窗会被一起收起',
  )
  assert.match(
    bar,
    /onBlur=\{\(e\) => \{[\s\S]*?e\.currentTarget\.contains\(document\.activeElement\)[\s\S]*?\) return/,
    '焦点切换的 blur 事件没有确认焦点是否仍在工具栏内',
  )
})

console.log('\n三、移动端触控命中区')

check('⭐ 工具栏的图标按钮在手机上至少 44×44px', () => {
  assert.match(tools, /const BTN = ['"][^'"]*h-11[^'"]*min-w-11/, 'EmulatorTools 的 BTN 没有 44×44px 手机命中区')
  assert.match(css, /\[data-testid='emulator-toolbar'\] button[\s\S]*min-height:\s*2\.75rem/, '工具栏其它按钮没有 44px 最小高度兜底')
})

check('⭐ 屏幕手柄的系统键与收起按钮至少 44px，且行内控制轨不再盖住 A 键', () => {
  assert.match(touchPad, /MINI_BTN[\s\S]*min-h-11[\s\S]*min-w-11/, '显示 / 隐藏与改键按钮的命中区太小')
  assert.match(touchPad, /min-h-11 rounded-full[^'"]*tracking-wider/, 'SELECT / START 的命中高度不足 44px')
  assert.match(touchPad, /inline\s*\? 'min-h-11 justify-end/, '行内手柄没有给控制按钮预留独立工具轨')
})

check('⭐ 窄屏首屏不渲染会遮住“开始游戏”的完整按键图', () => {
  assert.match(src, /<PadDiagram[\s\S]*className="mb-1 max-sm:hidden"/, '窄屏仍会被完整按键图挤走主按钮')
})

console.log(`\n✅ 工具栏单行约束：${n} 项通过`)
