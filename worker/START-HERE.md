# 从这里开始

这是 `worker.zip` 的完整修复工程，不是 ROM/模拟器核心包。优先阅读 `AUDIT.md` 的“关键缺陷”和“上线前必须接受的兼容变化”。

**模块工程：** ROM 用 `src/index.js` + `src/common.js` + `src/http.js`；embed 用 `embed-vc/src/index.js`。不要只覆盖 ROM 的 index.js。

**控制台单文件：** ROM 用 `standalone/rom-worker.js`；embed 用 `standalone/embed-worker.js`。单文件不包含配置、Secret、桶、路由或游戏资源，需要保留对应 Worker 的原绑定。

**静态游戏资源：** 原包与修复包都没有 `embed-vc/dist/`。本次只用公开仓库 [Lolendor/reVCDOS](https://github.com/Lolendor/reVCDOS) 的 `dist/` 做静态路径集成验证，固定在 `95f14ef3c1d0a872ecd0881544cc7e1f55cb1946`，并将仓库 `LICENSE` 一并放入目录；这份客户端不含可启动所需的游戏运行数据，不能作为“可玩版”验收。

准备静态路径测试资源时在临时目录检出上述提交，再将其 `dist/` 内容复制到 `worker/embed-vc/dist/`，并复制 `LICENSE` 为 `worker/embed-vc/dist/LICENSE`。`BASE_PATH=/embed/vc` 时 Worker 会把根相对媒体、HTML 内游戏 CDN 静态资源以及 `game.js` 里的 `/vcsky/`、`/vcbr/` 路径改到同源前缀下；`npm test` 与本地固定 dist 集成检查覆盖这些路径。

**上线阻断（2026-11-29）：** 暂存 Worker 和生产机直连配置的 DOS CDN 都对 `sha256sums.txt`、`wasted.png`、`vc-sky-en-v6.data.br`、`vc-sky-en-v6.wasm.br` 返回 404；生产 `https://8bitgo.com/embed/vc/game.js` 也返回 404。当前 [DOS.Zone reVCDOS 页面](https://dos.zone/revcdos/) 说明受 DMCA 要求后，玩家需要提供兼容的游戏数据；自托管还需保留 DOS.Zone Team 署名与链接、云存档和菜单 Logo。生产发布前必须有用户提供或明确授权的兼容数据来源与可用游戏入口；不要从第三方镜像补入这些游戏文件。

**测试：** Node.js 22+，在本目录运行 `npm run check`、`npm test`；无需安装第三方依赖。测试使用离线模型，不是 Cloudflare/R2 线上通过证明。

**封面 CDN 缓存：** Worker 返回对象时，`Cache-Control` 保留浏览器 / EdgeOne 策略；有 `s-maxage` 的公开响应还会单独发 `Cloudflare-CDN-Cache-Control`，否则 Cloudflare 的 `s-maxage` 会隐含 `proxy-revalidate`，压掉同一策略里的 `stale-while-revalidate`。`caches.default` 是每个 Cloudflare 数据中心各自的 Worker Cache API，与全局 CDN 缓存分开；`X-8BitGo-Edge-Cache` 和 `CF-Cache-Status` 不能互相代替。部署前后还要在 Cloudflare 控制台确认 Cache Rules 的 Edge TTL 没有固定覆盖、Cache Response Rules 没有改写源站缓存头。

**部署风险：** 原生产 Worker 名称和桶名仍保留在 wrangler.toml。先改成测试名称/桶在 staging 验证，再发布生产。原代码快照在 `audit/original-project/` 与 `tests/original/`，仅用于核对，不能作为修复版部署入口。

**数据语义：** cover 删除现在同时移除新旧两桶副本；旧分页 cursor 要从第一页重新获取；503/retryable 应保留上传进度；未知长度单次上传最多 32 MiB；默认可覆盖对象不再长期免验证缓存。详见 README。
