# 优选 CNAME 自动换线（8bitgo-cname-optimizer）

`download.8bitgo.com`、`rom.8bitgo.com` 是 **DNS-only** CNAME，指向第三方 Cloudflare 优选域名
（BestCF 汇总的那批，例如 `youxuan.cf.090227.xyz`）；Worker 路由 `download.8bitgo.com/*`、`rom.8bitgo.com/*`
把请求交给 `8bitgo-roms`。优选域名是别人维护的，随时可能失效、解析到非 Cloudflare IP，或者对我们的 Host 回 403。
这个定时任务负责：发现当前目标坏了，就自动换成另一个健康的优选域名。

## 默认线路固定，只换三网线路（2027-01-02）

NS 迁出 Cloudflare 后，`rom` / `download` 是 SaaS 区域 8bitgo.top 上的 custom hostname。Cloudflare 从境外查 DNS 核对归属，
**默认线路必须 CNAME 到 `cname.8bitgo.top`**，否则主机名会变成 `moved`，满 7 天 `deleted`，之后任何 Cloudflare IP 都回
`409 error code: 1001`，换优选目标没有用。2026-12 就是这样坏的：12-19 `moved`，12-24 旧区域被删后开始 409，12-26 `deleted`；
三条运营商线路和默认线路当时都指向第三方优选域名。

- **默认线路**：只体检和告警，任何理由都不换；被改离 `cname.8bitgo.top` 时告警，不自动改回。`CNAME_OPT_DEFAULT_TARGET` 可改目标，设空关掉。
- **电信 / 联通 / 移动线路**：照旧连续 3 轮不健康自动换优选域名，每次换线发飞书。
- **主机名故障**：同一域名至少 4 个 IP 全部回同一个 HTTP 错误码，就报主机名故障，不扫候选、不换线。
- **主机名状态**（可选）：配了 `CNAME_OPT_SAAS_TOKEN` 就每轮查 custom hostname 状态，`moved` 立即告警，留出 7 天处理时间。
  令牌只要 8bitgo.top 区域的「SSL and Certificates → Read」。没配只能在坏了之后从探针发现。

恢复步骤：先停定时器，把默认线路改回 `cname.8bitgo.top`，再到 8bitgo.top → SSL/TLS → Custom Hostnames 对该主机名点 Refresh
（API 是带原样 `ssl` 的 PATCH），变成 `active` 后用 `--status` 复查。

⚠️ 三网线路指向第三方 Cloudflare 域名时主机名能否长期保持 `active` 还在观察（2027-01-02 起）。`8bitgo.com` 也是分线路并保持 `active`，
但它的大陆线路是 EdgeOne。若再变 `moved`，把三网线路也改到 `cname.8bitgo.top` 并停掉本任务。

## 怎么判

1. 基线：先直连 `assets.8bitgo.com` 取 64KB 探针 `roms/_route-probe/v1.bin`，拿到 ETag。基线都失败说明是我们自己或源站网络的问题，本轮不动 DNS。
2. 解析：用 DoH 带大陆三网 ECS（电信 / 联通 / 移动）解析候选域名 —— 优选域名按运营商分线，源站直接解析拿到的是海外答案。
   解析器按 `CNAME_OPT_DOH_URLS` 依次尝试（默认 AliDNS DoH → Google DoH → DNSPod 公共 DNS 的普通 UDP `udp://119.29.29.29`，自己拼 EDNS Client Subnet）。
   UDP 那一路 2026-12-13 在香港实测三网答案与 Google DoH 一致；阿里的 UDP 223.5.5.5 / 223.6.6.6 也收 ECS，但不同子网会拿到彼此缓存的答案，不用。2026-12-13 起香港生产机连 AliDNS DoH 一律被 TLS 重置，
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

## 按运营商分线、分散、按实测提速（2026-12-13）

- **分线**：DNS 服务商支持线路时（DNSPod / 腾讯云），每个托管域名管 4 条 CNAME：默认（境外与其它运营商兜底，固定指向 SaaS 目标）+ 电信 / 联通 / 移动。
  运营商线路的记录不存在就自动新建，起步指向默认线路的同一个目标（对玩家没有变化）；之后各线路只看对应运营商的体检，
  某个运营商的 IP 全挂只换那条线路。出现本脚本不管的线路（境内、境外 …）或同线路多条记录时整轮 fail closed。`CNAME_OPT_ISP_LINES=0` 关掉。
  大陆玩家回报由源站按访客 IP 的 ASN（离线库 `@ip-location-db/iptoasn-asn-mmdb`，PDDL）归成电信 / 联通 / 移动（`server/src/route-isp.js`）：
  运营商线路优先看自己运营商的回报（够 `CNAME_OPT_REPORT_MIN_VISITORS` 人才用），不够就退回全部大陆回报；
  「同一目标被一条线路判坏、其它槽位一起坏」也只在同一线路内传播。实测吞吐同样按运营商记（state 的 `routeQualityIsp`）。
