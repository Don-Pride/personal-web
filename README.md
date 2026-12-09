# 承佳豪个人主页 · 数字分身

一个「简约高级 / 黑白 / 瑞士网格极简解构版式 / 移动端适配」的个人主页，带一个接入大模型的数字分身后端。分身答的是简历和作品集里的真实内容：检索走本地索引 + 重排，对话支持普通问答与 Agent 工具调用两种模式。

## 三套后端，各管一段

| 形态 | 入口 | 说明 |
| --- | --- | --- |
| 线上（EdgeOne Pages） | `edge-functions/api/chat.js`、`chat/stream.js`、`chat/agent/stream.js` | 云函数代理到 Dify 云端知识库（向量检索 + qwen3-rerank）。普通聊天走固定检索；Agent 模式代理 Dify Agent 应用，工具调用在 Dify 侧执行 |
| 本地基线（3000） | `server.js`，可选 `server.local.js` | 零依赖 Node 实现，做移植前的对照基线；`server.local.js`（含本地 RAG / Agent，被 gitignore）不进仓库 |
| 本地成品（8001） | `py-service/app.py` | Python FastAPI 成品：本地检索（双阈值对齐 Dify）+ Agent 工具调用 + token 级流式 + 邮箱护栏 |

技术栈：纯 HTML/CSS/JS 前端（无框架、无构建）；Node 内置模块基线；Python 3.12 + FastAPI + openai SDK；检索用百炼 `text-embedding-v4`（1024 维）+ `qwen3-rerank`；生成用 DeepSeek。

线上环境变量（在 EdgeOne 控制台配置，不进仓库）：`DIFY_API_KEY`（Chatflow 应用）、`DIFY_AGENT_API_KEY`（Agent 应用）、`DIFY_API_URL`（可选，默认 `https://api.dify.ai/v1`）。

## 快速开始

### 1. 配置密钥

```powershell
Copy-Item .env.example .env
```

填两项（`.env` 不进 Git，也不会暴露给浏览器）：

- `DEEPSEEK_API_KEY`：对话生成
- `DASHSCOPE_API_KEY`：本地流水线的 embedding / rerank（只有跑 local-rag 脚本和 8001 检索时才需要）

### 2. 起本地成品（8001，推荐）

```bat
cd py-service
start.bat          :: 默认 8001；start.bat 8002 可换端口
stop.bat           :: 停服
```

首次运行需要 `uv sync` 装依赖。启动后访问 <http://127.0.0.1:8001>。

### 2.1 或用 Docker 起 8001

```powershell
# 先停掉本机 8001 上的 py-service，再在仓库根执行
docker compose -f py-service/docker-compose.yml up -d --build
docker compose -f py-service/docker-compose.yml logs -f   # 看启动日志
docker compose -f py-service/docker-compose.yml down      # 停
```

镜像只含代码和静态页；`.env`、`.doc/`、`local-rag/cache/embeddings.json` 都是运行时只读挂载。改简历后重跑 `02-index` 重建索引即可生效，不需要重建镜像。

### 3. 起 Node 基线（3000，可选）

```powershell
node server.js
```

访问 <http://127.0.0.1:3000>。

## 接口（8001、Node 基线与线上同契约）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查：模型名、索引是否就绪、分段数 |
| POST | `/api/chat` | 普通问答（固定检索），一次返回 |
| POST | `/api/chat/stream` | 普通问答 SSE 流式 |
| POST | `/api/chat/agent` | Agent 模式（工具循环），一次返回 |
| POST | `/api/chat/agent/stream` | Agent 模式 SSE 流式：`stage`（工具开始/结束/回答中）→ `delta` → `usage` → `final` → `[DONE]` |
| POST | `/api/chat/multi-agent/stream` | 多 Agent SSE 流式：`thread_id` 续聊 + `review=off/risk/always` 审核；阶段额外含 `critic_start/done/skip`，最终答案以 `final` 为准 |

Agent 工具有两个：`search_resume`（付费检索简历分段）和 `list_works`（免费返回静态作品列表）。最多 3 轮，强制收口后必须直接作答。所有回答出口都过邮箱护栏：非兜底回复里出现未授权邮箱会被整句剥离。线上 Agent 代理的是 Dify Agent 应用，工具是 Dify 侧的知识检索，不在这两个里。

多 Agent 接口用 LangGraph + SQLite checkpoint 保存每个 `thread_id` 的状态，进程重启后仍可续聊；`review=risk` 只在数字/编号等高风险回答上追加 critic 审核。React 版前端在 `react-chat/`，构建产物同步到 `react-preview/`；本地（localhost/内网 IP）访问才启用多 Agent 与审核开关，线上 `/react-preview/` 的 Agent 模式走 Dify 代理。

