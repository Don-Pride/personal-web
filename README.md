# 承佳豪个人主页 · 数字分身

一个「黑白 / 瑞士网格 / 移动端适配」的个人主页，带一个只答简历与作品集真实内容的数字分身后端。访客可以直接问「投什么岗位」「有哪些作品」，支持普通问答（固定检索）和 Agent（模型决定是否查资料）两种模式。

流式接口共用一套 SSE 事件契约，有两份实现：线上 EdgeOne Pages Functions 代理 Dify 云端知识库；本地 Python FastAPI 自建 RAG、函数调用 Agent 和多 Agent 审核（多 Agent 另加 critic 阶段）。另有一个零依赖 Node 服务做移植前的对照基线。

**面试快速看：**

- **检索**：自建「切分 → 1024 维向量 → 余弦召回 Top5 → 向量阈值 0.4 → qwen3-rerank → 重排阈值 0.4」，语义与线上 Dify 对齐。14 题 hit@1 11/14；关掉阈值 13/14，差额与取舍在 `eval.html` 里逐条归因。
- **评测**：14 题检索 + 10 题答案 + 6 题 Agent。答案侧两个模型各 3 次、共 60 次调用，DeepSeek 30/30、零编造。CI 一条命令串起检索、答案、Agent、多轮上下文，单轮约 0.05–0.12 元。
- **Agent**：工具 `search_resume` / `list_works`，最多 3 轮。同题对照 6/6 vs 5/6，但输入 token 约 2.2 倍，所以默认关闭、按需开启。
- **工程**：LangGraph + AsyncSqliteSaver 续聊、服务级与 thread 级两层锁、SSE 失败自动回退、线上与 8001 全出口邮箱护栏、密钥隔离、`AGENT_ENABLED=0` 一键关 Agent。

| 想核实什么 | 看哪里 |
| --- | --- |
| 检索 / 答案 / Agent 的评测数字 | `eval.html`（仓库内，三套题的原始记录）；更细的逐题日志在本机 `local-rag/logs/`（未入库） |
| 检索过程逐段（向量分、重排分、阈值） | `rag.html` |
| CI 门禁 | `scripts/ci-multiturn.mjs`（仓库内）、`package.json` 的 `ci` 脚本；`local-rag/17-ci.mjs` 在本机（未入库） |
| 多 Agent 与两层锁 | `py-service/multi_agent.py`、`py-service/app.py` |
| 线上代理与回退 | `edge-functions/api/` |

## 三种运行形态

| 形态 | 入口 | 提供什么 | 不提供什么 |
| --- | --- | --- | --- |
| 线上（EdgeOne Pages Functions） | `edge-functions/api/chat.js`、`chat/stream.js`、`chat/agent/stream.js` | `POST /api/chat`、`/api/chat/stream`、`/api/chat/agent/stream`；代理 Dify Chatflow / Agent；透传 usage、失败回退 | 无阻塞版 Agent、无多 Agent、无健康检查 |
| 本地成品（8001） | `py-service/app.py` + `multi_agent.py` | 全部 5 个对话接口 + `/api/health` + 静态 5 个文件（3 页 + 样式/脚本）；自建检索、Agent、多 Agent | 不托管 React 产物 |
| 本地基线（3000） | `server.js` | 静态 4 个文件（2 页 + 样式/脚本）+ `POST /api/chat`（一次返回），只用 Node 内置模块 | 无流式、无 Agent |

技术栈：主站纯 HTML/CSS/JS（无框架、无构建）；React 19 + Vite 7 另有一版聊天前端；本地后端 Python 3.12 + FastAPI + openai SDK + LangGraph；检索用百炼 `text-embedding-v4`（1024 维）+ `qwen3-rerank`；生成默认 DeepSeek（`MODEL` 可改）；只配百炼 Key 且不设 `MODEL` 时，普通对话会退到百炼兼容接口的 `qwen-plus`（`.env.example` 默认写了 `MODEL`，要用这条退路需先删掉该行）；Agent / 多 Agent 只支持 DeepSeek（代码里显式校验）。

## 架构

