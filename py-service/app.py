"""数字分身的 Python 后端。

接口契约与 Node 版一致：
    POST /api/chat         {"messages": [...]} -> {"reply", "usage"}
    POST /api/chat/stream  同样的请求体 -> text/event-stream
    POST /api/chat/agent          -> {"reply", "tool_trace"}
    POST /api/chat/agent/stream   -> text/event-stream（stage 事件 + delta）
    POST /api/chat/multi-agent/stream -> 执行 + 可选审核；带 thread checkpoint
"""

import asyncio
import hashlib
import json
import os
import re
import time
import urllib.error
import urllib.request
from pathlib import Path
from uuid import uuid4

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from openai import OpenAI
from pydantic import BaseModel

from multi_agent import create_multi_agent

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent  # personal/
load_dotenv(ROOT / ".env")  # 复用项目根 .env，不另存密钥

DASHSCOPE_KEY = os.getenv("DASHSCOPE_API_KEY", "")

# 生成用的 key 和 base_url 必须配对：用哪家 key，就走哪家的地址
if os.getenv("DEEPSEEK_API_KEY"):
    API_KEY = os.getenv("DEEPSEEK_API_KEY")
    BASE_URL = os.getenv("BASE_URL") or "https://api.deepseek.com"
    MODEL = os.getenv("MODEL") or "deepseek-chat"
else:
    API_KEY = DASHSCOPE_KEY
    BASE_URL = os.getenv("BASE_URL") or "https://dashscope.aliyuncs.com/compatible-mode/v1"
    MODEL = os.getenv("MODEL") or "qwen-plus"

# 人设唯一来源：.doc/system.md（线上 Dify 用的也是这一份）
SYSTEM_PROMPT = (ROOT / ".doc" / "system.md").read_text(encoding="utf-8")

# ---------- 检索配置：与 local-rag/lib.mjs 的 CONFIG 逐项对齐 ----------
# 对齐才有意义：本地分数能和 Dify、和 02~06 站的实验记录直接对照
EMBED_MODEL = "text-embedding-v4"
DIMENSION = 1024
RERANK_MODEL = "qwen3-rerank"
EMBED_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings"
RERANK_URL = os.getenv("DASHSCOPE_RERANK_URL") or (
    "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank"
)
TOP_K = 5
THRESHOLD = 0.4
# 与 local-rag/lib.mjs 的 CHUNKER_VERSION 同一个值：分段文本逻辑变了，索引必须重建
CHUNKER_VERSION = "strip-md-marker-1"

RESUME = ROOT / ".doc" / "resume-v2.md"
INDEX_PATH = ROOT / "local-rag" / "cache" / "embeddings.json"

rag_index = None
rag_error = ""


def load_index():
    """直接复用 Node 建好的索引文件，不重新分段、不重新向量化（那要花钱）。"""
    global rag_index, rag_error
    if not INDEX_PATH.exists():
        rag_error = "还没有本地索引，请先运行：node local-rag/02-index.mjs"
        return
    cached = json.loads(INDEX_PATH.read_text(encoding="utf-8"))
    # 与 server.local.js 同一个 hash 公式
    md = RESUME.read_text(encoding="utf-8")
    want = hashlib.sha256(
        f"{EMBED_MODEL}|{DIMENSION}|{CHUNKER_VERSION}|{md}".encode("utf-8")
    ).hexdigest()[:16]
    if cached.get("hash") != want:
        rag_error = "简历或模型已变更，索引过期，请重新运行：node local-rag/02-index.mjs"
        return
    rag_index = cached


load_index()

app = FastAPI()
client = OpenAI(api_key=API_KEY, base_url=BASE_URL, timeout=60)

MULTI_AGENT_DB = ROOT / "data" / "multi-agent-checkpoints.sqlite"
_multi_service = None
_multi_service_lock = asyncio.Lock()
THREAD_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")


async def get_multi_service():
    global _multi_service
    if _multi_service is not None:
        return _multi_service
    async with _multi_service_lock:
        if _multi_service is None:
            _multi_service = await create_multi_agent(
                model=MODEL,
                api_key=API_KEY,
                base_url=BASE_URL,
                system_prompt=SYSTEM_PROMPT + AGENT_SYSTEM_SUFFIX,
                retrieve_fn=retrieve,
                works=WORKS,
                checkpoint_path=MULTI_AGENT_DB,
            )
    return _multi_service


