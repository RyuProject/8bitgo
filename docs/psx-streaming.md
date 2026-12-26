# PS1 光盘流式读盘

固定 `romv` 的 CHD 通过 2 MiB Range 分片读取，与边缘缓存的分片大小一致。每次响应都核对强 ETag、总长度、区间和传输编码，避免换版时拼接两代光盘。

## 读盘方式

- 详情页支持跨源隔离时，独立 Worker 在核心同步读盘期间继续下载。4 个共享槽位共 8 MiB，向前预读最多 3 块。核心可以直接读取已到达的字节，无需等整块结束。
- 分片中途断开时，最多重试两次，从已收到的字节继续。寻道复用槽位时会取消过期请求。多盘切换保留刚退出的盘作为待命盘，跳盘时回收不再使用的线程。
- 当前盘运行稳定后在后台低优先级预热下一盘的顺序热块和 CHD 映射表。切回旧盘时复用已完成的热块。游戏自身的换盘提示仍由游戏控制。
- 多盘开局只读取每盘 4 KiB 头部。预热沿 CHD 元数据链补读轨道信息，映射表与元数据预热均有上限。待命盘降低预读深度，切回时可从保留的分片前缀续传。
- 三盘以上跳盘时回收不再需要的线程。核心探测未选中光盘时不会误判为换盘。
- 不支持共享缓冲区或 Worker 无法启动时，使用原有的异步预读和同步 XHR 兼容路径。浏览器仍须支持所需的 CORS 和响应头。
- 页面隔离依赖 COOP、COEP，Worker 响应也需要 COEP。升级 Worker 通信协议时同时更新两端的协议号。

模拟器的文件系统读取接口是同步的。网络尚未送达所需扇区时仍可能停顿，尤其是随机寻道或带宽不足时。顺序预读可减少等待，无法保证任意网络条件下完全无停顿。

## 回归

```sh
npm run test:psx-range
npm run test:psx-multidisc
npm run test:psx-stream-browser
PSX_NO_ISOLATION=1 npm run test:psx-stream-browser
PSX_MULTI_TEST=1 npm run test:psx-stream-browser
PSX_MULTI_TEST=1 PSX_OFFLINE_SWITCH=1 npm run test:psx-stream-browser
PSX_MULTI_TEST=1 PSX_PARTIAL_SWITCH=1 npm run test:psx-stream-browser
PSX_MULTI_TEST=1 PSX_THREE_DISCS=1 npm run test:psx-stream-browser
PSX_MULTI_TEST=1 PSX_EIGHT_DISCS=1 npm run test:psx-stream-browser
```

浏览器测试需要 Chrome，可用 `CHROME_PATH` 指定可执行文件。使用本地 CHD 验证真实核心时，可设置 `PSX_CHD_PATH` 和 `PSX_EJS_GAME=1`。测试光盘只由本机临时服务读取。