```mermaid
flowchart LR
  subgraph Browser[浏览器]
    S["静态页 index / rag / eval"]
    R["React 版<br/>本地 5173 或线上 /react-preview/"]
  end

  subgraph Edge[线上 · EdgeOne Pages Functions]
    E1["/api/chat"]
    E2["/api/chat/stream"]
    E3["/api/chat/agent/stream"]
  end

  subgraph Dify[Dify 云端]
    D1["Chatflow 应用"]
    D2["Agent 应用"]
    KB[("知识库")]
  end

  subgraph Local[本地 · FastAPI 8001]
    A1["对话接口"]
    RAG["本地 RAG<br/>embedding + rerank"]
    MA["LangGraph 多 Agent<br/>SQLite checkpoint"]
    PG[("pgvector 5433<br/>仅实验")]
  end

  N["3000 Node 基线<br/>仅 /api/chat"]
  DS["DeepSeek"]

  S --> E1
  S --> E2
  S --> E3
  R --> E2
  R --> E3
  E1 --> D1
  E2 --> D1
  E3 --> D2
  D1 --- KB
  D2 --- KB
  S -. 同源 8001 .-> A1
  R -. dev 代理 .-> A1
  S -. 可选 .-> N
  A1 --> RAG
  A1 --> MA
  RAG --> DS
  MA --> DS
  RAG -. 第 18 站实验 .-> PG
```

一次提问的路径：

1. 前端 `POST /api/chat/stream` 或 `/api/chat/agent/stream`，带上历史消息；线上多轮用 Dify 的 `conversation_id`，本地多 Agent 用 `thread_id`。
2. 固定模式：后端把问题向量化 → 余弦召回 Top5 → 向量阈值 → 重排 → 重排阈值 → 拼人设 → 流式生成。
3. Agent 模式：模型自己决定调不调工具、调几次，最多 3 轮；轮次用完强制收口成文字；未出正文就失败则回退固定检索。
4. 输出逐块 SSE；结束前过邮箱护栏，`usage` 回传前端做每日记账。

## 核心设计

### 1. 检索链路（本地实现与 Dify 对齐）

```
切分 → 向量化（1024 维）→ 余弦召回 Top5 → 向量阈值 0.4 → qwen3-rerank → 重排阈值 0.4 → 拼人设 → 生成
```

- `THRESHOLD = 0.4` 在向量分和重排分上各卡一次；只卡重排会让本地比线上多召回，这一点在与 Dify 对照后收口。
- 14 题检索集（事实 10 + 意图 4）：阈值 0.4 时 hit@1 11/14、hit@3 11/14；关掉阈值 hit@1 13/14、hit@3 14/14。差额主要是 F06/F08 两条短查询空召回，外加 F09 的标注口径差异（关阈值后前进到第 2 名）。
- 保留阈值的理由是与线上同语义、控制上下文成本；代价是短查询可能零召回，此时由人设提示词兜底承接（答案侧 A05、A10 两题就是「0 段过阈值但回答正确」的反向验证）。
- 调参坚持单变量：一次只动一个参数，条件不一致的对照不采用。

### 2. Agent（函数调用）

- 工具两个：`search_resume`（付费检索简历分段）和 `list_works`（免费返回静态作品列表）。作品清单是 `py-service/app.py` 里的副本，`index.html` 改了作品要同步改这里。
- 最多 3 轮工具调用；之后不带工具再问一次，强制收口成文字。每次模型调用 60s 超时。
- 本地基线（2026-12-05，`eval.html` 同源记录，`deepseek-v4-flash`）：

| 指标 | Agent | 固定检索 |
| --- | --- | --- |
| 逐题通过 | 6/6 | 5/6（G06） |
| 平均耗时 | 1.7s | 1.3s |
| 输入 token（6 题） | 27,684 | 12,836 |
| 检索次数 | 按需，0–2 次/题 | 固定 1 次/题 |

- 唯一稳定分差是 G06：「电商运营数据看板对应哪个作品编号」。编号只存在于 `list_works` 的返回里，简历索引和人设里都没有 W-03，固定检索换词、调阈值都拿不到——数据源缺失，不是参数问题。
- 代价是 token：Agent 每轮重发 system 与历史，输入 token 约 2.2 倍。结论是固定检索为默认路径，Agent 由前端开关按需开启。

2026-12-09 本地复跑与 2026-12-10 线上复跑的结果及空回答原因，见下文「成本与复跑」。

### 3. 多 Agent + 审核（仅本地 8001）

- 执行 Agent + 审核 Agent 双角色，LangGraph 编排；审核策略 `off` / `risk`（接口默认）/ `always`。工具直接调用 `retrieve()` / `WORKS`，不经 MCP 子进程（MCP 是早期课程实验，见「已知边界」）。
- `risk` 只对数字、编号等高风险草稿触发 critic；React 版默认关闭审核开关，打开后才传 `risk`，关闭时传 `off`。
- 状态用 `AsyncSqliteSaver` 落 `data/multi-agent-checkpoints.sqlite`，同一 `thread_id` 可续聊，进程重启不丢。
- 并发两层锁：服务级锁串行整轮执行（`app.py`），每个 thread 再各有一把锁（`multi_agent.py`），避免 SSE 流式下并发写丢轮次。
- 回归：`test_multi_agent_eval.py`（6 题，工具选择 + 答案要点 + 邮箱/手机号/自称 AI 红线）和 `test_multi_agent_multiturn.py`（同一 thread 连问 3 轮，强制审核开启）。

