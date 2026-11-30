'use strict';

(() => {
  const messagesEl = document.getElementById('chatMessages');
  const formEl = document.getElementById('chatForm');
  const inputEl = document.getElementById('chatInput');
  const sendBtn = document.getElementById('chatSend');

  // 对话历史（不含 system，system 由后端注入）
  const history = [];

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

  function appendFallback() {
    const bubble = createMsgEl('bot');
    bubble.classList.add('msg__bubble--fallback');
    bubble.appendChild(document.createTextNode('这个问题超出我的知识范围。为避免误导，建议直接邮件联系我 '));
    const link = document.createElement('a');
    link.className = 'msg__link';
    link.href = 'mailto:wx1393492137@163.com';
    link.textContent = 'wx1393492137@163.com';
    bubble.appendChild(link);
    bubble.appendChild(document.createTextNode('。'));
  }

  // 读 SSE：按空行切开每个事件，每条形如 data: {"delta": "..."}
  // 可选 data.final：服务端在收尾时若改写了整段（如邮箱护栏），用它覆盖已上屏的内容
  async function readSse(res, onDelta, onFinal) {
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
        if (data.delta) onDelta(data.delta);
        if (typeof data.final === 'string' && onFinal) onFinal(data.final);
        if (data.usage) console.log('[chat] tokens', data.usage);
      }
    }
  }

  async function sendQuestion(text) {
    const question = text.trim();
    if (!question) return;
    if (sendBtn.disabled) return;

    // 用户消息
    const userBubble = createMsgEl('user');
    userBubble.textContent = question;
    inputEl.value = '';
    history.push({ role: 'user', content: question });

    setLoading(true);
    const loadingBubble = appendLoading();

    let botBubble = null;
    const beginBubble = () => {
      if (!botBubble) {
        if (loadingBubble.isConnected) loadingBubble.parentElement.remove();
        botBubble = createMsgEl('bot');
      }
      return botBubble;
    };

    // 没有流式接口的后端（如 Node 版）走这里：一次性拿整段
    async function fallbackChat() {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history }),
      });
      const data = await res.json().catch(() => ({}));
      if (loadingBubble.isConnected) loadingBubble.parentElement.remove();
      if (!res.ok) {
        console.warn('[chat] 请求失败：', (data && data.error) || res.status);
        appendFallback();
        return;
      }
      const reply = (data && data.reply) || '';
      history.push({ role: 'assistant', content: reply });
      appendBotText(reply);
    }

    try {
      const res = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history }),
      });

      const isSse =
        res.ok && res.body && (res.headers.get('content-type') || '').includes('text/event-stream');

      if (!isSse) {
        await fallbackChat();
        return;
      }

      let reply = '';
      await readSse(
        res,
        (delta) => {
          reply += delta;
          beginBubble().textContent = reply;
          scrollToBottom();
        },
        // final：服务端收尾改写了整段（邮箱护栏剥离），以它为准
        (finalText) => {
          reply = finalText;
          beginBubble().textContent = reply;
          scrollToBottom();
        }
      );

      if (!reply) throw new Error('流式返回为空');
      history.push({ role: 'assistant', content: reply });
    } catch (err) {
      console.warn('[chat] 失败：', err);
      // 已经吐出一部分就保留，别把用户看到的内容抹掉
      if (!botBubble) {
        if (loadingBubble.isConnected) loadingBubble.parentElement.remove();
        appendFallback();
      }
    } finally {
      setLoading(false);
      inputEl.focus();
    }
  }

  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    sendQuestion(inputEl.value);
  });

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
