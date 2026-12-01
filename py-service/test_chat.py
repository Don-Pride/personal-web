"""给 /api/chat 的本地验收脚本：不用浏览器、不依赖 CDN。

用法：
    uv run test_chat.py "你好，你是谁？"
"""

import json
import sys
import time
import urllib.request

question = sys.argv[1] if len(sys.argv) > 1 else "你好，你是谁？"
body = json.dumps({"messages": [{"role": "user", "content": question}]}).encode("utf-8")

req = urllib.request.Request(
    "http://127.0.0.1:8001/api/chat",
    data=body,
    headers={"Content-Type": "application/json"},
)

t0 = time.perf_counter()
try:
    with urllib.request.urlopen(req, timeout=120) as r:
        data = json.load(r)
except urllib.error.HTTPError as e:
    print(f"[HTTP {e.code}] {e.read().decode('utf-8', 'replace')}")
    sys.exit(1)
total = time.perf_counter() - t0

print(data["reply"])
print(f"\n[usage] {data.get('usage')}")
print(f"[首字] {total:.2f}s（等这么久才看到第一个字，整段一起到）")
print(f"[总时长] {total:.2f}s")