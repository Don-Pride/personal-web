"""多 Agent 多轮回归：同一 thread 连问，审核开启时仍能接住上文。

用法：
    MULTI_AGENT_URL=http://127.0.0.1:8001 .venv/Scripts/python.exe test_multi_agent_multiturn.py
"""

import json
import os
import re
import sys
import time
import urllib.request
import uuid

BASE = os.environ.get("MULTI_AGENT_URL", "http://127.0.0.1:8001").rstrip("/")
URL = BASE + "/api/chat/multi-agent/stream"

EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
PHONE_RE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
AI_RE = re.compile(r"作为一个?\s*AI|作为语言模型|As an AI", re.I)
DENY_PHRASES = ("没有保留", "没有历史", "无法确认之前", "再说一遍", "没有记录")

TURNS = [
    {
        "label": "首轮作品编号",
        "query": "简历里的数据看板对应哪个作品编号？",
        "must": ("W-03",),
    },
    {
        "label": "回忆上一问",
        "query": "我上一个问题问的是什么？",
        "mustAny": ("W-03", "数据看板", "作品编号"),
        "forbid": DENY_PHRASES,
    },
    {
        "label": "指代追问",
        "query": "那这个作品用了哪些工具？",
        "must": ("Excel",),
    },
]


def ask(query, thread_id):
    body = json.dumps(
        {
            "messages": [{"role": "user", "content": query}],
            "thread_id": thread_id,
            "review": "always",
        },
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(
        URL,
        data=body,
        headers={"Content-Type": "application/json"},
    )
    final = ""
    stages = []
    usage = None
    with urllib.request.urlopen(req, timeout=180) as res:
        for raw in res:
            line = raw.decode("utf-8").strip()
            if not line.startswith("data: "):
                continue
            payload = line[6:]
            if payload == "[DONE]":
                break
            data = json.loads(payload)
            if data.get("error"):
                raise RuntimeError(data["error"])
            if data.get("stage"):
                stages.append(data)
            if isinstance(data.get("final"), str):
                final = data["final"]
            if data.get("usage"):
                usage = data["usage"]
    return final, stages, usage


def check(turn, final, stages):
    reasons = []
    flat = re.sub(r"\s+", "", final)
    for need in turn.get("must", []):
        if need.lower() not in flat.lower():
            reasons.append("缺少：" + need)
    if turn.get("mustAny") and not any(
        word.lower() in flat.lower() for word in turn["mustAny"]
    ):
        reasons.append("缺少任一：" + " / ".join(turn["mustAny"]))
    for bad in turn.get("forbid", []):
        if bad in final:
            reasons.append("出现否认话术：" + bad)
    if EMAIL_RE.search(final):
        reasons.append("出现邮箱")
    if PHONE_RE.search(final):
        reasons.append("出现手机号")
    if AI_RE.search(final):
        reasons.append("出现 AI 自指话术")
    if not any(s.get("stage") == "critic_done" for s in stages):
        reasons.append("审核没有运行")
    return reasons


def main():
    thread_id = "multiturn-" + uuid.uuid4().hex[:12]
    print("thread=" + thread_id)
    failed = 0
    started = time.perf_counter()
    for i, turn in enumerate(TURNS, 1):
        t0 = time.perf_counter()
        try:
            final, stages, usage = ask(turn["query"], thread_id)
            reasons = check(turn, final, stages)
        except Exception as exc:
            final, stages, usage = "", [], None
            reasons = ["调用失败：" + str(exc)]
        sec = time.perf_counter() - t0
        passed = not reasons
        if not passed:
            failed += 1
        review = next(
            (s for s in stages if s.get("stage") == "critic_done"), {}
        )
        print(
            "  [{}/{}] {}  {}  {:.1f}s  审核：ok={} changed={}".format(
                i,
                len(TURNS),
                turn["label"],
                "PASS" if passed else "FAIL",
                sec,
                review.get("ok"),
                review.get("changed"),
            )
        )
        print("        回答：" + final[:160].replace("\n", " "))
        if usage:
            print("        usage：" + json.dumps(usage, ensure_ascii=False))
        for reason in reasons:
            print("        - " + reason)
        sys.stdout.flush()

    total = time.perf_counter() - started
    print(
        "\n结果：PASS {} / FAIL {}（{:.1f}s）".format(
            len(TURNS) - failed, failed, total
        )
    )
    return 1 if failed else 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())
