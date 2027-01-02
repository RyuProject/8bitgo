# PSP / PPSSPP 流式读盘

## 结论

PSP 不走 EmulatorJS。站点使用独立 PPSSPP WebAssembly 运行时，远程 ISO / CSO / CHD
以 URL 直接交给核心，由 `WasmRangeFileLoader` 发 HTTP Range 请求：

- 固定 2 MiB 一块；
- 内存 LRU 上限 96 MiB（48 块；给固定 512 MiB 的 PPSSPP 共享堆留出游戏/JIT 空间）；
- 每个响应必须是 `206`，且 `Content-Range` 必须与请求完全一致；
- 只对网络错误、408、429 和 5xx 退避重试，永久性 4xx 不空转；
- 第一段优先锁定强 ETag（其次 Last-Modified），后续请求带 `If-Match` /
  `If-Unmodified-Since`；对象即使被同尺寸覆盖也会中止，避免把两个版本拼成一张盘；
- 核心把真实取回字节和致命错误回传给页面，页面等到“真实读盘 + 首帧”后才宣布启动成功；
- 主程序由 `PROXY_TO_PTHREAD` 放进 Worker，同步 Range 只阻塞模拟线程，不阻塞页面。

本地文件仍走 WORKERFS；游戏内存档和 PPSSPP 设置挂到 IDBFS，每 30 秒及离开页面时同步。
同步请求会串行合并，避免定时器与离页写入互相踩踏；初次读取 IDBFS 失败时本局禁用回写，
防止用空目录覆盖玩家已有存档。

## 读盘调度与卡顿

v36 的页面读盘代理在 pthread 之间共享请求和已完成分片。相同范围共用一次下载，
已完成分片使用最多 32 MiB、64 块的 LRU，正式读取优先于排队的预读，最多同时进行
4 个请求，其中最多 3 个为预读。核心自身的 96 MiB 缓存继续保留。顺序读取追上预读时，
模拟线程等待已有请求完成，代理继续下载其它块。模拟线程即使长时间不派发消息，也会在
下一次读盘时检查共享完成状态，补充预读窗口。

带强 ETag 或 Last-Modified 的中断响应最多续读两次，只请求尚未收到的字节。
范围或版本不匹配时丢弃整块，交回核心的原生重试。带 `romv` 的地址仍由资源入口固定版本，
避免条件请求绕过浏览器缓存。弱网及省流量模式会限制或关闭投机预读，正式读取仍可合并。
预读窗口有内存上限，随机寻道时会收缩。同步核心遇到尚未下载的数据仍可能等待，
实际流畅度也取决于线路、设备和游戏的随机读盘模式。

v37 在连接全部占用且正式读取排队时，中止进度最少的一个投机请求，释放连接给正式读取。
两个模拟线程交错读取相同或相邻旧块时保留预读窗口。远距离寻道仍清理旧窗口。
共享代理的 `preemptions` 统计发生的抢占次数。
共享缓存最多将一半预算留给正式读过的热块，避免连续预读挤掉随机回读所需的块。

v38 把远程流式的 `IOTimingMethod` 从 FAST（0）改成 HOST（1）。FAST 在游戏读盘没按模拟时间返回时
阻塞整个模拟线程，网络每慢一次画面和声音就冻一次；HOST 让游戏其它线程继续运行，只有等数据的那个线程在等。
本地盘和整包下载仍用 FAST。

读盘代理同时拿到全部线路（必须同一路径、同一 `romv`），按实测首包和吞吐选线。返回 409 等异常状态的线路
短时熔断；正式读取 1.2 秒没有响应头或新字节、或预计明显慢于备用线路时，在另一条线路从已收字节处接着下，
先完成的为准。实测结果写回全站线路记分板，供下一局使用。镜像总大小和线路随 pthread 启动消息下发，
新线程的第一块不再绕过代理重下。高配桌面设备的代理缓存为 96 MiB，并在读盘停下 1.5 秒后每次预取一块附近数据，
每局最多 64 块，正式读取一来就让路。

v41 增加热点清单和本地盘块缓存。清单由 `scripts/record-psp-hot-blocks.mjs` 录制，核心下载时先取开机必读的几块，
开始读盘后按顺序取其余的，正式读盘需要网络时暂停。读过的块按镜像版本存进浏览器，下次从本地读并核对 SHA-256。
本机 Chrome、10 Mbps / 300 ms、核心下载共用带宽的对比（正式读盘累计等待）：《青空下的约定》30 秒 27.6 → 12.7 秒，
《GT 赛车》20 秒 12.9 → 1.3 秒，《寂静岭：起源》英文版 50 秒 53.9 → 25.1 秒；《GT 赛车》第二次打开为 0。

