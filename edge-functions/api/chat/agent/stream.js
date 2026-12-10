// EdgeOne Pages Function：POST /api/chat/agent/stream
// 线上 Agent 演示：代理到 Dify 的「Agent」应用（与普通聊天是两个应用）。
// Agent 的工具（知识检索）在 Dify 侧执行；这里只把 Dify 的 agent_thought /
// agent_message 事件翻译成前端已有的 stage / delta 协议，前端零改动。
//
// 环境变量：DIFY_AGENT_API_KEY（Agent 应用）、DIFY_API_KEY（普通聊天应用，
// 用于 Agent 失败时回退固定检索）、DIFY_API_URL（可选）。
// AGENT_ENABLED=0 / false / off 可一键关闭 Agent，不需要改代码。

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
const AGENT_TIMEOUT = 60000;
const FALLBACK_TIMEOUT = 45000;
const FALLBACK_REASON = 'Agent 暂不可用，已切换固定检索';

function isAgentDisabled(env) {
  const v = String((env && env.AGENT_ENABLED) || '').toLowerCase();
  return v === '0' || v === 'false' || v === 'off';
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function usageOf(evt) {
  const raw = (evt && evt.metadata && evt.metadata.usage) || (evt && evt.usage);
  if (!raw) return null;
  const tin = num(raw.prompt_tokens != null ? raw.prompt_tokens : raw.input_tokens);
  const tout = num(raw.completion_tokens != null ? raw.completion_tokens : raw.output_tokens);
  const total = num(raw.total_tokens) || tin + tout;
  if (!tin && !tout && !total) return null;
  return { in: tin, out: tout, total };
}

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

async function openDify(baseUrl, key, query, conversationId, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await fetch(`${baseUrl}/chat-messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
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
    if (!upstream.ok) {
      const data = await upstream.json().catch(() => ({}));
      const err = new Error((data && data.message) || `Dify 返回错误: ${upstream.status}`);
      err.status = upstream.status;
      throw err;
    }
    return { upstream, controller, timer };
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === 'AbortError') throw new Error('请求超时');
    throw err;
  }
}

function stopLaunch(launch, abort) {
  if (!launch) return;
  clearTimeout(launch.timer);
  if (abort) {
    try {
      launch.controller.abort();
    } catch (_) {}
  }
}

// 读一个 Dify 流，把 Agent / Chatflow 两种事件都翻译成前端协议。
// 出错时返回 {kind:'error'}，调用方决定是否切到固定检索。
async function pump(launch, state, send) {
  const reader = launch.upstream.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const think = makeThinkFilter();
  const reason = makeReasoningFilter();
  let buf = '';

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
          return {
            kind: 'error',
            message: evt.message || (evt.error && evt.error.message) || '上游返回错误',
          };
        }

        // Dify 的 token 汇总在 message_end.metadata.usage；只认这一处，避免把中间事件重复累加
        if (evt.event === 'message_end') {
          const usage = usageOf(evt);
          if (usage && !state.usageSent) {
            state.usageSent = true;
            send({
              usage: {
                ...usage,
                source: state.fallbackMode ? 'fallback' : 'agent',
              },
            });
          }
        }

        // 回退到 Chatflow 时不把它的 conversation_id 发给前端：
        // 两个应用 id 不通用，存进 Agent 的 key 会导致下次 Agent 请求报 Conversation Not Exists
        if (!state.fallbackMode && evt.conversation_id && !state.sentConvId) {
          state.sentConvId = evt.conversation_id;
          send({ conversation_id: state.sentConvId });
        }

        if (evt.event === 'message_end') continue;

        // 工具阶段：tool 一出现就提示「正在调用」，observation 到了再提示「工具返回」
        if (evt.event === 'agent_thought') {
          const pos = evt.position != null ? evt.position : evt.id || '0';
          const seen = state.toolSeen.get(pos) || { tool: false, done: false };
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
          state.toolSeen.set(pos, seen);
          continue;
        }

        const piece = typeof evt.answer === 'string' ? evt.answer : '';
        if (evt.event === 'message_replace' && piece) {
          state.full = piece;
          send({ final: piece });
          continue;
        }
        if (!piece) continue;

        if (evt.event === 'agent_message') {
          state.sawAgentAnswer = true;
        } else if (state.sawAgentAnswer) {
          // 已经在 agent_message 里流过了整段，这条 message 是重复的完整答案
          continue;
        }

        if (!state.answering) {
          state.answering = true;
          send({ stage: 'answering' });
        }
        const visible = reason(think(piece));
        if (visible) {
          const room = MAX_REPLY - state.full.length;
          const take = room > 0 ? visible.slice(0, room) : '';
          if (take) {
            state.full += take;
            send({ delta: take });
          }
          if (take.length < visible.length) {
            state.truncated = true;
            try {
              await reader.cancel();
            } catch (_) {}
            return { kind: 'truncated' };
          }
        }
      }
    }
    return { kind: 'done' };
  } catch (err) {
    return {
      kind: 'error',
      message:
        err && err.name === 'AbortError'
          ? '请求超时'
          : (err && err.message) || '读取上游流失败',
    };
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (isAgentDisabled(env)) {
    return json(503, { error: 'Agent 模式暂时关闭，请使用普通模式。' });
  }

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
  const agentKey = env && env.DIFY_AGENT_API_KEY;
  const chatKey = env && env.DIFY_API_KEY;
  if (!agentKey && !chatKey) {
    return json(500, { error: '服务端未配置 DIFY_AGENT_API_KEY / DIFY_API_KEY' });
  }

  let primary;
  try {
    if (!agentKey) throw new Error('服务端未配置 DIFY_AGENT_API_KEY');
    primary = await openDify(difyBaseUrl, agentKey, query, conversationId, AGENT_TIMEOUT);
    primary.fallback = false;
  } catch (err) {
    if (!chatKey) return json(502, { error: err.message || '请求 Dify Agent 失败' });
    try {
      primary = await openDify(difyBaseUrl, chatKey, query, '', FALLBACK_TIMEOUT);
      primary.fallback = true;
      console.warn('Agent 请求失败，已回退固定检索：' + (err.message || err));
    } catch (err2) {
      return json(502, {
        error: `${err.message || '请求 Dify Agent 失败'}；固定检索也失败：${err2.message || err2}`,
      });
    }
  }

  const encoder = new TextEncoder();
  let currentLaunch = primary;
  let canceled = false;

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
          ctrl.close();
        } catch (_) {}
      };

      const state = {
        full: '',
        answering: false,
        truncated: false,
        sentConvId: '',
        sawAgentAnswer: false,
        usageSent: false,
        fallbackMode: !!primary.fallback,
        toolSeen: new Map(),
      };
      let launch = primary;
      let fallbackMode = !!primary.fallback;
      let errored = false;

      if (fallbackMode) {
        send({ stage: 'fallback', reason: FALLBACK_REASON, fallback: true });
      }

      try {
        for (;;) {
          currentLaunch = launch;
          state.fallbackMode = fallbackMode;
          state.usageSent = false;
          const outcome = await pump(launch, state, send);
          stopLaunch(launch, outcome.kind === 'error');

          if (outcome.kind === 'done' || outcome.kind === 'truncated') break;
          // 浏览器主动取消会让 pump 以 AbortError 返回；此时不能再起回退
          if (canceled) break;

          // Agent 在吐正文前失败：切到普通聊天的固定检索。
          // 已经吐过正文就不再回退，避免两段答案拼在一起。
          if (!fallbackMode && !state.full && chatKey) {
            try {
              await launch.upstream.body.cancel();
            } catch (_) {}
            try {
              launch = await openDify(difyBaseUrl, chatKey, query, '', FALLBACK_TIMEOUT);
              currentLaunch = launch;
              fallbackMode = true;
              state.fallbackMode = true;
              state.usageSent = false;
              state.sawAgentAnswer = false;
              console.warn('Agent 流中断，已回退固定检索：' + outcome.message);
              send({ stage: 'fallback', reason: FALLBACK_REASON, fallback: true });
              continue;
            } catch (err2) {
              send({
                error: `${outcome.message}；固定检索也失败：${err2.message || err2}`,
              });
              errored = true;
              break;
            }
          }

          send({ error: outcome.message });
          errored = true;
          break;
        }
      } finally {
        stopLaunch(currentLaunch, true);
      }

      if (!errored && !canceled) {
        if (state.truncated) {
          send({ delta: '\n\n（回答太长，后面的内容已省略；需要完整展开的话可以让我分点讲。）' });
        }
        const guarded = stripUnsanctionedEmail(state.full);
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
      canceled = true;
      stopLaunch(currentLaunch, true);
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
