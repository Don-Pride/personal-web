async function streamEvents(url, messages, opts = {}) {
  const { signal, onDelta, onFinal, onStage, onUsage, onStart, threadId, review } = opts;
  const body = { messages };
  if (threadId) body.thread_id = threadId;
  if (review) body.review = review;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const err = new Error(data.error || data.detail || 'HTTP ' + res.status);
    err.status = res.status;
    throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let finalText = null;
  let started = false;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    let end;
    while ((end = buf.indexOf('\n\n')) !== -1) {
      const event = buf.slice(0, end);
      buf = buf.slice(end + 2);

      const line = event.split('\n').find((l) => l.startsWith('data: '));
      if (!line) continue;
      const payload = line.slice(6);

      if (payload === '[DONE]') return finalText;

      let data;
      try {
        data = JSON.parse(payload);
      } catch (_) {
        continue;
      }
      if (data.error) throw new Error(data.error);

      if (data.stage && onStage) onStage(data);
      if (data.usage && onUsage) onUsage(data.usage);
      if (typeof data.delta === 'string' && data.delta) {
        if (!started) {
          started = true;
          if (onStart) onStart();
        }
        onDelta(data.delta);
      }
      if (typeof data.final === 'string') {
        finalText = data.final;
        if (onFinal) onFinal(data.final);
      }
    }
  }

  return finalText;
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/;
const PRIVATE_LAN = /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/;

export const isLocalBackend =
  typeof window !== 'undefined' &&
  (LOOPBACK.test(window.location.hostname) || PRIVATE_LAN.test(window.location.hostname));

export function streamChat(messages, opts) {
  return streamEvents('/api/chat/stream', messages, opts);
}

export function streamAgent(messages, opts) {
  return streamEvents('/api/chat/agent/stream', messages, opts);
}

export function streamMultiAgent(messages, opts) {
  return streamEvents('/api/chat/multi-agent/stream', messages, opts);
}
