"""数字分身的 Python 后端。

接口契约与 Node 版一致：
    POST /api/chat         {"messages": [...]} -> {"reply", "usage"}
    POST /api/chat/stream  同样的请求体 -> text/event-stream
"""

import hashlib
import json
import os
import urllib.error
import urllib.request
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from openai import OpenAI
from pydantic import BaseModel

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


# 只放行这 5 个文件。绝不把整个项目目录挂成静态目录——
# 那样 .env（含密钥）和 .doc/（人设、简历）都会变成可直接下载的公网文件。
STATIC_FILES = {"index.html", "rag.html", "eval.html", "styles.css", "script.js"}


class ChatIn(BaseModel):
    messages: list[dict]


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


def prepare(body):
    """清洗消息 + 用最后一条用户消息检索。检索失败时这里就抛错，还没开始推流。"""
    cleaned = [
        {"role": m["role"], "content": m["content"][:4000]}
        for m in body.messages
        if isinstance(m, dict)
        and m.get("role") in ("user", "assistant")
        and isinstance(m.get("content"), str)
    ]
    if not cleaned:
        raise HTTPException(status_code=400, detail="没有可用的消息内容")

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


def sse(obj):
    # ensure_ascii=False：中文按 UTF-8 原样发，别变成 \uXXXX，抓包时看得懂
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


@app.get("/api/health")
def health():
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
    }


@app.post("/api/chat")
def chat(body: ChatIn):
    messages = prepare(body)
    try:
        resp = client.chat.completions.create(model=MODEL, messages=messages)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"{type(e).__name__}: {e}")

    usage = resp.usage
    return {
        "reply": resp.choices[0].message.content,
        "usage": {"in": usage.prompt_tokens, "out": usage.completion_tokens} if usage else None,
    }


@app.post("/api/chat/stream")
def chat_stream(body: ChatIn):
    # 检索放在推流之前：失败了还能返回正常的 502，而不是半路塞一条 error 事件
    messages = prepare(body)

    def gen():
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
            yield sse({"error": f"{type(e).__name__}: {e}"})
        yield "data: [DONE]\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream")


@app.get("/")
def home():
    return FileResponse(ROOT / "index.html")


@app.get("/{filename}")
def static_file(filename: str):
    # 名字不在白名单里就直接 404，连拼路径的机会都没有，天然防 ../../ 穿越
    if filename not in STATIC_FILES:
        raise HTTPException(status_code=404, detail="Not Found")
    return FileResponse(ROOT / filename)