# 只放行这 5 个文件。绝不把整个项目目录挂成静态目录——
# 那样 .env（含密钥）和 .doc/（人设、简历）都会变成可直接下载的公网文件。
STATIC_FILES = {"index.html", "rag.html", "eval.html", "styles.css", "script.js"}


class ChatIn(BaseModel):
    messages: list[dict]


class MultiAgentIn(ChatIn):
    thread_id: str = ""
    review: str = "risk"


def post_json(url, payload):
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + DASHSCOPE_KEY},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:300]
        raise RuntimeError(f"HTTP {e.code} {body}") from None


def cosine(a, b):
    dot = sum(x * y for x, y in zip(a, b))
    na = sum(x * x for x in a) ** 0.5
    nb = sum(y * y for y in b) ** 0.5
    return dot / (na * nb)


def retrieve(query):
    """查询向量化 → 余弦召回 → 重排精排 → 卡阈值取 Top-K，与本地脚本同一套逻辑。"""
    qv = post_json(EMBED_URL, {"model": EMBED_MODEL, "input": [query], "dimensions": DIMENSION})[
        "data"
    ][0]["embedding"]

    cands = [{**c, "score": cosine(qv, c["vector"])} for c in rag_index["chunks"]]
    cands.sort(key=lambda c: c["score"], reverse=True)
    # 与 Dify 一致：Top K 是候选池大小，只有向量前 Top-K 段进入重排
    cands = cands[:TOP_K]
    # 与 Dify 实测一致：阈值先卡向量分，再卡重排分。只卡重排分会让本地比线上多召回
    # （线上对重排 0.48 / 0.46 的结果仍返回空，因为对应向量分低于 0.4）
    cands = [c for c in cands if c["score"] >= THRESHOLD]
    if not cands:
        return []

    rr = post_json(
        RERANK_URL,
        {
            "model": RERANK_MODEL,
            "input": {"query": query, "documents": [c["text"] for c in cands]},
            "parameters": {"return_documents": False, "top_n": len(cands)},
        },
    )
    out = [{**cands[r["index"]], "rerank": r["relevance_score"]} for r in rr["output"]["results"]]
    out.sort(key=lambda c: c["rerank"], reverse=True)

    # 与 Dify 一致：重排后再卡一次重排分，低于阈值的不送进模型
    return [c for c in out if c["rerank"] >= THRESHOLD][:TOP_K]


def build_system(chunks):
    if not chunks:
        return SYSTEM_PROMPT
    context = "\n\n".join(f"【资料 {i + 1}｜{c['title']}】\n{c['text']}" for i, c in enumerate(chunks))
    return (
        SYSTEM_PROMPT
        + "\n\n---\n下面是这次从简历里检索到的资料，回答时优先使用它；"
        "如果资料里没有答案，按上面的人设规则处理，不要编造。\n\n"
        + context
    )


def clean_messages(body):
    """只留 role/content，防止前端塞多余字段。"""
    cleaned = [
        {"role": m["role"], "content": m["content"][:4000]}
        for m in body.messages
        if isinstance(m, dict)
        and m.get("role") in ("user", "assistant")
        and isinstance(m.get("content"), str)
    ]
    if not cleaned:
        raise HTTPException(status_code=400, detail="没有可用的消息内容")
    return cleaned


# 输出侧确定性护栏，与 local-rag/email-guard.mjs 同一口径：
# 人设只允许公开邮箱出现在兜底话术里；普通回答粘上的邮箱整句剥掉。
FALLBACK_MARK = "抱歉，关于这个问题我目前还没有学习到"
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def strip_unsanctioned_email(reply):
    if not reply or FALLBACK_MARK in reply or not EMAIL_RE.search(reply):
        return reply, False
    kept = [s for s in re.split(r"(?<=[。！？!?\n])", reply) if not EMAIL_RE.search(s)]
    text = re.sub(r"\n{3,}", "\n\n", "".join(kept)).strip()
    return (text or FALLBACK_MARK + "。"), True


