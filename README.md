<div align="center">

# polydrive

**个人多备份网盘 —— 一次上传，多副本自动同步**

[![Language](https://img.shields.io/badge/language-JavaScript-f7df1e?logo=javascript&logoColor=black)](https://developer.mozilla.org/docs/Web/JavaScript)
[![Platform](https://img.shields.io/badge/platform-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Storage](https://img.shields.io/badge/storage-Telegram%20%7C%20WebDAV-3b82f6)](https://core.telegram.org/bots/api)
[![Runtime](https://img.shields.io/badge/dev-wrangler%20%2F%20miniflare-0f172a)](https://developers.cloudflare.com/workers/)

</div>

polydrive 是一个面向个人使用的多副本网盘：文件只需上传一次，后台再异步同步到多个存储后端。它运行在 Cloudflare Workers 上，用 D1 保存元数据、KV 保存会话、Queue 负责后台复制；文件按固定大小分片，写入一个或多个 **Telegram 机器人（主库）** 与 **WebDAV（备库）**，读取时按健康状态自动选源，任一库失效仍可访问。前端为内置于 Worker 的单页应用，液态玻璃风格，开箱即用。

## ✨ 功能特性

- **多后端混合存储**：同时支持 Telegram 机器人与 WebDAV；按 `priority` 选出当前主库，主库异常自动降级到备库。
- **大文件分片上传**：文件按块（默认 32MB）独立请求上传，规避单请求体积限制，前端显示精确进度并对单块自动重试。
- **后台异步复制**：上传完成后分片进入 Queue，扇出复制到所有已启用后端，界面按后端显示副本进度（如 `2/3`）。
- **秒传**：基于 sha256 内容寻址，命中已有对象直接复用分片，无需重复上传。
- **多源下载与在线预览**：按分片自动选取健康源；`/api/raw/:id?sig=` 签名直链支持 Range，可在浏览器内预览图片、视频与音频。
- **文件与文件夹管理**：目录浏览、新建/重命名文件夹、文件重命名、批量选择、级联删除（同时清理各后端分片）。
- **存储后端管理**：可视化增删改查 Telegram / WebDAV 后端，支持连接检查、启停与优先级调整。
- **Telegram 频道自动导入**：一键设置 webhook 后，频道中新发布的文件自动入库；大文件经 MTProto 流媒体重定向，支持拖动进度。
- **安全**：单密码登录 + `__Host-` 会话 Cookie；后端凭证以 AES-GCM 加密存储于 D1；登录带限流。
- **健康检查**：支持对单个后端手动探活，也可通过 Cron 定时巡检（可选）。

## 🧱 技术栈与架构

```
客户端（浏览器）
    │  HTTP / 分片请求
    ▼
Cloudflare Worker（API 网关 + 内置前端 SPA）
    ├─ D1     元数据：后端 / 对象 / 分片 / 文件 / 待完成上传
    ├─ KV     会话（__Host- session）
    ├─ Queue  后台分片复制（producer + consumer）
    └─ Cron   后端定时健康检查（可选）
    │
    ├─▶ Telegram Bot API ×N（主库，分片存储）
    └─▶ WebDAV ×M（备库，Queue 复制）
```

- **运行时**：Cloudflare Workers（ES Module，`export default { fetch }`）
- **数据**：D1（SQLite）存元数据，KV 存会话，Queues 驱动后台复制
- **存储后端**：Telegram Bot API（`file_id` / `message_id` 定位分片）、WebDAV（`PUT/GET/DELETE/PROPFIND`）
- **前端**：原生 HTML/CSS/JS 单页应用（`src/frontend.html`），构建时内联进 Worker
- **构建 / 部署**：Node.js（`wrangler`、`build.js`）、Python 3（`deploy.py`，经 Cloudflare API 上传）
- **本地测试**：`mock/tg.js`、`mock/dav.js` 模拟 Telegram / WebDAV

## 🚀 快速开始

环境要求：Node.js 与 npm（含 `npx`），以及 Python 3（仅手动部署时需要）。

### 本地开发

```bash
cd worker
cp .dev.vars.example .dev.vars   # 填入 PASSWORD_HASH / MASTER_KEY（可选 TG_API_BASE）
npm install
npx wrangler dev --local
```

`wrangler.toml` 已声明 D1（`DB`）、KV（`SESSIONS`）、Queue（`REPLICATE`）绑定；本地开发可使用 `--local` 模式，或配合 `mock/` 下的 mock 服务联调。

修改前端 `src/frontend.html` 后，可用构建脚本把前端内联进 Worker 入口：

```bash
cd worker
node build.js
```

### 部署（通过 Cloudflare API）

```bash
cd worker
# 1) 先在 Cloudflare 建好 D1 / KV / Queue 资源
# 2) 上传脚本（自动内联前端）
python3 deploy.py --account <CF_ACCOUNT_ID> --d1 <D1_UUID> --kv <KV_ID> --queue polydrive-replicate
# 3) 初始化 D1 表结构（执行 schema.sql）
# 4) 配置 Worker secrets（见下表）
```

> 也可将仓库接入 Cloudflare Workers 的 Git 集成，以 `node build.js` 作为构建命令，push 到 `main` 后自动构建部署。

### 所需 Secrets / 环境变量

| 名称 | 类型 | 说明 |
|---|---|---|
| `PASSWORD_HASH` | secret | 登录密码的 sha256 hex |
| `MASTER_KEY` | secret | 64 位 hex（32 字节），用于会话加密、后端凭证 AES-GCM 与直链 HMAC |
| `TG_API_BASE` | var（可选） | 默认 `https://api.telegram.org`，仅本地测试时可覆盖 |

## 📂 目录结构

```
polydrive/
├─ worker/                 Cloudflare Worker 主体
│  ├─ src/index.js         Worker 入口与 API 路由
│  ├─ src/frontend.html    内置前端 SPA
│  ├─ schema.sql           D1 表结构
│  ├─ wrangler.toml        本地开发与绑定配置
│  ├─ build.js             构建：将前端内联到 index.js
│  └─ deploy.py            通过 Cloudflare API 部署
├─ mock/                   本地测试用 Telegram / WebDAV mock
├─ PLAN-v2.md              架构演进与评审记录
└─ README.md
```

## 📄 许可与致谢

本仓库当前未附带 `LICENSE` 文件，默认保留所有权利；如需使用、分发或二次开发，请先与作者确认授权。

致谢 Cloudflare Workers / D1 / KV / Queues 平台，以及 Telegram Bot API 与 WebDAV 生态——它们为这套多副本存储方案提供了免费、可组合的基础设施。
