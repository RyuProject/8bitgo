# UNDERTALE authorized web distribution runner

8BitGo 已获 UNDERTALE 分发授权。游戏资源保存在 `https://html5.8bitgo.com/undertale/`，不进入 Git、
Pages 构建包或 Service Worker。`https://8bitgo.com` 及其 HTTPS 子域直接从该地址读取资源并流式写入浏览器
Origin Private File System（OPFS）；启动器没有游戏文件上传请求。远端 R2 CORS 来源仅允许
`https://8bitgo.com` 与 `https://*.8bitgo.com`，启动器也会在其它来源禁用远端分发。首页自动开始下载，只显示一条进度条；
授权资源完整校验并写入 OPFS 后自动启动，包括从 `https://undertale.8bitgo.com/web/undertale/` 打开。

`distribution-manifest.json` 保留原单语言 v1 清单，供旧版启动器与构建检查兼容；新版启动器读取
`distribution-manifest.v2.json`，英文、简体中文和西班牙语 `data.win` 是独立变体，共享的外置音频等文件只登记一次。
本地化 `data.win` 按 SHA-256 内容寻址存放在 R2 `undertale/variants/<语言>/<sha256>/data.win`，在 OPFS 中以
带短哈希的文件名和英文 WAD 放在同一目录，确保运行端能读取共同的外置资源。各语言共用一份共享资源目录与存档目录；切换语言只会额外下载对应的 `data.win`，不会重复下载全部音频。
两份清单都不含游戏内容；v1 记录相对路径、字节数和 CRC-32，v2 还为本地化变体记录 SHA-256。
v1 同时记录并排除桌面版 `.exe` / `.dll` 和未上传、且 `data.win` 未引用的 `splash.png`。
大文件按 8 MiB Range 分段写入 OPFS，校验完整后才切换为就绪版本；页面刷新后会从已落盘的文件段继续。
游戏文件不经本站 API、Worker 或 Service Worker 代理。

## 开源运行端

- Project: <https://github.com/ButterscotchRunner/Butterscotch>
- Commit: `54e10ec4e4a5713130675c7719dda7c437b4f849`
- Build artifact: `butterscotch-web.zip` from the upstream GitHub Actions `main` workflow
- Artifact SHA-256: `19a18cad3727eb817463ab51a39fba882d3148aa53c2a05fed50c3d7447597ad`
- License: Mozilla Public License 2.0（见 `LICENSE.butterscotch.txt`）

运行端仍处于早期开发阶段。上游明确把 UNDERTALE v1.08 / WAD 16 作为兼容目标，但没有承诺所有
场景都完全正确；本站界面因此保持“实验性”提示，不把兼容性描述成官方支持。

## 8BitGo 游戏 SDK 与云存档

index.html 在 Butterscotch 之前加载本站媒体桥、8bitgo-game-sdk 和
8bitgo-save-bridge.js。游戏启动后通过 SDK 报告可玩，播放器收到真实启动信号后按默认直播策略采集游戏画面；
玩家仍可在详情页开局前选择“不公开”。

Butterscotch 把 --save-folder 指向 OPFS 中 8bitgo-undertale/saves。云存档桥只读写这个专用目录，
并在 _mountOpfs() 前比较本机与云端快照；它不读取登录凭证，数据通过播放器现有的 HTML5 云存档通道传递。
自动同步按内容指纹判断变更；双端同时修改时保留本机进度并暂停自动覆盖。

## 更新规则

更新上游构建时必须同时更新 `runtime-manifest.json`、许可证与 `scripts/check-undertale-web.mjs` 的
提交号/哈希。替换授权分发包时更新 `distribution-manifest.json` 的包版本和每个 ZIP CRC-32，并核对
远端路径、字节数与 CORS 响应。不要把游戏文件或归档复制进 Git、Pages 构建包、Service Worker 缓存或本站代理。
