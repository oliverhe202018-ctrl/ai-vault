# syntax=docker/dockerfile:1
# [任务C] AI Vault 一体化镜像
# 构建：docker build -t ai-vault:latest .
# 构建期仅需访问公共 npm registry 与 HuggingFace；镜像不包含任何密钥、token 或数据文件（见 .dockerignore）。

# ── builder：编译原生依赖 + 预热并校验嵌入模型 ──
FROM node:22-bookworm AS builder
WORKDIR /app
# 完整版镜像自带 python3/make/g++：better-sqlite3 / sqlite-vec / hnswlib-node / sharp 无预编译包时可源码编译
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY embedder.js ./embedder.js
COPY scripts/docker-model-warmup.js ./scripts/docker-model-warmup.js
# 模型版本由 scripts/docker-model-warmup.js 内置 sha256 清单锁定；下载或校验失败即构建失败
ENV AI_VAULT_CACHE_DIR=/app/model-cache
RUN node scripts/docker-model-warmup.js

# ── runtime：精简镜像 + 非 root 运行 ──
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=3000 \
    AI_VAULT_DATA_DIR=/data \
    AI_VAULT_CACHE_DIR=/app/model-cache
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/model-cache ./model-cache
COPY package.json ./
COPY *.js ./
COPY public ./public
COPY scripts ./scripts
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 3000
VOLUME ["/data"]
CMD ["node", "server.js"]