v42 把资源包拆成开机包和三个后台包，首次开局要下的核心从约 14MB 降到约 7.2MB；核心打开还没到的文件时会等。

v43 重编核心：按 256 KiB 读、急用的先给，下载在文件系统锁外完成。10 Mbps / 300ms 下单次等盘最长从 2～5 秒降到 1.5 秒以内，
同样 45 秒《青空下的约定》能走到的剧情明显更远。旧的即时存档可以直接读。

v44 修掉 v43 的整局停住：后台下载卡在首包时，浏览器 HTTP 缓存会让同一网址的正式读盘排队，代理改为绕开 HTTP 缓存。
加载模块和字体时只让发起的游戏线程等下载，AIR 开机的整机停顿从约 2.8 秒降到 0。
同样条件下开局：《青空下的约定》22.3 → 16.9 秒，《GT 赛车》19.6 → 16.3 秒，《DJMAX》19.1 → 15.6 秒。
PSP 详情页空闲时还会先取核心，玩家停留够久时这一段不再占开局时间。

仍然会停顿的情况：核心在文件系统锁内同步读取（例如切场景时打开文件）时，模拟线程还是要等，
需要改 C++ 并重编核心才能消除。

浏览器对比测试也可通过 `PSP_TEST_DISC_URL` 按需读取已有的远程测试镜像，避免在测试机保存整盘。
配合 `PSP_STREAM_BENCH=1`、`PSP_STREAM_MIBPS=4`、`PSP_STREAM_LATENCY_MS=80` 和
`PSP_RUNTIME_GENERATION=v36` 或 `v37` 可比较两个版本。实际线路和启动场景会影响采样结果。

性能采样包含代理请求数、缓存命中、合并、续读、字节数、失败和并发峰值。
可用本地镜像在 Chrome 中复测，以下设置模拟共享 4 MiB/s 带宽和 80 ms 首包延迟。

```bash
PSP_TEST_DISC=/path/to/game.iso PSP_STREAM_BENCH=1 \
  PSP_STREAM_MIBPS=4 PSP_STREAM_LATENCY_MS=80 \
  node scripts/test-ppsspp-idbfs-browser.mjs
```

设置 `PSP_RUNTIME_GENERATION=v35` 可对比旧版。设置 `PSP_STREAM_CUT_ONCE=1` 可在一次响应中途断开，
观察续读统计。测试只在本机提供镜像。Linux 等环境可用 `CHROME_PATH` 指定 Chrome。

2026-12-26 在本机 Chrome 用《啪嗒砰》ISO 做一次 15 秒对比。共享带宽为 4 MiB/s，
首包延迟为 80 ms。v35 发出 28 个请求，v36 发出 17 个请求。另一次 v36 中途断流测试
记录到 1 次续读，成功继续运行。请求数会随游戏场景、设备和调度变化，需结合实际帧率观察。

## 存档与恢复

游戏内存档和 PPSSPP 设置保存在当前浏览器的记忆棒中。即时存档由核心生成，
使用当前游戏的 0 号槽导出。已有的原生槽位、撤销存档和缩略图会在操作后保留。
新版即时存档带有内容校验，旧版文件仍可读取。导入失败会恢复操作前的槽位。
核心操作超时后会等待其实际结束，期间不接收新的存档操作。原生槽位恢复失败时，
本局停止写回记忆棒，避免覆盖浏览器中的副本。

记忆棒写入在同一个 IndexedDB 事务中核对远端版本。其它标签页已修改或删除的文件会保留，
发生冲突时页面会提示玩家先导出即时存档。正常关闭播放器会限时等待写入，页面进入后台时也会尝试同步。
浏览器强制终止页面时无法保证最后一次写入完成，重要进度建议提前导出即时存档。

运行 `npm run test:ppsspp` 可执行存档及核心回归。安装 Chrome 后可运行
`node scripts/test-ppsspp-idbfs-browser.mjs`，用发布版核心验证真实 IndexedDB 的写入、
重新挂载和并发冲突。非 macOS 环境可通过 `CHROME_PATH` 指定 Chrome 可执行文件。
设置 `PSP_TEST_DISC` 为本地测试 ISO 路径，还可执行真实核心的即时存读档及原生槽位保留测试。

## 为什么不接 EmulatorJS 的 PSP 核心

