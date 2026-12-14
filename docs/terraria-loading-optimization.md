# Terraria 启动与素材导入优化

## 现象与调整

素材归档进入 OPFS 时，原来的 TAR 解包器会等每个文件完成写入后才读取下一个文件。现在使用有界并行写入：最多 8 个小文件同时落盘，缓冲总量不超过 32 MiB；超过 8 MiB 的单文件直接流式写入。这样减少了大量小文件逐个创建和写入造成的等待，同时限制峰值内存。

游戏本身已把物品、NPC 和投射物的大型纹理数组标记为 `DoNotLoad`，但资产仓库不会在第一次读取时补发加载请求。随附补丁给这些延迟项登记回调，在第一次读取 `Asset.Value` 时加载。启动必需的普通纹理仍沿用原异步加载，字体、声音和渲染目标也保持原方式。

第一次实机检查发现一个竞态：普通纹理仍按 `AsyncLoad` 在后台加载，首帧可能在完成前读取它。补丁现在给所有尚未完成的请求（`DoNotLoad` 和 `AsyncLoad`）登记回调；遇到 `Loading` 时先转交主线程完成队列，遇到 `NotLoaded` 时再同步加载，避免返回 0×0 的空纹理。

这项优化避免初始化时解码整套物品、NPC 和投射物纹理，但不会跳过本站素材归档的首次安装：归档仍会完整写入浏览器本机存储，游戏运行后再按需解码这些纹理。首次遇到尚未触达的物品或敌人时可能发生少量即时解码；音效和字体也没有改成懒加载。

## 复现 AOT 构建

在 `terraria-wasm/terraria` 源码目录应用补丁，再按项目原有方式构建：

```sh
patch -p1 < /path/to/8bitgo/scripts/terraria-web/asset-lazy-loading.patch
make -o terraria/Terraria build Aot=true
```

Windows AOT 构建可能把 `dotnet.native.<hash>.wasm` 分割成 `.wasm0`、`.wasm1` 等文件。`scripts/upload-terraria-r2.mjs` 会按编号流式拼回清单引用的单一 `.wasm`，然后才上传，避免向浏览器发布缺失的入口文件。

## 检查

`npm run test:terraria` 覆盖并行解包、错误传播、资源代理和补丁完整性。真实浏览器冒烟还需使用已导入的授权素材进入游戏并检查世界画面、移动、攻击和交互。
