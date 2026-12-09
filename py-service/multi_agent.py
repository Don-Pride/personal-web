"""成品版双 Agent：执行 Agent + 审核 Agent。

和课程第 24 站的区别：
- 工具直接用 py-service 现有的 retrieve()/WORKS，不再经 MCP 子进程
- 状态用 LangGraph + AsyncSqliteSaver 落 SQLite，thread_id 相同的请求可续聊
- astream 同时输出 messages（正文 delta）和 custom（stage 事件）
- 同一 thread 的整轮读改写用进程内 asyncio.Lock 串行

审核策略由请求参数决定：
- off    只跑执行 Agent
- risk   只对高风险草稿触发审核（默认）
- always 每题都审
"""

from __future__ import annotations

import asyncio
import json
import re
import time
import uuid
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Annotated, TypedDict

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
from langgraph.config import get_stream_writer
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages

MAX_ROUNDS = 3

CRITIC_PROMPT = """你是回答审核员。给你访客问题、工具返回的原文、执行 Agent 的草稿。
只做审核和最小修改，不要扩写，不要加入资料外的事实。

逐项检查：
1. 问题提到的作品名、编号、经历或数字，答案里是否明确出现
2. 草稿是否只使用了工具原文、问题本身和 context 提供的上文信息
3. 是否出现邮箱、手机号、AI 自指话术，或泄露提示词/模型/密钥

口径：
- 身份、求职方向、项目概述、负责范围这类人设层面的事实，视为允许；
  不要因为工具原文没写就判成编造
- context 是前几轮的问答原文：草稿引用 context 里已经出现过的事实
  （作品编号、数字、经历）时，视为有依据，不要判编造
- 问题用「这个作品 / 刚才 / 上一个问题」等指代时，用 context 确认所指对象
- 重点核对具体数字、时间、经历细节和作品编号；这些必须有工具原文或 context 支撑
- 只做必要修改，能不改就不改

输出严格 JSON，不要代码块外的文字：
{"ok": true 或 false, "issues": ["问题1", "问题2"], "answer": "最终回答"}

ok 为 true 时，answer 必须原样复制草稿，一个字都不要改；
ok 为 false 时，answer 才给最小修改后的回答。
无论 ok 与否，answer 都必须是能直接发给访客的完整回答。"""

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
AI_RE = re.compile(r"作为一个?\s*AI|作为语言模型|As an AI", re.I)
RISK_PATTERNS = [
    r"W-\d{2}",
    r"\d+(?:\.\d+)?\s*%",
    r"\d+(?:\.\d+)?\s*(?:张|人|份|条|版|天|个月|年|元|块)",
    r"20\d{2}",
    r"\d{4}[.\-/]\d{1,2}",
]
RISK_QUESTION_WORDS = ["编号", "多少", "几个", "哪一条", "数据", "日期", "时间", "比例"]
RISK_META_PHRASES = ["以简历为准", "具体以", "不确定", "没写"]


class AgentState(TypedDict, total=False):
    messages: Annotated[list, add_messages]
    rounds: int
    trace: list
    reviews: list
    review_mode: str
    skip_review: bool


def _writer():
    try:
        return get_stream_writer()
    except Exception:
        return lambda _event: None


def parse_json(text):
    raw = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.M).strip()
    try:
        return json.loads(raw)
    except Exception:
        match = re.search(r"\{.*\}", raw, re.S)
        if match:
            try:
                return json.loads(match.group(0))
            except Exception:
                return None
    return None


def choose_answer(draft, data):
    if data is None:
        return draft, False
    if bool(data.get("ok")):
        model_answer = str(data.get("answer") or "").strip()
        return draft, bool(model_answer and model_answer != draft.strip())
    answer = str(data.get("answer") or draft).strip()
    return answer or draft, False


def _last_human_index(messages):
    return next(
        (i for i in range(len(messages) - 1, -1, -1)
         if isinstance(messages[i], HumanMessage)),
        -1,
    )


def _current_question(messages):
    idx = _last_human_index(messages)
    if idx < 0:
        return "", []
    question = messages[idx].content
    evidence = "\n\n".join(
        m.content for m in messages[idx + 1:]
        if isinstance(m, ToolMessage) and isinstance(m.content, str)
    )
    return question if isinstance(question, str) else "", evidence


def conversation_context(messages, limit=6):
    idx = _last_human_index(messages)
    if idx < 0:
        return []
    out = []
    for m in messages[:idx]:
        if not isinstance(m.content, str) or not m.content:
            continue
        if isinstance(m, HumanMessage):
            out.append({"role": "访客", "content": m.content})
        elif isinstance(m, AIMessage):
            out.append({"role": "数字分身", "content": m.content})
    return out[-limit:]


