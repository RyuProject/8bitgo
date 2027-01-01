(function (location) {
  // 登录回调只登记在 pages.dev，SDK 又要求回调与游戏页同源；自定义域名打开就换过去，参数原样保留。
  if (location.hostname === "stoneage.8bitgo.com") {
    location.replace("https://8bitgo-stone-age.pages.dev" + location.pathname + location.search + location.hash);
  }
})(window.location);
