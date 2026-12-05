// EdgeOne Pages Function：POST /api/chat/stream（流式版 /api/chat）
// 与 chat.js 并列：同一套校验和护栏，区别只在 Dify 用 response_mode:"streaming"，
// 把上游增量转成统一格式 data: {"delta":"..."}，最后 data: [DONE]。
// 前端 script.js 已按这个协议读取；SSE 不可用时它会自动回退到 /api/chat。
// 邮箱护栏收尾时如果改写了整段，补发 data: {"final":"改后全文"} 让前端覆盖已上屏文字。

const FALLBACK_MARK = '抱歉，关于这个问题我目前还没有学习到';
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

// 与 chat.js 同一判定逻辑的又一份拷贝（边缘函数按文件独立打包）；
// 改规则时 chat.js、本文件、local-rag/email-guard.mjs 三处一起改。split 不用后行断言。
function stripUnsanctionedEmail(text) {
  if (!text || text.includes(FALLBACK_MARK) || !EMAIL_RE.test(text)) {
    return { text, stripped: false };
  }
  const kept = (text.match(/[^。！？!?\n]+[。！？!?\n]?/g) || [text]).filter((s) => !EMAIL_RE.test(s));
  const out = kept.join('').replace(/\n{3,}/g, '\n\n').trim();
  return { text: out || FALLBACK_MARK + '。', stripped: true };
}

// 去掉 <think>…</think> 思考段；流式下一个标签可能被切在两块之间，所以要带状态机
function makeThinkFilter() {
  let prev = 'text'; // text | tag | inside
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
          if (prev !== 'inside') out += tag; // 非思考标签原样保留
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
      // prev === 'inside' 时丢弃思考内容
    }
    return out;
  };
}

// Dify 的思考模型会在流开头塞「<!--dify-deepseek-reasoning--> + 思考全文 + 换行」，再接正文，
// 且没有结束标记（2026-12-01 连跑 5 次抓包实测）。吞掉开头这一份，正文原样透传。
const REASONING_TAG = '<!--dify-deepseek-reasoning-->';

function makeReasoningFilter() {
  let state = 'start'; // start | swallow | pass
  let probe = '';
  return function push(chunk) {
    if (state === 'pass') return chunk;
    probe += chunk;
    if (state === 'start') {
      const s = probe.replace(/^\s+/, '');
      if (!s) return '';
      if (REASONING_TAG.startsWith(s)) return ''; // 标记还没收全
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

// 无存储版防护（KV 审核通过前）：来源校验、体积上限、提问长度上限、回答截断。
// 只能止血：挡不住换 IP 或直接 curl 的刷取，真正的频率限制要等 KV。
const MAX_BODY = 64 * 1024;
const MAX_QUERY = 1000;
const MAX_REPLY = 2500;

function originAllowed(origin) {
  try {
    const host = new URL(origin).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host.endsWith('.edgeone.cool');
  } catch (_) {
    return false;
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  // 只拦「带了且不对」的 Origin：浏览器跨站调用会被挡，Safari 等不发 Origin 的场景不受影响
  const origin = request.headers.get('origin') || '';
  if (origin && !originAllowed(origin)) {
    return json(403, { error: '来源不受信任' });
  }

  const raw = await request.text().catch(() => '');
  if (!raw) {
    return json(400, { error: '请求体为空' });
  }
  if (new TextEncoder().encode(raw).length > MAX_BODY) {
    return json(413, { error: '请求体过大，请精简对话内容' });
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch (_) {
    return json(400, { error: '请求体不是合法的 JSON' });
  }

  // 多轮记忆：前端把 Dify 返回的 conversation_id 带回来，这里原样续上；
  // 没有就开新会话
  const conversationId =
    body && typeof body.conversationId === 'string' ? body.conversationId.slice(0, 64) : '';

  const messages = body && body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return json(400, { error: 'messages 不能为空' });
  }

  const cleaned = messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));

  if (cleaned.length === 0) {
    return json(400, { error: '没有可用的消息内容' });
  }

  const lastUser = [...cleaned].reverse().find((m) => m.role === 'user');
  const query = lastUser ? lastUser.content : '';
  if (!query) {
    return json(400, { error: 'messages 里没有用户提问' });
  }

  if (query.includes('\uFFFD')) {
    console.warn('编码异常请求已拒绝，query 长度 ' + query.length);
    return json(400, { error: '问题文本编码异常，请确认客户端以 UTF-8 发送 JSON（浏览器访问最稳妥）' });
  }

  if (query.length > MAX_QUERY) {
    return json(400, { error: `消息太长了（最多 ${MAX_QUERY} 字），请精简后再发。` });
  }

  const difyBaseUrl = (env && env.DIFY_API_URL) || 'https://api.dify.ai/v1';
  const difyApiKey = env && env.DIFY_API_KEY;
  if (!difyApiKey) {
    return json(500, { error: '服务端未配置 DIFY_API_KEY，请在 EdgeOne 环境变量中设置' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);

  let upstream;
  try {
    upstream = await fetch(`${difyBaseUrl}/chat-messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${difyApiKey}`,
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
            // 新会话时 Dify 在这里下发 conversation_id，补发给前端保存；
            // 必须放在 answer 判空之前（首条消息事件可能只带 id）
            if (evt.conversation_id && !sentConvId) {
              sentConvId = evt.conversation_id;
              send({ conversation_id: sentConvId });
            }
            const piece = typeof evt.answer === 'string' ? evt.answer : '';
            if (!piece) continue;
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
                // 达到上限就断开上游，让 Dify 停止继续生成，省额度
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
          console.warn('回答含未授权邮箱，已剥离');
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
