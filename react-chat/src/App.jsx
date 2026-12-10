import { useEffect, useRef, useState } from 'react';
import MessageList from './components/MessageList.jsx';
import Composer from './components/Composer.jsx';
import { streamChat, streamAgent, streamMultiAgent, isLocalBackend } from './api.js';

const initialMessages = [
  {
    id: 1,
    role: 'bot',
    local: true,
    content: '嗨，我是承佳豪的数字分身。关于我的求职方向、项目、技能或合作意向，都可以问我。',
  },
];

const STORAGE_KEY = 'react_chat_history';
const THREAD_KEY = 'react_chat_thread';

// 与 static 版 script.js 共用同一个每日 Agent 预算（同域 localStorage 一起算）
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

function agentTokensLeft() {
  return Math.max(0, AGENT_DAILY_TOKEN_LIMIT - loadAgentBudget().used);
}

function addAgentUsage(usage) {
  if (!usage) return agentTokensLeft();
  const total = Number(usage.total) || (Number(usage.in) || 0) + (Number(usage.out) || 0);
  if (!total) return agentTokensLeft();
  const b = loadAgentBudget();
  b.used += total;
  try {
    localStorage.setItem(AGENT_BUDGET_KEY, JSON.stringify(b));
  } catch (_) {}
  console.info('[chat] Agent 今日已用 tokens', b.used);
  return agentTokensLeft();
}

function newThreadId() {
  return crypto.randomUUID?.() ?? 'web-' + Date.now() + '-' + Math.random().toString(16).slice(2);
}

function loadThreadId() {
  try {
    const stored = sessionStorage.getItem(THREAD_KEY);
    if (stored) return stored;
    const created = newThreadId();
    sessionStorage.setItem(THREAD_KEY, created);
    return created;
  } catch (_) {
    return newThreadId();
  }
}

function loadStoredMessages() {
  try {
    const arr = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '[]');
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (m) =>
        m &&
        (m.role === 'user' || m.role === 'bot') &&
        typeof m.content === 'string' &&
        typeof m.id === 'number'
    );
  } catch (_) {
    return [];
  }
}

function agentStageText(ev) {
  if (ev.stage === 'tool') {
    const q = ev.args && ev.args.query ? '：' + ev.args.query : '';
    return '正在调用「' + (ev.name === 'list_works' ? '作品清单' : '资料检索') + '」' + q + '…';
  }
  if (ev.stage === 'tool_done') return '工具返回 ' + ev.chars + ' 字，继续思考…';
  if (ev.stage === 'answering') return '正在组织回答…';
  if (ev.stage === 'critic_start') return '正在审核回答…';
  if (ev.stage === 'critic_done') {
    return ev.changed ? '审核已修改回答，正在收尾…' : '审核通过';
  }
  if (ev.stage === 'critic_skip') return '风险较低，跳过审核';
  if (ev.stage === 'fallback') return (ev.reason || 'Agent 暂不可用，已切换固定检索') + '…';
  return '思考中…';
}

