# 石器时代：大文件走 R2 镜像

Pages 在大陆只有几到几十 KB/s，香港节点遇到没缓存过的文件首字节要等约 50 秒（2027-01-02 实测）。
页面仍由 Pages 提供，引擎、主包和素材包改从 R2 取：大陆先走 `cn-assets`，其他地区先走 `assets`，
互为备用，最后退回 `release.json` 里固定的旧 Pages 部署（**不要删除那次部署**）。

2027-01-02 已上线：部署 `0c8e39e3`（含自定义域名跳转；上一版是 `4ef3ea38`），2647 个素材包已在 R2（`8bitgo` 桶 `web/stoneage/`）。大陆实测点开始到登录框约 37 秒。

发布顺序不能颠倒，先有素材再换页面：

1. 香港生产机上同步素材包（约 821 MB，先放数据盘）。不加 `--upload` 只下载核对：
   `node sync-r2.mjs --dir /var/lib/8bitgo-data/stoneage-sync --upload`
2. 生成页面外壳并核对：`node deploy/cloudflare-pages/stone-age/prepare.mjs`
3. 把外壳发布到 Pages 项目 `8bitgo-stone-age` 的生产分支，然后从站内详情页实测到登录。

回滚：在 Pages 控制台把生产部署切回 `77681246`。R2 里的文件不用删。

客户端源码不在本仓库。源码那边若重新发布整包，会盖掉这个外壳：要更新 `release.json` 的指纹再重跑上面三步。
测试：`npm run test:stone-age-mirror`。