EmulatorJS 会先下载完整 ROM，再把它交给 Emscripten 文件系统。PSP 镜像常见 1–1.8 GiB，
下载缓冲、Blob / ArrayBuffer 和 WASM 内存会重叠，移动端非常容易在进游戏前就被系统杀掉。
Range 接入必须落在 PPSSPP 的 `FileLoader::ReadAt()` 层，网页壳里做一个“分段下载进度条”并不能
改变核心最终仍需要完整文件这一事实。

## 构建核心

运行时锁定：

- 源码：`https://github.com/root-hunter/ppsspp-wasm`
- 分支：`wasm`
- 提交：`0dbfaca62a8a924abc2c5dd5dd0733b668e5e68a`
- Emscripten：`5.0.7`

先完整检出上游（含子模块），激活 Emscripten 5.0.7，然后执行：

```bash
npm run ppsspp:build -- --source /absolute/path/to/ppsspp-wasm
npm run ppsspp:check
```

建议在 Linux 构建机或上游同款 `emscripten/emsdk:5.0.7` 容器中执行；macOS arm64 的
emsdk 清单没有这版预编译工具链，现场从 LLVM 源码编译既慢又会消耗大量磁盘。

构建脚本会幂等应用 `vendor/ppsspp/patches/0001-range-streaming.patch`，把同一批
`PPSSPPSDL.js/.wasm/.data` 放入 `public/ppsspp/v0dbfaca/`，并把每个文件的
字节数和 SHA-256 写回 `runtime.json`。Range v2 还会在清单里写入 96 MiB 缓存、遥测和对象
校验能力；缺任何一个文件、缺核心标记或混入另一批产物，检查都会失败。

Emscripten 5.0.7 的 pthread Worker 复用 `PPSSPPSDL.js` 自身，不会生成旧版工具链常见的
`PPSSPPSDL.worker.js`。检查脚本会验证主 JS 中的自身 Worker 启动标记，确保
`PROXY_TO_PTHREAD` 确实生效。

`v0dbfaca` 目录发的是 immutable 缓存，页面用 `?r=2` 给 HTML 桥和三件套做内容代次。
改桥或重编核心时必须递增 `host.js` 里的 `RUNTIME_REVISION` 以及 `index.html` 的查询串，
否则老访客会继续运行浏览器里缓存一年的旧文件。

`runtime.json.rangeLoaderRevision` 是二进制能力的真值。值为 1 时，桥层的首帧判定、旧核心
错误接管、探测超时和存档保护已经生效，但核心仍使用 192 MiB 缓存，并靠播放 URL 的
`romv` + 文件大小避免版本混读；重新执行上述构建后会写成 2，才表示 96 MiB、条件请求和
原生遥测已经编进 WASM。检查脚本会对 v1 明确告警，不能把源码补丁误当成已发布二进制。

不要在生产机的普通 `npm run build` 里现场编译 PPSSPP；它需要完整 Emscripten 工具链和大量
临时空间。和 EmulatorJS 自建引擎一样，应当在构建机生成并提交（或完整同步）版本目录。

## 启用

二进制生成并通过 `npm run ppsspp:check` 后，才在 `.env.production` 加：

```dotenv
VITE_PPSSPP_PATH=/ppsspp/v0dbfaca/
```

不配置时 PSP 平台仍可管理和上传，但前台明确显示运行时未部署；这是故意的，防止核心漏文件时
把一个 404 变成玩家看到的白屏。

## R2 要求

直接上传 `.iso`、`.cso` 或 `.chd`，不要再套 ZIP、7z、RAR 或 8BG。现有 Worker 已满足：

- `Range` 请求返回 `206`；
- 返回准确的 `Content-Range`、`Content-Length`、`Accept-Ranges`；
- CORS 暴露上述响应头；
- `Access-Control-Allow-Headers` 允许 `Range`、`If-Match`、`If-Unmodified-Since`；
- CORS 要暴露 `ETag` 或 `Last-Modified`，否则只能退回 URL 的 `romv` + 大小校验。

后台“检测”会真的发一个 Range 请求验证，不是只做 HEAD。验证失败的地址不会交给 PPSSPP。

## 验收

```bash
npm run test:ppsspp
npm run test:disc-upload
npm run test:rom-probe
npm run test:platforms
npm run test:open-platforms
```

浏览器 Network 面板中，游戏请求应持续出现多个 `206`，单次响应通常为 2 MiB；不能出现一条
覆盖整个镜像的 `200`。第一次启动后应在 IndexedDB 中看到 PPSSPP 存档目录。
