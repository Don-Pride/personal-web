"""多 Agent 流式接口验收：打印 stage、正文和 final。

用法：
    uv run test_multi_agent.py "问题" [thread_id] [off|risk|always]
    set MULTI_AGENT_URL=http://127.0.0.1:8011  # 默认 8001
"""

import json
import os
import sys
import time
import urllib.request

url = os.getenv("MULTI_AGENT_URL", "http://127.0.0.1:8001").rstrip("/")
url += "/api/chat/multi-agent/stream"
question = sys.argv[1] if len(sys.argv) > 1 else "简历里的数据看板对应哪个作品编号？"
thread_id = sys.argv[2] if len(sys.argv) > 2 else "cli-" + str(int(time.time()))
review = sys.argv[3] if len(sys.argv) > 3 else "risk"

body = json.dumps(
    {
        "messages": [{"role": "user", "content": question}],
        "thread_id": thread_id,
        "review": review,
    },
    ensure_ascii=False,
).encode("utf-8")
req = urllib.request.Request(
    url,
    data=body,
    headers={"Content-Type": "application/json"},
)

t0 = time.perf_counter()
t_first = None
usage = None
final_text = None

print(f"thread={thread_id} review={review}")
with urllib.request.urlopen(req, timeout=180) as r:
    print("X-Thread-Id=" + (r.headers.get("X-Thread-Id") or ""))
    for raw in r:
        line = raw.decode("utf-8").strip()
        if not line.startswith("data: "):
            continue
        payload = line[6:]
        if payload == "[DONE]":
            break
        data = json.loads(payload)
        if "stage" in data:
            print(f"\n[stage {time.perf_counter() - t0:.2f}s] "
                  + json.dumps(data, ensure_ascii=False))
        elif "delta" in data:
            if t_first is None:
                t_first = time.perf_counter()
            print(data["delta"], end="", flush=True)
        elif "final" in data:
            final_text = data["final"]
        elif "usage" in data:
            usage = data["usage"]
        elif "error" in data:
            print("\n[错误] " + data["error"])

print()
if final_text is not None:
    print("\n[final 覆盖] " + final_text)
print(f"[首字] {t_first - t0:.2f}s" if t_first else "[没收到内容]")
print(f"[总时长] {time.perf_counter() - t0:.2f}s")
print(f"[usage] {usage}")
