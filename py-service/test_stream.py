"""流式接口验收：边收边打印，并给出「首字」和「总时长」。

用法：
    uv run test_stream.py "你好，你是谁？"
"""

import json
import sys
import time
import urllib.request

question = sys.argv[1] if len(sys.argv) > 1 else "你好，你是谁？"
body = json.dumps({"messages": [{"role": "user", "content": question}]}).encode("utf-8")
req = urllib.request.Request(
    "http://127.0.0.1:8001/api/chat/stream",
    data=body,
    headers={"Content-Type": "application/json"},
)

t0 = time.perf_counter()
t_first = None
usage = None

with urllib.request.urlopen(req, timeout=120) as r:
    for raw in r:
        line = raw.decode("utf-8").strip()
        if not line.startswith("data: "):
            continue
        payload = line[6:]
        if payload == "[DONE]":
            break
        data = json.loads(payload)
        if "delta" in data:
            if t_first is None:
                t_first = time.perf_counter()
            print(data["delta"], end="", flush=True)
        elif "usage" in data:
            usage = data["usage"]
        elif "error" in data:
            print("\n[错误] " + data["error"])

total = time.perf_counter() - t0
print()
print(f"[首字] {t_first - t0:.2f}s" if t_first else "[没收到内容]")
print(f"[总时长] {total:.2f}s")
print(f"[usage] {usage}")