// EdgeOne Pages Function：POST /api/chat/agent/stream
// 线上 Agent 演示：代理到 Dify 的「Agent」应用（与普通聊天是两个应用）。
// Agent 的工具（知识检索）在 Dify 侧执行；这里只把 Dify 的 agent_thought /
// agent_message 事件翻译成前端已有的 stage / delta 协议，前端零改动。
//
// 环境变量：DIFY_AGENT_API_KEY（Agent 应用的 API 密钥）。
// 人设、知识库、作品清单都在 Dify，代码里不放提示词，也不放简历。

// 与 chat.js / chat/stream.js 同一判定逻辑的第三份拷贝（边缘函数按文件独立打包）；
// 改规则时 chat.js、chat/stream.js、本文件、local-rag/email-guard.mjs 四处一起改。
const FALLBACK_MARK = '抱歉，关于这个问题我目前还没有学习到';
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

function stripUnsanctionedEmail(text) {
  if (!text || text.includes(FALLBACK_MARK) || !EMAIL_RE.test(text)) {
    return { text, stripped: false };
  }
  const kept = (text.match(/[^。！？!?\n]+[。！？!?\n]?/g) || [text]).filter((s) => !EMAIL_RE.test(s));
  const out = kept.join('').replace(/\n{3,}/g, '\n\n').trim();
  return { text: out || FALLBACK_MARK + '。', stripped: true };
}

// 去掉 <think>…</think>；标签可能被切在两块之间，带状态机
function makeThinkFilter() {
  let prev = 'text';
  let tag = '';
  return function push(chunk) {
    let out = '';
    for (const ch of chunk) {
      if (prev === 'tag') {
        tag += ch;
        if (ch !== '>') continue;
        const t = tag.toLowerCase();
        if (t.startsWith('</think')) prev = 'text';
        else if (t.startsWith('<think')) prev = 'inside';
        else {
          if (prev !== 'inside') out += tag;
          prev = prev === 'inside' ? 'inside' : 'text';
        }
        tag = '';
        continue;
      }
      if (ch === '<') {
        tag = '<';
        prev = 'tag';
        continue;
      }
      if (prev === 'text') out += ch;
    }
    return out;
  };
}

// Dify 思考模型可能在流开头塞「<!--dify-deepseek-reasoning--> + 思考全文 + 换行」
const REASONING_TAG = '<!--dify-deepseek-reasoning-->';

function makeReasoningFilter() {
  let state = 'start';
  let probe = '';
  return function push(chunk) {
    if (state === 'pass') return chunk;
    probe += chunk;
    if (state === 'start') {
      const s = probe.replace(/^\s+/, '');
      if (!s) return '';
      if (REASONING_TAG.startsWith(s)) return '';
      if (!s.startsWith(REASONING_TAG)) {
        state = 'pass';
        const out = probe;
        probe = '';
        return out;
      }
      state = 'swallow';
      probe = s.slice(REASONING_TAG.length);
    }
    const nl = /\r?\n/.exec(probe);
    if (!nl) return '';
    state = 'pass';
    const out = probe.slice(nl.index + nl[0].length);
    probe = '';
    return out;
  };
}

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

const MAX_BODY = 64 * 1024;
const MAX_QUERY = 1000;
const MAX_REPLY = 2500;