def with_retrieval(cleaned):
    """人设 + 固定检索资料，/api/chat 与 Agent 回退共用这一份。"""
    if rag_index is None:
        raise HTTPException(status_code=503, detail=rag_error or "本地索引未就绪")

    last_user = next((m for m in reversed(cleaned) if m["role"] == "user"), None)
    chunks = []
    if last_user:
        try:
            chunks = retrieve(last_user["content"])
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"检索失败：{e}")
        ids = " ".join(f"{c['id']}({c['rerank']:.3f})" for c in chunks)
        print(f"检索「{last_user['content'][:30]}」→ {ids or '（0 段过阈值，无资料送入）'}")

    return [{"role": "system", "content": build_system(chunks)}, *cleaned]


def prepare(body):
    """清洗消息 + 用最后一条用户消息检索。检索失败时这里就抛错，还没开始推流。"""
    return with_retrieval(clean_messages(body))


# ---------- Agent（函数调用）：与 server.local.js 的 runAgent 同一套闭环 ----------
AGENT_SYSTEM_SUFFIX = (
    "\n\n---\n你可以调用工具获取资料：涉及具体经历、项目细节、技能或数据时，用 search_resume 检索；"
    "问到有哪些作品或项目时，用 list_works。可以调用多次。工具返回的资料优先于你的记忆；"
    "资料里没有答案时，按人设的兜底规则回答，不要编造。"
)

AGENT_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "search_resume",
            "description": (
                "在承佳豪的简历资料里做语义检索，返回最相关的几段原文。"
                "问到具体经历、项目细节、技能、数据时使用；可以用不同关键词多次检索。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "检索关键词或短句，中文，例如「电商运营 转化率」",
                    },
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_works",
            "description": (
                "列出个人主页上的全部作品条目（编号、类别、标题、简介、用到的工具）。"
                "问到「有哪些作品或项目」时使用。"
            ),
            "parameters": {"type": "object", "properties": {}},
        },
    },
]

# 作品清单的副本：index.html 里改了作品，这里要一起改（工具没办法读 DOM）
WORKS = [
    {
        "id": "W-01",
        "cat": "电商视觉",
        "title": "商品详情页视觉设计",
        "desc": "用 PS 与 Illustrator 完成主图与详情页排版，梳理卖点层级，让信息更清楚、转化更顺。",
        "tools": ["Photoshop", "Illustrator"],
    },
    {
        "id": "W-02",
        "cat": "AI 应用",
        "title": "个人主页 · 数字分身",
        "desc": (
            "零依赖 Node 服务搭起的数字分身：自建 RAG 检索流水线并调优分段与阈值，"
            "支持流式对话、多轮记忆与函数调用 Agent。"
        ),
        "tools": ["Node.js", "RAG", "Function Calling", "Dify"],
    },
    {
        "id": "W-03",
        "cat": "数据运营",
        "title": "电商运营数据看板",
        "desc": "用 Excel 整理销售与流量数据，沉淀成可复用的分析模板，辅助日常运营决策。",
        "tools": ["Excel", "数据分析"],
    },
    {
        "id": "W-04",
        "cat": "摄影",
        "title": "城市光影 · 摄影辑",
        "desc": "记录城市与人的瞬间，练习构图与光线表达，持续更新中。",
        "tools": ["摄影", "后期"],
    },
]


FALLBACK_REASON = "Agent 暂不可用，已切换固定检索"


def agent_disabled():
    v = (os.getenv("AGENT_ENABLED") or "").strip().lower()
    return v in ("0", "false", "off")


def agent_prepare(body):
    if agent_disabled():
        raise HTTPException(status_code=503, detail="Agent 模式暂时关闭，请使用普通模式。")
    if not os.getenv("DEEPSEEK_API_KEY"):
        raise HTTPException(
            status_code=400,
            detail="Agent 模式目前只支持 DeepSeek；当前服务未配置 DEEPSEEK_API_KEY",
        )
    if rag_index is None:
        raise HTTPException(status_code=503, detail=rag_error or "本地索引未就绪")
    return clean_messages(body)


