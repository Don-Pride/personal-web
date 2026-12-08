// 生成可随静态站点一起部署的 React 预览包：react-preview/
// 跑法：npm run build:preview
// 现有主页、云函数、EdgeOne 构建配置都不动；预览地址 /react-preview/
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const reactDir = path.join(root, 'react-chat');
const distDir = path.join(reactDir, 'dist');
const outDir = path.join(root, 'react-preview');

const isWin = process.platform === 'win32';
const runNpm = (args) =>
  isWin
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm ' + args.join(' ')], { cwd: reactDir, stdio: 'inherit' })
    : spawnSync('npm', args, { cwd: reactDir, stdio: 'inherit' });

if (!fs.existsSync(path.join(reactDir, 'node_modules'))) {
  const install = runNpm(['ci']);
  if (install.error || install.status !== 0) {
    console.error('安装 React 依赖失败');
    process.exit(install.status ?? 1);
  }
}

const build = runNpm(['run', 'build']);
if (build.error) {
  console.error('启动构建失败：' + build.error.message);
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error('构建完成但 dist/index.html 不存在，停止同步');
  process.exit(1);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.cpSync(distDir, outDir, { recursive: true });

const files = [];
for (const entry of fs.readdirSync(outDir, { recursive: true, withFileTypes: true })) {
  if (entry.isFile()) files.push(path.relative(outDir, entry.parentPath ? path.join(entry.parentPath, entry.name) : entry.name));
}
console.log(`react-preview 已生成：${files.length} 个文件`);
for (const f of files) console.log('  ' + f);
