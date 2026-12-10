// B4：线上 / 本地 Agent 与固定检索的 token 对照（同 6 题，流式接口）
// 跑法：
//   node scripts/agent-online-cost.mjs --dry-run
//   node scripts/agent-online-cost.mjs --yes
//   node scripts/agent-online-cost.mjs --yes --base https://<预览域名> --cookie "eo_token=..."
// 说明：
//   - 本地 8001 直接可跑；线上必须先部署新版 edge functions（透传 usage）
//   - 线上 Agent 的工具由 Dify 执行，题集里的 expectTools 只在本地校验
//   - 真正调用会花钱；不加 --yes 只打印计划并退出 2
import fs from 'node:fs';
import path from 'node:path';

const DIR = import.meta.dirname;
const ROOT = path.resolve(DIR, '..');
const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const YES = args.includes('--yes');
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : '';
};

const BASE = (flag('--base') || process.env.AGENT_BASE || 'http://127.0.0.1:8001').replace(/\/$/, '');
const COOKIE = flag('--cookie') || process.env.EO_COOKIE || '';
const SET_PATH = path.resolve(ROOT, flag('--set') || 'local-rag/agent-eval-set.json');
// 连续打 Dify 时偶发空回答（工作流抖动），加一点间隔更稳
const DELAY = Number(flag('--delay') || 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const isLocal = /^(https?:\/\/)?(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:|$|\/)/.test(
  BASE
);
// Dify 代理的工具名由 Dify 决定，不能按 local-rag 的 search_resume / list_works 校验
const CHECK_TOOLS = isLocal && !args.includes('--no-tools');

let set;
try {
  set = JSON.parse(fs.readFileSync(SET_PATH, 'utf8'));
} catch (e) {
  console.error('读不到题集：' + SET_PATH + '\n' + e.message);
  process.exit(2);
}

function checkAnswer(item, reply) {
  const flat = reply.replace(/\s+/g, '');
  const miss = [];
  for (const group of item.mustContainAny || []) {
    if (!group.some((k) => flat.includes(k.replace(/\s+/g, '')))) miss.push(group.join(' / '));
  }
  return miss;
}

// 流式读一条回答：正文、usage、工具阶段、回退标记、首字时间
async function readSse(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let answer = '';
  let usage = null;
  let fallback = false;
  const tools = [];
  let firstDeltaMs = null;
  const t0 = Date.now();

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const line = raw.split('\n').find((l) => l.startsWith('data: '));
      if (!line) continue;
      const p = line.slice(6);
      if (p === '[DONE]') continue;
      let o;
      try {
        o = JSON.parse(p);
      } catch {
        continue;
      }
      if (o.error) throw new Error(o.error);
      if (o.stage === 'fallback') fallback = true;
      if (o.stage === 'tool' && o.name) tools.push(o.name);
      if (o.usage) usage = o.usage;
      if (o.delta) {
        if (firstDeltaMs === null) firstDeltaMs = Date.now() - t0;
        answer += o.delta;
      }
      if (typeof o.final === 'string') answer = o.final;
    }
  }
  return { answer, usage, tools, fallback, firstDeltaMs: firstDeltaMs ?? Date.now() - t0 };
}

