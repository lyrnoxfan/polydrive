# polydrive 项目规划（v2）

> 用户 2026-10-08 发的规划文档原文存档。状态：规划阶段，未开工（用户说先别做）。

## 目标
Cloudflare 上的个人网盘：网站 + 原生 Android App。
只上传一次，后台自动分片并同步到多个 WebDAV 库；读取时任一库失效自动切换备份源，全程无感。支持大文件。

## 架构
App / Web → Worker（API 网关）→ WebDAV 库 A/B/C（地位平等，主库可切换）
↓
D1（元数据/分片/副本状态）+ KV（会话）+ Queues（后台复制任务）+ Cron（健康检查）

## 存储模型
- 无硬编码主库：backends 表带 priority，最高优先级且健康的库即当前主库；可在 Web/App 设置里手动切换，故障自动降级。
- 全量复制：每个分片在所有启用的库各存一份（v2 可配副本数，如 3 库只存 2 份）。
- 分片：8MB 一块（可调）。文件 = manifest + chunks，D1 记录每块 sha256。
- WebDAV 密码 AES-GCM 加密存 D1，密钥放 Worker secret。

## 核心流程
1. 上传：客户端一次传整个文件 → Worker 边收边切 8MB 块 → 逐块 PUT 到当前主库 `{fileId}/chunk_{i}` → D1 写 manifest/chunks（主库副本 ok，其余 pending）→ 入 Queue。
2. 后台复制：Queue consumer 逐块从主库 GET → pipe 到各备库（不落地），单块独立重试（指数退避），状态写 replicas 表。
3. 读取：GET /f/:id → D1 取分片清单 → 每块选最健康的库 → 按序流式拼接；Range 映射到分片区间透传（视频可拖进度条）；缺块自动换库，前端 toast 提示。
4. 删除：级联删所有库分片 + D1 记录。
5. 秒传：sha256 整文件命中直接引用已有分片。

## 组件
- Worker：认证、文件 API、Queue consumer、Cron 健康检查（5 分钟 PROPFIND）。
- Pages：Web 前端，iOS 液态玻璃风；文件列表带副本徽标（如 2/3）、主库切换入口。
- Android：Kotlin + Compose 原生，浏览/上传/下载/预览，上传进度条 + 后台 Service。
- 认证：单密码 + `__Host-` session cookie（博客同款），限流规则照搬。

## 数据表（D1）
- backends(id, name, url, auth_enc, priority, enabled, healthy, last_check)
- files(id, name, path, size, mime, sha256, created_at)
- chunks(file_id, idx, size, sha256)
- replicas(chunk_id, backend_id, status, error, updated_at)

## API 草案
- POST /api/login|logout，GET /api/files?path=，POST /api/upload，GET /f/:id（下载/预览），DELETE /api/files/:id，GET/PUT /api/backends，GET /api/backends/:id/health

## 阶段
1. Worker 核心：认证 + D1 + 单库上传/下载/列表/删除（含分片读写）
2. 多副本：Queue 复制 + 故障转移读取 + 健康检查 + 主库切换
3. Web 前端（Pages）
4. Android App
5. 增强：客户端分片断点续传、分享链接、R2 作备库类型、副本数可配、离线收藏

## 限制与取舍
- Workers 免费版 10 万请求/天；8MB 分片使单请求小而多，复制走 Queue 削峰。
- v1 单文件上限 1GB（服务端切分，客户端一次传完）；断点续传放阶段 5。
- 复制最终一致：上传成功仅代表主库落盘，备库看副本徽标。

## 待输入
- 主库：p.lyrnox.com/dav/；备库再给 1~2 个 WebDAV 地址+账号（或先占位）
- 登录密码（部署时定）

---

## 2026-10-08 架构评审（Muse）

### 硬伤：免费版单请求传 1GB 走不通
- Workers Free：每个 invocation 最多 50 个外部 subrequests（每次 fetch/WebDAV PUT/GET 都算 1 个）；D1 也是 50 queries/invocation。Paid 默认 10000 subrequests / 1000 D1 queries。
- v2 原方案"客户端一次传整个文件 → Worker 边收边切 128 个 PUT"：1GB ÷ 8MB = 128 个 PUT > 50，直接 `Too many subrequests`。
- 读取同理：GET /f/:id 单请求内按序拉 N 个分片，文件 > ~400MB（50 块）就爆。
- 结论：**阶段 1 必须改成客户端分片**（免费版），或上 Paid（$5/月，1GB 单请求可行）。
- 上传：`POST /api/chunks`（一块一请求：1 PUT + D1 + 入队 ≈ 3 subrequests）→ 全部传完调 `POST /api/upload/commit` 写 manifest + 入复制队列。
- 下载：`GET /api/chunks/:fileId/:idx`，客户端按序拼接/并行拉（参考 Blog-APK 的 6 线程同步）。
- 附带好处：断点续传地基（commit 前可查已传块）、上传/下载进度条天然精确、单块失败只重传 8MB。
- 用户视角仍是"只上传一次"。

