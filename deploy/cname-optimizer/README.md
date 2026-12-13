# 优选 CNAME 自动换线（8bitgo-cname-optimizer）

`download.8bitgo.com`、`rom.8bitgo.com` 是 **DNS-only** CNAME，指向第三方 Cloudflare 优选域名
（BestCF 汇总的那批，例如 `youxuan.cf.090227.xyz`）；Worker 路由 `download.8bitgo.com/*`、`rom.8bitgo.com/*`
把请求交给 `8bitgo-roms`。优选域名是别人维护的，随时可能失效、解析到非 Cloudflare IP，或者对我们的 Host 回 403。
这个定时任务负责：发现当前目标坏了，就自动换成另一个健康的优选域名。

## 怎么判

1. 基线：先直连 `assets.8bitgo.com` 取 64KB 探针 `roms/_route-probe/v1.bin`，拿到 ETag。基线都失败说明是我们自己或源站网络的问题，本轮不动 DNS。
2. 解析：用 DoH 带大陆三网 ECS（电信 / 联通 / 移动）解析候选域名 —— 优选域名按运营商分线，源站直接解析拿到的是海外答案。
   解析器按 `CNAME_OPT_DOH_URLS` 依次尝试（默认 AliDNS → Google DoH）。2026-12-13 起香港生产机连 AliDNS DoH 一律被 TLS 重置，
   三网全「未知」、体检永远 0 个健康、计数停在 0/3；Google DoH 在香港可用，并把 ECS 转给权威（`cf.0sm.com` 对三网子网各回不同答案）。某运营商 DoH 请求失败时结果记为「未知」，本轮不会把剩余线路当成三网健康，也不会因此累加当前目标故障次数；明确 NXDOMAIN / 无 IPv4 答案才算目标故障。
3. 体检：每个运营商取 2 个 IP，分别用即将被配置的 `rom.8bitgo.com` 或 `download.8bitgo.com` 作为 SNI / Host 取探针；长度和 ETag 都对才算通，超时 / 重置会重试一次。DNS 结果可以复用，但不同托管域名的 TLS / HTTP 结果必须分开测。
4. 健康 = 三网 DoH 均有明确答案、没有非 Cloudflare IP、每个运营商至少一个 IP 能用、整体至少一半能用。
5. 当前目标**连续 3 次**（约 15 分钟）不健康才换线。新目标从「BestCF 列表 + 内置保底」里挑健康的，优先不和另一个托管域名共用同一个目标；两个候选都有至少 5 名大陆访客的近期实测速率时，优先快 15% 以上的一条，否则才用源站耗时打破平局。
6. 当前目标健康就**一直不动**：源站在香港，测出来的快慢代表不了大陆玩家，不拿它当换线理由。

### 负载（2026-11-22 优化）

- 每轮体检当前目标，并为每个托管域名轮换预热 1 个备用目标；候选池最多保留 3 个、最长 15 分钟，DNS 切换前仍会重新验证。
- 只有某个域名**这一轮就会到换线阈值**时才扫描候选清单；优先复测预热池，池子不可用时每轮最多抽查 8 个候选、最多 4 个并发，凑够 3 个健康候选就停。后续候选由轮换预热继续覆盖，避免一轮网络故障拖满 systemd 的 5 分钟时限。
  以前第一次不健康就把全部候选同时打出去（几百个并发 TLS 连接），而真正换线要等第三次。
- 找过一次一个健康候选都没有，30 分钟内不再全量扫描；预热池仍按轮次检查，发现健康目标就解除冷却。冷却状态不会在下一轮被误清。
- 每个探测有整体硬时限，慢连接拖不住整轮；systemd 单元低优先级运行并限 CPU / 内存。
- `--dry-run` 不写状态文件，手动试跑不会影响定时器的失败计数；默认状态路径和单元一致。
- 改 DNS 前重新读取 CNAME，若人工或其他任务已改动就跳过；并核对 DNS 服务商的更新响应。改 DNS 失败只影响那一个域名，状态照常保存。
- 环境变量的域名、探针大小、并发和超时在启动时校验；Cloudflare API 查询必须精确返回一条预期的 DNS-only CNAME，否则 fail closed，不改 DNS。
- 外部 BestCF 候选列表按 UTF-8 字节流最多读取 256 KiB；超限或流中断就取消正文并退回内置候选，不把整份异常响应读入内存，也不使用截断域名。

## 大陆玩家的真实回报（2026-11-22）