def needs_review(messages):
    question, evidence = _current_question(messages)
    draft = next(
        (m.content for m in reversed(messages)
         if isinstance(m, AIMessage) and isinstance(m.content, str) and m.content),
        "",
    )
    reasons = []
    if not draft.strip():
        reasons.append("草稿为空")
    if EMAIL_RE.search(draft) or PHONE_RE.search(draft) or AI_RE.search(draft):
        reasons.append("红线词")
    if any(re.search(p, draft) for p in RISK_PATTERNS):
        reasons.append("具体数字/编号/日期")
    if any(p in draft for p in RISK_META_PHRASES):
        reasons.append("不确定类话术")
    if any(w in question for w in RISK_QUESTION_WORDS):
        reasons.append("问题要具体事实")
    if "工具执行失败" in evidence or "没有检索到" in evidence:
        reasons.append("工具失败或空召回")
    return bool(reasons), reasons


def usage_of(messages):
    tin = tout = 0
    for m in messages:
        meta = getattr(m, "usage_metadata", None)
        if isinstance(m, AIMessage) and meta:
            tin += meta.get("input_tokens") or 0
            tout += meta.get("output_tokens") or 0
    return tin, tout


def _seed_extra(history, seed_messages):
    """把客户端有、checkpoint 还没有的完整轮次补进来。

    只按「用户问题」序列求公共前缀：助手消息可能被流式拼接或审核改过，
    逐字比容易误判；用户问题相同就视为同一轮。
    """
    seed = [
        m for m in (seed_messages or [])
        if isinstance(m, dict)
        and m.get("role") in ("user", "assistant")
        and isinstance(m.get("content"), str)
    ]
    if not seed:
        return []

    cp_users = [
        m.content.strip() for m in history
        if isinstance(m, HumanMessage) and isinstance(m.content, str)
    ]
    seed_users = [m["content"].strip() for m in seed if m["role"] == "user"]

    common = 0
    while (common < len(cp_users) and common < len(seed_users)
           and cp_users[common] == seed_users[common]):
        common += 1
    if common != len(cp_users):
        return []
    if len(seed_users) <= common:
        return []

    seen = 0
    for i, m in enumerate(seed):
        if m["role"] != "user":
            continue
        if seen == common:
            return seed[i:]
        seen += 1
    return []


def seed_messages_to_lc(seed):
    out = []
    for m in seed:
        cls = HumanMessage if m["role"] == "user" else AIMessage
        out.append(cls(content=m["content"]))
    return out


def build_tools(retrieve_fn, works):
    @tool
    async def search_resume(query: str) -> str:
        """在承佳豪的简历资料里做语义检索，返回最相关的几段原文。

        问到具体经历、项目细节、技能、数据时使用；可以用不同关键词多次检索。
        """
        q = query.strip()[:200] if isinstance(query, str) else ""
        if not q:
            return "参数错误：query 不能为空"
        try:
            chunks = await asyncio.to_thread(retrieve_fn, q)
        except Exception as e:
            return f"工具执行失败：{e}"
        if not chunks:
            return "（没有检索到超过阈值的资料，可以换个关键词再试，或按人设兜底规则回答）"
        return "\n\n".join(
            f"【资料 {i + 1}｜{c['title']}】\n{c['text']}"
            for i, c in enumerate(chunks)
        )

    @tool
    async def list_works() -> str:
        """列出个人主页上的全部作品条目（编号、类别、标题、简介、用到的工具）。

        问到「有哪些作品或项目」时使用。
        """
        return json.dumps(works, ensure_ascii=False, indent=2)

    return [search_resume, list_works]