def fixed_stream(messages, reason):
    """Agent 失败时的兜底：固定检索 + 流式回答，事件格式与 agent_loop 一致。"""
    yield ("stage", {"stage": "fallback", "reason": reason, "fallback": True})
    try:
        convo = with_retrieval(messages)
    except HTTPException as e:
        yield ("error", str(e.detail))
        return

    content = ""
    usage_in = usage_out = 0
    try:
        stream = client.chat.completions.create(
            model=MODEL,
            messages=convo,
            stream=True,
            stream_options={"include_usage": True},
        )
        for chunk in stream:
            if chunk.choices and chunk.choices[0].delta.content:
                piece = chunk.choices[0].delta.content
                content += piece
                yield ("delta", piece)
            if chunk.usage:
                usage_in = chunk.usage.prompt_tokens or 0
                usage_out = chunk.usage.completion_tokens or 0
    except Exception as e:
        yield ("error", f"{type(e).__name__}: {e}")
        return

    yield ("usage", {"in": usage_in, "out": usage_out})
    yield ("done", (content, []))


def fixed_reply(messages):
    """阻塞版兜底：固定检索 + 一次性回答。"""
    convo = with_retrieval(messages)
    resp = client.chat.completions.create(model=MODEL, messages=convo)
    usage = resp.usage
    usage_out = (
        {"in": usage.prompt_tokens, "out": usage.completion_tokens} if usage else None
    )
    return (resp.choices[0].message.content or ""), usage_out


