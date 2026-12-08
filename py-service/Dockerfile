# 构建上下文是仓库根（personal/），因为 app.py 运行时读根下的 .doc/ 和 local-rag/cache/。
# 镜像里只放代码和静态页；密钥、人设、简历、索引都在运行时只读挂载（见 docker-compose.yml）。
#
# 构建：docker compose -f py-service/docker-compose.yml build
# 或：  docker build -f py-service/Dockerfile -t personal-py:local .
#
# 基础镜像走 1ms.run 镜像站：Docker Hub 直连在这里会超时。
# 换回官方源只需把下一行改回 python:3.12-slim。
FROM docker.1ms.run/library/python:3.12-slim

# 国内装依赖走阿里云镜像（与 pyproject 的 index 一致）
ENV PYTHONUNBUFFERED=1 \
    PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/ \
    PIP_TRUSTED_HOST=mirrors.aliyun.com \
    UV_LINK_MODE=copy

RUN pip install --no-cache-dir uv

WORKDIR /app/py-service

# 依赖层单独缓存：只有 pyproject / uv.lock 变了才重装
COPY py-service/pyproject.toml py-service/uv.lock ./
RUN uv sync --frozen --no-dev

COPY py-service/app.py py-service/multi_agent.py ./

# 静态页：app.py 的白名单只有这五个文件
COPY index.html styles.css script.js rag.html eval.html /app/

EXPOSE 8001
# 直接用 venv 里的 uvicorn，运行时不再让 uv 解析依赖
CMD ["/app/py-service/.venv/bin/uvicorn", "app:app", "--app-dir", "/app/py-service", "--host", "0.0.0.0", "--port", "8001"]