async function ask(pathname, query) {
  const headers = { 'Content-Type': 'application/json' };
  if (COOKIE) headers.Cookie = COOKIE;
  const res = await fetch(BASE + pathname, {
    method: 'POST',
    headers,
    body: JSON.stringify({ messages: [{ role: 'user', content: query }] }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg = text.slice(0, 120);
    try {
      msg = JSON.parse(text).error || msg;
    } catch {}
    throw new Error('HTTP ' + res.status + ' ' + msg);
  }
  return readSse(res);
}

function toolCheck(item, tools) {
  // 线上工具名属于 Dify（knowledge_base_search 等），只在本地按题集校验
  if (!CHECK_TOOLS) return { miss: [], extra: [] };
  const miss = (item.expectTools || []).filter((t) => !tools.includes(t));
  const extra =
    (item.expectTools || []).length === 0 && !item.anyToolsAllowed && tools.length ? tools : [];
  return { miss, extra };
}

if (!YES && !DRY) {
  console.log('会用云端模型（Agent × 6 题 + 固定 × 6 题），确认后加 --yes：');
  console.log('  node scripts/agent-online-cost.mjs --yes');
  console.log('  线上：加 --base <预览域名>（需要新版 edge functions），预览要鉴权时再加 --cookie');
  process.exit(2);
}

if (DRY) {
  let up = false;
  try {
    const headers = COOKIE ? { Cookie: COOKIE } : {};
    const r = await fetch(BASE + '/api/health', { headers, signal: AbortSignal.timeout(5000) });
    up = r.ok;
    if (isLocal && !up) {
      // 线上预览没有 /api/health，属正常；本地连不上才提示
    }
  } catch {}
  console.log('计划（dry-run，不调用模型）');
  console.log('  目标：' + BASE + '（' + (isLocal ? '本地' : '线上') + '，' + (up ? '可连通' : '未探到 /api/health') + '）');
  console.log('  题集：' + SET_PATH);
  console.log('  题目：' + set.items.length + ' 题 × 2（agent / fixed）');
  for (const it of set.items) {
    console.log('  ' + it.id + '  期望工具 [' + ((it.expectTools || []).join(',') || '无') + ']  ' + it.query);
  }
  process.exit(isLocal && !up ? 2 : 0);
}

const q = (n) => (n == null ? '-' : String(n));
const rows = [];

for (const item of set.items) {
  let agent;
  {
    const t = Date.now();
    try {
      const r = await ask('/api/chat/agent/stream', item.query);
      agent = { ok: true, ms: Date.now() - t, ...r, missKeys: checkAnswer(item, r.answer) };
    } catch (e) {
      agent = { ok: false, ms: Date.now() - t, err: e.message, answer: '', tools: [], missKeys: [] };
    }
  }

  let fixed;
  {
    if (DELAY) await sleep(DELAY);
    const t = Date.now();
    try {
      const r = await ask('/api/chat/stream', item.query);
      fixed = { ok: true, ms: Date.now() - t, ...r, missKeys: checkAnswer(item, r.answer) };
    } catch (e) {
      fixed = { ok: false, ms: Date.now() - t, err: e.message, answer: '', missKeys: [] };
    }
  }

  const at = toolCheck(item, agent.tools || []);
  const passes = (x, tcheck) =>
    x.ok && !x.missKeys.length && !(tcheck.miss || []).length && !(tcheck.extra || []).length;
  const aPass = passes(agent, at);
  const fPass = passes(fixed, { miss: [], extra: [] });

  const tok = (u) => (u ? u.in + '/' + u.out : '-');
  console.log(
    '  ' + item.id +
    '  Agent ' + (aPass ? 'PASS' : 'FAIL') + ' ' + (agent.ms / 1000).toFixed(1) + 's' +
    ' tok:' + tok(agent.usage) +
    ' 工具:' + ((agent.tools || []).join(' → ') || '-') +
    (agent.fallback ? ' [回退]' : '') +
    '  |  固定 ' + (fPass ? 'PASS' : 'FAIL') + ' ' + (fixed.ms / 1000).toFixed(1) + 's' +
    ' tok:' + tok(fixed.usage)
  );
  for (const k of agent.missKeys || []) console.log('        - Agent 缺要点 ' + k);
  for (const k of fixed.missKeys || []) console.log('        - 固定 缺要点 ' + k);
  for (const k of at.miss || []) console.log('        - Agent 缺工具 ' + k);
  for (const k of at.extra || []) console.log('        - Agent 多调工具 ' + k);
  if (!agent.ok) console.log('        - Agent 失败 ' + agent.err);
  if (!fixed.ok) console.log('        - 固定失败 ' + fixed.err);

  rows.push({ id: item.id, query: item.query, agent, fixed, aPass, fPass });
}

const sum = (fn) => rows.reduce((s, r) => s + fn(r), 0);
const aIn = sum((r) => (r.agent.usage ? r.agent.usage.in : 0));
const aOut = sum((r) => (r.agent.usage ? r.agent.usage.out : 0));
const fIn = sum((r) => (r.fixed.usage ? r.fixed.usage.in : 0));
const fOut = sum((r) => (r.fixed.usage ? r.fixed.usage.out : 0));
const aMs = sum((r) => r.agent.ms);
const fMs = sum((r) => r.fixed.ms);

console.log('\n汇总（' + rows.length + ' 题，' + (isLocal ? '本地 8001' : '线上 ' + BASE) + '）：');
console.log(
  '  Agent  PASS ' + rows.filter((r) => r.aPass).length + '/' + rows.length +
  '  总耗时 ' + (aMs / 1000).toFixed(1) + 's  平均 ' + (aMs / rows.length / 1000).toFixed(1) + 's' +
  '  输入 ' + aIn + ' tok / 输出 ' + aOut + ' tok' +
  '  回退 ' + rows.filter((r) => r.agent.fallback).length + ' 题'
);
console.log(
  '  固定   PASS ' + rows.filter((r) => r.fPass).length + '/' + rows.length +
  '  总耗时 ' + (fMs / 1000).toFixed(1) + 's  平均 ' + (fMs / rows.length / 1000).toFixed(1) + 's' +
  '  输入 ' + fIn + ' tok / 输出 ' + fOut + ' tok'
);
if (aIn + aOut > 0 && fIn + fOut > 0) {
  console.log('  token 倍数：Agent ≈ ' + ((aIn + aOut) / (fIn + fOut)).toFixed(2) + '× 固定');
}

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
const logsDir = path.join(ROOT, 'local-rag', 'logs');
fs.mkdirSync(logsDir, { recursive: true });
const outFile = path.join(logsDir, 'online-cost-' + stamp + '.json');
fs.writeFileSync(
  outFile,
  JSON.stringify(
    {
      createdAt: new Date().toISOString(),
      base: BASE,
      local: isLocal,
      summary: {
        agent: { pass: rows.filter((r) => r.aPass).length, ms: aMs, tokIn: aIn, tokOut: aOut },
        fixed: { pass: rows.filter((r) => r.fPass).length, ms: fMs, tokIn: fIn, tokOut: fOut },
      },
      items: rows,
    },
    null,
    2
  ),
  'utf8'
);
console.log('明细：' + outFile);