export default function App() {
  const [messages, setMessages] = useState(() => [
    initialMessages[0],
    ...loadStoredMessages(),
  ]);
  const [isLoading, setIsLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [stage, setStage] = useState('');
  const [agentMode, setAgentMode] = useState(false);
  const [criticMode, setCriticMode] = useState(false);
  const [threadId, setThreadId] = useState(loadThreadId);
  const [agentLeft, setAgentLeft] = useState(agentTokensLeft);
  const budgetExhausted = agentLeft <= 0;
  const nextId = useRef(Math.max(99, ...messages.map((m) => m.id)) + 1);

  function recordUsage(usage) {
    const next = addAgentUsage(usage);
    setAgentLeft(next);
    if (next <= 0) setAgentMode(false);
  }

  useEffect(() => {
    try {
      const stored = messages.filter((m) => !m.local && !m.error);
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    } catch (_) {}
  }, [messages]);

  function setBotContent(botId, content) {
    setMessages((prev) =>
      prev.map((m) => (m.id === botId ? { ...m, content } : m))
    );
  }

  function resetConversation() {
    if (isLoading) return;
    setMessages(initialMessages);
    setPending(false);
    setStage('');
    const nextThread = newThreadId();
    setThreadId(nextThread);
    try {
      sessionStorage.removeItem(STORAGE_KEY);
      sessionStorage.setItem(THREAD_KEY, nextThread);
    } catch (_) {}
  }

  async function handleSend(question) {
    if (isLoading) return;
    if (agentMode && agentLeft <= 0) {
      setAgentMode(false);
      return;
    }

    const useAgent = agentMode;
    const userMsg = { id: nextId.current++, role: 'user', content: question };
    const nextMessages = [...messages, userMsg];
    setMessages(nextMessages);
    setIsLoading(true);
    setPending(true);
    setStage(useAgent ? '思考中…' : '');

    const ctrl = new AbortController();
    const idleLimit = useAgent ? 120000 : 60000;
    let timer = null;
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(() => ctrl.abort(), idleLimit);
    };
    bump();

    let reply = '';
    let botId = null;

    try {
      const history = nextMessages
        .filter((m) => !m.local && !m.error)
        .map((m) => ({ role: m.role === 'bot' ? 'assistant' : 'user', content: m.content }));

      const localAgent = useAgent && isLocalBackend;
      const request = localAgent ? streamMultiAgent : useAgent ? streamAgent : streamChat;
      await request(history, {
        signal: ctrl.signal,
        threadId: localAgent ? threadId : undefined,
        review: localAgent ? (criticMode ? 'risk' : 'off') : undefined,
        onStage: (ev) => {
          bump();
          setStage(agentStageText(ev));
        },
        onUsage: useAgent ? recordUsage : undefined,
        onStart: () => {
          setPending(false);
          setStage('');
        },
        onDelta: (delta) => {
          bump();
          reply += delta;
          if (botId == null) {
            botId = nextId.current++;
            const id = botId;
            setMessages((prev) => [...prev, { id, role: 'bot', content: reply }]);
          } else {
            setBotContent(botId, reply);
          }
        },
        onFinal: (text) => {
          bump();
          reply = text;
          setPending(false);
          setStage('');
          if (botId == null) {
            botId = nextId.current++;
            const id = botId;
            setMessages((prev) => [...prev, { id, role: 'bot', content: reply }]);
          } else {
            setBotContent(botId, reply);
          }
        },
      });

      if (!reply) throw new Error('返回为空');
    } catch (err) {
      if (botId == null) {
        const content =
          err.name === 'AbortError'
            ? '服务响应超时，请稍后重试。'
            : err.status
              ? err.message
              : '服务暂时不可用，请稍后再试。';
        setMessages((prev) => [
          ...prev,
          { id: nextId.current++, role: 'bot', content, error: true },
        ]);
      } else {
        console.warn('[chat] 流中断，保留已收到的内容：', err);
      }
    } finally {
      clearTimeout(timer);
      setIsLoading(false);
      setPending(false);
      setStage('');
    }
  }

  return (
    <main className="page">
      <p className="page__eyebrow">React 重写 · {isLocalBackend ? '多 Agent' : 'Agent'}</p>
      <h1 className="page__title">数字分身</h1>
      <div className="chat__panel">
        <MessageList messages={messages} pending={pending} stageText={stage} />
        <div className="chat__modes">
          <label className="chat__agent" htmlFor="chatAgentToggle">
            <input
              id="chatAgentToggle"
              className="chat__agent-box"
              type="checkbox"
              checked={agentMode}
              onChange={(e) => setAgentMode(e.target.checked)}
              disabled={isLoading || budgetExhausted}
            />
            <span className="chat__agent-label">Agent 模式</span>
            <span className="chat__agent-desc">
              {budgetExhausted
                ? '今日额度已用完，明天再试（仍可用普通模式）'
                : '模型自己决定查不查资料 · 今日剩余约 ' + Math.round(agentLeft / 1000) + 'k tokens'}
            </span>
          </label>
          {agentMode && isLocalBackend && (
            <label className="chat__agent" htmlFor="chatCriticToggle">
              <input
                id="chatCriticToggle"
                className="chat__agent-box"
                type="checkbox"
                checked={criticMode}
                onChange={(e) => setCriticMode(e.target.checked)}
                disabled={isLoading}
              />
              <span className="chat__agent-label">回答审核</span>
              <span className="chat__agent-desc">数字/编号等高风险时多一道审核</span>
            </label>
          )}
        </div>
        <Composer onSend={handleSend} disabled={isLoading} />
        <p className="chat__hint">
          我会记住本次对话的上下文；想重新开始，点
          <button className="chat__hint-link" type="button" onClick={resetConversation}>
            开始新对话
          </button>
          。
        </p>
      </div>
    </main>
  );
}
