window.MIR2_CONFIG = Object.freeze({
  // 8bitgo.com 未备案时，境内源站会按域名拦截；该子域名已备案且 DNS-only 直连 115。
  websocketUrl: "wss://mir2-ws.ggemu.cn/ws",
  authUrl: "https://mir2-ws.ggemu.cn/auth/exchange",
  assetBaseUrl: "https://mir2-ws.ggemu.cn/assets",
  eightBitGoClientId: "app_507e83d33d48eec5a4bb0fdb",
  // Pages 预览与正式域名共用一套前端；回调必须跟当前游戏页面同源，SDK 与 OAuth 白名单会校验它。
  eightBitGoRedirectUri: `${location.origin}/8bitgo-oauth-callback.html`,
});