### 实现坑
1. **p.lyrnox.com 的 PUT 走图床 /upload→HF 通道**（2026-10-04 实测：HF 按扩展名+前512字节判二进制，文本头裸文件 500，只有.bin/.png/.gz 这类稳 201）。分片必须按二进制存：文件名加 `.bin`、Content-Type `application/octet-stream`。阶段 1 第一件事：实测 8MB 分片的 PUT/GET/DELETE，别先写全套。
2. **D1 50 queries/invocation（free）**：commit 时 128 块的 chunks+replicas 写入超 50，`db.batch()` 的计数规则开工前实测确认，不行就分批 commit。
3. **Queue consumer 同样 50 外部 subrequests/invocation**：3 库时每块复制 = 1 GET + 2 PUT = 3，batch 别超 ~16 块；batch size 做成 env 可配。
4. **秒传要客户端先算整文件 sha256**：手机上 1GB 算几秒，进度条加"校验中"状态，别让用户以为卡死。
5. Range 拖进度条：按块 API 后变成客户端逻辑（算块索引），Worker 侧可保留小文件的 `GET /f/:id` 直通。

### 待用户拍板（开工前）
- [] 备库 1~2 个 WebDAV 地址+账号（或先占位单库跑阶段 1）
- [x] Free 还是 Paid → **Free**（2026-10-08 用户拍板）
- [] 登录密码（部署时定）

---

## 规划 v3（2026-10-08 第二轮讨论，用户拍板免费版）

### 已验证的硬约束（Cloudflare 官方文档 limits 页，2026-10-08 实测读取）
- 经 Worker 的**请求体**：Free/Pro 上限 **100MB**（按 Cloudflare zone plan，在边缘强制执行，超了直接 413，流式传输绕不过）。**响应体无上限**。
- 每 invocation：50 subrequests、10ms CPU、128MB 内存；HTTP 触发时长无限制；Queue consumer 15 分钟。
- 推论："Worker 当纯传输管道、上传无上限"**不成立**——上传方向每个请求必须 ≤100MB；下载方向无上限。

### v2 的 8MB Worker 内分片作废
原因：subrequest 上限（128 PUT > 50）+ 100MB 请求体上限双杀。v3 不再由 Worker 切分。

### v3 核心思路：复用图床自己的分片能力
- 用户观察"图床好像会自动分片、传大文件成功"：Sanyue-ImgHub 更新日志明确有"分块上传"和"HuggingFace 渠道大文件上传优化"——它的前端把文件切块逐块 POST（每块一个请求，都在 100MB 内），服务端拼装后推 HF。
- 上传链路：客户端 →（每块一个请求，≤100MB）→ polydrive Worker（鉴权+中转，不拼装）→ 图床分片接口 → 图床拼装 → HF。
  - WebDAV/图床密码只存 Worker secret，不落客户端。
  - D1 只记元数据：objects(sha256, size, mime, created_at) + files(id, name, path, sha256, created_at) + replicas(sha256, backend_id, status) + backends。
  - 小文件（≤100MB）：单请求直传，简化。
  - 秒传：sha256 内容寻址，objects 命中直接建 files 记录，0 传输。
- 下载：Worker 透传（响应体无上限），Range 原样转发；某库故障整文件换库重试。
- 复制：Queue consumer 整文件流式 GET（主库）→ PUT（备库），按文件重试+指数退避；备库若为普通 WebDAV，其单 PUT 上限未知——大文件复制失败则该备库标记"不支持大文件"，UI 徽标诚实展示，不静默丢。
- 删除：objects 引用计数归零才删各库对象。

### 开工前必须验货（缺一不可）
1. lyrnox.com zone plan 确认（大概率 free → 100MB 实锤）。
2. 图床分片接口协议：F12 抓包网页端上传流程，或翻 Sanyue-ImgHub 源码找 endpoint/参数/鉴权方式。
3. 实测：按该协议传一个 >100MB 文件（如 200MB），验证拼装成功。

