# polydrive

个人多备份网盘：Cloudflare Workers + D1 + Queue，后端为 Telegram 机器人 / WebDAV。

线上地址：https://polydrive.lyrnox.workers.dev

## 架构

- **上传**：文件按 32MB 切分，只直写**最高优先级**的健康后端（主库）；主库失败自动降级。
- **复制**：`complete` 后每分片入 Queue，后台扇出复制到所有其他已启用后端。
- **下载**：按分片自动选健康源；`/api/raw/:id?sig=` 签名直链支持 Range（在线预览）。
- **秒传**：sha256 内容寻址，已存在直接复用。
- **认证**：单密码 + `__Host-` session。

## 目录

```
worker/
  src/index.js        Worker 主代码（__FRONTEND_HTML__ 为占位符，部署时内联）
  src/frontend.html   前端 SPA（液态玻璃风）
  deploy.py           部署脚本（API multipart 上传，自动内联前端）
  schema.sql          D1 表结构
  wrangler.toml       本地开发配置
mock/
  tg.js / dav.js      本地测试用 mock Telegram / WebDAV
PLAN-v2.md            架构演进记录
```

## 本地开发

```bash
cd worker
cp .dev.vars.example .dev.vars   # 填入 PASSWORD_HASH / MASTER_KEY
npx wrangler dev --local
```

## 部署

push 到 `main` 自动经 GitHub Actions 部署。手动部署：

```bash
cd worker
python3 deploy.py --account <ACCT> --d1 <D1> --kv <KV> --queue polydrive-replicate
```

## 所需 Secrets（Worker 侧）

- `PASSWORD_HASH`：登录密码 sha256
- `MASTER_KEY`：64 hex，32 字节（会话加密 + 后端凭证 AES-GCM + 直链 HMAC）

## 所需 GitHub Secrets（CI 侧）

- `CLOUDFLARE_API_TOKEN`：Workers Scripts Write 权限
- Vars：`CF_ACCOUNT_ID` / `D1_ID` / `KV_ID`