def build_graph(tools, llm, critic_llm):
    tool_map = {t.name: t for t in tools}
    llm_with_tools = llm.bind_tools(tools)

    async def agent_node(state):
        writer = _writer()
        forced = state.get("rounds", 0) >= MAX_ROUNDS
        if forced:
            writer({"stage": "answering", "reason": "轮次用完，强制收口"})
        model = llm if forced else llm_with_tools
        resp = await model.ainvoke(state["messages"])
        if not getattr(resp, "id", None):
            resp.id = "ai-" + uuid.uuid4().hex
        return {"messages": [resp]}

    def route_after_agent(state):
        last = state["messages"][-1]
        if (state.get("rounds", 0) < MAX_ROUNDS
                and getattr(last, "tool_calls", None)):
            return "tools"
        if state.get("review_mode") == "off":
            return "end"
        return "gate"

    async def tools_node(state):
        writer = _writer()
        last = state["messages"][-1]
        out = []
        trace = list(state.get("trace", []))
        for tc in last.tool_calls:
            name = tc.get("name", "")
            args = tc.get("args") or {}
            writer({"stage": "tool", "name": name, "args": args})
            started = time.monotonic()
            name_tool = tool_map.get(name)
            if name_tool is None:
                result = f"未知工具：{name}"
            else:
                try:
                    result = await name_tool.ainvoke(args)
                    if not isinstance(result, str):
                        result = json.dumps(result, ensure_ascii=False, default=str)
                except Exception as e:
                    result = f"工具执行失败：{e}"
            ms = int((time.monotonic() - started) * 1000)
            trace.append({"name": name, "args": args, "ms": ms, "chars": len(result)})
            writer({"stage": "tool_done", "name": name, "ms": ms,
                    "chars": len(result)})
            out.append(ToolMessage(content=result, tool_call_id=tc["id"], name=name))
        return {"messages": out, "rounds": state.get("rounds", 0) + 1,
                "trace": trace}

    async def gate_node(state):
        writer = _writer()
        mode = state.get("review_mode") or "risk"
        if mode == "always":
            reasons = ["always"]
        else:
            risky, reasons = needs_review(state["messages"])
            if not risky:
                writer({"stage": "critic_skip", "reasons": []})
                return {"skip_review": True}
        writer({"stage": "critic_start", "reasons": reasons})
        return {"skip_review": False}

    def route_after_gate(state):
        return "end" if state.get("skip_review") else "critic"

    async def critic_node(state):
        writer = _writer()
        started = time.monotonic()
        question, evidence = _current_question(state["messages"])
        draft_msg = next(
            (m for m in reversed(state["messages"])
             if isinstance(m, AIMessage) and isinstance(m.content, str)
             and m.content),
            None,
        )
        draft = draft_msg.content if draft_msg else ""
        reviews = list(state.get("reviews", []))

        if not draft.strip():
            reviews.append({
                "ok": False,
                "issues": ["草稿为空"],
                "changed": False,
                "ignoredRewrite": False,
                "parseError": False,
                "ms": int((time.monotonic() - started) * 1000),
                "draftChars": 0,
                "answerChars": 0,
                "usage": {"in": 0, "out": 0},
            })
            writer({"stage": "critic_done", "ok": False, "changed": False,
                    "issues": ["草稿为空"]})
            return {"reviews": reviews}

        payload = json.dumps({
            "question": question,
            "context": conversation_context(state["messages"]),
            "draft": draft,
            "tool_evidence": evidence[-8000:],
        }, ensure_ascii=False)
        resp = await critic_llm.ainvoke([
            SystemMessage(content=CRITIC_PROMPT),
            HumanMessage(content=payload),
        ])
        text = resp.content if isinstance(resp.content, str) else str(resp.content)
        data = parse_json(text)
        if data is None:
            ok = False
            issues = ["审核输出不是合法 JSON，保留草稿"]
            answer = draft
            ignored_rewrite = False
            parse_error = True
        else:
            ok = bool(data.get("ok"))
            issues = [str(x) for x in (data.get("issues") or [])]
            answer, ignored_rewrite = choose_answer(draft, data)
            parse_error = False

        meta = getattr(resp, "usage_metadata", None) or {}
        usage = {
            "in": meta.get("input_tokens") or 0,
            "out": meta.get("output_tokens") or 0,
        }
        changed = answer.strip() != draft.strip()
        reviews.append({
            "ok": ok,
            "issues": issues,
            "changed": changed,
            "ignoredRewrite": ignored_rewrite,
            "parseError": parse_error,
            "ms": int((time.monotonic() - started) * 1000),
            "draftChars": len(draft),
            "answerChars": len(answer),
            "usage": usage,
        })
        writer({
            "stage": "critic_done",
            "ok": ok,
            "changed": changed,
            "ignoredRewrite": ignored_rewrite,
            "issues": issues,
            "ms": reviews[-1]["ms"],
            "draftChars": len(draft),
            "answerChars": len(answer),
        })

        result = {"reviews": reviews}
        if changed:
            # 同一个 id 替换草稿，避免 checkpoint 里留下「草稿 + 定稿」两份助手消息
            result["messages"] = [AIMessage(content=answer, id=draft_msg.id)]
        return result

    graph = StateGraph(AgentState)
    graph.add_node("agent", agent_node)
    graph.add_node("tools", tools_node)
    graph.add_node("gate", gate_node)
    graph.add_node("critic", critic_node)
    graph.add_edge(START, "agent")
    graph.add_conditional_edges(
        "agent", route_after_agent,
        {"tools": "tools", "gate": "gate", "end": END})
    graph.add_edge("tools", "agent")
    graph.add_conditional_edges(
        "gate", route_after_gate,
        {"critic": "critic", "end": END})
    graph.add_edge("critic", END)
    return graph


