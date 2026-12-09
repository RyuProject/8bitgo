# AI 游戏 ROM 入库 API

此接口让 AI 服务创建带资料、来源和封面的游戏草稿，并把文件直接分片传到私有 R2 暂存区。服务端逐流核对长度、SHA-256 和封面尺寸；全部校验通过后自动把游戏加入「游戏管理」列表并保持下架。管理员检查资料、授权来源和实际开局后，再手动点「上架」对玩家开放。AI 凭据不能读取文件、列举存储内容、完成上传或审核任务。

## 启用

1. 在服务器 `server/.env` 配置 `PSP_CONVERT_WORKER_URL`、`PSP_CONVERT_WORKER_TOKEN`（或 `ADMIN_TOKEN`）和至少 32 个字符的 `ROM_UPLOAD_SIGNING_SECRET`。Worker 需绑定 `ROMS`、可选的 `COVERS`，并使用同一份 `ROM_UPLOAD_SIGNING_SECRET`。
2. 部署支持 AI 私有上传授权和对象提升的 Worker。`GET /ping` 的 `features` 应包含 `aiImportPartCredential: true` 与 `aiImportPromotion: true`。
3. 执行数据库迁移：`cd server && npm run migrate`，然后重启 API。配置不完整时，公开站点仍可启动，但入库队列会保持关闭并记录原因。
4. 在后台 **站点设置 → AI 入库凭据** 由有 `site:manage` 权限的人创建、查看状态或撤销专用凭据。完整 token 只在创建时显示一次；只在安全的 AI 运行环境保存，后台只保存它的 SHA-256 摘要。

```http
POST /api/admin/ai-game-import/tokens
Authorization: Bearer <站内管理员令牌或 ADMIN_TOKEN>
Content-Type: application/json

{"name":"game-catalog-agent","expiresInDays":30}
```

响应中的 `token` 只出现这一次。凭据最多 90 天、最多同时保留 20 个；可通过 `GET /api/admin/ai-game-import/tokens` 查看状态，通过 `DELETE /api/admin/ai-game-import/tokens/:id` 撤销。

## 创建任务

AI 凭据放在 `Authorization: Bearer` 中。有效凭据不受每日任务数或待处理任务数限制。`Idempotency-Key` 必须是 16–128 位字母、数字、下划线或连字符；同一请求超时后用相同 key 重试会返回原任务，换了内容则返回 409。文件格式、单文件 5 GiB、单任务 20 GiB、内容证据和人工审核规则仍然生效。

```http
POST /api/admin/ai-game-import/jobs
Authorization: Bearer <AI 入库 token>
Idempotency-Key: contra-nes-import-20261207-01
Content-Type: application/json
```

```json
{
  "schema": "8bitgo.game-metadata.v1",
  "game": { "slug": "contra-nes", "platform": "nes" },
  "metadata": {
    "title": "Contra",
    "titleZh": "魂斗罗",
    "genres": ["action", "platformer"],
    "year": 1987,
    "developers": ["Konami"],
    "descriptions": {
      "zh-Hans": "这是一段简体中文游戏简介，说明本作的玩法、版本和主要特色。",
      "en": "This English description explains the game's mechanics, release, and main features."
    },
    "tags": ["横版射击", "双人合作", "红白机"]
  },
  "evidence": [
    { "field": "title", "source": "MobyGames", "url": "https://www.mobygames.com/", "confidence": "high" },
    { "field": "titleZh", "source": "游戏说明书", "url": "https://example.org/manual", "confidence": "medium" },
    { "field": "genres", "source": "MobyGames", "url": "https://www.mobygames.com/", "confidence": "high" },
    { "field": "year", "source": "MobyGames", "url": "https://www.mobygames.com/", "confidence": "high" },
    { "field": "developers", "source": "MobyGames", "url": "https://www.mobygames.com/", "confidence": "high" },
    { "field": "descriptions.zh-Hans", "source": "游戏说明书", "url": "https://example.org/manual", "confidence": "medium" },
    { "field": "descriptions.en", "source": "MobyGames", "url": "https://www.mobygames.com/", "confidence": "high" },
    { "field": "tags", "source": "游戏说明书", "url": "https://example.org/manual", "confidence": "medium" }
  ],
  "assets": [
    {
      "role": "rom", "language": "en", "region": "US", "name": "Contra (USA).nes",
      "size": 262160, "sha256": "<64 位小写 SHA-256>",
      "source": { "kind": "licensed", "url": "https://example.org/rom-source", "license": "授权说明或许可编号" }
    },
    {
      "role": "cover", "name": "contra-cover.webp", "size": 12345,
      "sha256": "<64 位小写 SHA-256>",
      "source": { "kind": "licensed", "url": "https://example.org/cover-source", "license": "封面授权说明" }
    }
  ]
}
```

