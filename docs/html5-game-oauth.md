# HTML5 游戏接入 8BitGo 登录

本文说明网页游戏如何复用 8BitGo 登录。登录由本站播放器打开第一方授权页，游戏无需读取 8BitGo Cookie，也无需处理跨站第三方 Cookie。

## 接入前

1. 在开放平台登记游戏应用，回调地址必须是 HTTPS，并与游戏页面同源；回调完整地址须和登记值一致。
2. 需要在游戏服务器换取用户资料时，只申请 `profile`。浏览器客户端使用 PKCE，不把 AppKey 放进网页。
3. 游戏页面引用本站 SDK。独立 Pages 页面应使用 SDK 文件内容的 SHA-256 前缀作为版本参数，避免旧浏览器缓存固定版本：

```html
<script src="https://8bitgo.com/html5-api/8bitgo-game-sdk.js?v=<12-64位小写内容哈希>" defer></script>
```

## 优先续用本站登录态

托管游戏先尝试 `trySilentLogin()`。播放器会用本站已有登录态，且只在该用户已同意此应用的 `profile` 权限时签发一次性授权码。JWT 不会离开 8BitGo 页面；游戏仍由自己的服务器用 AppKey + PKCE 兑换授权码。

```js
const loginClient = EightBitGoGameSDK.createLoginClient({
  clientId: '你的开放平台 AppID',
  redirectUri: `${location.origin}/8bitgo-oauth-callback.html`,
})

const authorization = await loginClient.trySilentLogin()
if (authorization) {
  await finishGameLogin(authorization)
} else {
  // 独立打开、访客未登录或第一次使用应用时保留明确的登录入口。
  showLoginButton(() => loginClient.login().then(finishGameLogin))
}
```

`trySilentLogin()` 在独立打开、本站没有登录态或用户尚未同意时返回 `null`，不会弹窗。用户点击登录后，托管游戏使用播放器里的第一方授权面板；首次只需登录并同意一次，之后同一浏览器会自动续接。撤销应用授权后会重新要求同意。

## 发起登录

登录按钮调用 SDK 并把一次性授权码交给游戏自己的服务器；`codeVerifier` 只用于服务器兑换授权码，不应写入日志、持久存储或游戏 URL。

```js
const loginClient = EightBitGoGameSDK.createLoginClient({
  clientId: '你的开放平台 AppID',
  redirectUri: 'https://游戏域名/oauth/8bitgo/callback',
})

const { code, codeVerifier, state } = await loginClient.login()
// 通过游戏自己的 HTTPS API 将 code、codeVerifier、state 交给游戏服务器。
// 游戏服务器校验 state 后，用 code + codeVerifier + clientId + redirectUri 调用
// https://8bitgo.com/api/oauth/token。机密客户端的 AppKey 只放在服务器。
```

嵌在本站播放器里的受管理游戏会收到 `oauthBridge: true` 握手，并由播放器显示第一方授权面板。独立打开游戏时 SDK 继续使用标准 OAuth 弹窗。

## 新增受管理游戏

游戏入口必须按准确的 HTTPS 主机名和路径加入播放器白名单，并通过 `test:html5-media` 覆盖正常入口、相似域名拒绝、无效 state 和错误回调来源。只把有登录需求的明确游戏加入白名单；不要给所有第三方 iframe 开启授权桥或弹窗逃逸。

SDK 更新后运行 `npm run build:game-sdk`，测试源码和压缩版一致，再把新内容哈希写入独立游戏页面并部署该页面。服务器缓存策略只允许真正的内容哈希长期缓存；固定文字标签不代表文件内容。