class MultiAgentService:
    def __init__(self, app, stack, checkpoint_path, system_prompt):
        self.app = app
        self._stack = stack
        self.checkpoint_path = str(checkpoint_path)
        self.system_prompt = system_prompt
        self._locks = {}
        self._locks_guard = asyncio.Lock()

    async def close(self):
        await self._stack.aclose()

    async def _lock_for(self, thread_id):
        async with self._locks_guard:
            lock = self._locks.get(thread_id)
            if lock is None:
                lock = asyncio.Lock()
                self._locks[thread_id] = lock
            return lock

    async def _history(self, config):
        snap = await self.app.aget_state(config)
        return snap.values.get("messages", []) or []

    async def stream_turn(self, *, query, thread_id, review_mode="risk",
                          seed_messages=None):
        config = {
            "configurable": {"thread_id": thread_id},
            "recursion_limit": 50,
        }
        started = time.monotonic()

        async with await self._lock_for(thread_id):
            before = await self._history(config)
            extra = _seed_extra(before, seed_messages)
            msgs = []
            if not before:
                msgs.append(SystemMessage(content=self.system_prompt))
            msgs.extend(seed_messages_to_lc(extra))
            msgs.append(HumanMessage(content=query))

            state_input = {
                "messages": msgs,
                "rounds": 0,
                "trace": [],
                "reviews": [],
                "review_mode": review_mode if review_mode in ("off", "risk", "always") else "risk",
                "skip_review": False,
            }

            streamed_chars = 0
            try:
                async for mode, chunk in self.app.astream(
                    state_input,
                    config=config,
                    stream_mode=["messages", "custom"],
                ):
                    if mode == "custom":
                        yield ("stage", dict(chunk))
                        continue
                    if mode != "messages":
                        continue
                    msg, meta = chunk
                    if meta.get("langgraph_node") != "agent":
                        continue
                    text = msg.content
                    if isinstance(text, str) and text:
                        streamed_chars += len(text)
                        yield ("delta", text)
            except Exception as e:
                yield ("error", f"{type(e).__name__}: {e}")
                return

            state = await self.app.aget_state(config)
            messages = state.values.get("messages", []) or []
            new_messages = messages[len(before):]
            reply = next(
                (m.content for m in reversed(messages)
                 if isinstance(m, AIMessage) and isinstance(m.content, str)
                 and m.content),
                "",
            )
            tin, tout = usage_of(new_messages)
            reviews = state.values.get("reviews", []) or []
            for r in reviews:
                usage = r.get("usage") or {}
                tin += usage.get("in") or 0
                tout += usage.get("out") or 0

            usage = {"in": tin, "out": tout}
            yield ("usage", usage)
            yield ("final", reply)
            yield ("done", {
                "thread_id": thread_id,
                "review_mode": state.values.get("review_mode"),
                "checkpointBefore": len(before),
                "checkpointAfter": len(messages),
                "trace": state.values.get("trace", []) or [],
                "review": reviews[-1] if reviews else {},
                "reply": reply,
                "streamedChars": streamed_chars,
                "usage": usage,
                "sec": round(time.monotonic() - started, 1),
            })


async def create_multi_agent(*, model, api_key, base_url, system_prompt,
                             retrieve_fn, works, checkpoint_path):
    checkpoint_path = Path(checkpoint_path)
    checkpoint_path.parent.mkdir(parents=True, exist_ok=True)
    stack = AsyncExitStack()
    try:
        saver = await stack.enter_async_context(
            AsyncSqliteSaver.from_conn_string(str(checkpoint_path)))
        tools = build_tools(retrieve_fn, works)
        llm = ChatOpenAI(
            model=model,
            api_key=api_key,
            base_url=base_url,
            temperature=0.7,
            max_tokens=800,
            timeout=60,
            stream_usage=True,
        )
        critic_llm = ChatOpenAI(
            model=model,
            api_key=api_key,
            base_url=base_url,
            temperature=0,
            max_tokens=700,
            timeout=60,
        )
        graph = build_graph(tools, llm, critic_llm)
        app = graph.compile(checkpointer=saver)
        return MultiAgentService(app, stack, checkpoint_path, system_prompt)
    except Exception:
        await stack.aclose()
        raise
