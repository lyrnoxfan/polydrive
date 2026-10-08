#!/usr/bin/env python3
"""
polydrive 真实上传验证脚本（v5 架构：Telegram 机器人主库，32MB 分片）。

用法（用户加好 Telegram 机器人后）:
    python3 verify-upload.py                 # 密码从同目录 .temp-pass 读取
    POLYDRIVE_PASSWORD=xxx python3 verify-upload.py   # 或显式指定
    python3 verify-upload.py --keep          # 保留测试文件不删除
    python3 verify-upload.py --size-mb 70    # 自定义测试文件大小（默认 40MB）

流程：登录 → 查机器人已配好 → 生成随机测试文件 → init → 逐块 PUT
     → complete → 逐块 GET 下载重组 → sha256 比对 → 列表确认 → 级联删除
任何一步失败都打印错误并 exit 1（且尽量清理 pending）。
"""
import argparse, hashlib, json, os, secrets, sys
from pathlib import Path

try:
    import requests
except ImportError:
    sys.exit("需要 requests：pip install requests")

HERE = Path(__file__).resolve().parent
BASE = "https://polydrive.lyrnox.workers.dev"
PASSWD_FILE = HERE / ".temp-pass"


def fail(msg):
    print(f"[FAIL] {msg}")
    sys.exit(1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true", help="保留测试文件不删除")
    ap.add_argument("--size-mb", type=int, default=40)
    args = ap.parse_args()

    password = os.environ.get("POLYDRIVE_PASSWORD")
    if not password and PASSWD_FILE.exists():
        password = PASSWD_FILE.read_text().strip()
    if not password:
        fail("找不到密码：设置 POLYDRIVE_PASSWORD 或同目录 .temp-pass")

    s = requests.Session()
    r = s.post(f"{BASE}/api/login", json={"password": password}, timeout=30)
    if r.status_code != 200:
        fail(f"登录失败 HTTP {r.status_code}: {r.text[:200]}")
    print("[OK] 登录成功")

    r = s.get(f"{BASE}/api/backends", timeout=30)
    tg = [b for b in r.json().get("backends", [])
          if b["type"] == "telegram" and b["enabled"] == 1 and b["healthy"] == 1]
    if not tg:
        fail("没有已配置且健康的 Telegram 机器人：先 POST /api/backends 加机器人再跑")
    print(f"[OK] 健康 Telegram 机器人 {len(tg)} 个: {', '.join(b['name'] for b in tg)}")

    # 生成随机测试文件
    size = args.size_mb * 1024 * 1024
    tmp = HERE / f"_verify_{secrets.token_hex(4)}.bin"
    print(f"[*] 生成 {args.size_mb}MB 随机测试文件…")
    with open(tmp, "wb") as f:
        for _ in range(args.size_mb):
            f.write(os.urandom(1024 * 1024))
    sha = hashlib.sha256()
    with open(tmp, "rb") as f:
        for blk in iter(lambda: f.read(8 * 1024 * 1024), b""):
            sha.update(blk)
    digest = sha.hexdigest()
    name = f"verify-{secrets.token_hex(3)}.bin"
    print(f"[*] sha256={digest[:16]}…")

    try:
        r = s.post(f"{BASE}/api/upload/init",
                   json={"sha256": digest, "name": name, "path": "/",
                         "size": size, "mime": "application/octet-stream"}, timeout=30)
        init = r.json()
        if r.status_code == 503 or init.get("error"):
            fail(f"init 失败: {r.status_code} {r.text[:200]}")
        if init.get("deduped"):
            fail("测试文件竟秒传了（sha 碰撞几乎不可能），请重跑")
        token, chunk_size, total = init["token"], init["chunkSize"], init["totalChunks"]
        print(f"[OK] init: token={token[:8]}…, 块大小 {chunk_size//1048576}MB, 共 {total} 块")

        with open(tmp, "rb") as f:
            for idx in range(total):
                chunk = f.read(chunk_size)
                r = s.put(f"{BASE}/api/upload/{token}/chunk/{idx}", data=chunk,
                          headers={"Content-Type": "application/octet-stream"}, timeout=120)
                j = r.json()
                if r.status_code != 200 or not j.get("ok"):
                    fail(f"块 {idx} 上传失败: {r.status_code} {r.text[:200]}")
                print(f"[OK] 块 {idx+1}/{total} 已传（副本 {j.get('copies')} 个）")

        r = s.post(f"{BASE}/api/upload/complete", json={"token": token}, timeout=60)
        j = r.json()
        if r.status_code != 200 or not j.get("ok"):
            fail(f"complete 失败: {r.status_code} {r.text[:200]}")
        file_id = j["file"]["id"]
        print(f"[OK] 落盘成功，file id={file_id}")

        # 逐块下载重组并校验
        out = HERE / f"_verify_dl_{secrets.token_hex(4)}.bin"
        got = hashlib.sha256()
        with open(out, "wb") as f:
            for idx in range(total):
                r = s.get(f"{BASE}/api/chunks/{digest}/{idx}", timeout=120)
                if r.status_code != 200 or not r.content:
                    fail(f"块 {idx} 下载失败: {r.status_code} {r.text[:200]}")
                got.update(r.content)
                f.write(r.content)
        print(f"[OK] 下载重组完成：{out.stat().st_size} 字节")
        if got.hexdigest() != digest:
            fail(f"sha256 不一致！上传 {digest[:16]}… vs 下载 {got.hexdigest()[:16]}…")
        print("[OK] sha256 完全一致，存储链路验证通过")
        out.unlink()

        # 列表确认
        r = s.get(f"{BASE}/api/files?path=/", timeout=30)
        ids = [x["id"] for x in r.json().get("files", [])]
        if file_id not in ids:
            fail("文件列表里找不到刚传的文件")
        print("[OK] 文件在列表中可见")

        if args.keep:
            print(f"[*] --keep：测试文件保留（id={file_id}，sha={digest})")
        else:
            r = s.delete(f"{BASE}/api/files/{file_id}", timeout=60)
            j = r.json()
            if r.status_code != 200 or not j.get("ok"):
                fail(f"删除失败: {r.status_code} {r.text[:200]}")
            r = s.get(f"{BASE}/api/files?path=/", timeout=30)
            if file_id in [x["id"] for x in r.json().get("files", [])]:
                fail("删除后文件仍在列表中")
            print("[OK] 级联删除完成，列表已干净")

        print("\n✅ 真实上传验证全部通过")
    finally:
        tmp.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
