# 《土豆兄弟》Pages 项目（8bitgo-brotato）

原始构建目录已不在，`prepare.mjs` 从固定部署 `08d9efc2` 取回全部文件并按哈希核对，再打补丁。**不要删那次部署。**
资源包超过 Pages 单文件 25MB 上限，切成 18 片，由 `_worker.js` 拼回 `/index.pck`；直接上传静态文件会丢掉它。

```bash
node deploy/cloudflare-pages/brotato/prepare.mjs <输出目录> --keep-bridges
npx wrangler pages deploy <输出目录>/site --project-name 8bitgo-brotato --branch main
```

- `--keep-bridges` 保留线上那版 SDK 与云存档桥；去掉它会换成仓库里的新版，要另外验证云存档。
- 浏览器没有 WebGL2 时启动参数自动加 `--video-driver GLES2`。代价：描边着色器用了 `textureSize`，GLES2 下不生效。
- 部署主站不会更新这个项目。回归：`npm run test:brotato-pages`。
