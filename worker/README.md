# polydrive Worker

个人网盘 API 网关（Cloudflare Workers，免费版全程合规）。

## 架构

```
客户端 → Worker → Telegram 机器人 ×N（主库，32MB 分片，每块双写 2 个机器人）
              └→ WebDAV ×M（备库，Queue 后台复制同样分片）
D1（元数据）+ KV（会话）+ Queue（复制）+ Cron（5 分钟健康检查）
```

- 上传无总大小限制：每块 32MB（< TG Bot API 50MB 上限，< CF 100MB 请求体上限），每块独立请求。
- 下载按块取（`GET /api/chunks/:sha/:idx`），客户端拼接；单块流式透传。
- 认证：单密码 + `__Host-pdsession` cookie（30 天），登录限流 10 次/10 秒/IP。

## API

公开：`POST /api/login {password}`，`GET /api/health`
需登录：
- `GET /api/files?path=/` — 文件列表（含 chunks/webdav 副本徽标）
- `DELETE /api/files/:id` — 级联删除（TG deleteMessage + WebDAV DELETE + D1）
- `POST /api/upload/init {sha256,name,path,size,mime}` → `{token, chunkSize: 33554432, totalChunks}`（D1 命中则秒传）
- `PUT /api/upload/:token/chunk/:idx`（body=块字节）→ 每块写 2 个机器人
- `POST /api/upload/complete {token}` → 校验块数 → 落盘 → 入复制队列
- `GET /api/chunks/:sha/:idx` — 按块下载（自动选健康源）
- `GET/POST /api/backends`，`PUT/DELETE /api/backends/:id`，`POST /api/backends/:id/check`

添加 Telegram 机器人：
```bash
curl -b cookie.jar -X POST https://<worker>/api/backends \
  -H 'Content-Type: application/json' \
  -d '{"name":"tg-bot-1","type":"telegram","botToken":"<token>","chatId":"<channel id>","priority":10}'
```

添加 WebDAV 备库：
```bash
curl -b cookie.jar -X POST https://<worker>/api/backends \
  -H 'Content-Type: application/json' \
  -d '{"name":"dav-bak","type":"webdav","url":"https://.../dav/","username":"u","password":"p","priority":1}'
```

## 环境变量 / Secrets

| 名称 | 类型 | 说明 |
|---|---|---|
| `PASSWORD_HASH` | secret | 登录密码的 sha256 hex |
| `MASTER_KEY` | secret | 64 hex，加密机器人 token / WebDAV 密码（AES-GCM） |
| `TG_API_BASE` | var | 默认 `https://api.telegram.org`，仅本地测试覆盖 |

绑定：D1 `DB`、KV `SESSIONS`、Queue `REPLICATE`（生产者 + 消费者）。

## 部署（无 wrangler 登录，用 API）

```bash
# 1. 建资源（D1/KV/Queue），记下 ID
# 2. 传代码
python3 deploy.py --account <ACCT> --d1 <D1_UUID> --kv <KV_ID> --queue polydrive-replicate
# 3. 设 secrets
python3 - <<'EOF'
# 见 deploy.py 的 set_secret()
EOF
# 4. 配 cron + queue consumer（deploy.py 内函数）
# 5. 初始化 D1：POST /accounts/<ACCT>/d1/database/<UUID>/query {sql: schema.sql}
```

本地开发：`npx wrangler dev --local`（`.dev.vars` 放测试 secrets，**勿提交**）。

## 实测记录（2026-10-08）

本地 miniflare + mock TG/WebDAV：70MB 三块双副本上传、下载重组 sha256 一致、
秒传、删除级联、Queue→WebDAV 复制字节一致、健康检查、限流。全通过。
真实 Telegram 待部署后验证。