## Agent 使用口径与成本

默认走固定检索，Agent 只在「列全作品、比较作品、跨简历与作品清单、多步查证」时开；普通事实、寒暄、隐私题不走 Agent。Agent 开关默认关闭，最多 3 轮工具、单次模型调用 60s 超时。

2026-12-09 本地 6 题同题对照（`deepseek-v4-flash`，单次样本）：

| 指标 | Agent | 固定检索 |
|---|---|---|
| 逐题通过 | 6/6 | 4/6 |
| 平均耗时 | 5.0s | 4.9s |
| 总 token / 题 | 5,215 | 2,628 |
| 总 token 倍数 | 约 2.0× | 1× |

线上 Dify 的实际 token 以控制台日志为准；上表是本地同题、同模型的口径，用来看相对成本。稳定净收益是跨源题：作品编号只存在于 `list_works` 的返回里，固定检索拿不到；Agent 用 `search_resume → list_works` 答出 W-03。常规题固定检索够用，所以 Agent 不默认开；金额按 DeepSeek 控制台单价乘 token，不用固定人民币数。

## 检索与评测

- `rag.html`：检索过程可视化（向量召回 → 重排 → 阈值），含与 Dify 的对照
- `eval.html`：评测案例页（14 题检索、10 题答案红线、6 题 Agent 对照）
- `local-rag/`：完整的离线流水线，按站号排列
  - `00-env` → `01-chunk` → `02-index` → `03-recall` → `04-rerank` → `05-answer`：从切分到出答案
  - `06-eval` / `08-answer-eval` / `09-regress` / `10-answer-regress`：评测与回归
  - `11-regress-all`：检索 + 答案一起回归
  - `14-agent-regress` / `15-agent-vs-fixed` / `16-hybrid-eval`：Agent 回归、Agent 与固定检索对照、混合检索实验
  - `17-ci`：本地 CI 门禁，一条命令串起 11、14 和多轮上下文回归

本地 CI 用法（会真实调模型，约 0.05–0.12 元）：

```powershell
npm run ci:dry   # 只查前置：密钥、资料、索引、三份基线、8001 健康
npm run ci       # 加 --yes 实跑：检索 + 答案 + Agent + 多轮上下文
```

多轮门禁的入口在仓库里，不依赖本地 `local-rag/`；换机器或重新 clone 后也能单独跑：

```powershell
npm run ci:multiturn:dry        # 只查测试文件和 8001 的 multi_agent.ready
npm run ci:multiturn -- --yes   # 同一 thread 连问 3 轮，强制开启 critic
```

退出码：`0` 全过；`1` 有退化；`2` 前置不满足或未确认。

## 文件结构

```
personal/
├── index.html / styles.css / script.js   # 主页与聊天交互
├── rag.html / eval.html                  # 检索可视化、评测案例页
├── server.js                             # 3000 基线：静态白名单 + DeepSeek 代理
├── edge-functions/api/chat.js、chat/stream.js、chat/agent/stream.js  # 线上：代理到 Dify（普通/流式/Agent）
├── py-service/                           # 8001 成品（FastAPI）
│   ├── app.py                            # 检索 + 对话 + Agent + SSE + 邮箱护栏
│   ├── multi_agent.py                    # LangGraph 多 Agent：checkpoint + critic 审核
│   ├── test_multi_agent_eval.py          # 6 题成品接口回归
│   ├── test_multi_agent_multiturn.py     # 同一 thread 3 轮 critic 回归
│   ├── start.bat / stop.bat              # 裸机启动
│   ├── Dockerfile / docker-compose.yml   # 容器版（挂载 .env / .doc / 索引）
│   └── pyproject.toml
├── react-chat/                           # React 19 + Vite 前端（Agent/审核开关、thread 续聊）
├── react-preview/                        # react-chat 的构建产物（/react-preview/ 预览）
├── scripts/ci-multiturn.mjs              # 仓库内的多轮门禁入口（不依赖 local-rag/）
├── local-rag/                            # 离线索引、评测、回归、CI（本地专用）
├── .doc/                                 # 人设（system.md）、简历、评测记录（不进 Git）
├── .env.example
└── package.json
```

## 安全说明

- API Key 只放 `.env`（被 gitignore），服务端读取，前端拿不到。
- `.doc/`（含简历联系方式和答案基线）不进 Git，避免被静态站点直接下载。
- 静态服务只走白名单文件，不挂载项目根目录；线上敏感资料只存在 Dify 知识库。
- 人设分三份：`.doc/system.md` 是本地版（作品清单走 `list_works` 工具）；`system.dify-agent.md`、`system.dify-chatflow.md` 是线上两份（自带作品清单，Chatflow 版另有知识库上下文变量），改完要重新粘进 Dify 并发布。
