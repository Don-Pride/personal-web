'use strict';

(() => {
  const messagesEl = document.getElementById('chatMessages');
  const formEl = document.getElementById('chatForm');
  const inputEl = document.getElementById('chatInput');
  const sendBtn = document.getElementById('chatSend');
  const agentToggle = document.getElementById('chatAgentToggle');

  // 每日 Agent 预算：没有 KV 之前只做「按浏览器」的软限额，
  // 与 react-chat 共用同一个 localStorage key（同域下两边一起算）。
  const AGENT_BUDGET_KEY = 'agent_token_budget_v1';
  const AGENT_DAILY_TOKEN_LIMIT = 60000;

  function todayKey() {
    const d = new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  function loadAgentBudget() {
    try {
      const raw = JSON.parse(localStorage.getItem(AGENT_BUDGET_KEY) || 'null');
      if (raw && raw.date === todayKey() && typeof raw.used === 'number') return raw;
    } catch (_) {}
    return { date: todayKey(), used: 0 };
  }

  function saveAgentBudget(b) {
    try {
      localStorage.setItem(AGENT_BUDGET_KEY, JSON.stringify(b));
    } catch (_) {}
  }

  function agentTokensLeft() {
    return Math.max(0, AGENT_DAILY_TOKEN_LIMIT - loadAgentBudget().used);
  }

  function addAgentUsage(usage) {
    if (!usage) return;
    const total = Number(usage.total) || (Number(usage.in) || 0) + (Number(usage.out) || 0);
    if (!total) return;
    const b = loadAgentBudget();
    b.used += total;
    saveAgentBudget(b);
    updateAgentBudgetUI();
    console.log('[chat] Agent 今日已用 tokens', b.used);
  }

  function updateAgentBudgetUI() {
    if (!agentToggle) return;
    const label = agentToggle.closest('.chat__agent');
    const desc = label && label.querySelector('.chat__agent-desc');
    const left = agentTokensLeft();
    if (desc) {
      desc.textContent =
        left > 0
          ? '模型自己决定查不查资料 · 今日剩余约 ' + Math.round(left / 1000) + 'k tokens'
          : '今日额度已用完，明天再试（仍可用普通模式）';
    }
    if (left <= 0) {
      agentToggle.checked = false;
      agentToggle.disabled = true;
    } else {
      agentToggle.disabled = false;
    }
  }

  // 对话历史（不含 system，system 由后端注入）
  const history = [];

  // Dify 会话 id：存在 sessionStorage —— 同一标签页刷新后继续同一段记忆，
  // 新标签页/关掉重开就是全新对话；「开始新对话」会清掉它。
  // 普通聊天和 Agent 是两个 Dify 应用，会话 id 不通用，必须分开存，
  // 否则切模式会拿另一边的 id 去请求，报 Conversation Not Exists
  const CONV_KEY_CHAT = 'dify_chat_conversation_id';
  const CONV_KEY_AGENT = 'dify_agent_conversation_id';
  const CONV_KEY_LEGACY = 'dify_conversation_id';
  const convKey = (isAgent) => (isAgent ? CONV_KEY_AGENT : CONV_KEY_CHAT);
  function loadConversationId(isAgent) {
    try {
      sessionStorage.removeItem(CONV_KEY_LEGACY);
      return sessionStorage.getItem(convKey(isAgent)) || '';
    } catch (_) {
      return '';
    }
  }
  function saveConversationId(id, isAgent) {
    if (!id) return;
    try {
      sessionStorage.setItem(convKey(isAgent), id);
    } catch (_) {}
  }
  function clearConversationId() {
    try {
      sessionStorage.removeItem(CONV_KEY_CHAT);
      sessionStorage.removeItem(CONV_KEY_AGENT);
      sessionStorage.removeItem(CONV_KEY_LEGACY);
    } catch (_) {}
  }

  // 聊天记录也留在 sessionStorage：同一标签页刷新后连同气泡一起恢复，
  // 界面和分身的记忆保持一致；「开始新对话」连它一起清
  const HISTORY_KEY = 'chat_history';
  function loadStoredHistory() {
    try {
      const arr = JSON.parse(sessionStorage.getItem(HISTORY_KEY) || '[]');
      if (!Array.isArray(arr)) return [];
      return arr.filter(
        (m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'
      );
    } catch (_) {
      return [];
    }
  }
  function saveStoredHistory() {
    try {
      sessionStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-40)));
    } catch (_) {}
  }
  function clearStoredHistory() {
    try {
      sessionStorage.removeItem(HISTORY_KEY);
    } catch (_) {}
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function createMsgEl(role) {
    const wrap = document.createElement('div');
    wrap.className = 'msg msg--' + role;

    const avatar = document.createElement('div');
    avatar.className = 'msg__avatar';
    avatar.textContent = role === 'bot' ? '承' : '我';
    wrap.appendChild(avatar);

    const bubble = document.createElement('div');
    bubble.className = 'msg__bubble';
    wrap.appendChild(bubble);

    messagesEl.appendChild(wrap);
    scrollToBottom();
    return bubble;
  }

  function setLoading(isLoading) {
    sendBtn.disabled = isLoading;
    sendBtn.textContent = isLoading ? '回复中…' : '发送';
    inputEl.disabled = isLoading;
  }

  function appendLoading() {
    const bubble = createMsgEl('bot');
    bubble.classList.add('msg__bubble--loading');
    bubble.innerHTML = '<span></span><span></span><span></span>';
    return bubble;
  }

  function appendBotText(text) {
    const bubble = createMsgEl('bot');
    bubble.textContent = text;
  }

  // Agent 工具阶段的状态文案：回答开始前的占位，答案一到就让位
  function agentStageText(ev) {
    if (ev.stage === 'tool') {
      const q = ev.args && ev.args.query ? '：' + ev.args.query : '';
      return '正在调用「' + (ev.name === 'list_works' ? '作品清单' : '资料检索') + '」' + q + '…';
    }
    if (ev.stage === 'tool_done') return '工具返回 ' + ev.chars + ' 字，继续思考…';
    if (ev.stage === 'answering') return '正在组织回答…';
    if (ev.stage === 'fallback') return (ev.reason || 'Agent 暂不可用，已切换固定检索') + '…';
    return '思考中…';
  }

  // 请求失败（服务挂了 / 接口报错）时的提示。
  // 注意：这不是「答不上来」——内容层面的兜底由人设自己说，
  // 这里只说基础设施出问题，免得把故障伪装成「超出知识范围」。
  function appendServiceError(status) {
    const bubble = createMsgEl('bot');
    bubble.classList.add('msg__bubble--fallback');
    bubble.textContent =
      '服务暂时不可用，请稍后再试。' + (status ? '（HTTP ' + status + '）' : '');
  }

  // 看门狗：60 秒收不到任何新数据就中断，避免「回复中…」永久挂住
  const IDLE_TIMEOUT = 60000;
  function appendTimeout() {
    const bubble = createMsgEl('bot');
    bubble.classList.add('msg__bubble--fallback');
    bubble.textContent = '服务响应超时，请稍后重试。';
  }

  // 读 SSE：按空行切开每个事件，每条形如 data: {"delta": "..."}
  // 可选 data.final：服务端在收尾时若改写了整段（如邮箱护栏），用它覆盖已上屏的内容
  // 可选 data.stage：Agent 模式的工具阶段状态（正在检索 / 正在组织回答）
  async function readSse(res, onDelta, onFinal, onStage, isAgent, onUsage) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // stream: true —— 一个汉字可能被切成两半，等下一块拼上再解码
      buf += decoder.decode(value, { stream: true });

      let end;
      while ((end = buf.indexOf('\n\n')) !== -1) {
        const event = buf.slice(0, end);
        buf = buf.slice(end + 2);

        const line = event.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const payload = line.slice(6);

        if (payload === '[DONE]') return;
        const data = JSON.parse(payload);
        if (data.error) throw new Error(data.error);
        if (data.conversation_id) saveConversationId(data.conversation_id, isAgent);
        if (data.delta) onDelta(data.delta);
        if (typeof data.final === 'string' && onFinal) onFinal(data.final);
        if (data.stage && onStage) onStage(data);
        if (data.usage) {
          console.log('[chat] tokens', data.usage);
          if (onUsage) onUsage(data.usage);
        }
      }
    }
  }

  async function sendQuestion(text) {
    const question = text.trim();
    if (!question) return;
    if (sendBtn.disabled) return;

    // Agent 今日额度用完时直接拦下，不再发请求（普通模式不受影响）
    if (agentToggle && agentToggle.checked && agentTokensLeft() <= 0) {
      updateAgentBudgetUI();
      return;
    }

    // 用户消息
    const userBubble = createMsgEl('user');
    userBubble.textContent = question;
    inputEl.value = '';
    history.push({ role: 'user', content: question });
    saveStoredHistory();

    // Agent 模式：走一次性接口，模型先调工具再写答案，没有打字机效果
    const useAgent = !!(agentToggle && agentToggle.checked);

    setLoading(true);
    if (useAgent) sendBtn.textContent = '思考中…';
    const loadingBubble = appendLoading();

    // 超时看门狗：开始就计时，每收到一块数据重置一次；
    // Agent 要排队调工具，给的时间比流式宽
    const ctrl = new AbortController();
    const idleLimit = useAgent ? 120000 : IDLE_TIMEOUT;
    let idleTimer = null;
    const bumpTimeout = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => ctrl.abort(), idleLimit);
    };
    bumpTimeout();

    let botBubble = null;
    // Agent 只走到 stage 还没出答案时置 true，出错时用它判断要不要换掉占位文案
    let agentStageOnly = false;
    const beginBubble = () => {
      if (!botBubble) {
        if (loadingBubble.isConnected) loadingBubble.parentElement.remove();
        botBubble = createMsgEl('bot');
      }
      return botBubble;
    };

    // 后端没有流式接口（404，如老的 Node 版）才走这里：一次性拿整段
    async function fallbackChat() {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history, conversationId: loadConversationId(false) }),
        signal: ctrl.signal,
      });
      bumpTimeout();
      const data = await res.json().catch(() => ({}));
      if (loadingBubble.isConnected) loadingBubble.parentElement.remove();
      if (!res.ok) {
        console.warn('[chat] /api/chat 失败：', (data && data.error) || res.status);
        appendServiceError(res.status);
        return;
      }
      if (data && data.conversation_id) saveConversationId(data.conversation_id, false);
      const reply = (data && data.reply) || '';
      if (!reply) {
        appendServiceError();
        return;
      }
      history.push({ role: 'assistant', content: reply });
      saveStoredHistory();
      appendBotText(reply);
    }

    try {
      if (useAgent) {
        const res = await fetch('/api/chat/agent/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: history, conversationId: loadConversationId(true) }),
          signal: ctrl.signal,
        });
        bumpTimeout();

        const isSse =
          res.ok && res.body && (res.headers.get('content-type') || '').includes('text/event-stream');
        if (!isSse) {
          console.warn('[chat] agent 流式接口异常：', res.status);
          if (loadingBubble.isConnected) loadingBubble.parentElement.remove();
          const data = await res.json().catch(() => ({}));
          const bubble = createMsgEl('bot');
          bubble.classList.add('msg__bubble--fallback');
          if (res.status === 404) {
            bubble.textContent = 'Agent 模式只在本地服务可用（线上未启用），取消勾选后可以继续用普通模式。';
          } else {
            bubble.textContent = (data && data.error) || '服务暂时不可用，请稍后再试。';
          }
          return;
        }

        let reply = '';
        await readSse(
          res,
          (delta) => {
            bumpTimeout();
            agentStageOnly = false;
            reply += delta;
            beginBubble().textContent = reply;
            scrollToBottom();
          },
          (finalText) => {
            bumpTimeout();
            agentStageOnly = false;
            reply = finalText;
            beginBubble().textContent = reply;
            scrollToBottom();
          },
          // stage：工具阶段状态；回答一开始就让它让位
          (ev) => {
            bumpTimeout();
            agentStageOnly = !reply;
            if (!reply) {
              beginBubble().textContent = agentStageText(ev);
              scrollToBottom();
            }
          },
          true,
          addAgentUsage
        );

        if (!reply) throw new Error('流式返回为空');
        history.push({ role: 'assistant', content: reply });
        saveStoredHistory();
        return;
      }

      const res = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history, conversationId: loadConversationId(false) }),
        signal: ctrl.signal,
      });
      bumpTimeout();

      // 404 = 这个后端根本没有流式接口（如 Node 版），退回一次性接口
      if (res.status === 404) {
        await fallbackChat();
        return;
      }

      const isSse =
        res.ok && res.body && (res.headers.get('content-type') || '').includes('text/event-stream');

      // 其余非 SSE 响应都是故障：503 索引未就绪、502 检索失败、500 内部错误；
      // 服务端给了明确错误文案（如「消息太长」）就直接展示
      if (!isSse) {
        console.warn('[chat] 流式接口异常：', res.status);
        if (loadingBubble.isConnected) loadingBubble.parentElement.remove();
        const data = await res.json().catch(() => ({}));
        if (data && data.error) {
          const bubble = createMsgEl('bot');
          bubble.classList.add('msg__bubble--fallback');
          bubble.textContent = data.error;
        } else {
          appendServiceError(res.status);
        }
        return;
      }

      let reply = '';
      await readSse(
        res,
        (delta) => {
          bumpTimeout();
          reply += delta;
          beginBubble().textContent = reply;
          scrollToBottom();
        },
        // final：服务端收尾改写了整段（邮箱护栏剥离），以它为准
        (finalText) => {
          bumpTimeout();
          reply = finalText;
          beginBubble().textContent = reply;
          scrollToBottom();
        },
        undefined,
        false
      );

      if (!reply) throw new Error('流式返回为空');
      history.push({ role: 'assistant', content: reply });
      saveStoredHistory();
    } catch (err) {
      console.warn('[chat] 失败：', err);
      // 已经吐出一部分就保留，别把用户看到的内容抹掉
      if (!botBubble) {
        if (loadingBubble.isConnected) loadingBubble.parentElement.remove();
        if (err && err.name === 'AbortError') appendTimeout();
        else appendServiceError(); // 连不上服务（没启动 / 网络断），没有状态码
      } else if (agentStageOnly) {
        // Agent 只显示了工具状态、答案没来：把占位文案换成明确的失败提示
        botBubble.classList.add('msg__bubble--fallback');
        botBubble.textContent =
          err && err.name === 'AbortError' ? 'Agent 响应超时，请重试。' : 'Agent 出错了，请稍后重试。';
      }
    } finally {
      clearTimeout(idleTimer);
      setLoading(false);
      inputEl.focus();
    }
  }

  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    sendQuestion(inputEl.value);
  });

  // 开始新对话：清掉会话 id 和本地历史，恢复开场白；回复中不允许点
  const initialMessagesHtml = messagesEl.innerHTML;
  const resetBtn = document.getElementById('chatReset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      if (sendBtn.disabled) return;
      history.length = 0;
      clearConversationId();
      clearStoredHistory();
      messagesEl.innerHTML = initialMessagesHtml;
      inputEl.focus();
    });
  }

  // 恢复会话：优先问本地后端的 /api/history（SQLite 里是准的），
  // 线上 EdgeOne 没有这个接口（404）或查询失败，就退回 sessionStorage 缓存
  function renderConversation(list) {
    messagesEl.innerHTML = initialMessagesHtml;
    history.length = 0;
    list.forEach((m) => {
      history.push({ role: m.role, content: m.content });
      const bubble = createMsgEl(m.role === 'user' ? 'user' : 'bot');
      bubble.textContent = m.content;
    });
    saveStoredHistory();
  }

  async function restoreConversation() {
    if (history.length) return; // 恢复回来之前用户已经发言，不覆盖

    const convId = loadConversationId(false);
    if (convId) {
      try {
        const res = await fetch('/api/history?conversationId=' + encodeURIComponent(convId));
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          const list = (Array.isArray(data.messages) ? data.messages : []).filter(
            (m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'
          );
          if (list.length && !history.length) {
            renderConversation(list);
            return;
          }
        }
      } catch (_) {
        // 网络失败：走下面的本地缓存
      }
    }

    const stored = loadStoredHistory();
    if (stored.length && !history.length) renderConversation(stored);
  }

  restoreConversation();
  updateAgentBudgetUI();

  // 兴趣条目：点击后向数字分身发送对应问题
  const chatSection = document.getElementById('chat');
  const triggers = document.querySelectorAll('[data-question]');
  triggers.forEach((el) => {
    el.addEventListener('click', () => {
      chatSection.scrollIntoView({ behavior: 'smooth' });
      sendQuestion(el.dataset.question);
    });
  });

  // 联系方式：一键复制（优先 clipboard API，降级到临时 textarea）
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  // 复制提示 toast
  const toastEl = document.getElementById('toast');
  let toastTimer = null;
  function showToast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 1800);
  }

  document.querySelectorAll('.contact-card__copy').forEach((btn) => {
    const original = btn.textContent;
    const successMsg = btn.getAttribute('data-success') || '已复制 ✓';
    let timer = null;
    btn.addEventListener('click', async () => {
      const ok = await copyText(btn.getAttribute('data-copy') || '');
      clearTimeout(timer);
      if (ok) {
        btn.classList.add('is-copied');
        btn.textContent = successMsg;
        showToast(successMsg);
      } else {
        btn.textContent = '复制失败';
        showToast('复制失败，请手动复制');
      }
      timer = setTimeout(() => {
        btn.classList.remove('is-copied');
        btn.textContent = original;
      }, 1600);
    });
  });

})();