资料必须完整：英文名、简体中文名、至少一个游戏类型、发行年、至少一家开发商、简体中文和英文简介、3–8 个标签；每个资料字段都要有对应的 `evidence` 来源链接。简介每种至少 20 个字符。不能用“未知 / N/A”占位。类型 id 见 `src/data/genres.ts`。文件来源需填写 `owned`、`licensed`、`public-domain`、`generated` 或 `unknown` 以及许可说明；`licensed` / `public-domain` 要附可核对链接，自有来源与 AI 生成素材可用许可说明记录具体来源，不强制要求公开网址；`unknown` 可创建任务，但审核会显示来源未核实警告。

每个任务须有 1–12 个 ROM 文件和且仅有一个封面。ROM 每个最大 5 GiB，任务总计最大 20 GiB；封面须是 300×300 的 `.webp` 或 `.jpg`，且不超过 10 MiB。ROM 语言槽使用 `zh-Hans`、`zh-Hant`、`en`、`ja`、`ko`、`es`、`fr`、`de`、`it`、`pt-BR`、`ru`、`ar`、`nl`、`pl`、`sv`、`th` 或 `tr`，同一槽只能有一个文件。请优先填写 ROM 实际语言；明确的 `language` 字段不会被地区或文件名覆盖。通用或未标语言的 ROM 先按文件名括号中的语言标签归槽（例如 `(Japan) (En)` 是英文版），没有语言标签时，Japan/JP 归入 `ja`，其他地区默认归入 `en`。为兼容旧客户端，提交 `language: "*"` 或省略 `language` 会按相同规则推断，不会创建独立的通用槽。这个入库接口每个语言槽绑定一个对象；需要 CUE/BIN、CCD/IMG 等多文件轨道的光盘请先转换成 CHD 等单文件格式，避免只上传目录文件后游戏缺音轨或无法启动。

NES 的 `.nes` 必须是完整 iNES 或 NES 2.0 文件，前四个字节应为十六进制 `4E 45 53 1A`（即 `NES` 加结束字节 `0x1A`），并保留后续 12 字节头部。只含 PRG/CHR 数据的裸文件即使扩展名是 `.nes` 也无法可靠开局；不能只重命名，也不能盲目补默认头，因为 mapper、PRG/CHR 尺寸与制式可能不同。上传前应对本地文件检查魔数、长度和 SHA-256；校验失败的任务不会创建游戏记录，也不会写入正式 R2。

街机任务只允许一个 ROM；通用街机包请填 `language: "en"`（旧客户端的 `"*"` 也会按文件名与地区规则归槽）；文件名会原样用于匹配街机驱动，例如 `kof97.zip`。DOS、HTML5 和 Java 暂不走这个通用流程，因为它们还需额外启动程序、目录绑定或专用 JAR 安装路径；应使用后台手动录入。塞班平台只有在后台已配置 EKA2L1 固件后才接受新任务。

PS2 仍是实验平台；入库接口会标出风险，但不会自动探测生产机的 Play! 文件。只有线上运行时已部署且审核人实机确认能开局后才能批准。

## 整理已入库的 AI 游戏

旧版 AI 记录可能仍把 ROM 绑定在 `*` 通用槽。先在服务器运行 `node server/scripts/reclassify-ai-game-rom-slots.mjs` 预览：脚本只处理 AI 导入清单与游戏 ROM 对象键完全相同的记录，并跳过目标语言槽已被占用的游戏；默认只读。核对输出后加 `--apply`，脚本会在一个事务中把缺少语言标记的 Japan/JP ROM 移到 `ja`，其余通用 ROM 移到 `en`，不会删除或重传 ROM 文件。

## 分片上传与恢复

对 `assets` 中每个文件执行：

