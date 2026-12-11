# /web/terraria 的运行数据怎么放

页面本身（入口 + `assets/` + 图标字体，约 800KB）随 git 发布，`_framework/` **不进 git**。

## 为什么不在 git 里

`_framework/` 共 **134.9MiB**，103 个 dll + 3 份 ICU 数据 + .NET 运行时；其中
`dotnet.native.<hash>.wasm` 单文件 **100,104,513 字节**，已经贴着 GitHub 的单文件上限。
按仓库既有取舍（qemu-wasm 的 140MB、cs15 的 packs）一律走对象存储，避免每次 clone / pull 搬 135MB。

| 文件 | 在哪 |
|---|---|
| `index.html`、`assets/index.js`（打过补丁）、`assets/index.css`、`app.ico`、`backdrop.png`、`logo.png`、`AndyBold.ttf` | git（`public/web/terraria/`） |
| `_framework/**` | R2：`web/terraria/_framework/` |
| 获授权发行包中的 `Content/` | R2：`web/terraria/terraria-content-527eb940f2dcef1d.tar.gz` |
| 上游的 `sw.js`、`MILESTONE` | **都不发**（前者作用域是站点根，后者只有它用） |

## 获授权的游戏素材包

2026-12-11，运营方提供了可分发的 Terraria 安装包。只取其中的 `Terraria/Content/`：
16,007 个原始 XNB / 音频素材，并补 206 个旧版运行时需要的兼容路径，共 16,213 个文件，解压 233.4 MiB；Windows `.exe`、DLL、快捷方式及安装器文件都不发布。兼容项包括把 UI 纹理放回旧运行时请求的根路径、将 `Projectile_398.xnb` 映射到旧名 `MiniMinotaur.xnb`，以及用 `Thunder_5.xnb` 兼容旧运行时请求的 `Thunder_6.xnb`。
打成 187.6 MiB 的 `tar.gz` 后放进 R2，不进入 Git 或 Pages 包；打包时移除 macOS 隔离扩展属性，避免解包生成无用 sidecar。

首次打开时自动开始安装。页面只显示进度条，不显示说明文字；浏览器优先从启用 CNAME 优选的
`download.8bitgo.com` 流式读取 R2；优选请求 6 秒内没有响应头会中止并回退到 Pages Worker 同源地址
`/game-data/terraria-content-527eb940f2dcef1d.tar.gz`。页面边收边解压到当前浏览器的 OPFS；
本站素材安装会把 OPFS 文件写入交给同源 Worker：Worker 能创建同步 OPFS 句柄时逐块写入并一次提交，
页面主线程继续绘制进度；浏览器不支持或 Worker 初始化失败时退回 `createWritable()`。并发仍按设备内存
限制在 1–4 个文件，避免为了提速把整包或大量大文件留在内存；DevTools Performance 里只留下一个总解包区间，不逐文件刷日志。
整个过程不上传用户文件或存档。素材只在该浏览器安装一次，之后本机启动不需要再次下载。
玩家仍可从电脑导入自己的 `Content/` 或上传已有归档。

重新打包时先用能处理该 RAR 压缩方式的工具解出 `Terraria/Content/`，再运行：

```bash
node scripts/package-terraria-content.mjs --content-dir <解压目录>/Terraria/Content
```

脚本会确认只包含 `Content/`、校验目录和体积，并按 SHA-256 命名。当前版本上传示例：

```bash
./node_modules/.bin/wrangler r2 object put 8bitgo/web/terraria/terraria-content-527eb940f2dcef1d.tar.gz \
  --file .terraria-content/terraria-content-527eb940f2dcef1d.tar.gz \
  --content-type application/gzip \
  --cache-control 'public, max-age=31536000, immutable' \
  --remote
```

以后重新打包时，把命令中的哈希替换为脚本输出值，并同步更新
`deploy/cloudflare-pages/web-games-config.js` 的素材路径、SHA-256 与字节数，再部署 Pages。

线上取用路径是**同源**的：`https://8bitgo.com/web/terraria/_framework/<文件>`
→ `server/src/terraria.js` 优先流式转发 R2 的 `<文件>.br`，旧桶没有预压缩对象时再退回原文件。

为什么不用浏览器直连 R2：`_framework/dotnet.native.worker.<hash>.mjs` 是 pthread 的 Worker 入口，
**跨源 Worker 不允许**；而且这一页跑在 `COEP: require-corp` 下，同源转发省掉一整套 CORS/CORP 配置。

## 上传

```bash
npm run terraria:upload -- --bucket <R2桶名> --zip ~/Downloads/terraria-wasm-build.zip
```

- 依赖 wrangler 已登录（`npx wrangler login`）或已配 `CLOUDFLARE_API_TOKEN`。
- 上传器用浏览器原生可解的最高档 **Brotli q11 + 16MiB window**，并按源文件 SHA-256 复用结果；
  100MB wasm 没变时不会每次重压。R2 同时保留原始回退对象与独立的 `<文件>.br`。
- `.br` 对象故意不写 `Content-Encoding`；服务端拿到原始压缩字节后再补这个响应头，
  避免 Node 在回源时先整包解压。浏览器收到后边下载边解压，不在 Node 堆里攒 100MB。
- 加 `--dry-run` 会完成压缩并打印前后体积，但不真上传；压缩缓存默认在 `.terraria-framework-br/`。
- 加 `--src <目录>` 指定已解压的构建目录（默认 `.terraria-framework/`，已 gitignore）。
- 类型与缓存策略直接复用 `server/src/terraria.js` 的 `frameworkAsset()` —— 脚本和线上**不可能分叉**。
- 顺序上两个入口（`dotnet.js`、`blazor.boot.json`）**最后**上传：它们不带内容哈希，
  先传就会有一段时间清单指向还不存在的对象。

传完脚本会对这两个入口做一次公网 HEAD 自检；`--skip-public-check` 可跳过（临时桶用）。

## 本机要能玩

只有两种情况需要 `_framework/` 在本地：

1. **离线调试**：把上游那份放到 `public/web/terraria/_framework/`（已 gitignore）。
   `express.static` 会优先命中本地文件，代理根本不会被调用。
2. **不想上传就想试**：直接跑 `npm run start:ssr`，代理会去 `assets.8bitgo.com` 取 —— 前提是已经传过。

⚠️ 别把 `_framework/` 留在 `public/` 里就提交：`.gitignore` 只挡了这一个路径，
而 135MB 进仓库的历史很难清干净。也不要用软链（cs16 踩过：开发机绝对软链的产物被当成正常文件发布）。

## 相关脚本

```bash
npm run terraria:patch      # 从 scripts/terraria-web/upstream 重新生成打过补丁的 assets/index.js
npm run terraria:check      # 校验补丁在位、引用齐全（prebuild / postbuild:client 都会跑）
npm run test:terraria       # 代理回归测试（stub 掉对象存储，不联网）+ 上面的检查
```