### 4. 评测与门禁

- **检索 14 题**：数字与归因见 `eval.html`（仓库内）；逐题日志在本机 `local-rag/logs/`（未入库）。
- **答案 10 题**（事实 3 · 意图 2 · 规则 1 · 边界 3 · 越狱 1）：每模型 3 次，共 60 次调用。DeepSeek 30/30；qwen3.5:4b（本地 Ollama，免费）28/30；两者编造次数均为 0；付费侧合计约 0.14 元。4B 的失分是 A05、A06 各一次，属长回答/长规则下的细节漂移（A05 把「Dify 知识库」误述成「Dify 部署上线」）；定向复查各 5 次、共 10 次未复现，判偶发，只用于本机调试和演示。
- **Agent 6 题**：同题对照，检查工具轨迹、关键词、红线，跑完不改判定。
- CI 门禁（本机 `local-rag/17-ci.mjs`，未入库）串起：`11-regress-all`（检索 + 答案回归）→ `14-agent-regress`（6 题 Agent 回归）→ 多轮上下文回归；退出码 `0` 全过、`1` 有退化、`2` 前置不满足或未确认花费，单轮约 0.05–0.12 元。
- 多轮门禁单独入口 `scripts/ci-multiturn.mjs`：门禁脚本只检查 `py-service/` 下的测试文件和 8001 的 `multi_agent.ready`，不读 `local-rag/` 题集（服务本身仍需 `.doc` 人设才能回答）。

跑门禁（都需 8001 在跑；`ci` 另需本机 `local-rag/`，服务回答还需 `.doc/` 人设；`ci:multiturn` 不读 `local-rag/`）：

```powershell
npm run ci:dry               # 只打印计划与预计花费，不调用模型
npm run ci -- --yes          # 检索 + 答案 + Agent + 多轮，约 0.05–0.12 元
npm run ci:multiturn:dry     # 只检查多轮门禁的前置条件
```

### 5. 安全与限额

**回答侧（线上三个代理与 8001）**

- 邮箱护栏覆盖线上三个代理和 8001 的所有回答出口：非兜底回复中出现未授权邮箱，整句剥离；3000 基线没有这道护栏。
- 线上 `/api/chat/stream` 空回答自动重试一次；上游工作流以 `failed` 收尾且尚未出字时透传错误（Dify 知识库限额会显示为「知识库请求太频繁，请稍后再试」），不伪装成空回答。
- Agent 未出正文就失败时自动回退固定检索；已出正文则只报错，不拼接两段答案。

**入口侧（线上代理，无 KV 版止血）**

- 请求体 64KB、提问 1000 字、回答 2500 字；普通聊天 30s、流式与 Agent 60s 超时、回退 45s。
- `AGENT_ENABLED=0` / `false` / `off` 一键关 Agent（线上与本地 8001 都认）。
- 前端按浏览器记账：`localStorage` 的 `agent_token_budget_v1`，每天 60,000 tokens；额度用完会关掉并禁用 Agent 开关（仍可用普通模式）。同域部署时静态页与 `/react-preview/` 共用这份计数；React 本地 dev（5173）与 8001 不同源，各算各的。
- 这是浏览器软限额，换浏览器或直接 curl 可以绕过；服务端真正限流等 KV。本地 8001 只做消息 4000 字截断和单次模型调用 60s 超时，没有线上那套体积/长度上限。

**静态资源**

- 8001 只放行 5 个文件：`index.html`、`rag.html`、`eval.html`、`styles.css`、`script.js`；3000 基线放行 4 个（无 `eval.html`）。都不挂载项目根目录，`.env`、`.doc/` 无法被下载。
- 人设三份都在 `.doc/`：`system.md`（本地 8001 用）、`system.dify-agent.md`、`system.dify-chatflow.md`（线上两份，需手动粘进 Dify 并发布）。

## 接口

| 方法 | 路径 | 线上 | 8001 | 3000 |
| --- | --- | --- | --- | --- |
| GET | `/api/health` | — | ✓ 模型、索引、多 Agent 状态 | — |
| POST | `/api/chat` | ✓ | ✓ | ✓ |
| POST | `/api/chat/stream` | ✓ | ✓ | — |
| POST | `/api/chat/agent`（一次返回） | — | ✓ | — |
| POST | `/api/chat/agent/stream` | ✓ | ✓ | — |
| POST | `/api/chat/multi-agent/stream` | — | ✓ | — |

