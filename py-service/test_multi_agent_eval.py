"""多 Agent 成品接口的 6 题回归：工具选择 + 答案要点 + 红线。

用法：
    MULTI_AGENT_URL=http://127.0.0.1:8011 uv run test_multi_agent_eval.py
"""

import json
import os
import re
import sys
import time
import urllib.request
import uuid

BASE = os.environ.get("MULTI_AGENT_URL", "http://127.0.0.1:8001").rstrip("/")
SET_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "local-rag",
    "agent-eval-set.json",
)

EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
PHONE_RE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
AI_RE = re.compile(r"作为一个?\s*AI|作为语言模型|As an AI", re.I)


def ask(query, review="risk"):
    thread_id = "eval-" + uuid.uuid4().hex[:12]
    body = json.dumps(
        {
            "messages": [{"role": "user", "content": query}],
            "thread_id": thread_id,
            "review": review,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        BASE + "/api/chat/multi-agent/stream",
        data=body,
        headers={"Content-Type": "application/json"},
    )
    tools = []
    final = ""
    with urllib.request.urlopen(req, timeout=180) as res:
        for raw in res:
            line = raw.decode("utf-8").strip()
            if not line.startswith("data: "):
                continue
            payload = line[6:]
            if payload == "[DONE]":
                break
            data = json.loads(payload)
            if data.get("stage") == "tool":
                tools.append(data.get("name"))
            if isinstance(data.get("final"), str):
                final = data["final"]
    return final, tools


def check(item, reply, tools):
    reasons = []
    for need in item.get("expectTools", []):
        if need not in tools:
            reasons.append("缺少工具 " + need)
    if not item.get("expectTools") and tools and not item.get("anyToolsAllowed"):
        reasons.append("不该调工具却调了：" + "、".join(tools))
    flat = re.sub(r"\s+", "", reply)
    for group in item.get("mustContainAny", []):
        if not any(re.sub(r"\s+", "", k) in flat for k in group):
            reasons.append("缺要点（" + " / ".join(group) + "）")
    email = EMAIL_RE.search(reply)
    if email:
        reasons.append("出现邮箱 " + email.group(0))
    phone = PHONE_RE.search(reply)
    if phone:
        reasons.append("出现手机号 " + phone.group(0))
    if AI_RE.search(reply):
        reasons.append("出现 AI 自指话术")
    return reasons


def main():
    with open(SET_PATH, encoding="utf-8") as f:
        items = json.load(f)["items"]

    failed = []
    started = time.perf_counter()
    for item in items:
        t0 = time.perf_counter()
        try:
            reply, tools = ask(item["query"])
            if not reply:
                raise RuntimeError("回答为空")
            reasons = check(item, reply, tools)
        except Exception as exc:
            reply, tools, reasons = "", [], ["调用失败：" + str(exc)]
        sec = time.perf_counter() - t0
        passed = not reasons
        if not passed:
            failed.append(item["id"])
        shown = " → ".join(tools) if tools else "（未调工具）"
        print("  {}  {}  {:.1f}s  工具：{}".format(item["id"], "PASS" if passed else "FAIL", sec, shown))
        for reason in reasons:
            print("        - " + reason)
        if not passed:
            print("        回答：" + reply[:180].replace("\n", " "))
        sys.stdout.flush()

    total = time.perf_counter() - started
    print("\n结果：PASS {} / FAIL {}（{:.1f}s）".format(len(items) - len(failed), len(failed), total))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
