/**
 * polydrive Worker v5 — Telegram 多机器人主库 + WebDAV 备库
 *
 * 存储模型: 文件按 CHUNK_SIZE 切块, 每块同时写入 RF 个 Telegram 机器人 (同步冗余),
 *           后台再复制到 WebDAV 备库。下载按块取, 客户端拼接。
 *
 * 免费版约束:
 *  - 每块 <= 32MB < TG Bot API 50MB 上限, 也 < CF 100MB 请求体上限
 *  - 每个 invocation <= 50 subrequests; 按块 API 天然分散
 *  - 响应体无上限, 下载按块流式透传
 */

const SESSION_COOKIE = '__Host-pdsession';
const SESSION_TTL = 30 * 24 * 3600;
const CHUNK_SIZE = 16 * 1024 * 1024; // 16MB (Telegram Bot API 下载限制 20MB)
const LOGIN_WINDOW_S = 10;
const LOGIN_MAX_ATTEMPTS = 10;

// 前端 SPA (部署时由 deploy.py 内联替换)
const FRONTEND_HTML = __FRONTEND_HTML__;

const tgBase = (env) => (env.TG_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');

/* ---------------- 基础工具 ---------------- */

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function b64encodeBytes(bytes) {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, arr.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function b64decodeBytes(b64) {
  const s = atob(b64);
  const arr = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) arr[i] = s.charCodeAt(i);
  return arr;
}

async function sha256hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function getCookie(request, name) {
  const h = request.headers.get('Cookie') || '';
  for (const part of h.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

// 规范化文件夹路径: 前导 /, 无尾随 /(根目录除外), 拒绝 ..
function normPath(p) {
  if (typeof p !== 'string') return null;
  let s = p.trim();
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  if (s.includes('..')) return null;
  if (/[\r\n]/.test(s) || s.length > 500) return null;
  return s;
}

/* ---------------- 凭证加解密 (AES-GCM, 主密钥放 Worker secret) ---------------- */

async function getMasterKey(env) {
  const hex = (env.MASTER_KEY || env.WEBDAV_MASTER_KEY || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('MASTER_KEY 未配置 (64 hex)');
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encJson(obj, env) {
  const key = await getMasterKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), 12);
  return b64encodeBytes(out);
}

async function decJson(authEnc, env) {
  const key = await getMasterKey(env);
  const raw = b64decodeBytes(authEnc);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, key, raw.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}

// 直链签名 (HMAC-SHA256, 永久有效)
async function getHmacKey(env) {
  const hex = (env.MASTER_KEY || '').trim();
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function fileSig(fileId, env) {
  const key = await getHmacKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('raw:' + fileId));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Telegram 文件直链（file_id -> 下载 URL），边缘缓存 1 小时，省掉每次 getFile
async function tgFileUrl(authEnc, fileId, env) {
  const cacheKey = new Request(`https://pd-cache.internal/tg/${fileId}`);
  try {
    const hit = await caches.default.match(cacheKey);
    if (hit) {
      const u = await hit.text();
      if (u.startsWith('https://')) return u;
    }
  } catch {}
  const { botToken } = await decJson(authEnc, env);
  const info = await tgCall(botToken, 'getFile', { file_id: fileId }, env);
  if (!info.file_path) throw new Error('getFile: no file_path');
  const url = `${tgBase(env)}/file/bot${botToken}/${info.file_path}`;
  try {
    await caches.default.put(cacheKey, new Response(url, {
      headers: { 'Cache-Control': 'public, max-age=3600' },
    }));
  } catch {}
  return url;
}

// Telegram webhook 密钥（由 MASTER_KEY 派生，无需额外存储）
async function tgWebhookSecret(env) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(env.MASTER_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('tg-webhook'));
  return b64encodeBytes(new Uint8Array(sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// MTProto 流媒体签名 (HMAC-SHA256, 与 ccs-us streamer.py 的 sign() 一致)
async function tgStreamKey(env) {
  const hex = (env.TGSTREAM_SECRET || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('TGSTREAM_SECRET 未配置');
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function tgStreamUrl(chatId, msgId, env, ttlSec = 7 * 86400, dl = false) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const key = await tgStreamKey(env);
  const msg = `${chatId}.${msgId}.${exp}`;
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `https://tgstream.lyrnox.com/s?chat=${encodeURIComponent(chatId)}&msg=${msgId}&exp=${exp}&sig=${hex}${dl ? '&dl=1' : ''}`;
}

// 处理 Telegram webhook 更新：频道新文件自动导入（不保留转发来源信息）
async function handleTgUpdate(update, env) {
  const post = update.channel_post;
  if (!post || (!post.document && !post.video)) return;
  const chatId = String(post.chat.id);
  // 只处理已配置的 Telegram 存储频道
  const backends = await env.DB.prepare(
    "SELECT id, auth_enc FROM backends WHERE type='telegram' AND enabled=1"
  ).all();
  let backendId = null;
  for (const b of backends.results || []) {
    try {
      const { chatId: cid } = await decJson(b.auth_enc, env);
      if (String(cid) === chatId) { backendId = b.id; break; }
    } catch {}
  }
  if (!backendId) return;
  const kind = post.document ? 'document' : 'video';
  const media = post.document || post.video;
  await importTgDocument(media, backendId, env, post.message_id, kind, post.caption);
}

// 转发导入的文件名：优先原文件名，其次消息 caption，最后按类型生成
function tgImportName(media, kind, messageId, caption) {
  const raw = String(media.file_name || '').trim();
  if (raw) return raw.slice(0, 200);
  const cap = String(caption || '').trim().split('\n')[0].slice(0, 200).replace(/[\r\n\/\\]/g, '_');
  if (cap) return cap;
  const extMap = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi' };
  const ext = extMap[String(media.mime_type || '').toLowerCase()] || (kind === 'video' ? 'mp4' : 'bin');
  return `${kind}_${messageId || Date.now()}.${ext}`;
}

// 导入 Telegram 频道的 document/video：直接引用 file_id，不重新上传；
// 用 file_unique_id 生成标识，不下载也能入库（不保留转发来源）
// 同时记录频道 message_id，供 MTProto 流媒体按 Range 拉取
async function importTgDocument(doc, backendId, env, messageId, kind, caption) {
  const fileId = doc.file_id, uniq = doc.file_unique_id;
  if (!fileId || !uniq) return;
  const sha = 'tgimport:' + uniq;
  const now = Date.now();
  const name = tgImportName(doc, kind || 'document', messageId, caption);
  const size = doc.file_size || 0;
  const mime = doc.mime_type || '';
  const exists = await env.DB.prepare('SELECT sha256 FROM objects WHERE sha256=?').bind(sha).first();
  if (!exists) {
    await env.DB.prepare(
      'INSERT INTO objects (sha256, size, mime, chunk_size, total_chunks, created_at) VALUES (?,?,?,?,?,?)'
    ).bind(sha, size, mime, size, 1, now).run();
    await env.DB.prepare(
      'INSERT INTO chunks (sha256, idx, size, backend_id, tg_file_id, tg_message_id, created_at) VALUES (?,?,?,?,?,?,?)'
    ).bind(sha, 0, size, backendId, fileId, messageId || null, now).run();
  } else if (messageId) {
    // 补上之前缺失的 message_id（老数据升级）
    await env.DB.prepare(
      'UPDATE chunks SET tg_message_id=? WHERE sha256=? AND tg_message_id IS NULL'
    ).bind(messageId, sha).run();
  }
  const fexists = await env.DB.prepare('SELECT id FROM files WHERE sha256=? AND path=? LIMIT 1').bind(sha, '/').first();
  if (!fexists) {
    await env.DB.prepare(
      'INSERT INTO files (id, name, path, sha256, size, mime, created_at) VALUES (?,?,?,?,?,?,?)'
    ).bind(crypto.randomUUID(), name, '/', sha, size, mime, now).run();
  }
}

// 按字节范围从后端拉取 [a, b]（含端点）
async function backendRange(r, sha, idx, a, b, env, name, total) {
  const want = b - a + 1;
  if (r.btype === 'telegram') {
    // Telegram file 接口支持 Range，直接拉需要的字节
    const url = await tgFileUrl(r.bauth, r.tg_file_id, env);
    const resp = await fetch(url, { headers: { Range: `bytes=${a}-${b}` } });
    if (resp.status === 206) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.byteLength === want) return buf;
    }
    if (resp.ok) {
      const full = new Uint8Array(await resp.arrayBuffer());
      if (full.byteLength > b) return full.slice(a, b + 1);
    }
    throw new Error('tg file download: HTTP ' + resp.status);
  }
  // WebDAV：imgbed 的 Range 实现不可靠（416/空包），直接整块拉取再切（和原来一致）
  const resp = await davGetChunk({ url: r.burl, auth_enc: r.bauth }, sha, idx, name || sha.slice(0, 12), total || 1, env);
  if (!resp.ok || !resp.body) throw new Error('webdav HTTP ' + resp.status);
  const full = new Uint8Array(await resp.arrayBuffer());
  if (full.byteLength <= b) throw new Error('webdav short read');
  return full.slice(a, b + 1);
}

// 分片 Range 字节（含边缘缓存；内容按 sha 寻址不可变，可放心缓存）
// cacheTag 区分后端，避免不同后端缓存串扰
async function chunkRangeCached(cacheTag, sha, idx, a, b, r, env, name, total) {
  const cacheKey = new Request(`https://pd-cache.internal/cr/${cacheTag}/${sha}/${idx}/${a}-${b}`);
  try {
    const hit = await caches.default.match(cacheKey);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  } catch {}
  const buf = await backendRange(r, sha, idx, a, b, env, name, total);
  if (buf.byteLength <= 2 * 1024 * 1024) {
    try {
      await caches.default.put(cacheKey, new Response(buf, {
        headers: { 'Cache-Control': 'public, max-age=86400', 'Content-Type': 'application/octet-stream' },
      }));
    } catch {}
  }
  return buf;
}

// 整文件流式输出 (支持 Range, 用于预览/直链)
async function serveFile(f, obj, request, env) {
  const size = obj.size, chunkSize = obj.chunk_size, total = obj.total_chunks;
  const rangeH = request.headers.get('Range');
  let start = 0, end = size - 1, partial = false;
  if (rangeH) {
    const m = rangeH.match(/bytes=(\d*)-(\d*)/);
    if (m) {
      partial = true;
      start = m[1] === '' ? Math.max(0, size - parseInt(m[2] || '0', 10)) : parseInt(m[1], 10);
      end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
      if (isNaN(start) || isNaN(end) || start >= size || end < start) {
        return new Response('Range Not Satisfiable', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
    }
  }
  const sc = Math.floor(start / chunkSize), ec = Math.floor(end / chunkSize);
  // 一次查出范围内所有分片（含实际大小与后端凭证），每分片取最优后端
  // （原来每分片 2 次 D1 + 每次 getFile，是 Range 请求慢的主因之一）
  const rows = (await env.DB.prepare(
    `SELECT c.idx, c.size AS csize, c.tg_file_id,
            b.id AS bid, b.type AS btype, b.url AS burl, b.auth_enc AS bauth,
            b.healthy, b.priority
     FROM chunks c JOIN backends b ON c.backend_id=b.id
     WHERE c.sha256=? AND c.idx>=? AND c.idx<=? AND b.enabled=1
     ORDER BY c.idx ASC, b.healthy DESC, b.priority DESC`
  ).bind(f.sha256, sc, ec).all()).results || [];
  // 每分片按优先级保留候选后端列表，逐个尝试（故障转移）
  const cands = new Map();
  for (const r of rows) {
    if (!cands.has(r.idx)) cands.set(r.idx, []);
    cands.get(r.idx).push(r);
  }
  const body = new ReadableStream({
    async start(ctrl) {
      try {
        for (let i = sc; i <= ec; i++) {
          const list = cands.get(i);
          if (!list || !list.length) throw new Error('chunk missing: ' + i);
          const cs = i * chunkSize;
          const csize = list[0].csize || chunkSize;
          const a = Math.max(0, start - cs);
          const b = Math.min(end - cs, csize - 1);
          if (b < a) continue;
          let lastErr = '', buf = null;
          for (const r of list) {
            try {
              buf = await chunkRangeCached(r.bid, f.sha256, i, a, b, r, env, f.name, total);
              break;
            } catch (e) { lastErr = e.message; }
          }
          if (!buf) throw new Error('chunk unavailable: ' + lastErr.slice(0, 100));
          ctrl.enqueue(buf);
        }
        ctrl.close();
      } catch (e) { ctrl.error(e); }
    },
  });
  const h = new Headers();
  h.set('Content-Type', f.mime || 'application/octet-stream');
  h.set('Accept-Ranges', 'bytes');
  h.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  h.set('Cache-Control', 'public, max-age=86400');
  if (partial) {
    h.set('Content-Range', `bytes ${start}-${end}/${size}`);
    h.set('Content-Length', String(end - start + 1));
    return new Response(body, { status: 206, headers: h });
  }
  h.set('Content-Length', String(size));
  return new Response(body, { status: 200, headers: h });
}

/* ---------------- 会话 ---------------- */

async function createSession(env) {
  const token = b64encodeBytes(crypto.getRandomValues(new Uint8Array(32)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await env.SESSIONS.put('sess:' + token, JSON.stringify({ c: Date.now() }), { expirationTtl: SESSION_TTL });
  return token;
}

async function getSession(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const v = await env.SESSIONS.get('sess:' + token);
  return v ? token : null;
}

function sessionCookieHeader(token, maxAge) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

async function requireAuth(request, env) {
  const token = await getSession(request, env);
  if (!token) return json({ error: 'unauthorized' }, 401);
  return null;
}

async function loginRateLimit(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const k = 'loginrl:' + ip;
  const raw = await env.SESSIONS.get(k);
  const now = Date.now();
  const arr = raw ? JSON.parse(raw).filter((t) => now - t < LOGIN_WINDOW_S * 1000) : [];
  if (arr.length >= LOGIN_MAX_ATTEMPTS) return false;
  arr.push(now);
  await env.SESSIONS.put(k, JSON.stringify(arr), { expirationTtl: 60 });
  return true;
}

/* ---------------- Telegram ---------------- */

// 最高优先级的健康后端 = 主库 (上传直写这里, 其余后台复制)
async function pickPrimary(env) {
  const r = await env.DB.prepare(
    'SELECT * FROM backends WHERE enabled=1 AND healthy=1 ORDER BY priority DESC LIMIT 1'
  ).first();
  return r || null;
}

// TG 上的文件名: 尽可能保留原格式
// 单分片(<=32MB)直接用原文件名; 多分片用 原名.p00000.ext
function tgFilename(name, idx, total) {
  const safe = String(name || 'file').slice(0, 200).replace(/[\r\n]/g, '');
  if (total === 1) return safe;
  const dot = safe.lastIndexOf('.');
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  return `${base}.p${String(idx).padStart(5, '0')}${ext}`;
}

async function tgCall(botToken, method, body, env) {
  const r = await fetch(`${tgBase(env)}/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`tg ${method}: ${j.description || 'HTTP ' + r.status}`);
  return j.result;
}

// 流式构造 multipart (不经过内存全缓冲, 头+文件流+尾)
function multipartStream(boundary, fields, fileName, fileStream) {
  const enc = new TextEncoder();
  const pres = [];
  for (const [k, v] of Object.entries(fields)) {
    pres.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  }
  pres.push(`--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const preBytes = enc.encode(pres.join(''));
  const postBytes = enc.encode(`\r\n--${boundary}--\r\n`);
  return new ReadableStream({
    async start(ctrl) {
      ctrl.enqueue(preBytes);
      if (fileStream) {
        const reader = fileStream.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            ctrl.enqueue(value);
          }
        } finally { reader.releaseLock(); }
      }
      ctrl.enqueue(postBytes);
      ctrl.close();
    },
  });
}

async function tgSendChunk(be, chunkBytes, filename, env) {
  const { botToken, chatId } = await decJson(be.auth_enc, env);
  const boundary = '----pd' + crypto.randomUUID().replace(/-/g, '');
  const body = multipartStream(boundary,
    { chat_id: String(chatId), disable_notification: 'true', caption: filename },
    filename, new Blob([chunkBytes]).stream());
  const r = await fetch(`${tgBase(env)}/bot${botToken}/sendDocument`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body,
    duplex: 'half',
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error('sendDocument: ' + (j.description || 'HTTP ' + r.status));
  return { fileId: j.result.document.file_id, messageId: j.result.message_id };
}

async function tgDownloadStream(be, fileId, env) {
  const { botToken } = await decJson(be.auth_enc, env);
  const info = await tgCall(botToken, 'getFile', { file_id: fileId }, env);
  if (!info.file_path) throw new Error('getFile: no file_path');
  const r = await fetch(`${tgBase(env)}/file/bot${botToken}/${info.file_path}`);
  if (!r.ok || !r.body) throw new Error('tg file download: HTTP ' + r.status);
  return r;
}

/* ---------------- WebDAV (备库) ---------------- */

async function davFetch(be, key, opts, env) {
  const { username, password } = await decJson(be.auth_enc, env);
  const url = be.url.replace(/\/+$/, '') + '/' + key.replace(/^\/+/, '');
  const headers = new Headers(opts.headers || {});
  headers.set('Authorization', 'Basic ' + b64encodeBytes(new TextEncoder().encode(username + ':' + password)));
  return fetch(url, { ...opts, headers, redirect: 'follow' });
}

const chunkKey = (sha, idx) => `${sha}/chunk_${String(idx).padStart(5, '0')}.bin`; // 旧 key, 仅回退读取历史数据
// WebDAV 新 key: 原文件名(单分片) / 原文件名.pNNNNN.扩展名(多分片), 与 Telegram 端命名一致
const webdavKey = (sha, idx, name, total) => `${sha}/${encodeURIComponent(tgFilename(name, idx, total))}`;
// WebDAV 分片读取: 新 key 优先, 404 回退旧 key(历史 .bin 数据)
async function davGetChunk(be, sha, idx, name, total, env) {
  const r1 = await davFetch(be, webdavKey(sha, idx, name, total), { method: 'GET' }, env);
  if (r1.status !== 404) return r1;
  await r1.arrayBuffer().catch(() => {});
  return davFetch(be, chunkKey(sha, idx), { method: 'GET' }, env);
}
// 检查 WebDAV 上分片是否真实存在(只看状态码, 不下载内容; 新 key / 旧 key 都试)
async function davChunkExists(be, sha, idx, name, total, env) {
  for (const k of [webdavKey(sha, idx, name, total), chunkKey(sha, idx)]) {
    try {
      const r = await davFetch(be, k, { method: 'GET' }, env);
      try { if (r.body) await r.body.cancel(); } catch {}
      if (r.ok) return true;
      if (r.status !== 404) return true; // 非 404 错误码无法判断, 按存在处理避免误删
    } catch { /* 网络错误, 试下一个 key */ }
  }
  return false;
}

/* ---------------- 路由 ---------------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    try {
      // 非 API 路径: 返回前端页面
      if (!path.startsWith('/api/')) {
        return new Response(FRONTEND_HTML, {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' },
        });
      }

      if (path === '/api/login' && method === 'POST') {
        if (!(await loginRateLimit(request, env))) return json({ error: 'too many attempts' }, 429);
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const hash = await sha256hex(String(body.password || ''));
        if (!env.PASSWORD_HASH || hash !== env.PASSWORD_HASH.trim().toLowerCase()) {
          return json({ error: 'invalid password' }, 401);
        }
        const token = await createSession(env);
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookieHeader(token, SESSION_TTL) });
      }

      // 一键设置 Telegram webhook（需登录）：主 Telegram 机器人的频道新文件自动导入到网站
      if (path === '/api/telegram/setup-webhook' && method === 'POST') {
        const sess = await getSession(request, env);
        if (!sess) return json({ error: 'unauthorized' }, 401);
        const primary = await pickPrimary(env);
        if (!primary || primary.type !== 'telegram') return json({ error: 'no telegram primary backend' }, 400);
        const { botToken } = await decJson(primary.auth_enc, env);
        const secret = await tgWebhookSecret(env);
        const hookUrl = new URL('/api/tg-hook', request.url).toString();
        const r = await fetch(`${tgBase(env)}/bot${botToken}/setWebhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: hookUrl, secret_token: secret, allowed_updates: ['channel_post'] }),
        });
        const j = await r.json().catch(() => ({}));
        if (!j.ok) return json({ error: 'setWebhook: ' + (j.description || ('HTTP ' + r.status)) }, 500);
        return json({ ok: true, url: hookUrl });
      }

      // Telegram webhook：频道新文件自动导入（校验 secret）
      if (path === '/api/tg-hook' && method === 'POST') {
        const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
        const expect = await tgWebhookSecret(env).catch(() => '');
        if (!expect || secret !== expect) return json({ error: 'forbidden' }, 403);
        const update = await request.json().catch(() => ({}));
        ctx.waitUntil(handleTgUpdate(update, env).catch(() => {}));
        return json({ ok: true });
      }

      if (path === '/api/logout' && method === 'POST') {
        const token = getCookie(request, SESSION_COOKIE);
        if (token) await env.SESSIONS.delete('sess:' + token);
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookieHeader('', 0) });
      }

      if (path === '/api/health' && method === 'GET') return json({ ok: true, time: Date.now() });

      // 签名直链 (公开, 凭签名访问)
      const rawMatch = path.match(/^\/api\/raw\/([0-9a-fA-F-]{36})$/);
      if (rawMatch && method === 'GET') {
        const sig = url.searchParams.get('sig') || '';
        const expect = await fileSig(rawMatch[1], env).catch(() => '');
        if (!expect || !timingSafeEqual(sig.toLowerCase(), expect)) {
          return json({ error: 'bad signature' }, 403);
        }
        const f = await env.DB.prepare('SELECT * FROM files WHERE id=?').bind(rawMatch[1]).first();
        if (!f) return json({ error: 'not found' }, 404);
        const obj = await env.DB.prepare('SELECT * FROM objects WHERE sha256=?').bind(f.sha256).first();
        if (!obj) return json({ error: 'not found' }, 404);
        // 频道导入的大文件：经 MTProto 流媒体 302（支持 Range/拖动，不走 Bot API 20MB 限制）
        if (f.sha256.startsWith('tgimport:')) {
          const chunk = await env.DB.prepare(
            `SELECT c.tg_message_id, b.auth_enc FROM chunks c JOIN backends b ON c.backend_id=b.id
             WHERE c.sha256=? AND c.idx=0 LIMIT 1`
          ).bind(f.sha256).first();
          const msgId = chunk && chunk.tg_message_id;
          if (msgId) {
            try {
              const { chatId } = await decJson(chunk.auth_enc, env);
              const dl = url.searchParams.get('dl') === '1';
              return Response.redirect(await tgStreamUrl(chatId, msgId, env, 7 * 86400, dl), 302);
            } catch (e) { /* 降级走原逻辑 */ }
          }
        }
        return serveFile(f, obj, request, env);
      }

      const unauth = await requireAuth(request, env);
      if (unauth) return unauth;

      /* --- 文件列表 (每个文件在每个后端上的副本进度) --- */
      if (path === '/api/files' && method === 'GET') {
        const dir = url.searchParams.get('path') || '/';
        const files = await env.DB.prepare(
          `SELECT f.*, o.total_chunks FROM files f LEFT JOIN objects o ON f.sha256=o.sha256
           WHERE f.path=? ORDER BY f.created_at DESC`
        ).bind(dir).all();
        const bes = await env.DB.prepare(
          'SELECT id, name, type, priority FROM backends WHERE enabled=1 ORDER BY priority DESC'
        ).all();
        const backends = bes.results || [];
        const counts = await env.DB.prepare(
          `SELECT c.sha256, c.backend_id, COUNT(DISTINCT c.idx) AS done FROM chunks c
           WHERE c.sha256 IN (SELECT sha256 FROM files WHERE path=?)
           GROUP BY c.sha256, c.backend_id`
        ).bind(dir).all();
        const cmap = {};
        for (const r of counts.results || []) cmap[r.sha256 + '|' + r.backend_id] = r.done;
        // 子文件夹: 当前目录下的直接子目录
        const allPaths = await env.DB.prepare('SELECT DISTINCT path FROM files').all();
        const prefix = dir === '/' ? '/' : dir + '/';
        const fset = new Set();
        for (const r of allPaths.results || []) {
          const p = r.path;
          if (!p.startsWith(prefix) || p === dir) continue;
          const seg = p.slice(prefix.length).split('/')[0];
          if (seg) fset.add(seg);
        }
        const list = [];
        for (const f of files.results || []) {
          const total = f.total_chunks || 0;
          const replicas = backends.map((b) => ({
            backend_id: b.id, name: b.name, type: b.type, priority: b.priority,
            done: cmap[f.sha256 + '|' + b.id] || 0, total,
          }));
          const { total_chunks, ...rest } = f;
          list.push({ ...rest, replicas });
        }
        return json({ files: list, folders: [...fset].sort(), path: dir });
      }

      /* --- 视频列表 (短视频 feed 用: 全库视频, 带签名直链) --- */
      if (path === '/api/videos' && method === 'GET') {
        const rows = await env.DB.prepare(
          `SELECT id, name, path, size, mime, created_at FROM files
           WHERE mime LIKE 'video/%'
              OR lower(name) LIKE '%.mp4' OR lower(name) LIKE '%.mkv'
              OR lower(name) LIKE '%.webm' OR lower(name) LIKE '%.mov'
              OR lower(name) LIKE '%.m4v' OR lower(name) LIKE '%.3gp'
              OR lower(name) LIKE '%.avi' OR lower(name) LIKE '%.ts'
           ORDER BY created_at DESC`
        ).all();
        const list = [];
        for (const f of rows.results || []) {
          const sig = await fileSig(f.id, env);
          list.push({
            id: f.id, name: f.name, path: f.path, size: f.size,
            mime: f.mime, created_at: f.created_at,
            url: `${url.origin}/api/raw/${f.id}?sig=${sig}`,
          });
        }
        return json(list);
      }

      /* --- 上传初始化 --- */
      if (path === '/api/upload/init' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const { sha256, name, path: dir = '/', size, mime } = body;
        if (!/^[0-9a-fA-F]{64}$/.test(String(sha256 || ''))) return json({ error: 'sha256 required' }, 400);
        if (!name || typeof size !== 'number' || size <= 0) return json({ error: 'name and size required' }, 400);
        const sha = sha256.toLowerCase();
        const primary = await pickPrimary(env);
        if (!primary) return json({ error: 'no healthy backend' }, 503);

        const existing = await env.DB.prepare('SELECT * FROM objects WHERE sha256=?').bind(sha).first();
        if (existing) {
          const id = crypto.randomUUID();
          const now = Date.now();
          await env.DB.prepare(
            'INSERT INTO files (id, name, path, sha256, size, mime, created_at) VALUES (?,?,?,?,?,?,?)'
          ).bind(id, String(name).slice(0, 255), String(dir).slice(0, 255), sha, existing.size, mime || existing.mime || null, now).run();
          return json({ deduped: true, file: { id, name, path: dir, sha256: sha, size: existing.size, created_at: now } });
        }

        const totalChunks = Math.ceil(size / CHUNK_SIZE);
        const token = crypto.randomUUID();
        const now = Date.now();
        await env.DB.prepare(
          'INSERT INTO pending_uploads (token, sha256, name, path, size, mime, chunk_size, total_chunks, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
        ).bind(token, sha, String(name).slice(0, 255), String(dir).slice(0, 255), size, mime || null, CHUNK_SIZE, totalChunks, now, now + 3600_000).run();
        return json({ deduped: false, token, chunkSize: CHUNK_SIZE, totalChunks });
      }

      /* --- 上传分片 (直写最高优先级主库, 其余后台复制) --- */
      const chunkMatch = path.match(/^\/api\/upload\/([0-9a-fA-F-]{36})\/chunk\/(\d+)$/);
      if (chunkMatch && method === 'PUT') {
        const [, token, idxStr] = chunkMatch;
        const idx = parseInt(idxStr, 10);
        const pend = await env.DB.prepare('SELECT * FROM pending_uploads WHERE token=?').bind(token).first();
        if (!pend || Date.now() > pend.expires_at) return json({ error: 'invalid or expired token' }, 404);
        if (idx < 0 || idx >= pend.total_chunks) return json({ error: 'chunk index out of range' }, 400);
        const clen = parseInt(request.headers.get('content-length') || '0', 10);
        if (clen > pend.chunk_size) return json({ error: 'chunk too large' }, 413);
        if (!request.body) return json({ error: 'empty body' }, 400);

        // 幂等: 已传过的块直接返回
        const done = await env.DB.prepare('SELECT COUNT(*) AS c FROM chunks WHERE sha256=? AND idx=?').bind(pend.sha256, idx).first();
        if (done.c > 0) return json({ ok: true, idx, deduped: true });

        const primary = await pickPrimary(env);
        if (!primary) return json({ error: 'no healthy backend' }, 503);

        const buf = new Uint8Array(await request.arrayBuffer());
        if (buf.byteLength > pend.chunk_size) return json({ error: 'chunk too large' }, 413);
        if (buf.byteLength === 0) return json({ error: 'empty chunk' }, 400);

        const filename = tgFilename(pend.name, idx, pend.total_chunks);
        const now = Date.now();
        try {
          let fileId = null, messageId = null;
          if (primary.type === 'telegram') {
            const r = await tgSendChunk(primary, buf, filename, env);
            fileId = r.fileId; messageId = r.messageId;
          } else {
            const r = await davFetch(primary, webdavKey(pend.sha256, idx, pend.name, pend.total_chunks), {
              method: 'PUT', body: buf,
              headers: { 'Content-Type': 'application/octet-stream' },
            }, env);
            await r.arrayBuffer().catch(() => {});
            if (!(r.status === 200 || r.status === 201 || r.status === 204)) {
              throw new Error('webdav PUT HTTP ' + r.status);
            }
          }
          await env.DB.prepare(
            'INSERT INTO chunks (sha256, idx, size, backend_id, tg_file_id, tg_message_id, created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(sha256, idx, backend_id) DO UPDATE SET tg_file_id=excluded.tg_file_id, tg_message_id=excluded.tg_message_id'
          ).bind(pend.sha256, idx, buf.byteLength, primary.id, fileId, messageId, now).run();
        } catch (e) {
          // 主库失败: 标记不健康, 客户端重试会自动选下一个
          await env.DB.prepare('UPDATE backends SET healthy=0, last_check=? WHERE id=?').bind(now, primary.id).run();
          return json({ error: `primary backend failed (${primary.name}): ${e.message}` }, 502);
        }
        return json({ ok: true, idx, primary: primary.name });
      }

      /* --- 上传完成 (校验块数, 落盘, 入复制队列) --- */
      if (path === '/api/upload/complete' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const pend = await env.DB.prepare('SELECT * FROM pending_uploads WHERE token=?').bind(body.token).first();
        if (!pend || Date.now() > pend.expires_at) return json({ error: 'invalid or expired token' }, 404);
        const cnt = await env.DB.prepare('SELECT COUNT(DISTINCT idx) AS c FROM chunks WHERE sha256=?').bind(pend.sha256).first();
        if (cnt.c !== pend.total_chunks) {
          return json({ error: `incomplete upload: ${cnt.c}/${pend.total_chunks} chunks`, done: cnt.c, total: pend.total_chunks }, 400);
        }
        const now = Date.now();
        const id = crypto.randomUUID();
        await env.DB.batch([
          env.DB.prepare('INSERT INTO objects (sha256, size, mime, chunk_size, total_chunks, created_at) VALUES (?,?,?,?,?,?)')
            .bind(pend.sha256, pend.size, pend.mime, pend.chunk_size, pend.total_chunks, now),
          env.DB.prepare('INSERT INTO files (id, name, path, sha256, size, mime, created_at) VALUES (?,?,?,?,?,?,?)')
            .bind(id, pend.name, pend.path, pend.sha256, pend.size, pend.mime, now),
          env.DB.prepare('DELETE FROM pending_uploads WHERE token=?').bind(body.token),
        ]);
        // 每块一条复制消息 (备库 fan-out 由 consumer 做)
        for (let i = 0; i < pend.total_chunks; i++) {
          try { await env.REPLICATE.send({ sha256: pend.sha256, idx: i }); } catch { break; }
        }
        return json({ ok: true, file: { id, name: pend.name, path: pend.path, sha256: pend.sha256, size: pend.size, created_at: now } });
      }

      /* --- 手动备份: 把指定文件或全部文件的分片入队, 后台补齐到所有后端 --- */
      if (path === '/api/backup' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        let rows;
        let fileSha = null;
        if (body.all) {
          rows = await env.DB.prepare('SELECT DISTINCT sha256, idx FROM chunks').all();
        } else if (body.file_id) {
          const f = await env.DB.prepare('SELECT sha256 FROM files WHERE id=?').bind(body.file_id).first();
          if (!f) return json({ error: 'not found' }, 404);
          fileSha = f.sha256;
          rows = await env.DB.prepare('SELECT DISTINCT sha256, idx FROM chunks WHERE sha256=?').bind(f.sha256).all();
        } else {
          return json({ error: 'file_id or all required' }, 400);
        }
        const list = rows.results || [];
        // 校验: D1 有记录但对方仓库实际没有的分片, 删记录让 consumer 重传
        // (否则备份会直接跳过, 永远补不上)
        let repaired = 0;
        const metaCache = new Map();
        const getMeta = async (sha) => {
          if (!metaCache.has(sha)) {
            const m = await env.DB.prepare(
              'SELECT f.name, o.total_chunks FROM files f LEFT JOIN objects o ON f.sha256=o.sha256 WHERE f.sha256=? LIMIT 1'
            ).bind(sha).first();
            metaCache.set(sha, { name: m ? m.name : sha.slice(0, 12), total: m && m.total_chunks ? m.total_chunks : 1 });
          }
          return metaCache.get(sha);
        };
        for (const c of list) {
          const have = await env.DB.prepare(
            'SELECT c.backend_id, b.type FROM chunks c JOIN backends b ON c.backend_id=b.id WHERE c.sha256=? AND c.idx=? AND b.enabled=1'
          ).bind(c.sha256, c.idx).all();
          const meta = await getMeta(c.sha256);
          for (const h of have.results || []) {
            if (h.type !== 'webdav') continue; // Telegram 暂做信任
            const be = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(h.backend_id).first();
            if (!be) continue;
            const ok = await davChunkExists(be, c.sha256, c.idx, meta.name, meta.total, env);
            if (!ok) {
              await env.DB.prepare('DELETE FROM chunks WHERE sha256=? AND idx=? AND backend_id=?')
                .bind(c.sha256, c.idx, h.backend_id).run();
              repaired++;
            }
          }
        }
        let n = 0;
        for (const c of list) {
          try { await env.REPLICATE.send({ sha256: c.sha256, idx: c.idx }); n++; }
          catch { break; }
        }
        return json({ ok: true, queued: n, repaired });
      }

      /* --- 文件重命名 --- */
      const renameMatch = path.match(/^\/api\/files\/([0-9a-fA-F-]{36})$/);
      if (renameMatch && method === 'PUT') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const name = String(body.name || '').trim().slice(0, 255);
        if (!name || /[\r\n\/]/.test(name)) return json({ error: 'bad name' }, 400);
        const f = await env.DB.prepare('SELECT id FROM files WHERE id=?').bind(renameMatch[1]).first();
        if (!f) return json({ error: 'not found' }, 404);
        await env.DB.prepare('UPDATE files SET name=? WHERE id=?').bind(name, renameMatch[1]).run();
        return json({ ok: true });
      }

      /* --- 生成永久直链 (签名) --- */
      const linkMatch = path.match(/^\/api\/files\/([0-9a-fA-F-]{36})\/link$/);
      if (linkMatch && method === 'POST') {
        const f = await env.DB.prepare('SELECT id FROM files WHERE id=?').bind(linkMatch[1]).first();
        if (!f) return json({ error: 'not found' }, 404);
        const sig = await fileSig(linkMatch[1], env);
        return json({ url: `${url.origin}/api/raw/${linkMatch[1]}?sig=${sig}` });
      }

      /* --- 文件夹重命名 (批量改路径) --- */
      if (path === '/api/folders/rename' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const from = normPath(body.from), to = normPath(body.to);
        if (!from || from === '/' || !to || to === '/' || from === to) return json({ error: 'bad path' }, 400);
        if (to === from || to.startsWith(from + '/')) return json({ error: 'cannot move into itself' }, 400);
        const escLike = (s) => s.replace(/[\\%_]/g, '\\$&');
        await env.DB.prepare(
          `UPDATE files SET path = CASE WHEN path = ? THEN ? ELSE ? || substr(path, ?) END
           WHERE path = ? OR path LIKE ? ESCAPE '\\'`
        ).bind(from, to, to, from.length + 1, from, escLike(from) + '/%').run();
        return json({ ok: true });
      }
      const dlMatch = path.match(/^\/api\/chunks\/([^\/]+)\/(\d+)$/);
      if (dlMatch && method === 'GET') {
        const sha = dlMatch[1].toLowerCase();
        const idx = parseInt(dlMatch[2], 10);
        // 频道导入文件：单分片，直接 302 到 MTProto 流服务（fetch 会跟随跳转拿字节）
        if (sha.startsWith('tgimport:')) {
          const chunk = await env.DB.prepare(
            `SELECT c.tg_message_id, b.auth_enc FROM chunks c JOIN backends b ON c.backend_id=b.id
             WHERE c.sha256=? AND c.idx=? LIMIT 1`
          ).bind(dlMatch[1], idx).first();
          const msgId = chunk && chunk.tg_message_id;
          if (msgId) {
            try {
              const { chatId } = await decJson(chunk.auth_enc, env);
              return Response.redirect(await tgStreamUrl(chatId, msgId, env), 302);
            } catch {}
          }
          return json({ error: 'chunk not found' }, 404);
        }
        if (!/^[0-9a-f]{64}$/.test(sha)) return json({ error: 'bad sha' }, 400);
        const rows = await env.DB.prepare(
          `SELECT c.*, b.type, b.healthy, b.enabled, b.priority FROM chunks c JOIN backends b ON c.backend_id=b.id
           WHERE c.sha256=? AND c.idx=? AND b.enabled=1 ORDER BY b.healthy DESC, b.priority DESC`
        ).bind(sha, idx).all();
        const cands = rows.results || [];
        if (!cands.length) return json({ error: 'chunk not found' }, 404);
        let lastErr = '';
        const meta = await env.DB.prepare(
          'SELECT f.name, o.total_chunks FROM files f LEFT JOIN objects o ON f.sha256=o.sha256 WHERE f.sha256=? LIMIT 1'
        ).bind(sha).first();
        const dname = meta ? meta.name : sha.slice(0, 12);
        const dtotal = meta && meta.total_chunks ? meta.total_chunks : 1;
        for (const c of cands) {
          try {
            const be = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(c.backend_id).first();
            if (be.type === 'telegram') {
              const r = await tgDownloadStream(be, c.tg_file_id, env);
              const h = new Headers();
              h.set('Content-Type', 'application/octet-stream');
              const cl = r.headers.get('Content-Length');
              if (cl) h.set('Content-Length', cl);
              h.set('Cache-Control', 'private, max-age=3600');
              return new Response(r.body, { status: 200, headers: h });
            } else {
              const r = await davGetChunk(be, sha, idx, dname, dtotal, env);
              if (!r.ok || !r.body) { lastErr = 'webdav HTTP ' + r.status; await r.arrayBuffer().catch(() => {}); continue; }
              const h = new Headers();
              h.set('Content-Type', 'application/octet-stream');
              const cl = r.headers.get('Content-Length');
              if (cl) h.set('Content-Length', cl);
              h.set('Cache-Control', 'private, max-age=3600');
              return new Response(r.body, { status: 200, headers: h });
            }
          } catch (e) { lastErr = e.message; }
        }
        return json({ error: 'all sources failed', detail: lastErr.slice(0, 200) }, 502);
      }

      /* --- 删除文件 (级联删各库分片) --- */
      const delMatch = path.match(/^\/api\/files\/([0-9a-fA-F-]{36})$/);
      if (delMatch && method === 'DELETE') {
        const file = await env.DB.prepare('SELECT * FROM files WHERE id=?').bind(delMatch[1]).first();
        if (!file) return json({ error: 'not found' }, 404);
        await env.DB.prepare('DELETE FROM files WHERE id=?').bind(file.id).run();
        const ref = await env.DB.prepare('SELECT COUNT(*) AS c FROM files WHERE sha256=?').bind(file.sha256).first();
        const errs = [];
        if (ref.c === 0) {
          const rows = await env.DB.prepare(
            'SELECT c.*, b.type, b.url FROM chunks c JOIN backends b ON c.backend_id=b.id WHERE c.sha256=?'
          ).bind(file.sha256).all();
          const ob = await env.DB.prepare('SELECT total_chunks FROM objects WHERE sha256=?').bind(file.sha256).first();
          const dtotal = ob && ob.total_chunks ? ob.total_chunks : 1;
          for (const c of rows.results || []) {
            try {
              const be = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(c.backend_id).first();
              if (be.type === 'telegram' && c.tg_message_id) {
                const { botToken, chatId } = await decJson(be.auth_enc, env);
                await tgCall(botToken, 'deleteMessage', { chat_id: chatId, message_id: c.tg_message_id }, env);
              } else if (be.type === 'webdav') {
                // 新 key + 旧 key 都删（不知道当初按哪种 scheme 写的）
                for (const k of [webdavKey(file.sha256, c.idx, file.name, dtotal), chunkKey(file.sha256, c.idx)]) {
                  try {
                    const r = await davFetch(be, k, { method: 'DELETE' }, env);
                    await r.arrayBuffer().catch(() => {});
                  } catch {}
                }
              }
            } catch (e) { errs.push(c.backend_id.slice(0, 8) + ': ' + e.message); }
          }
          await env.DB.batch([
            env.DB.prepare('DELETE FROM chunks WHERE sha256=?').bind(file.sha256),
            env.DB.prepare('DELETE FROM objects WHERE sha256=?').bind(file.sha256),
          ]);
        }
        return json({ ok: true, warning: errs.length ? errs.join('; ') : undefined });
      }

      /* --- backends 管理 --- */
      if (path === '/api/backends' && method === 'GET') {
        const r = await env.DB.prepare(
          'SELECT id, name, type, url, priority, enabled, healthy, last_check, created_at FROM backends ORDER BY priority DESC'
        ).all();
        return json({ backends: r.results || [] });
      }

      if (path === '/api/backends' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const { name, type, priority = 0 } = body;
        if (!name || (type !== 'telegram' && type !== 'webdav')) {
          return json({ error: "name and type ('telegram'|'webdav') required" }, 400);
        }
        let authEnc, url = '';
        if (type === 'telegram') {
          if (!body.botToken || !body.chatId) return json({ error: 'botToken and chatId required' }, 400);
          authEnc = await encJson({ botToken: String(body.botToken), chatId: String(body.chatId) }, env);
        } else {
          if (!body.url || !body.username || !body.password) return json({ error: 'url, username, password required' }, 400);
          if (!/^https?:\/\//.test(body.url)) return json({ error: 'bad url' }, 400);
          url = body.url.replace(/\/+$/, '');
          authEnc = await encJson({ username: String(body.username), password: String(body.password) }, env);
        }
        const id = crypto.randomUUID();
        await env.DB.prepare(
          'INSERT INTO backends (id, name, type, url, auth_enc, priority, enabled, healthy, created_at) VALUES (?,?,?,?,?,?,1,1,?)'
        ).bind(id, String(name).slice(0, 100), type, url, authEnc, parseInt(priority, 10) || 0, Date.now()).run();
        // 新后端加入: 把已有分片全部入队, 后台自动补齐副本
        try {
          const existing = await env.DB.prepare('SELECT DISTINCT sha256, idx FROM chunks').all();
          for (const c of existing.results || []) {
            await env.REPLICATE.send({ sha256: c.sha256, idx: c.idx });
          }
        } catch { /* 队列不可用不影响添加 */ }
        return json({ ok: true, id });
      }

      const beMatch = path.match(/^\/api\/backends\/([0-9a-fA-F-]{36})(\/(check))?$/);
      if (beMatch) {
        const beId = beMatch[1];
        const action = beMatch[3];
        const be = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(beId).first();
        if (!be) return json({ error: 'backend not found' }, 404);
        if (method === 'DELETE' && !action) {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM backends WHERE id=?').bind(beId),
            env.DB.prepare('DELETE FROM chunks WHERE backend_id=?').bind(beId),
          ]);
          return json({ ok: true });
        }
        if (method === 'PUT' && !action) {
          let body;
          try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
          const updates = [];
          const vals = [];
          if (body.name !== undefined) { updates.push('name=?'); vals.push(String(body.name).slice(0, 100)); }
          if (body.priority !== undefined) { updates.push('priority=?'); vals.push(parseInt(body.priority, 10) || 0); }
          if (body.enabled !== undefined) { updates.push('enabled=?'); vals.push(body.enabled ? 1 : 0); }
          if (body.botToken && body.chatId) { updates.push('auth_enc=?'); vals.push(await encJson({ botToken: String(body.botToken), chatId: String(body.chatId) }, env)); }
          if (body.username && body.password) { updates.push('auth_enc=?'); vals.push(await encJson({ username: String(body.username), password: String(body.password) }, env)); }
          if (!updates.length) return json({ error: 'nothing to update' }, 400);
          vals.push(beId);
          await env.DB.prepare(`UPDATE backends SET ${updates.join(', ')} WHERE id=?`).bind(...vals).run();
          return json({ ok: true });
        }
        if (method === 'POST' && action === 'check') {
          const ok = await checkBackendHealth(be, env);
          await env.DB.prepare('UPDATE backends SET healthy=?, last_check=? WHERE id=?')
            .bind(ok ? 1 : 0, Date.now(), beId).run();
          return json({ ok, healthy: ok ? 1 : 0 });
        }
        return json({ error: 'method not allowed' }, 405);
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: 'internal error', detail: String((e && e.message) || e).slice(0, 300) }, 500);
    }
  },

  /* ---------------- Queue consumer: 分片复制到其他后端 (后台扇出) ---------------- */
  async queue(batch, env) {
    for (const msg of batch.messages) {
      const { sha256, idx } = msg.body || {};
      if (!sha256 || idx === undefined) { msg.ack(); continue; }
      try {
        const have = await env.DB.prepare(
          'SELECT backend_id FROM chunks WHERE sha256=? AND idx=?'
        ).bind(sha256, idx).all();
        const haveIds = new Set((have.results || []).map((r) => r.backend_id));
        const targets = await env.DB.prepare(
          'SELECT * FROM backends WHERE enabled=1'
        ).all();
        const missing = (targets.results || []).filter((b) => !haveIds.has(b.id));
        if (!missing.length) { msg.ack(); continue; }

        // 找一个健康源下载
        const src = await env.DB.prepare(
          `SELECT c.*, b.auth_enc AS src_auth_enc FROM chunks c JOIN backends b ON c.backend_id=b.id
           WHERE c.sha256=? AND c.idx=? AND b.enabled=1 AND b.healthy=1 LIMIT 1`
        ).bind(sha256, idx).first();
        if (!src) throw new Error('no healthy source for chunk');
        const srcBe = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(src.backend_id).first();
        // 原文件名(供 WebDAV 新 key 与 Telegram 文件名使用)
        const fr = await env.DB.prepare('SELECT name FROM files WHERE sha256=? LIMIT 1').bind(sha256).first();
        const oro = await env.DB.prepare('SELECT total_chunks FROM objects WHERE sha256=?').bind(sha256).first();
        const dname = fr ? fr.name : sha256.slice(0, 12);
        const dtotal = oro && oro.total_chunks ? oro.total_chunks : 1;
        // 大文件/TG直存: 经 MTProto 流服务拉取, Worker 内流式转发不进内存
        // (Bot API 下载上限 20MB, 且 128MB 内存放不下大文件)
        const useStream = srcBe.type === 'telegram' && (sha256.startsWith('tgimport:') || (src.size || 0) > 20 * 1024 * 1024);
        const streamTargets = missing.filter((b) => b.type !== 'telegram');
        if (useStream && !streamTargets.length) { msg.ack(); continue; } // 大文件没有可流式写入的目标, 跳过
        let buf = null;
        let streamBody = null;
        if (useStream) {
          if (!src.tg_message_id) throw new Error('no tg message id for stream source');
          const { chatId } = await decJson(src.src_auth_enc, env);
          const sr = await fetch(await tgStreamUrl(chatId, src.tg_message_id, env));
          if (!sr.ok || !sr.body) throw new Error('tgstream HTTP ' + sr.status);
          streamBody = sr.body;
        } else if (srcBe.type === 'telegram') {
          const dl = await tgDownloadStream(srcBe, src.tg_file_id, env);
          buf = new Uint8Array(await dl.arrayBuffer());
        } else {
          const r = await davGetChunk(srcBe, sha256, idx, dname, dtotal, env);
          if (!r.ok || !r.body) throw new Error('webdav source HTTP ' + r.status);
          buf = new Uint8Array(await r.arrayBuffer());
        }

        const filename = tgFilename(dname, idx, dtotal);
        const now = Date.now();
        let failed = false;
        for (const t of missing) {
          try {
            let fileId = null, messageId = null;
            if (t.type === 'telegram') {
              if (streamBody) continue; // 大文件不走 Bot API 上传(50MB 上限), 跳过该目标
              const r = await tgSendChunk(t, buf, filename, env);
              fileId = r.fileId; messageId = r.messageId;
            } else {
              let body = buf;
              const hdrs = { 'Content-Type': 'application/octet-stream' };
              let duplex;
              if (streamBody) {
                // 流式转发: 每个目标分一条分支, 带 Content-Length 避免 chunked 被拒
                const [b1, b2] = streamBody.tee();
                streamBody = b2;
                body = b1;
                hdrs['Content-Length'] = String(src.size || 0);
                duplex = 'half';
              }
              const r = await davFetch(t, webdavKey(sha256, idx, dname, dtotal), {
                method: 'PUT', body, headers: hdrs, ...(duplex ? { duplex } : {}),
              }, env);
              await r.arrayBuffer().catch(() => {});
              if (!(r.status === 200 || r.status === 201 || r.status === 204)) {
                throw new Error('PUT HTTP ' + r.status);
              }
            }
            await env.DB.prepare(
              'INSERT INTO chunks (sha256, idx, size, backend_id, tg_file_id, tg_message_id, created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(sha256, idx, backend_id) DO NOTHING'
            ).bind(sha256, idx, src.size || (buf ? buf.byteLength : 0), t.id, fileId, messageId, now).run();
          } catch (e) { failed = true; }
        }
        if (failed) msg.retry(); else msg.ack();
      } catch (e) {
        msg.retry();
      }
    }
  },

  /* ---------------- Cron: 健康检查 ---------------- */
  async scheduled(event, env, ctx) {
    const bes = await env.DB.prepare('SELECT * FROM backends WHERE enabled=1').all();
    const now = Date.now();
    for (const be of bes.results || []) {
      const ok = await checkBackendHealth(be, env);
      await env.DB.prepare('UPDATE backends SET healthy=?, last_check=? WHERE id=?')
        .bind(ok ? 1 : 0, now, be.id).run();
    }
  },
};

async function checkBackendHealth(be, env) {
  try {
    if (be.type === 'telegram') {
      const { botToken } = await decJson(be.auth_enc, env);
      const r = await fetch(`${tgBase(env)}/bot${botToken}/getMe`);
      const j = await r.json().catch(() => ({}));
      return j.ok === true;
    }
    const { username, password } = await decJson(be.auth_enc, env);
    const r = await fetch(be.url.replace(/\/+$/, '') + '/', {
      method: 'PROPFIND',
      headers: {
        'Authorization': 'Basic ' + b64encodeBytes(new TextEncoder().encode(username + ':' + password)),
        'Depth': '0',
      },
    });
    await r.arrayBuffer().catch(() => {});
    return r.status === 207 || r.status === 200 || r.status === 301;
  } catch {
    return false;
  }
}
