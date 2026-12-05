// EdgeOne Pages Function：POST /api/chat
// 线上后端。EdgeOne Pages 静态托管不会运行 server.js，后端必须放进 /functions 目录才会被执行。
// 人设不在本文件里：线上由 Dify 平台配置，资料唯一来源是 .doc/system.md（改人设后需重新上传到 Dify 知识库）。
// API Key 从环境变量 env.DIFY_API_KEY 读取，切勿写进代码。

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

// 输出侧护栏：非兜底回答出现邮箱 → 整句剥离
// 与本地 local-rag/email-guard.mjs 同一判定逻辑；边缘运行时单独打包，没法 import 仓库里的本地文件，
// 所以这里保留一份（改动时两边一起改）。split 不用后行断言，兼容边缘运行时。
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

  // 多轮记忆：前端把 Dify 返回的 conversation_id 带回来，这里原样续上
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

  // 取最后一条用户消息作为提问（原实现直接取数组末项，末项是助手消息时会问错内容）
  const lastUser = [...cleaned].reverse().find((m) => m.role === 'user');
  const query = lastUser ? lastUser.content : '';
  if (!query) {
    return json(400, { error: 'messages 里没有用户提问' });
  }

  // 客户端编码不对（如命令行按 GBK 发中文）会解码出替换字符，这种问题检索只会得到噪音，
  // 直接拒绝，既不误导访客，也不消耗 Dify 额度
  if (query.includes('\uFFFD')) {
    console.warn('编码异常请求已拒绝，query 长度 ' + query.length);
    return json(400, { error: '问题文本编码异常，请确认客户端以 UTF-8 发送 JSON（浏览器访问最稳妥）' });
  }

  if (query.length > MAX_QUERY) {
    return json(400, { error: `消息太长了（最多 ${MAX_QUERY} 字），请精简后再发。` });
  }

  // 1. 从环境变量读取 Dify 的配置
  const difyBaseUrl = (env && env.DIFY_API_URL) || 'https://api.dify.ai/v1';
  const difyApiKey = env && env.DIFY_API_KEY;

  // 2. 检查 Key 是否存在
  if (!difyApiKey) {
    return json(500, { error: "服务端未配置 DIFY_API_KEY，请在 EdgeOne 环境变量中设置" });
  }

  // 3. 构建发给 Dify 的请求体
  const difyPayload = {
    inputs: {}, 
    query: query,
    response_mode: "blocking", 
    conversation_id: conversationId, 
    user: "web-visitor" 
  };

  // 4. 设置超时控制器（防止请求卡死）
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);

  try {
    // 5. 向 Dify 发起请求
    const upstream = await fetch(`${difyBaseUrl}/chat-messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${difyApiKey}`
      },
      body: JSON.stringify(difyPayload),
      signal: controller.signal
    });

    // 6. 解析 Dify 的返回结果
    const difyData = await upstream.json().catch(() => ({}));
    
    if (!upstream.ok) {
      const message = (difyData && difyData.message) || `Dify 返回错误: ${upstream.status}`;
      return json(502, { error: message });
    }

  // 7. 提取回答并清洗思考标签
  let reply = difyData.answer || "抱歉，没有获取到有效回复。";
  
  // 过滤掉 <think>...</think> 以及中间的思考内容（支持跨行匹配）
  reply = reply.replace(/<think[\s\S]*?<\/think>/gi, '').trim();
  
  // 如果思考过程被截断、缺失了开标签，过滤掉残留的结束标签
  reply = reply.replace(/<\/think>/gi, '').trim();
  
  // 兜底处理：万一模型只输出了思考过程，导致清洗后为空
  if (!reply) {
    reply = "抱歉，没有获取到有效回答，请稍后再试。";
  }

  // 非兜底回答里出现邮箱 → 剥离，避免联系方式被粘到普通回答末尾
  const guarded = stripUnsanctionedEmail(reply);
  if (guarded.stripped) {
    console.warn('回答含未授权邮箱，已剥离');
  }

  let replyText = guarded.text;
  if (replyText.length > MAX_REPLY) {
    replyText =
      replyText.slice(0, MAX_REPLY) +
      '\n\n（回答太长，后面的内容已省略；需要完整展开的话可以让我分点讲。）';
  }

  return json(200, {
    reply: replyText,
    conversation_id: difyData.conversation_id || '',
  });

  } catch (err) {
    const message = err && err.name === 'AbortError' ? '请求超时' : (err && err.message) || '请求 Dify 失败';
    return json(502, { error: message });
  } finally {
    clearTimeout(timer);
  }
}