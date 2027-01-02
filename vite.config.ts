import path from 'node:path'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import legacy from '@vitejs/plugin-legacy'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv } from 'vite'
import { builtinWebGameFor } from './shared/builtin-web-games.js'
import { HUGE_STATIC_DIRS } from './scripts/lib/vite-static-exclusions.mjs'
import { inlineEdgeRouteHtml } from './scripts/lib/edge-route-inline.mjs'
import { optOutRocketLoader } from './shared/rocket-loader-optout.js'
import { assetIntegrityPlugin } from './scripts/lib/vite-asset-integrity.mjs'
import { legacyStrictPlugin } from './scripts/lib/vite-legacy-strict.mjs'
import { resilientPreloadPlugin } from './scripts/lib/vite-resilient-preload.mjs'

/**
 * 把几个「又大又不需要加工」的静态目录排除在产物复制之外。
 *
 * `public/` 里既有本机数据包，也有数百 MB 的模拟器运行时。Vite 会把 `public/` **整个**
 * 复制到 `dist/client/`；对已经按版本目录发布、后续不会原地覆盖的运行时，再复制一份既占盘
 * 又拖慢构建。目录清单集中在 `scripts/lib/vite-static-exclusions.mjs`：
 *   · cs15/cs16 游戏数据包、QEMU 和部分离线 .NET 文件：无需构建期处理；
 *   · Dolphin、PPSSPP：生成器只新增带版本号的目录，不会原地覆盖旧 URL。
 * js-dos / Ruffle 虽也有版本目录，但其生成脚本允许重写同版本产物，故仍保留 dist 快照。
 *
 * Vite 没有「public 里排除某个子目录」的选项（`copyPublicDir` 只能全开或全关，
 * 全关就得自己把剩下的资源也拷一遍）。所以做法是**构建期间把目录挪出去**：
 * buildStart 移走 → Vite 看不见 → closeBundle 移回来，并在产物里放一根软链，
 * 这样 Express（`/web/:name` 那条路由和 express.static）和本地预览照样读得到
 * —— 两者都会跟随软链。
 *
 * ⚠️⚠️ **移回来只能在 closeBundle 里做，不能提到 buildEnd**。
 * rollup 的钩子顺序是 buildStart → buildEnd → renderStart → writeBundle → closeBundle，
 * 而 Vite 复制 `public/` 就是在 renderStart 那一带（构建日志里 `vite:prepare-out-dir
 * renderStart` 那一行）—— 在 buildEnd 里移回来的话，目录刚好赶在复制之前回到 public，
 * 白忙一场，构建仍会复制这些大目录。
 *
 * ⚠️ 于是失败时的自愈改为两条：下一次 buildStart 先把暂存区里的东西放回去（幂等），
 * 外加一个 `process.on('exit')` 兜底。前者挡「上次崩了」，后者挡「这次崩了」；
 * 只靠 closeBundle 的话，一次语法错误就会让目录凭空消失。
 */
// 可变网页游戏目录和 EmulatorJS 仍不能挪：部署时它们的固定 URL 可能被更新，保留 dist
// 快照才能避免旧 HTML 与新运行时代码在 git pull / build 窗口里混用。
//
// `web/terraria/_framework` 同理（134.9MiB 的 .NET 运行时，不进 git、线上走 R2）：
// 它只会在「本机想离线跑」时出现在 public/ 里，那种时候不该让一次 npm run build
// 顺手把它拷进 dist（慢，而且 dist 会白白胖一圈）。
const HUGE_STATIC = HUGE_STATIC_DIRS

const PUBLIC_DIR = path.resolve(import.meta.dirname, 'public')
const DIST_DIR = path.resolve(import.meta.dirname, 'dist/client')
const STAGE_DIR = path.resolve(import.meta.dirname, '.public-staging')
const BUILD_STOP_SIGNALS: ReadonlyArray<readonly [NodeJS.Signals, number]> = [
  ['SIGINT', 130],
  ['SIGTERM', 143],
]

