# 用户 ROM 投稿与审核

## 用户流程

1. 用户从个人中心的「ROM 投稿」填写游戏名称、平台、可选年份和来源信息，勾选文件权利确认后选择 1–8 个文件。
2. 只有已验证邮箱的账号能创建投稿；同一账号最多同时有 2 条待处理投稿，每天最多创建 5 条。
3. 服务端在 MySQL 保存元数据和随机对象 key，浏览器拿到每个对象单独的 2 小时 `8bg2` 上传凭据，然后通过现有 R2 multipart 上传器直传。上传进度、分片重试和本机续传记录与正式 ROM 上传共用，服务端不接收 ROM 请求体。
4. 页面刷新或网络中断后，用户重新选择同一批文件。服务端会先核对已完成对象；上传器从已有分片继续，不重复传已完成的文件。
5. 服务端用私有 Worker HEAD 逐个确认 R2 对象真实长度，完整后才进入 `pending` 审核队列。
6. 管理员审核文件，可批准或写明拒绝原因。批准只允许进入导入流程，不会公开对象；管理员在现有游戏编辑器中检查并导入正式 ROM 后，再用游戏 slug 标记 `imported`。

## 权限与存储边界

- 投稿者只能写入服务端为该投稿生成的单个 `user-submissions/<submission UUID>/<file UUID>.<ext>` key，且凭据绑定用户、投稿、文件和精确字节数。
- 投稿凭据不能读对象、列桶、写其他 key、删除已完成对象或调用批量操作。后台审核下载通过站内短效一次性票据流式代理；ROM 不进入前端内存。
- Worker 对用户暂存前缀和现有转换暂存前缀设置 `private, no-store`、`CDN-Cache-Control: no-store` 和 Cloudflare CDN 禁缓存头，公开 GET/HEAD 对投稿对象返回 404。
- 服务端不解包、不执行、不扫描用户上传内容。后台下载后由管理员按现有 ROM 导入流程检查完整性与启动结果；不要把投稿 key 直接绑定到公开游戏记录。
- 拒绝 / 撤回 / 已导入对象 7 天后清理；上传未完成 24 小时后清理；待审和已批准未导入对象 90 天后清理。清理先中止 R2 multipart，再删对象；未确认成功会保留到期状态并在下一轮重试。
- 注销账号时外键会将投稿 owner 置空，私有对象仍按保留期清理，不会因数据库级联丢失清理 key。

## 状态

`uploading → pending → approved → imported`

`pending → rejected`；用户可从 `uploading`、`pending`、`approved` 撤回到 `cancelled`。不可继续的历史记录最后标记为 `expired`。

## 部署依赖

- 服务端必须配置 `ROM_UPLOAD_SIGNING_SECRET`（至少 32 字符）和 `PSP_CONVERT_WORKER_URL`；Worker 配置同一份 `ROM_UPLOAD_SIGNING_SECRET`。
- 服务端到 Worker 的管理调用使用 `PSP_CONVERT_WORKER_TOKEN`，未设置时复用 `ADMIN_TOKEN`。
- 生产数据库由现有 `npm run migrate` 从 `server/schema-v2.sql` 补建投稿、文件和审核流水三张表。
- 任何 Worker 发布前都要通过 `worker/tests/upload-credential.test.mjs`，确认用户凭据的访问范围和私有缓存行为。
