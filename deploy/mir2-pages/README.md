# Mir2 独立客户端

此目录是 Cloudflare Pages 项目 `8bitgo-mir2` 的静态前端源代码，对应 `https://mir2.8bitgo.com/`。地图、角色和场景图片从 `https://mir2-ws.ggemu.cn/assets/` 按 Range 读取；登录换票和 WebSocket 也通过 `mir2-ws.ggemu.cn` 访问。该域名 DNS-only 指向 `115.190.230.20`，由该机上的 Nginx 转发给 Mir2 服务并提供 `/srv/mir2/assets/` 文件。

`manifest.json` 是游戏运行时的地图与素材索引，必须作为站点根目录文件发布。Pages Direct Upload 请求中的 `manifest` 字段是另一份部署清单，不要用它覆盖这个文件。

## 回归检查

在本目录运行：

```sh
node test-renderer-animation.mjs
node test-wil-indexed-decode.mjs
node test-range-file.mjs
node test-map-load-concurrency.mjs
node test-network-preconnect.mjs
node test-progressive-map-load.mjs
node test-movement-repeater.mjs
```

客户端修改后也要用 `node --check` 检查所有 `src/*.js` 文件。

## 缓存版本

- `src/assets.js` 的导入 URL 带有 `v` 参数；运行时代码会用同一个参数请求同源 `manifest.json`。修改这个参数时，同步更新 `index.html` 里的 manifest preload。
- 修改 `src/app.js` 或 `src/renderer.js` 后，更新 `index.html` 与导入 URL 上的 `v` 参数，避免浏览器继续使用旧模块。
- 首页和 OAuth 回调页由根目录 `_headers` 禁止浏览器缓存，避免切换部署后仍载入旧脚本或重复处理旧授权码；部署到 Pages 生产分支后，仍只清理 `https://mir2.8bitgo.com/` 和 `/index.html` 的边缘缓存。静态模块继续通过版本参数区分。

## 素材 Range 缓存

本站 Mir2 客户端的地图（`/srv/mir2/config-source/Map`）与 WIL/WIX 素材（`/srv/mir2/assets/Data`）由 `115.190.230.20` 直接提供，Nginx 保留 HTTP Range 响应供客户端分段读取。其他仍访问 `assets.8bitgo.com/mir2/` 的客户端继续由 `worker/src/index.js` 缓存对齐范围块；该 Worker 缓存不参与本站 Mir2 客户端的资源请求。

回归用例在 `worker/tests/rom.test.mjs`，发布前运行 `cd worker && npm test` 与 `npm run check`。