- **测速样本**：大陆访客的 ROM 正文大多走 cn-assets，两个优选域名平时只收到 HEAD，回报里没有吞吐。浏览器在页面 load 后空闲时
  按 1/4 概率、每 6 小时最多一次，给两个域名各取一次 64KB 固定探针（`src/services/romRouteSampler.ts`），结果走原有回报通道。
- **分散**：同一线路上两个托管域名指向同一个目标时，有近期验证过的健康备选就把排在后面的（rom）换开，冷却 1 小时；
  不为分散专门扫描整份清单。
- **按实测提速**：当前目标健康，但另一个有 ≥5 名大陆访客实测数据的目标吞吐是它的 `CNAME_OPT_QUALITY_RATIO`（默认 1.5）倍以上，
  连续 3 轮才换，重新体检通过才写 DNS，换过后 6 小时内不再因为速度换。没有实测数据的目标不参与比较（源站在香港，测速不代表大陆）。
- **候选清单缓存**：GitHub raw 拉不到或返回坏内容时，用 7 天内上一次成功的清单（存在状态文件），不再只剩 9 个保底候选。

## 告警（2026-12-13）

2026-12-07～13 运营商 DNS 探测坏了 6 天（日志里 3146 次「探测不完整」），自动换线全程失效却没人知道。现在每轮把问题汇总发飞书
（复用 `server/src/lark-notify.js`，webhook 只从 `server/.env` 读 `ALERT_LARK_WEBHOOK` / `ALERT_LARK_SECRET` 两项），同一问题 2 小时内不重复，
问题消失补一条「已恢复」；去重状态存在本任务的 state.json 里（单元的 ProtectSystem=strict 写不了 /var/lib/8bitgo/alerts）：

| 情况 | 说明 |
|---|---|
| 三网 DoH 全部失败 | 体检无法判断，换线暂停 |
| 主 DoH 不可用、靠备用在跑 | 少了一层保险，7 天提醒一次 |
| 线路坏了但没有可换的候选 | 连续到阈值、清单里没有健康替换 |
| 新建分线记录 / 改 DNS 失败 | 写入 API 报错或写后核对不一致 |
| 基线探针取不到 / 进程报错退出 | 我们自己或源站的问题 |
| 主机名故障 | 全部 IP 回同一个 HTTP 错误码，换目标没用 |
| 主机名状态不是 active / 查不到 | 需配 `CNAME_OPT_SAAS_TOKEN` |
| 默认线路被改离固定目标 / 默认线路不可用 | 不自动处理，要人看 |
| 已换线 | 每次换线都通知（不去重），发送失败重试 2 次 |

只有复查通过才发「已恢复」；扫描冷却、查询失败的那几轮保持原告警，不算恢复。

`--dry-run` / `--status` 不发告警。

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
否则沿用 Cloudflare（`CF_ZONE_ID` + `CF_DNS_API_TOKEN`）；`CNAME_OPT_DNS_PROVIDER=cloudflare|dnspod|tencentcloud` 可显式指定。

**更安全的凭据：腾讯云子账号密钥（API 3.0）。** DNSPod Token 是整个账号的权限；配了 `TENCENTCLOUD_SECRET_ID` / `TENCENTCLOUD_SECRET_KEY`
就优先用它（`dnspod.tencentcloudapi.com`，TC3-HMAC-SHA256 签名，和官方 SDK 逐字节一致，`test:cname-optimizer` 守着）。建法：
腾讯云控制台 → 访问管理 → 用户 → 新建「编程访问」子用户 → 授权自定义策略，只给 `dnspod:DescribeRecordList`、`DescribeRecord`、
`ModifyRecord`、`CreateRecord`、`ModifyRecordRemark`，资源限定 `qcs::dnspod:::domain/*`（能按域名 ID 限定就限定到 8bitgo.com）。
换好后删掉 env 里的 `DNSPOD_TOKEN`，并在 DNSPod 控制台作废那个 Token。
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