def stream_once(convo, tools):
    """流式调用一次模型：正文分片逐个产出 ("delta", text)，
    最后产出 ("result", (content, tool_calls, usage_in, usage_out))。

    tool_calls 也是分片到达，按 index 累积 id / name / arguments；
    与 local-rag 的 deepSeekStream 同一套解析口径。
    """
    kwargs = {
        "model": MODEL,
        "messages": convo,
        "temperature": 0.7,
        "max_tokens": 800,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if tools:
        kwargs.update(tools=AGENT_TOOLS, tool_choice="auto")

    content = ""
    calls = {}
    usage_in = 0
    usage_out = 0
    for chunk in client.chat.completions.create(**kwargs):
        if chunk.usage:
            usage_in += chunk.usage.prompt_tokens or 0
            usage_out += chunk.usage.completion_tokens or 0
        if not chunk.choices:
            continue
        delta = chunk.choices[0].delta
        if delta is None:
            continue
        if delta.content:
            content += delta.content
            yield ("delta", delta.content)
        for tc in getattr(delta, "tool_calls", None) or []:
            idx = tc.index if tc.index is not None else 0
            slot = calls.setdefault(
                idx, {"id": "", "type": "function", "function": {"name": "", "arguments": ""}}
            )
            if tc.id:
                slot["id"] = tc.id
            if tc.function:
                if tc.function.name:
                    slot["function"]["name"] = tc.function.name
                if tc.function.arguments:
                    slot["function"]["arguments"] += tc.function.arguments

    yield ("result", (content, [calls[i] for i in sorted(calls)], usage_in, usage_out))


def agent_loop(messages):
    """工具调用闭环，逐步产出事件；最后产出 ("done", (reply, trace))。

    模型要工具 → 本地执行 → 结果作 role:"tool" 回填 → 再问模型；最多 3 轮，
    用完不带 tools 强制收口成文字。与 server.local.js 的 runAgent 一致。
    正文按 token 增量产出 ("delta", text)，阻塞接口丢弃它即可。
    """
    convo = [{"role": "system", "content": SYSTEM_PROMPT + AGENT_SYSTEM_SUFFIX}, *messages]
    trace = []
    usage_in = 0
    usage_out = 0
    max_rounds = 3

    try:
        for _ in range(max_rounds):
            content = ""
            tool_calls = []
            for kind, val in stream_once(convo, AGENT_TOOLS):
                if kind == "delta":
                    yield ("delta", val)
                else:
                    content, tool_calls, din, dout = val
                    usage_in += din
                    usage_out += dout
            if not tool_calls:
                yield ("usage", {"in": usage_in, "out": usage_out})
                yield ("done", (content, trace))
                return

            convo.append({"role": "assistant", "content": content or None, "tool_calls": tool_calls})

            for tc in tool_calls:
                name = tc["function"]["name"]
                try:
                    args = json.loads(tc["function"]["arguments"] or "{}")
                except json.JSONDecodeError:
                    args = {}
                if not isinstance(args, dict):
                    args = {}

                yield ("stage", {"stage": "tool", "name": name, "args": args})
                started = time.monotonic()
                try:
                    if name == "search_resume":
                        query = args.get("query")
                        query = query.strip()[:200] if isinstance(query, str) else ""
                        if not query:
                            result = "参数错误：query 不能为空"
                        else:
                            chunks = retrieve(query)
                            result = (
                                "\n\n".join(
                                    f"【资料 {i + 1}｜{c['title']}】\n{c['text']}"
                                    for i, c in enumerate(chunks)
                                )
                                if chunks
                                else "（没有检索到超过阈值的资料，可以换个关键词再试，或按人设兜底规则回答）"
                            )
                    elif name == "list_works":
                        result = json.dumps(WORKS, ensure_ascii=False, indent=2)
                    else:
                        result = f"未知工具：{name}"
                except Exception as e:
                    result = f"工具执行失败：{e}"

                yield (
                    "stage",
                    {
                        "stage": "tool_done",
                        "name": name,
                        "ms": int((time.monotonic() - started) * 1000),
                        "chars": len(result),
                    },
                )
                trace.append({"name": name, "args": args})
                print(f"工具调用：{name} {json.dumps(args, ensure_ascii=False)} → {len(result)} 字")
                convo.append({"role": "tool", "tool_call_id": tc["id"], "content": result})

        # 轮次用完还没出答案：不带 tools 再问一次，强制收口成文字（同样流式）
        yield ("stage", {"stage": "answering"})
        final_text = ""
        for kind, val in stream_once(convo, None):
            if kind == "delta":
                yield ("delta", val)
            else:
                final_text, _, din, dout = val
                usage_in += din
                usage_out += dout
        yield ("usage", {"in": usage_in, "out": usage_out})
        yield ("done", (final_text, trace))
    except Exception as e:
        yield ("error", f"{type(e).__name__}: {e}")


def sse(obj):
    # ensure_ascii=False：中文按 UTF-8 原样发，别变成 \uXXXX，抓包时看得懂
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


@app.get("/api/health")
async def health():
    multi_ready = _multi_service is not None
    multi_error = ""
    if not multi_ready:
        try:
            await get_multi_service()
            multi_ready = True
        except Exception as e:
            multi_error = f"{type(e).__name__}: {e}"
    return {
        "ok": True,
        "service": "py-service",
        "model": MODEL,
        "system_chars": len(SYSTEM_PROMPT),
        "rag": {
            "ready": rag_index is not None,
            "chunks": len(rag_index["chunks"]) if rag_index else 0,
            "error": rag_error,
        },
        "multi_agent": {
            "ready": multi_ready,
            "checkpoint": str(MULTI_AGENT_DB),
            "review_modes": ["off", "risk", "always"],
            "error": multi_error,
        },
    }


@app.post("/api/chat")
def chat(body: ChatIn):
    messages = prepare(body)
    try:
        resp = client.chat.completions.create(model=MODEL, messages=messages)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"{type(e).__name__}: {e}")

    reply, stripped = strip_unsanctioned_email(resp.choices[0].message.content or "")
    if stripped:
        print(f"⚠ 回答含未授权邮箱，已剥离：{reply[:60]!r}")
    usage = resp.usage
    return {
        "reply": reply,
        "usage": {"in": usage.prompt_tokens, "out": usage.completion_tokens} if usage else None,
    }