/**
 * 主站（浏览、登录、搜索、后台）能安全覆盖到的浏览器下限。
 *
 * 模拟器本体仍会受 WebAssembly / WebGL / 内存大小约束，不能因为页面能打开就承诺每个核心
 * 都能跑；但至少这些设备不会在 React 挂载前因为新语法白屏。Vite 8 的默认下限已经抬到
 * Chrome 111 / Safari 16.4，这对仍在使用旧 iPhone、安卓 WebView、电视浏览器的玩家太激进。
 *
 * 不含 IE 11：React 19、CSS 自定义属性、WebAssembly 和本站的模块化运行时都没有一条可靠的
 * IE 路线。硬塞一份能解析的 JS 只会把白屏推迟到下一步，并不等于真的兼容。
 */
const LEGACY_BROWSER_TARGETS = [
  'Chrome >= 64',
  'ChromeAndroid >= 64',
  'Edge >= 79',
  'Firefox >= 67',
  'Safari >= 12',
  'iOS >= 12',
  'Samsung >= 9',
  'not IE 11',
]

/** CSS 也要按同一代浏览器降级；否则 JS 能跑，压缩器却可能产出旧 WebView 不认的颜色语法。 */
const LEGACY_CSS_TARGETS = ['chrome64', 'edge79', 'firefox67', 'safari12', 'ios12']

function restoreAll() {
  for (const rel of HUGE_STATIC) {
    const live = path.join(PUBLIC_DIR, rel)
    const staged = path.join(STAGE_DIR, rel)
    if (existsSync(staged) && !existsSync(live)) {
      mkdirSync(path.dirname(live), { recursive: true })
      renameSync(staged, live)
    }
  }
}

/**
 * legacy 插件会让同一次生产构建进入两次 closeBundle，两边可能同时创建同一根软链。
 * 不能用 existsSync → symlinkSync 的“先检查后执行”：两个钩子都可能看到不存在，随后一边
 * 因 EEXIST 把整次部署构建判失败。这里把“目标已经是正确软链”视为成功，并在竞争窗口内重试。
 */