### 阶段（v3）
1. 验货 + Worker 核心：认证 + D1 + ≤100MB 上传/下载/列表/删除
2. 大文件链路：图床分片接口对接（Worker 中转）+ 秒传
3. 多副本：Queue 复制 + 健康检查 + 故障转移 + 主库切换
4. Web 前端（Pages，液态玻璃风）
5. Android App（Kotlin+Compose 原生）
6. 增强：分享链接、R2 作备库类型、引用计数删除

### 待输入
- 备库地址（可后补，先单库跑）
- 登录密码（部署时定；先设临时，交付时告知）

---

## 规划 v4（2026-10-08 第三轮：用户纠正 → presigned URL 直传）

### 用户是对的：1GB 上传确实可行，机制是 presigned URL
- 图床前端 `uploadToHuggingFaceDirect`：先算 sha256 → 调图床 `/upload/huggingface/getUploadUrl`（小 JSON）→ 拿到 HF S3 presigned URL → **浏览器分片直传 HF S3** → 调 `/upload/huggingface/commitUpload` 提交。
- 大文件字节**根本不经过 Cloudflare**，所以 100MB 上限对其无效。图床注释原话："这样可以绕过 CF Workers 的 100MB 请求体限制和 CPU 时间限制"。
- 之前的"100MB 死上限神仙难救"说法是错的——它只适用于**经过** CF 的字节。认错。
- WebDAV PUT 依然不支持大文件（`request.blob()` 全缓冲 + 明确拒绝分片），但 v4 不再走 WebDAV 上传。

### v4 上传链路（主库 = 图床，类型 imgbed-hf）
1. 客户端算 sha256 + 取前 512 字节 base64 → `POST /api/upload/init`
2. Worker 查 D1 秒传；未命中则代调图床 getUploadUrl（authCode 放 Worker secret）→ 返回 presigned 分片信息给客户端
3. 客户端分片直传 HF S3（不经过 CF，无大小限制）
4. 客户端通知 Worker → Worker 代调 completeMultipart（如分片）→ 代调 commitUpload → D1 落盘（objects/files/replicas）→ 入 Queue
- 秒传：D1 命中 / HF alreadyExists 两层。
- backends 表加 `type` 列：'imgbed-hf'（主库）| 'webdav'（备库/兼容）。
- 下载：主库经图床 `/file/:fullId`（支持 Range 206），备库经 WebDAV；故障整文件换库。
- 复制：Queue consumer 从主库 `/file/` 流式拉 → PUT 到 webdav 备库（只复制到 webdav 类型）。
- 删除：图床经 `/api/manage/delete/:fullId`，WebDAV 经 DELETE。

### v4 实现状态（2026-10-08）
- Worker 代码完成：`~/workspace/polydrive/worker/src/index.js`（认证/限流/D1/上传/下载/删除/复制/健康检查）
- 本地 miniflare 全接口测试通过（登录、限流 429、413、秒传、登出、backend 管理）；修了 1 个真 bug（KV TTL 最小 60s）
- 已 provision：KV `polydrive-sessions` (02cb4acbd3a442339807f1cd497560fa)、Queue `polydrive-replicate` (5bade7e9a5a24a5db0e6addf7447adfc)
- 部署脚本：`~/workspace/polydrive/worker/deploy.py`（API multipart 直传，无需 wrangler 登录）
- 卡住：D1 免费名额 10/10 用完。`navigation-db`（2025-08 建）是空库（0 张表），建议删除腾名额，待用户确认。

---

## 规划 v5（2026-10-08 第四轮：用户要求重构 → Telegram 多机器人主库）

用户原话："不用这个图床了。Webdav保留。现在主仓库换成telegram机器人或者频道什么的。多个账号机器人同步储存。"

### v5 设计
- 主库 = N 个 Telegram 机器人（每个：botToken + chatId，AES-GCM 存 D1，可随时增删）。
- 文件按 32MB 切块（< TG Bot API 50MB 上限，< CF 100MB 上限），客户端分片，Worker 转手不组装。
- 多机器人同步：每块同时写入 RF=2 个机器人（按块 idx 轮询），互为冗余；单机器人故障自动降级。
- 备库 = WebDAV（存同样的分片），Queue consumer 后台复制。
- 下载：`GET /api/chunks/:sha/:idx` 按块选健康源（TG getFile→直链 / WebDAV），客户端拼接；无总大小限制。
- 删除：TG 经 deleteMessage（存 message_id），WebDAV 经 DELETE，D1 级联。
- 上传 API：init（秒传检查）→ PUT chunk（幂等）→ complete（校验块数）。
- 机器人由用户自己经 `POST /api/backends` 添加，token 不经助手手。