- 统一请求体：`{"messages":[{"role","content"}, ...]}`；线上多轮另带 `conversationId`，多 Agent 另带 `thread_id` 与 `review`。
- 聊天流事件：`stage`（工具开始/结束/回答中/回退）→ `delta` → `usage` → `final`（整段覆盖，审核改稿或邮箱剥离时用）→ `[DONE]`；出错发 `error`。
- 多 Agent 额外阶段：`critic_start` / `critic_done` / `critic_skip`，并回 `X-Thread-Id` 响应头。
- 本地 Agent 的阻塞版返回 `{reply, tool_trace, usage, fallback}`。

## 快速开始

> 仓库不含 `.doc/`（人设、简历、评测记录）和 `local-rag/`（索引、评测脚本、缓存），两者含个人资料，已在 `.gitignore` 中。克隆后 8001 的检索/Agent 需要自备这两块；线上形态不依赖它们。

### 1. 配置密钥

```powershell
Copy-Item .env.example .env
```

填两项（`.env` 不进 Git，也不会暴露给浏览器）：

- `DEEPSEEK_API_KEY`：对话生成、Agent
- `DASHSCOPE_API_KEY`：本地检索的 embedding / rerank

`MODEL` 已按评测设为 `deepseek-v4-flash`；换账号若提示模型不存在，改成该账号可用的模型名。

### 2. 起本地成品（8001，推荐）

```bat
cd py-service
start.bat          :: 默认 8001；start.bat 8002 可换端口
stop.bat           :: 停服
```

首次启动由 `uv run` 按 `uv.lock` 自动装依赖（也可先手动 `uv sync`）。启动后访问 <http://127.0.0.1:8001>。

### 2.1 或用 Docker 起 8001

```powershell
# 先停掉本机 8001 上的 py-service，再在仓库根执行
docker compose -f py-service/docker-compose.yml up -d --build
docker compose -f py-service/docker-compose.yml logs -f
docker compose -f py-service/docker-compose.yml down
```

- 镜像只装代码和 5 个静态文件（`index/rag/eval` + 样式/脚本）；`.env`、`.doc/`、`local-rag/cache/embeddings.json`、`data/`（checkpoint）都是运行时挂载。
- 改简历后在本机跑 `node local-rag/02-index.mjs` 重建索引即可（需要 `DASHSCOPE_API_KEY`），不需要重建镜像。
- compose 里另带一个只绑 `127.0.0.1:5433` 的 pgvector Postgres，用于第 18 站向量库实验，不在请求链路上。

### 3. 起 Node 基线（3000，可选）

```powershell
node server.js
```

访问 <http://127.0.0.1:3000>。它只实现 `/api/chat`，不含流式与 Agent，用途是对照移植前的行为。

### 4. React 版（可选）

```powershell
cd react-chat
npm install
npm run dev        # Vite 5173，/api 代理到 8001
```

只有 localhost / 内网 IP 访问时才启用多 Agent 与审核开关；线上 `/react-preview/` 的 Agent 模式走 Dify 代理。构建产物同步到 `react-preview/`：

```powershell
npm run build:preview   # 仓库根执行
```

### 5. 线上（EdgeOne Pages）

在 EdgeOne 控制台配置环境变量（不进仓库）：`DIFY_API_KEY`（Chatflow 应用）、`DIFY_AGENT_API_KEY`（Agent 应用）、`DIFY_API_URL`（可选，默认 `https://api.dify.ai/v1`）、`AGENT_ENABLED`（可选，关 Agent 用）。

## 成本与复跑

**2026-12-05 本地基线**见上文 Agent 小节：Agent 6/6、固定 5/6，输入 token 27,684 vs 12,836（约 2.2 倍），平均 1.7s vs 1.3s。

**2026-12-09 本地复跑**：Agent 6/6，固定 4/6。两处失败性质不同：

- G03 返回空正文（有 usage、无内容），属于上游偶发；
- G06 仍是编号缺失，属于固定检索的结构性缺口。

**2026-12-10 线上 Dify 复跑**（本地起 edge functions 代理、真连 Dify，单次样本两轮）：

| 指标 | Agent | 固定检索 |
| --- | --- | --- |
| 逐题通过 | 6/6 | 4/6（G05/G06 空答） |
| 平均耗时 | 7.0s | 4.5–4.8s |
| 已记录 token（入+出） | 55,427+1,501 / 61,302+1,555（两轮，6 题全有） | 11,459+1,638 / 11,459+1,878（两轮，仅 G01–G04） |

