-- polydrive D1 schema (v5: Telegram 多机器人主库 + WebDAV 备库, 按块存储)
CREATE TABLE IF NOT EXISTS backends (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL, -- 'telegram' | 'webdav'
  url TEXT NOT NULL DEFAULT '', -- webdav: 库地址; telegram: 留空
  auth_enc TEXT NOT NULL, -- AES-GCM(JSON): telegram {botToken, chatId}; webdav {username, password}
  priority INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  healthy INTEGER NOT NULL DEFAULT 1,
  last_check INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS objects (
  sha256 TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mime TEXT,
  chunk_size INTEGER NOT NULL,
  total_chunks INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- 每个分片在每个库一行 (多机器人同步 = 同一 idx 多行)
CREATE TABLE IF NOT EXISTS chunks (
  sha256 TEXT NOT NULL,
  idx INTEGER NOT NULL,
  size INTEGER NOT NULL,
  backend_id TEXT NOT NULL,
  tg_file_id TEXT, -- telegram: file_id; webdav: NULL
  tg_message_id INTEGER, -- telegram: 用于删除
  created_at INTEGER NOT NULL,
  PRIMARY KEY (sha256, idx, backend_id)
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '/',
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_path ON files(path);

CREATE TABLE IF NOT EXISTS pending_uploads (
  token TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '/',
  size INTEGER NOT NULL,
  mime TEXT,
  chunk_size INTEGER NOT NULL,
  total_chunks INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