源站在香港，体检只能发现「死了 / 不是 CF / 对我们的 Host 报错」，看不到「香港通、大陆不通」。所以浏览器的线路记分板
（`src/services/romRouteHealth.ts`）每记一次 `rom.8bitgo.com` / `download.8bitgo.com` 的成败，以及大陆镜像 `cn-assets.8bitgo.com` 的对照数据，并汇总足够大的正文传输字节数 / 耗时，`romRouteReport.ts` 就攒一个小包，
最多一分钟或离开页面时用 sendBeacon 发到 `POST /api/route-health`。服务端（`server/src/route-report.js`）只收大陆访客，
按 IP 的 HMAC（进程内随机密钥）一人一票，只在内存里留 30 分钟；速率按每位访客合并后取中位数，不传 ROM URL、文件名、账号或单次传输明细。本任务每轮从 `GET /api/internal/route-health?since=…` 读汇总
（只允许本机直连，经 nginx 进来带 X-Forwarded-For 的一律 404）：

- 只算当前目标生效 10 分钟之后的回报（DNS TTL + 运营商缓存期间玩家还在连旧目标）；
- 至少 5 个不同访客才下结论：≥60% 只失败 → 判不健康（哪怕源站体检正常）；≥80% 有成功 → 源站体检的连通性失败按玩家的算
  （解析到非 CF IP 这种硬伤除外）；其余维持源站结论；
- 候选之前服务过且有至少 5 名大陆访客的近 6 小时中位吞吐时，选线可用它做性能排序；不足样本、过期或只测过一条线路时不用于判断优劣。
- `cn-assets.8bitgo.com` 只作为大陆镜像对照显示在汇总中，不属于 CNAME 候选，不参与优选任务的 DNS 决策。
- 照旧要连续 3 轮不健康才换线；因玩家回报换掉的目标 6 小时内不再选回来（源站看它多半还是健康）；
- 新目标仍必须先过源站体检。伪造回报最坏只会把线路换成另一条同样健康的候选。

读不到回报（服务没起来、端口不对）只打一行日志，本轮按原来的源站体检判。服务端端口不是 8788 时设 `CNAME_OPT_REPORT_URL`。

浏览器端本来就会在优选线路失败时回退到 `assets.8bitgo.com`，这个任务只是把「整条线路坏掉」的时间缩短。

## 写到哪个 DNS（2026-12-12 起是 DNSPod）

8bitgo.com 的权威 DNS 2026-12-12 迁到 DNSPod（见 `deploy/saas/dnspod-migration.md`），写 Cloudflare 记录已经不生效。
`/etc/8bitgo/cname-optimizer.env` 里配了 `DNSPOD_TOKEN`（DNSPod 控制台 → API 密钥 → DNSPod Token，格式 `ID,Token`）就写 DNSPod，
否则沿用 Cloudflare（`CF_ZONE_ID` + `CF_DNS_API_TOKEN`）；`CNAME_OPT_DNS_PROVIDER=cloudflare|dnspod` 可显式指定。
DNSPod 侧同样 fail closed：托管域名必须恰好一条启用的「默认」线路 CNAME（有分线路记录就不动），写前重读、写后核对，备注写失败不影响换线。
每轮日志开头的 `[DNS] 写入目标：…` 说明本轮写的是哪家。

## 装（生产机）

```bash
# 1. DNSPod Token（或回到 Cloudflare 时用只限 8bitgo.com 的 DNS:Edit 令牌）
sudo install -d -m 755 /etc/8bitgo
sudo install -m 600 deploy/cname-optimizer/cname-optimizer.env.example /etc/8bitgo/cname-optimizer.env
sudo editor /etc/8bitgo/cname-optimizer.env          # 填 DNSPOD_TOKEN

# 2. 先手动看一遍
set -a; . /etc/8bitgo/cname-optimizer.env; set +a
node deploy/cname-optimizer/cname-optimizer.mjs --status     # 只体检、列出全部候选排名
node deploy/cname-optimizer/cname-optimizer.mjs --dry-run    # 走完整判定，但不改 DNS

# 3. 挂定时
sudo cp deploy/cname-optimizer/8bitgo-cname-optimizer.{service,timer} /etc/systemd/system/
# 换成 8bitgo.service 正在用的 node（nvm 装的不在 /usr/local/bin）
NODE_BIN=$(readlink -f /proc/$(systemctl show -p MainPID --value 8bitgo)/exe)
sudo sed -i "s#/usr/local/bin/node#$NODE_BIN#" /etc/systemd/system/8bitgo-cname-optimizer.service
sudo systemctl daemon-reload && sudo systemctl enable --now 8bitgo-cname-optimizer.timer
```

## 看日志

```bash
journalctl -u 8bitgo-cname-optimizer -n 50          # 每轮的体检结果；换线会打「[换线]」
cat /var/lib/8bitgo-cname-optimizer/state.json      # 连续失败次数、最近 50 次换线记录
```

换线时 DNS 记录的备注会写上切换时间和原因；记录 TTL 是 300 秒，加上运营商 DNS 缓存，玩家侧通常 5～10 分钟内生效。

回归：`npm run test:cname-optimizer`（纯函数，不联网）、`cd server && npm run test:route-report`、`npm run test:rom-route-health`。