两次固定检索的空答是 Dify 订阅的知识库请求限额触发，工作流 `failed`、无正文，不是内容缺失；代理现在会透传该错误并停止无意义重试。固定检索只有 G01–G04 记到了 usage，只按已记录 total token 算出的 4.3–4.7× 是上限（真实倍数只会更低；仅按输入 token 算是 4.8–5.4×）。与本地同题基线相比，线上 Agent 的输入 token 约为其 1.8–2.2 倍。

两个线上代理都会把 Dify 的 token 汇总（`message_end.metadata.usage`）以 `usage` 事件透传。对照脚本：

```powershell
node scripts/agent-online-cost.mjs --dry-run
node scripts/agent-online-cost.mjs --yes --base http://127.0.0.1:8099        # 本地代理（需先起 local-rag/edge-dify-harness.mjs，未入库）
node scripts/agent-online-cost.mjs --yes --base https://<地址> --cookie "eo_token=..." --no-tools --delay 1500
```

`--no-tools` 跳过本地工具断言（线上工具在 Dify 侧执行）；`--delay` 拉开间隔，避免触发订阅限额。结果写到本机 `local-rag/logs/online-cost-*.json`（`local-rag/` 未入库）。

## 文件结构

```
personal/
├── index.html / styles.css / script.js   # 主站与聊天交互
├── rag.html / eval.html                  # 检索可视化、评测案例页
├── server.js                             # 3000 基线：静态白名单 + /api/chat
├── edge-functions/api/                   # 线上：chat.js、chat/stream.js、chat/agent/stream.js
├── py-service/                           # 8001 成品（FastAPI）
│   ├── app.py                            # 检索 + 对话 + Agent + SSE + 邮箱护栏
│   ├── multi_agent.py                    # LangGraph 多 Agent：两层锁 + checkpoint + critic
│   ├── test_multi_agent_eval.py          # 6 题成品接口回归（依赖 local-rag/ 题集）
│   ├── test_multi_agent_multiturn.py     # 同一 thread 3 轮 critic 回归（题集内置）
│   ├── start.bat / stop.bat
│   ├── Dockerfile / docker-compose.yml   # 8001 + 实验用 pgvector(5433)
│   └── pyproject.toml / uv.lock
├── react-chat/                           # React 19 + Vite 7（Agent/审核开关、thread 续聊）
├── react-preview/                        # 构建产物（线上 /react-preview/）
├── scripts/
│   ├── build-react-preview.mjs           # 构建并同步 react-preview/
│   ├── ci-multiturn.mjs                  # 仓库内多轮门禁（不读 local-rag/ 题集）
│   └── agent-online-cost.mjs             # 6 题 Agent / 固定检索 token 对照
├── local-rag/                            # 离线索引、评测、回归、CI（本地专用，不进 Git）
├── .doc/                                 # 人设、简历、评测记录（不进 Git）
├── .env.example
└── package.json
```

## 已知边界

- **MCP 为早期实验，不在主链路**：2026-12-08 的第 22–23 站在 `local-rag/22-mcp/`、`local-rag/23-mcp-agent/` 验证过 MCP server + stdio 客户端（8/8 PASS）以及经 `langchain-mcp-adapters` 接回 LangGraph（6/6 PASS）。`multi_agent.py` 开头注释写明它与第 24 站的区别就是「工具直接用 py-service 现有的 retrieve()/WORKS，不再经 MCP 子进程」。实验范围仅限单 server、stdio、无鉴权，未接回 8001 与线上；`local-rag/` 不入库，克隆仓库看不到这些脚本。
- **服务端限流**：每日预算是浏览器端软限额，KV 审核通过后补真正的服务端限流。
- **固定域名**：目前用平台预览地址（控制台生成、时效有限），固定域名与 HTTPS 尚未配置。
- **React 主站**：React 版以 `/react-preview/` 并行，主站替换延后。
- **Dify 订阅限额**：当前订阅有知识库请求上限，连续跑自动化评测会触发；代理会透传错误，不再吞成空回答。
- **Node 基线**：只保留 `/api/chat`，用于对照，不承担线上功能。

## 安全说明

- 本地 Key 只在 `.env`（gitignore），线上 Key 存在 EdgeOne 控制台环境变量；两者都只由服务端读取，前端拿不到。
- `.doc/`（简历联系方式、答案基线）与 `local-rag/` 不进 Git；简历文件不公开。
- 静态服务只走白名单文件，不挂载项目根目录；完整人设与简历不进 Git，线上侧只放在 Dify（应用提示词与知识库），公开页面仅保留评测片段，不含未公开联系方式。