@app.post("/api/chat/stream")
def chat_stream(body: ChatIn):
    # 检索放在推流之前：失败了还能返回正常的 502，而不是半路塞一条 error 事件
    messages = prepare(body)

    def gen():
        content = ""
        ok = True
        try:
            stream = client.chat.completions.create(
                model=MODEL,
                messages=messages,
                stream=True,
                # 流式下 usage 默认不返回，必须显式要
                stream_options={"include_usage": True},
            )
            for chunk in stream:
                if chunk.choices and chunk.choices[0].delta.content:
                    content += chunk.choices[0].delta.content
                    yield sse({"delta": chunk.choices[0].delta.content})
                if chunk.usage:
                    yield sse(
                        {
                            "usage": {
                                "in": chunk.usage.prompt_tokens,
                                "out": chunk.usage.completion_tokens,
                            }
                        }
                    )
        except Exception as e:
            # 已经开始推流了，改不了状态码，只能把错误当成最后一条消息发出去
            ok = False
            yield sse({"error": f"{type(e).__name__}: {e}"})
        if ok:
            guarded, stripped = strip_unsanctioned_email(content)
            if stripped:
                print(f"⚠ 回答含未授权邮箱，已剥离：{guarded[:60]!r}")
                # 正文已流式上屏，用 final 覆盖成剥干净后的版本
                yield sse({"final": guarded})
        yield "data: [DONE]\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream")


@app.post("/api/chat/agent")
def chat_agent(body: ChatIn):
    messages = agent_prepare(body)
    reply, trace, usage = "", [], None
    fell_back = False
    for kind, val in agent_loop(messages):
        if kind == "done":
            reply, trace = val
        elif kind == "usage":
            usage = val
        elif kind == "error":
            print(f"Agent 失败，回退固定检索：{val}")
            try:
                reply, usage = fixed_reply(messages)
            except Exception as e:
                raise HTTPException(status_code=502, detail=f"Agent 请求失败：{val}；固定检索也失败：{e}")
            trace = [{"fallback": True}]
            fell_back = True
            break
    if not reply:
        raise HTTPException(status_code=502, detail="Agent 请求失败：模型没有给出文字回答")
    reply, stripped = strip_unsanctioned_email(reply)
    if stripped:
        print(f"⚠ 回答含未授权邮箱，已剥离：{reply[:60]!r}")
    return {"reply": reply, "tool_trace": trace, "usage": usage, "fallback": fell_back}


@app.post("/api/chat/agent/stream")
def chat_agent_stream(body: ChatIn):
    # 校验放在推流之前：失败还能返回正常的 4xx/5xx JSON
    messages = agent_prepare(body)

    def gen():
        started = time.monotonic()
        emitted = False  # 是否已吐过可见正文
        fell_back = False
        source = agent_loop(messages)

        while True:
            try:
                for kind, val in source:
                    if kind == "stage":
                        yield sse(val)
                    elif kind == "delta":
                        emitted = True
                        yield sse({"delta": val})
                    elif kind == "usage":
                        yield sse({"usage": val})
                    elif kind == "error":
                        # 正文还没开始就失败 → 切固定检索；已经吐过字就不再回退
                        if not emitted and not fell_back:
                            fell_back = True
                            print(f"Agent 失败，回退固定检索：{val}")
                            source = fixed_stream(messages, FALLBACK_REASON)
                            break
                        yield sse({"error": val})
                        yield "data: [DONE]\n\n"
                        return
                    else:  # done
                        reply, trace = val
                        if not reply:
                            raise RuntimeError("模型没有给出文字回答")
                        mode = "固定检索" if fell_back else "Agent"
                        print(
                            f"{mode} 流式完成：{time.monotonic() - started:.1f}s，"
                            f"工具调用 {len(trace)} 次"
                        )
                        guarded, stripped = strip_unsanctioned_email(reply)
                        if stripped:
                            print(f"⚠ 回答含未授权邮箱，已剥离：{guarded[:60]!r}")
                            # 正文已逐段发出，用 final 覆盖成剥干净后的版本
                            yield sse({"final": guarded})
                        yield "data: [DONE]\n\n"
                        return
                else:
                    yield sse({"error": "Agent 流提前结束"})
                    yield "data: [DONE]\n\n"
                    return
            except Exception as e:
                yield sse({"error": f"{type(e).__name__}: {e}"})
                yield "data: [DONE]\n\n"
                return

    return StreamingResponse(gen(), media_type="text/event-stream")