1. `POST /api/admin/ai-game-import/jobs/:jobId/assets/:assetId/session`，获得 `uploadId`、8 MiB `partSize`、`partTicket`、短期 `credential` 和 `partUrlTemplate`。每次上传开始或恢复时重新请求 session；相同任务文件会复用原 R2 分片会话。
2. 把文件按 8 MiB 切片，按 `partNumber` 从 1 开始向返回的 URL 发 `PUT`。用响应中的 `credential` 作为 Bearer；每个分片都带 `X-8BG-Part-Ticket: <partTicket>`，正文只放这一片字节。保存每片响应的 `ETag`。
3. `POST /api/admin/ai-game-import/jobs/:jobId/assets/:assetId/complete`，正文为 `{"parts":[{"partNumber":1,"etag":"<ETag>"}, ...]}`。服务端通过 Worker 完成合并，再 HEAD 核对对象大小和 ETag。

续传时调用 session 会得到同一个 `uploadId`。AI 客户端需要把已成功分片的编号和 ETag 持久化在自己的任务记录里；它们是完成 R2 合并所需的凭证。上传授权只可向该任务的该文件写分片，有效期两小时；它不能读取、列目录、完成、取消或发布文件。若客户端丢失分片 ETag 清单，应撤回任务并重建，不能猜测 ETag。

文件全部完成后调用 `POST /api/admin/ai-game-import/jobs/:jobId/validate`，服务端会返回 202。随后轮询 `GET /api/admin/ai-game-import/jobs/:jobId`：

- `validating`：源站按流重新计算 SHA-256 和 2 MiB 分块清单，不把大文件读入内存。
- `needs_review`：有摘要、文件头、封面或其他校验问题；可用 `PUT .../metadata`、`PUT .../assets/:assetId/facts` 修正资料，再重新校验。这两个修订接口都必须带上最近一次 `GET` 返回的整数 `revision`；成功响应会返回新 revision，旧 revision 会收到 409，避免重试覆盖较新的资料。若 ROM 字节需要重传且文件名、扩展名、大小不变，可重新请求 session 并覆盖该任务的私有暂存对象；若任一项改变，请先撤回任务，再用原资料和新的幂等 key 创建任务。
- `ready`：旧版任务状态；升级后会自动恢复为入库流程。
- `publishing`：文件和资料校验通过，Worker 按流将私有对象提升到正式路径；ROM 完整性清单写好后，数据库才原子加入游戏管理列表，新游戏保持下架。
- `imported`：游戏已进入游戏管理列表，初始为下架状态；私有暂存副本随后自动清理。玩家端不会显示，管理员可在「游戏管理」里检查、编辑并手动上架。

R2 返回 408、425、429、5xx，或读取暂存文件时连接中断，属于临时存储故障：队列会按 2–30 分钟退避重试并保留暂存对象，直到任务过期；不会把文件降为人工校验失败或提前清理。部署前已因纯 5xx 错误停在 `needs_review` 的旧任务会在队列启动时恢复重试。4xx、摘要不一致、文件头错误和封面尺寸错误仍进入 `needs_review`，避免自动重试掩盖真实文件问题。

服务器确认哈希和封面尺寸不代表游戏一定能启动。管理员需在「游戏管理」检查来源、平台/语言/文件名、核心与模拟器支持，并实际启动游戏；确认无误后再手动点「上架」。

## 人工审核与撤销

有 `games:review` 权限的审核人可查看校验失败或来源待确认的任务，并拒绝不应入库的任务。拒绝要写至少 3 个字符的说明；校验通过的游戏会自动进入游戏管理并保持下架，不需要调用此审核接口批准：

```http
POST /api/admin/ai-game-import/jobs/:jobId/review
Authorization: Bearer <站内审核员令牌>
Content-Type: application/json

{"action":"reject","note":"授权来源无法核实，暂不入库。"}
```

AI 服务可通过 `DELETE /api/admin/ai-game-import/jobs/:jobId` 撤回仍未发布的任务。草稿、上传中或需要修改的任务在每次有效活动后延长 14 天；校验通过后入库流程最多保留 30 天的恢复期限。拒绝、撤回或失败的任务到期后清理。删除失败会保留清理标记，下个清理周期重试。凭据撤销会阻止新 API 调用；已签发的单文件分片授权最长仍可用两小时，但它不能完成上传。轮换凭据时，`site:manage` 管理员可调用 `POST /api/admin/ai-game-import/jobs/:jobId/transfer` 并提交 `{"tokenId":"<新凭据 id>"}`，把仍在草稿、上传中或需要修改的任务交给新凭据继续处理。