function ensureDirectorySymlink(source: string, dest: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const stat = lstatSync(dest)
      const linkedSource = stat.isSymbolicLink()
        ? path.resolve(path.dirname(dest), readlinkSync(dest))
        : ''
      if (linkedSource === source) return
      rmSync(dest, { recursive: true, force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    mkdirSync(path.dirname(dest), { recursive: true })
    try {
      symlinkSync(source, dest, 'dir')
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }

  throw new Error(`无法稳定创建静态资源软链：${dest}`)
}

function skipHugeStatic() {
  let armed = false
  let signalHandlersInstalled = false
  return {
    name: 'skip-huge-static',
    apply: 'build' as const,
    buildStart() {
      /*
        旧版曾把整个 cs15 / cs16 目录做成绝对软链。Vite 的 emptyOutDir 为避免越界删除，
        不会清掉指向 public 的目录软链；后续构建于是继续沿用旧入口，服务器打包出来仍可能
        指向另一台机器的绝对路径。只清理这两个已知的历史软链，让本次复制重新落实体目录。
      */
      for (const name of ['cs15', 'cs16']) {
        const legacy = path.join(DIST_DIR, 'web', name)
        try {
          if (lstatSync(legacy).isSymbolicLink()) rmSync(legacy, { force: true })
        } catch {
          /* 第一次构建本来就不存在 */
        }
      }
      // 上一次构建崩在半路的话，暂存区里可能还留着东西 —— 先放回去再重新挪
      restoreAll()
      if (!armed) {
        // 这次崩在半路的兜底。renameSync 是同步的，放在 exit 钩子里是安全的
        process.on('exit', restoreAll)
        armed = true
      }
      if (!signalHandlersInstalled) {
        // Ctrl-C / SIGTERM 默认不会触发 Node 的 exit 事件；收到时先把 public 里的静态运行时放回去。
        for (const [signal, code] of BUILD_STOP_SIGNALS) {
          process.once(signal, () => {
            try {
              restoreAll()
            } catch (error) {
              console.error('[vite] 中止构建时恢复静态运行时目录失败：', error)
            }
            process.exit(code)
          })
        }
        signalHandlersInstalled = true
      }
      for (const rel of HUGE_STATIC) {
        const live = path.join(PUBLIC_DIR, rel)
        const staged = path.join(STAGE_DIR, rel)
        if (!existsSync(live) || existsSync(staged)) continue
        mkdirSync(path.dirname(staged), { recursive: true })
        renameSync(live, staged)
      }
    },
    closeBundle() {
      restoreAll()
      // 产物里不留实体，只留一根软链回源目录；源目录不在（生产机没放这些数据包）
      // 就什么都不做，页面自然 404，不会静默出错
      for (const rel of HUGE_STATIC) {
        const live = path.join(PUBLIC_DIR, rel)
        if (!existsSync(live)) continue
        const dest = path.join(DIST_DIR, rel)
        // 目录被挪走了，产物里本来不该有它；有就是上一次留下的旧实体，删掉再链。
        // legacy 构建会并发进入两次 closeBundle，创建动作必须能容忍另一边已经先完成。
        ensureDirectorySymlink(live, dest)
      }
    },
  }
}

/** 构建预览也要加隔离头；缺少它时 Play! / PPSSPP / Dolphin 会在创建共享内存前直接失败。 */
function isolationHeaders(req: IncomingMessage, res: ServerResponse, next: () => void) {
  // 只隔离独立页；给整站加头会拦掉跨源封面和字体。
  const requestUrl = req.url || ''
  const pathname = requestUrl.split('?')[0]
  const isolatedPlay = /^\/(?:zh-Hans\/|zh-Hant\/|en\/|es\/|fr\/|it\/|de\/|ja\/)?play\/(?:psp|ps2|gamecube|wii)\/[^/]+\/?$/.test(pathname)
  const localPlay = /^\/(?:zh-Hans\/|zh-Hant\/|en\/|es\/|fr\/|it\/|de\/|ja\/)?play-local\/?$/.test(pathname)
  const builtinSlug = /^\/web\/([^/]+)\/?$/.exec(pathname)?.[1]
    || /^\/(?:zh-Hans\/|zh-Hant\/|en\/|es\/|fr\/|it\/|de\/|ja\/)?play\/([^/]+)\/?$/.exec(pathname)?.[1]
  const isolatedBuiltin = Boolean(builtinSlug && builtinWebGameFor(builtinSlug)?.isolated)
  // /play-local 为 PSP 等 pthread 核心开了 COEP。它里面的 Flash 播放框即使同源，
  // 文档自身没有 COEP 也会被 Chromium 替换成 chrome-error://chromewebdata/ 黑屏。
  const flashFrame = pathname === '/flash-frame.html'
  if (pathname === '/linux' || pathname === '/linux.html' || isolatedPlay || localPlay || isolatedBuiltin || pathname.startsWith('/dolphin/') || pathname.startsWith('/ppsspp/') || pathname.startsWith('/eka2l1/')) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    if (pathname === '/linux') req.url = `/linux.html${requestUrl.slice('/linux'.length)}`
  }
  if (flashFrame) {
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  }
  if (pathname === '/qemu-wasm/qemu-system-x86_64.worker.js') {
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
  }
  if (pathname === '/play/Play.js') {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  }
  if (pathname.startsWith('/dolphin/') || pathname.startsWith('/ppsspp/') || pathname.startsWith('/eka2l1/')) {
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  }
  next()
}

/**
 * 提前和封面域名握手。
 *
 * 封面优先走 VITE_COVER_URL，没配时才退回 VITE_ROM_BASE_URL（和 roms.ts 保持一致）。
 * 不预热的话，每一张封面在下载前
 * 都要先走一遍 DNS + TCP + TLS —— 首屏那一批图于是排队握手，看起来就是「图一张张慢慢
 * 冒出来」。这一步把握手提前到 HTML 一开始解析的时候，之后所有封面复用同一条连接。
 *
 * ⚠️ 用**构建时**的地址，不用 localStorage 里的覆盖值：那是管理员本机调试用的，
 * 对访客没意义，而 preconnect 是写死在 HTML 里的，也没法跟着运行时变。
 * ⚠️ 不加 `crossorigin`：封面是普通 `<img>`（非 CORS 请求），带 crossorigin 开的是
 * 匿名 CORS 连接，反而不会被这些图片复用 —— 字体才需要 crossorigin。
 */
function coverOrigin(env: Record<string, string>): string {
  const raw = String(env.VITE_COVER_URL || env.VITE_ROM_BASE_URL || '').trim()
  if (!/^https?:\/\//i.test(raw)) return '' // 同源路径（/roms）不需要预热
  try {
    return new URL(raw).origin
  } catch {
    return ''
  }
}

/**
 * 两套构建产物：
 *   npm run build:client -> dist/client   浏览器用的静态资源
 *   npm run build:server -> dist/server   给 Express 调用的 render()
 * `npm run build` 会依次跑完两个。
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const origin = coverOrigin(env)
  return {
  optimizeDeps: {
    // 这个包用 import.meta.url 定位自带的 zstd.wasm，预打包后地址会丢；交给 Vite 原样处理。
    exclude: ['@bokuweb/zstd-wasm'],
  },
  plugins: [
    {
      name: 'inline-edge-route',
      transformIndexHtml: {
        // 必须在 Vite 写入入口与 modulepreload 后替换显式占位符，保持路由脚本在语言跳转脚本之前。
        order: 'post' as const,
        handler: (html: string) => inlineEdgeRouteHtml(
          html,
          readFileSync(path.join(PUBLIC_DIR, 'edge-route-v6.js'), 'utf8'),
        ),
      },
    },
    react(),
    legacy({
      targets: LEGACY_BROWSER_TARGETS,
      // 这两项是 DOM / Fetch 能力，不在 core-js 的语言特性检测范围内；旧 Safari 必须单独补。
      additionalLegacyPolyfills: [
        'wicg-inert',
        'abortcontroller-polyfill/dist/polyfill-patch-fetch',
      ],
    }),
    // 旧浏览器包缺严格模式会让压缩后的块内函数盖住同名变量，见文件头注释
    legacyStrictPlugin(),
    tailwindcss(),
    skipHugeStatic(),
    // /assets/ 产物的 SHA-256 清单：只在 chunk 出错时由 public/assets/asset-repair-v7.js 读取，正常加载不碰它
    assetIntegrityPlugin(),
    // 懒加载 chunk 的 JS 依赖先 fetch 进 HTTP 缓存、失败重试，再交给模块加载器：依赖请求失败一次不再被本页模块表记住
    // （2026-11-19 #1285 / #1368 / #1393；见 scripts/lib/vite-resilient-preload.mjs、AGENTS.md §2.39）
    resilientPreloadPlugin(),
    /*
      Cloudflare Rocket Loader 会把所有 <script> 推迟到 window load 之后（等完封面图和 beacon）：
      2026-11-06 实测 React 晚开跑 3 秒多。必须排在 legacy() 之后的 post 阶段，
      Vite 注入的入口 / modulepreload 和 legacy 的 nomodule 脚本都要带上退出标记。
      见 shared/rocket-loader-optout.js。
    */
    {
      name: 'rocket-loader-optout',
      transformIndexHtml: {
        order: 'post' as const,
        handler: (html: string) => optOutRocketLoader(html),
      },
    },
    // 必须排在 web-game-static 前面：后者会直接 end(index.html)，排在后面就永远加不上隔离头。
    {
      name: 'isolated-pages',
      configureServer(server) {
        server.middlewares.use(isolationHeaders)
      },
      configurePreviewServer(server) {
        server.middlewares.use(isolationHeaders)
      },
    },
    /*
      生产由 Express 的 `/web/:name` 路由 + express.static 直接提供每个 web 游戏页；
      但 Vite dev 服务器没有这条路由，目录形式的 `/web/cs16/` 会被 SPA 兜底抢成根
      index.html（React 路由匹配不到就渲染 404）。这里补一条仅 dev 用中间件：
      把 `/web/<name>` 和 `/web/<name>/` 直接吐出 `public/web/<name>/index.html`，
      让本地预览和线上行为一致。不影响生产（apply 只对 dev 生效）。
    */
    {
      name: 'web-game-static',
      apply: 'serve' as const,
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = (req.url || '').split('?')[0]
          const m = /^\/web\/([^/]+)\/?$/.exec(url)
          if (m) {
            const file = path.join(PUBLIC_DIR, 'web', m[1], 'index.html')
            if (existsSync(file)) {
              res.setHeader('Content-Type', 'text/html; charset=utf-8')
              res.end(readFileSync(file))
              return
            }
          }
          next()
        })
      },
    },
    ...(origin
      ? [
          {
            name: 'cover-preconnect',
            transformIndexHtml: {
              order: 'post' as const,
              handler: () => [
                { tag: 'link', attrs: { rel: 'preconnect', href: origin }, injectTo: 'head-prepend' as const },
                // 老浏览器不认 preconnect；dns-prefetch 只省 DNS，但对它们仍有意义
                { tag: 'link', attrs: { rel: 'dns-prefetch', href: origin }, injectTo: 'head-prepend' as const },
              ],
            },
          },
        ]
      : []),
  ],
  resolve: {
    alias: [
      // 服务端同步组件、浏览器懒加载组件共用同一路由声明，避免 SSR 与水合路由漂移。
      { find: '@/routes/Pages', replacement: path.resolve(import.meta.dirname, './src/routes/Pages.client.tsx') },
      { find: '@', replacement: path.resolve(import.meta.dirname, './src') },
    ],
  },
  experimental: {
    /*
      JS / CSS 里引用的构建产物一律按「相对引用它的文件」解析，HTML 仍用 /assets/ 绝对路径。
      为的是 8bitgo.com 上的大陆访客（server/src/cn-edge.js）：入口脚本从 cn.<裸域>/_cn/assets/
      加载后，懒加载 chunk 及其 modulepreload 也跟着从同一处取。默认的 base + dep 会把预加载
      解析回页面域名 8bitgo.com，同一个 chunk 就被下两遍（预加载走洛杉矶、import 走 EdgeOne）。
      对普通访客结果不变：相对 /assets/x.js 解析出来还是 /assets/。
    */
    renderBuiltUrl(filename: string, { hostType }: { hostType: 'js' | 'css' | 'html' }) {
      if (hostType === 'html') return undefined
      // Worker 脚本例外：浏览器不允许从别的源启动 Worker，必须留在页面自己的域名下
      if (hostType === 'js' && /(^|\/)[^/]*Worker-[\w-]+\.js$/.test(filename)) {
        return { runtime: `self.location.origin+${JSON.stringify(`/${filename}`)}` }
      }
      return { relative: true }
    },
  },
  build: {
    outDir: 'dist/client',
    // 给构建后压缩步骤列出本次哈希资源，避免扫过为旧页面保留的全部历史 chunk。
    manifest: true,
    cssTarget: LEGACY_CSS_TARGETS,
    /**
     * 生产进程会直接从 dist/client 发静态文件，构建又是在同一目录现场进行。
     * Vite 默认先清空目录：线上已取证到这一秒内 index.html 不存在，
     * SSR 直接 500；旧页面迟加载的哈希 chunk 也会 404，直播观众刷新后就进不来。
     *
     * 不在构建前删旧产物：新文件写完后 index.html 才切到新哈希，而已打开页面
     * 仍能按旧哈希懒加载。重复的只是 assets/ 下带内容哈希的小文件；
     * public 里的大文件是同路径覆盖，不会每次复制出一份新名字。
     */
    emptyOutDir: false,
    rolldownOptions: {
      output: {
        /*
          把 React 全家桶单独切一个 chunk。
          
          目的**不是**减少字节数（总量不变），而是让它的文件名不随业务代码变化：
          /assets/ 下的文件名带内容哈希、响应头是一年 immutable（见 server/src/cache.js），
          所以只要 react 那几条依赖没动，老访客和 Cloudflare 边缘都不用重新下载它。
          不切的话它和业务代码挤在同一个 index chunk 里，改一行文案就整包作废 ——
          那是首屏里最重的一块（gzip 四十多 KB）。

          ⚠️ Rolldown 1.x 已把 advancedChunks 标成弃用别名；这里只留 codeSplitting，
          否则每次现代版和旧浏览器版构建都会各打一条警告，未来升级还可能直接失效。
          ⚠️ test 用正则匹配 node_modules 路径 —— react / react-dom / scheduler 是同一批
          跟着 React 版本走的包，拆开会让它们互相 import 而被再次合并。
        */
        codeSplitting: {
          groups: [
            {
              name: 'react-vendor',
              test: /[\\/]node_modules[\\/](react|react-dom|scheduler|react-router|react-router-dom)[\\/]/,
            },
            {
              /*
                侧栏的「稍后玩 / 最近游戏」移到空闲期加载后，GameCover 与详情页共用的
                渐变、视频预览策略、称号和最近游玩记录会各自变成一个请求。把小模块合并：
                首屏仍不下载侧栏区块，详情页并发请求数也不因重构超过弱网预算。
              */
              name: 'game-card-support',
              test: /[\\/]src[\\/](?:components[\\/]game[\\/]GameCover\.tsx|components[\\/]GameTitleBadges\.tsx|lib[\\/]gradients\.ts|emulator[\\/]preloadPolicy\.ts|services[\\/]gameTitles\.ts|services[\\/]recents\.ts)$/,
            },
            {
              /*
                直播信令的 socket.io 客户端（src/services/live.ts 按需 import）。只为起个认得出的名字：
                不分组时它叫 esm-<哈希>.js，诊断包里点名「esm-xxx.js 取不下来」没人知道是什么。
                这几个包只经那一处动态 import 进来，分组不会让它变成首屏加载。
              */
              name: 'socket-io-client',
              test: /[\\/]node_modules[\\/](socket\.io-client|socket\.io-parser|engine\.io-client|engine\.io-parser|@socket\.io[\\/]component-emitter)[\\/]/,
            },
            {
              /*
                游戏启动会同时经过 ROM 校验、格式校验和内容版本缓存；拆成多个请求会放大弱网下的失败面。
                把这几块仅在玩家加载游戏时使用的代码放进同一个懒加载包，减少 JS-DOS 启动图的并发请求；
                它们都在播放器动态导入之后才用，不进入站点首屏。
              */
              name: 'rom-integrity-cache',
              test: /[\\/]src[\\/](?:emulator[\\/](?:romCache|romCacheKey)|services[\\/]romIntegrity|lib[\\/]romValidation)\.ts$/,
            },
            {
              /*
                DOS 详情和 js-dos 同一会话总会读取额外文件清单、按键映射与鼠标设置；拆成三次
                请求没有带宽收益。它们只在 DOS 游戏页出现，合并可减少弱网启动的往返和失败点。
              */
              name: 'dos-player-tools',
              test: /[\\/]src[\\/](?:emulator[\\/](dosMouse|dosPad)|lib[\\/]dosExtras)\.ts$/,
            },
            {
              /*
                8BitGo 的 ROM 目录、归档地址和完整性清单由同一批游戏启动入口共同读取。
                Rolldown 会把它们拆成三个共享 chunk，让每种模拟器都多发两次请求；并入 roms 后
                字节仍只取一次，同时守住懒加载扇出预算，弱网开局少两个失败点。
              */
              name: 'rom-catalog',
              test: /[\\/]src[\\/](?:services[\\/](roms|romIntegrityData)|lib[\\/]romArchiveUrl)\.ts$/,
            },
            {
              /*
                街机特殊面板（麻将机、光枪）的名单与输入桥：详情页、播放器、街机适配器都要读，
                各自只有几 KB。不合并就会多拆出一个共享小文件，把详情页和适配器顶过 40 个的扇出预算。
              */
              name: 'arcade-panels',
              test: /[\\/](?:src[\\/](?:emulator[\\/](?:mahjongPanel|lightgunAim)|lib[\\/]mameStateSupport)\.ts|shared[\\/](?:mahjong-panel-sets|lightgun-sets)\.js)$/,
            },
            {
              /*
                弹幕文本规则、动效偏好、剪贴板三个不到 1KB 的小模块。看直播的右栏改成按需加载后，
                弹幕规则会单独拆成一个文件，把模拟器启动顶过扇出预算；合在一起只发一次请求。
              */
              name: 'player-helpers',
              test: /[\\/](?:src[\\/]lib[\\/](?:motion|clipboard)\.ts|shared[\\/]live-chat\.js)$/,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    open: false,
    // 开发期代理：把 /api 转发到本机后端（默认 8788，见 server/src/index.js:511）。
    // 配合前端的 VITE_API_URL=same-origin，npm run dev 时 5173 的页面能直接调后端，
    // 不必额外配 CORS；生产由 Express 同源托管，不会走这里。
    // 想改成别的后端地址：BACKEND_URL=http://127.0.0.1:9000 npm run dev
    proxy: {
      '/api': {
        target: process.env.BACKEND_URL || 'http://127.0.0.1:8788',
        changeOrigin: true,
        // CS1.6 的 /api/cs16/relay 是 WebSocket Upgrade；不打开这项时服务器列表能读，
        // 点 Join 却只在开发环境握手失败，和生产同源 Express 的表现正好相反。
        ws: true,
      },
    },
  },
  }
})