@app.post("/api/chat/multi-agent/stream")
async def chat_multi_agent_stream(body: MultiAgentIn):
    messages = agent_prepare(body)
    review = (body.review or "risk").strip()
    if review not in ("off", "risk", "always"):
        raise HTTPException(status_code=400, detail="review 只能是 off / risk / always")

    last_user_index = next(
        (i for i in range(len(messages) - 1, -1, -1)
         if messages[i]["role"] == "user"),
        -1,
    )
    if last_user_index < 0:
        raise HTTPException(status_code=400, detail="没有用户问题")
    query = messages[last_user_index]["content"]
    seed_messages = messages[:last_user_index]

    thread_id = (body.thread_id or "").strip()
    if not THREAD_ID_RE.match(thread_id):
        thread_id = "web-" + uuid4().hex

    try:
        service = await get_multi_service()
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"多 Agent 初始化失败：{e}")

    async def gen():
        started = time.monotonic()
        final_text = ""
        emitted = False
        fell_back = False
        try:
            async for kind, val in service.stream_turn(
                query=query,
                thread_id=thread_id,
                review_mode=review,
                seed_messages=seed_messages,
            ):
                if kind == "stage":
                    yield sse(val)
                elif kind == "delta":
                    emitted = True
                    yield sse({"delta": val})
                elif kind == "usage":
                    yield sse({"usage": val})
                elif kind == "final":
                    final_text = val
                elif kind == "error":
                    # 正文还没开始就失败 → 切固定检索；已经吐过字就不再回退
                    if not emitted and not fell_back:
                        fell_back = True
                        print(f"多 Agent 失败，回退固定检索：{val}")
                        for kind2, val2 in fixed_stream(messages, FALLBACK_REASON):
                            if kind2 == "stage":
                                yield sse(val2)
                            elif kind2 == "delta":
                                yield sse({"delta": val2})
                            elif kind2 == "usage":
                                yield sse({"usage": val2})
                            elif kind2 == "error":
                                yield sse({"error": val2})
                                yield "data: [DONE]\n\n"
                                return
                            else:  # done
                                reply = val2[0]
                                guarded, stripped = strip_unsanctioned_email(reply)
                                if not guarded.strip():
                                    yield sse({"error": "模型没有给出文字回答"})
                                    yield "data: [DONE]\n\n"
                                    return
                                if stripped:
                                    print(f"⚠ 回答含未授权邮箱，已剥离：{guarded[:60]!r}")
                                yield sse({"final": guarded})
                                yield "data: [DONE]\n\n"
                                return
                        yield sse({"error": "固定检索流提前结束"})
                        yield "data: [DONE]\n\n"
                        return
                    yield sse({"error": val})
                    yield "data: [DONE]\n\n"
                    return
                elif kind == "done":
                    reply = val.get("reply") or final_text
                    guarded, stripped = strip_unsanctioned_email(reply)
                    if not guarded.strip():
                        yield sse({"error": "模型没有给出文字回答"})
                        yield "data: [DONE]\n\n"
                        return
                    if stripped:
                        print(f"⚠ 回答含未授权邮箱，已剥离：{guarded[:60]!r}")
                    # 统一用 final 覆盖流式草稿：审核改稿、邮箱剥离和收口都以它为准
                    yield sse({"final": guarded})
                    review_info = val.get("review") or {}
                    review_text = (
                        f"ok={review_info.get('ok')} 改稿={review_info.get('changed')}"
                        if review_info else "跳过"
                    )
                    print(
                        f"多 Agent 流式完成：{time.monotonic() - started:.1f}s，"
                        f"工具 {len(val.get('trace') or [])} 次，审核 {review_text}，"
                        f"checkpoint {val.get('checkpointBefore')}→{val.get('checkpointAfter')}"
                    )
                    yield "data: [DONE]\n\n"
                    return
        except Exception as e:
            yield sse({"error": f"{type(e).__name__}: {e}"})
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "X-Thread-Id": thread_id,
        },
    )


@app.on_event("shutdown")
async def shutdown_multi_agent():
    global _multi_service
    if _multi_service is not None:
        await _multi_service.close()
        _multi_service = None



@app.get("/")
def home():
    return FileResponse(ROOT / "index.html")


@app.get("/{filename}")
def static_file(filename: str):
    # 名字不在白名单里就直接 404，连拼路径的机会都没有，天然防 ../../ 穿越
    if filename not in STATIC_FILES:
        raise HTTPException(status_code=404, detail="Not Found")
    return FileResponse(ROOT / filename)