function toolArgs(toolInput) {
  if (!toolInput) return {};
  if (typeof toolInput === 'object') return toolInput;
  try {
    const parsed = JSON.parse(toolInput);
    return parsed && typeof parsed === 'object' ? parsed : { input: String(toolInput) };
  } catch (_) {
    return { input: String(toolInput) };
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  const raw = await request.text().catch(() => '');
  if (!raw) return json(400, { error: '请求体为空' });
  if (new TextEncoder().encode(raw).length > MAX_BODY) {
    return json(413, { error: '请求体过大，请精简对话内容' });
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch (_) {
    return json(400, { error: '请求体不是合法的 JSON' });
  }

  const conversationId =
    body && typeof body.conversationId === 'string' ? body.conversationId.slice(0, 64) : '';

  const messages = body && body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return json(400, { error: 'messages 不能为空' });
  }

  const cleaned = messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));

  if (cleaned.length === 0) return json(400, { error: '没有可用的消息内容' });

  const lastUser = [...cleaned].reverse().find((m) => m.role === 'user');
  const query = lastUser ? lastUser.content : '';
  if (!query) return json(400, { error: 'messages 里没有用户提问' });

  if (query.includes('\uFFFD')) {
    console.warn('编码异常请求已拒绝，query 长度 ' + query.length);
    return json(400, { error: '问题文本编码异常，请确认客户端以 UTF-8 发送 JSON（浏览器访问最稳妥）' });
  }
  if (query.length > MAX_QUERY) {
    return json(400, { error: `消息太长了（最多 ${MAX_QUERY} 字），请精简后再发。` });
  }

  const difyBaseUrl = (env && env.DIFY_API_URL) || 'https://api.dify.ai/v1';
  const difyAgentKey = env && env.DIFY_AGENT_API_KEY;
  if (!difyAgentKey) {
    return json(500, { error: '服务端未配置 DIFY_AGENT_API_KEY，请在 EdgeOne 环境变量中设置' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);

  let upstream;
  try {
    upstream = await fetch(`${difyBaseUrl}/chat-messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${difyAgentKey}`,
      },
      body: JSON.stringify({
        inputs: {},
        query,
        response_mode: 'streaming',
        conversation_id: conversationId,
        user: 'web-visitor',
      }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const message = err && err.name === 'AbortError' ? '请求超时' : (err && err.message) || '请求 Dify 失败';
    return json(502, { error: message });
  }

  if (!upstream.ok) {
    clearTimeout(timer);
    const data = await upstream.json().catch(() => ({}));
    const message = (data && data.message) || `Dify 返回错误: ${upstream.status}`;
    return json(502, { error: message });
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8');
  const think = makeThinkFilter();
  const reason = makeReasoningFilter();

  const stream = new ReadableStream({
    async start(ctrl) {
      let closed = false;
      const send = (obj) => {
        if (!closed) ctrl.enqueue(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n'));
      };
      const finish = () => {
        if (closed) return;
        closed = true;
        try {
          ctrl.enqueue(encoder.encode('data: [DONE]\n\n'));
        } catch (_) {}
        ctrl.close();
      };

      const reader = upstream.body.getReader();
      let buf = '';
      let full = '';
      let errored = false;
      let truncated = false;
      let sentConvId = '';
      let answering = false;
      // Dify Agent 先按 agent_message 分片流正文，结束时再发一条带完整答案的 message 事件
      let sawAgentAnswer = false;
      // Dify 的 agent_thought 对同一次工具调用会重复下发（observation 逐步补全），按 position 去重
      const toolSeen = new Map();

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });

          let idx;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const payloadStr = line.slice(5).trim();
            if (!payloadStr || payloadStr === '[DONE]') continue;

            let evt;
            try {
              evt = JSON.parse(payloadStr);
            } catch (_) {
              continue;
            }
            if (evt.event === 'error' || evt.error) {
              errored = true;
              send({ error: evt.message || (evt.error && evt.error.message) || '上游返回错误' });
              break;
            }

            if (evt.conversation_id && !sentConvId) {
              sentConvId = evt.conversation_id;
              send({ conversation_id: sentConvId });
            }

            // 工具阶段：tool 一出现就提示「正在调用」，observation 到了再提示「工具返回」
            if (evt.event === 'agent_thought') {
              const pos = evt.position != null ? evt.position : evt.id || '0';
              const seen = toolSeen.get(pos) || { tool: false, done: false };
              if (evt.tool && !seen.tool) {
                seen.tool = true;
                const args = toolArgs(evt.tool_input);
                send({ stage: 'tool', name: evt.tool, args });
              }
              const obs = typeof evt.observation === 'string' ? evt.observation : '';
              if (obs && !seen.done) {
                seen.done = true;
                send({ stage: 'tool_done', chars: obs.length });
              }
              toolSeen.set(pos, seen);
              continue;
            }

            // Agent 正文：agent_message / message 都可能带 answer；
            // message_replace 表示上游整段替换（如内容审核），直接覆盖已上屏内容
            const piece = typeof evt.answer === 'string' ? evt.answer : '';
            if (evt.event === 'message_replace' && piece) {
              full = piece;
              send({ final: piece });
              continue;
            }
            if (!piece) continue;

            if (evt.event === 'agent_message') {
              sawAgentAnswer = true;
            } else if (sawAgentAnswer) {
              // 已经在 agent_message 里流过了整段，这条 message 是重复的完整答案
              continue;
            }

            if (!answering) {
              answering = true;
              send({ stage: 'answering' });
            }
            const visible = reason(think(piece));
            if (visible) {
              const room = MAX_REPLY - full.length;
              const take = room > 0 ? visible.slice(0, room) : '';
              if (take) {
                full += take;
                send({ delta: take });
              }
              if (take.length < visible.length) {
                truncated = true;
                try {
                  await reader.cancel();
                } catch (_) {}
                break;
              }
            }
          }
          if (errored || truncated) break;
        }
      } catch (err) {
        send({ error: (err && err.message) || '读取上游流失败' });
        errored = true;
      } finally {
        clearTimeout(timer);
      }

      if (!errored) {
        if (truncated) {
          send({ delta: '\n\n（回答太长，后面的内容已省略；需要完整展开的话可以让我分点讲。）' });
        }
        const guarded = stripUnsanctionedEmail(full);
        if (guarded.stripped) {
          console.warn('Agent 回答含未授权邮箱，已剥离');
          send({ final: guarded.text });
        }
        if (!guarded.text) {
          send({ delta: '抱歉，没有获取到有效回答，请稍后再试。' });
        }
      }
      finish();
    },
    cancel() {
      clearTimeout(timer);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
