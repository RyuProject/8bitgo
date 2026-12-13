# Mir2 8BitGo 登录桥

该目录是部署在 `115.190.230.20` 上的 WebSocket 与 8BitGo OAuth 桥源码。它使用 8BitGo 系统 AppKey 换取用户授权码，再把 8BitGo 用户 ID 映射为热血传奇账号；AppKey 只从服务器环境读取。

## 回调域名

`MIR2_WS_ALLOWED_ORIGINS` 同时约束 WebSocket 和登录交换接口。登录桥只接受列表里的精确 HTTPS Origin，并在该 Origin 下使用固定路径 `/8bitgo-oauth-callback.html`。正式域名与 Pages 预览因此会分别兑换各自同源回调，避免授权码兑换阶段使用另一域名而得到 `invalid_grant`。

新增 Origin 前，先在 8BitGo 官方游戏 OAuth 应用中登记同一回调 URI；不要接受请求体任意传入的回调地址。

生产配置至少应包含：

```text
MIR2_WS_ALLOWED_ORIGINS=https://mir2.8bitgo.com,https://8bitgo-mir2.pages.dev
```

## 构建和检查

```sh
go test ./...
go build -trimpath -o mir2-wsbridge .
```

生产端以 `mir2-wsbridge.service` 管理进程，服务读取 `/etc/stone-age/8bitgo.env` 与 `/etc/mir2/mir2.env`。不要把密钥复制到本仓库、构建产物或日志。
