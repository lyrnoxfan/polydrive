#!/usr/bin/env python3
"""Deploy the polydrive Worker via Cloudflare API (multipart script upload).

Usage:
    deploy.py --account ID --d1 UUID --kv ID --queue NAME [--dry-run]

Never prints credential values; auth goes through the authd surrogate.
"""
import sys, json, uuid, urllib.request, os

sys.path.insert(0, "/opt/hatch/skills/skill-creator/bin")
try:
    from dynamic_credentials import add_surrogate_to_request, DynamicCredentialError
    HAS_SURROGATE = True
except ImportError:
    HAS_SURROGATE = False

API = "https://api.cloudflare.com"
CRED = "custom.cloudflare"
SCRIPT_NAME = "polydrive"


def api(method, path, body=None, content_type="application/json"):
    url = API + path
    data = body.encode() if isinstance(body, str) else body
    req = urllib.request.Request(url, data=data, method=method)
    if content_type and data is not None:
        req.add_header("Content-Type", content_type)
    # CI 模式: 用环境变量里的 API Token；本地模式: 走 authd 代理
    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    elif HAS_SURROGATE:
        try:
            add_surrogate_to_request(req, CRED, allowed_hosts=("api.cloudflare.com",))
        except DynamicCredentialError as e:
            print("credential error:", e, file=sys.stderr)
            sys.exit(2)
    else:
        print("no credential: set CLOUDFLARE_API_TOKEN", file=sys.stderr)
        sys.exit(2)
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def deploy(account, d1_id, kv_id, queue_name, dry_run=False):
    with open("src/index.js") as f:
        script = f.read()
    with open("src/frontend.html") as f:
        frontend = f.read()
    # 内联前端: __FRONTEND_HTML__ -> JS 字符串字面量
    script = script.replace("__FRONTEND_HTML__", json.dumps(frontend, ensure_ascii=False))

    metadata = {
        "main_module": "index.js",
        "compatibility_date": "2026-10-01",
        "bindings": [
            {"type": "d1", "name": "DB", "id": d1_id},
            {"type": "kv_namespace", "name": "SESSIONS", "namespace_id": kv_id},
            {"type": "queue", "name": "REPLICATE", "queue_name": queue_name},
        ],
    }

    boundary = "----pd" + uuid.uuid4().hex
    parts = []

    def add_part(name, filename, ctype, content):
        parts.append(f"--{boundary}\r\n".encode())
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            disp += f'; filename="{filename}"'
        parts.append((disp + "\r\n").encode())
        parts.append(f"Content-Type: {ctype}\r\n\r\n".encode())
        parts.append(content.encode() if isinstance(content, str) else content)
        parts.append(b"\r\n")

    add_part("metadata", None, "application/json", json.dumps(metadata))
    add_part("script", "index.js", "application/javascript+module", script)
    body = b"".join(parts) + f"--{boundary}--\r\n".encode()

    if dry_run:
        print(f"dry-run: would PUT {len(body)} bytes multipart to /workers/scripts/{SCRIPT_NAME}")
        print("metadata:", json.dumps(metadata, indent=2))
        return True

    status, text = api(
        "PUT", f"/client/v4/accounts/{account}/workers/scripts/{SCRIPT_NAME}",
        body, f"multipart/form-data; boundary={boundary}",
    )
    try:
        d = json.loads(text)
    except Exception:
        print(f"HTTP {status}: {text[:500]}")
        return False
    if d.get("success"):
        print(f"deployed {SCRIPT_NAME}: id={d['result'].get('id')}")
        return True
    print(f"deploy failed HTTP {status}: {json.dumps(d.get('errors'), ensure_ascii=False)[:500]}")
    return False


def set_secret(account, name, text):
    status, resp = api(
        "PUT", f"/client/v4/accounts/{account}/workers/scripts/{SCRIPT_NAME}/secrets",
        json.dumps({"name": name, "text": text, "type": "secret_text"}),
    )
    d = json.loads(resp)
    ok = d.get("success", False)
    print(f"secret {name}: {'ok' if ok else 'FAILED ' + resp[:200]}")
    return ok


def set_cron(account, crons):
    status, resp = api(
        "PUT", f"/client/v4/accounts/{account}/workers/scripts/{SCRIPT_NAME}/schedules",
        json.dumps([{"cron": c} for c in crons]),
    )
    d = json.loads(resp)
    ok = d.get("success", False)
    print(f"cron {crons}: {'ok' if ok else 'FAILED ' + resp[:300]}")
    return ok


def set_consumer(account, queue_id):
    status, resp = api(
        "POST", f"/client/v4/accounts/{account}/queues/{queue_id}/consumers",
        json.dumps({
            "type": "worker",
            "script_name": SCRIPT_NAME,
            "settings": {"batch_size": 10, "max_retries": 5},
        }),
    )
    try:
        d = json.loads(resp)
    except Exception:
        print(f"consumer: HTTP {status} {resp[:300]}")
        return False
    ok = d.get("success", False)
    print(f"queue consumer: {'ok' if ok else 'FAILED ' + resp[:300]}")
    return ok


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--account", required=True)
    ap.add_argument("--d1", required=True)
    ap.add_argument("--kv", required=True)
    ap.add_argument("--queue", required=True)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    ok = deploy(a.account, a.d1, a.kv, a.queue, a.dry_run)
    sys.exit(0 if ok else 1)
