# 红色警戒 2：分块加载与精简界面

Pages 项目 `8bitgo-ra2vm`（`https://8bitgo-ra2vm.pages.dev/`）。上游是 GPL-3.0 的 `ra2-games/ra2`，
线上那份带站内改动的源码不在本仓库，所以这里只对固定部署 `497a833b` 的构建产物逐处打补丁（`release.json` 锁指纹）。
**不要删除 `497a833b`**：它是补丁的输入，也是回滚点。

| 文件 | 作用 |
|---|---|
| `pack.mjs` | 把游戏文件切成 4MB 的 Brotli 分块；开局段只含进主菜单真正读到的页 |
| `hot-pages.json` | 实测录下的读取顺序 |
| `loader.js` | 并发下载、校验、选线；没到的页让游戏等那一块 |
| `skin.css` | 加载画面与设置抽屉 |
| `prepare.mjs` | 打补丁，生成可发布的外壳 |
| `upload.sh` | 分块传 R2（`web/ra2vm/v2/<版本>/`） |

2027-01-02 已上线：部署 `12f9b200`，分块版本 `c7726e6d25d0`。进菜单只下 20.4 MB（原来 268.8 MB）；大陆 `cn-assets` 边缘有缓存时约 6 秒下完，没缓存约 18 秒。
回滚：在 Pages 控制台把生产部署切回 `497a833b`，旧整包还在 R2。

发布顺序不能颠倒，先有分块再换页面：

1. `node pack.mjs --src <游戏目录> --out <输出目录>`（Brotli 11，约 10 分钟；重跑只补缺的块）
2. `./upload.sh <输出目录> --upload`
3. `node prepare.mjs --manifest <输出目录>/manifest.json`，把 `.cloudflare-pages/ra2vm` 发布到项目的生产分支
4. 清掉浏览器站点数据，从站内详情页实测到开战

游戏文件和 manifest 不进 git。分辨率、地图默认值等改动会让游戏读到清单之外的页：不会出错，只是多等一块；
想补录就在加载器的 `paged()` 里记下 `(文件, 页)`，合进 `hot-pages.json`。
`hot-pages.json` 的页大小、`pack.mjs` 的 `SPARSE`、`prepare.mjs` 的 `sparseFilePrefixes` 三处要一致，`npm run test:ra2vm` 会查。