### v5 实测（2026-10-08，本地 miniflare + mock TG/WebDAV 服务器，全通过）
- 70MB 文件 → 3 块 → 双机器人各 2 副本 → 下载重组 sha256 MATCH（字节一致）
- 秒传、限流 429、登录/登出、健康检查（getMe）、删除级联（chunks/objects/files 清零）
- Queue consumer → WebDAV 备库复制，字节 MATCH，列表徽标 webdav 1/1
- 修 2 个 bug：KV TTL≥60s；`[[queues.consumers]]` 缺了导致本地不投递
- 真实 TG 未测（无真 bot token）：待部署后用户加机器人，做一次真实上传验证。TG API 模式与图床生产代码一致，风险低。

### v5 部署（2026-10-08，用户确认删空库后执行）
- 删 navigation-db（删前复核 0 表），建 D1 `polydrive`（uuid d5bfb7bf-c1b4-4bf2-89f3-d6198e85aaf8），建 5 表。
- 上线：https://polydrive.lyrnox.workers.dev（deploy.py API 部署；修 2 bug：auth 签名参数、consumer 接口是 POST /consumers 且 body 需 `{"type":"worker","script_name":…}`；workers.dev 需单独 POST 开 subdomain）。
- 冒烟全过：health 200、登录 401/200（secret 有传播延迟）、backends/files 空列表、D1 接线正常、无机器人时 init 报 503。
- Queue consumer 已挂载（batch 10 / retry 5）。Cron 未配：账号 cron 触发器 5/5 已满（cf-server-monitor×2、cloud-mail、cloudpaste-spa、telegram-clone-worker），动别人的需用户点头。
- 临时登录密码 `[REDACTED]`（已告知用户；存于 worker/.temp-pass，600 权限），记得让他改正式密码。
- 待：~~用户自加 TG 机器人后，做一次真实上传端到端验证。~~ ✅ 2026-10-08 用户直接给了 bot token（聊天里，用完即删，未存档），已加机器人 `tg-main`（频道 -1004476392614）并做真实验证：2MB 文件上传→下载字节完全一致（REAL_TG_MATCH），删除级联（真 deleteMessage）成功。token 以 AES-GCM 加密存于 D1（设计如此，Worker 运行时解密使用）。
### v5.2（2026-10-08 用户讨论后）
用户 6 点要求，逐条落实：
1. 刷新闪登录页：改为 loading 闪屏，确认登录态后再进对应视图。
2. 手动备份：`POST /api/backup`（单文件/全部），前端每文件「⋯」菜单有「备份到所有仓库」，工具栏有「☁️ 备份全部」。另：加新后端时自动补齐已部署；修了一个 bug——手动「检查」之前只返回结果不写库。
3. 原格式：TG 上单分片直接用原文件名，多分片用 `原名.p00000.ext`。
4. 预览+直链：`POST /api/files/:id/link` 生成永久签名直链，`GET /api/raw/:id?sig=` 公开访问，支持 Range（视频可拖进度条）。前端「⋯」→在线预览/复制直链。
5. 文件夹+重命名：面包屑导航、新建文件夹、文件重命名、文件夹重命名（`POST /api/folders/rename`）。
6. 浏览：列表/九宫格切换、按名称/大小/时间排序（localStorage 记住），九宫格下单分片图片显示缩略图。
本地 mock 全验证：上传原名、重命名、文件夹改名、备份扇出 3 副本、直链 200/206/403、字节一致；已部署上线。
- 用户问"先上传到哪里"和"为什么一直备份中"：旧逻辑每块同时写 2 个机器人；"备份中" badge 是 bug——没配 WebDAV 备库时它永远走不完。
- 新流程：上传只写**最高优先级**的健康后端（主库），失败自动降级到下一个；Queue consumer 后台把每块扇出复制到**所有其他**已启用后端。
- badge 重做：按每个后端显示实际进度（⭐ 标主库），没配备库就不显示备库 badge。
- 加新后端时自动把已有分片入队补齐副本。
- 本地 mock 验证：2 块只上 tg-high(10)，扇出到 tg-low(5)+dav-bak(1)，/api/files replicas 形状正确；已部署上线。

### 待用户（部署前）
- [x] D1 名额：已删空 navigation-db，部署完成
- [ ] 部署后：用户自己加 1~2 个 TG 机器人（给 curl 命令），做真实上传测试
- [x] 登录密码：临时密码已设并告知
