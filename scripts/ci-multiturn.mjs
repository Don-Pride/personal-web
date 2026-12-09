// 可随仓库走的多轮上下文门禁：只依赖运行中的 8001，不依赖 local-rag/ 与 .doc
// 跑法：
//   npm run ci:multiturn:dry          # 只查前置，不调模型
//   npm run ci:multiturn -- --yes     # 实跑 3 轮（会产生模型费用）
//   npm run ci:multiturn -- --yes --url=http://127.0.0.1:8002
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const pyService = path.join(root, 'py-service');
const testFile = path.join(pyService, 'test_multi_agent_multiturn.py');
const args = process.argv.slice(2);
const YES = args.includes('--yes');
const DRY = args.includes('--dry-run');
const urlArg = args.find((a) => a.startsWith('--url='));
const BASE = (
  urlArg
    ? urlArg.slice('--url='.length)
    : process.env.MULTI_AGENT_URL || 'http://127.0.0.1:8001'
).replace(/\/$/, '');

let health = null;
try {
  const res = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(3000) });
  if (res.ok) health = await res.json().catch(() => ({}));
} catch {
  health = null;
}

const ready = health?.multi_agent?.ready === true;
const testExists = fs.existsSync(testFile);

console.log('多轮上下文门禁');
console.log('----------------------------------------------');
console.log((testExists ? '  ok   ' : '  MISS ') + '测试文件 py-service/test_multi_agent_multiturn.py');
console.log(
  (health ? '  ok   ' : '  MISS ') +
    '8001 健康 ' +
    BASE +
    (health ? '' : '  → 先启动 8001，或用 --url 指定')
);
console.log(
  (ready ? '  ok   ' : '  MISS ') +
    'multi_agent.ready' +
    (ready ? '' : '  → ' + (health?.multi_agent?.error || '多 Agent 未就绪'))
);

if (!testExists || !health || !ready) {
  console.log('\n前置条件不满足，未调用模型。');
  process.exit(2);
}

if (DRY) {
  console.log('\n前置检查通过；--dry-run 不执行。真正跑：');
  console.log('  npm run ci:multiturn -- --yes');
  process.exit(0);
}

if (!YES) {
  console.log('\n将用同一 thread 连问 3 轮并强制开启 critic，预计 3 次问答调用。');
  console.log('确认请加 --yes：');
  console.log('  npm run ci:multiturn -- --yes');
  process.exit(2);
}

console.log('\n========== 多轮上下文回归 ==========');
const started = Date.now();
const res = spawnSync('uv', ['run', 'test_multi_agent_multiturn.py'], {
  stdio: 'inherit',
  cwd: pyService,
  env: { ...process.env, MULTI_AGENT_URL: BASE },
});
const sec = ((Date.now() - started) / 1000).toFixed(1);

if (res.error) {
  console.error('\n启动 uv 失败：' + res.error.message);
  console.error('请先安装 uv：https://docs.astral.sh/uv/');
  process.exit(2);
}

const code = res.status === null ? 2 : res.status;
console.log('---------- 多轮上下文回归：退出码 ' + code + '，' + sec + 's ----------');
console.log(
  '结果：' + (code === 0 ? '无退化' : code === 1 ? '有退化' : '前置不满足或执行失败')
);
process.exit(code);
