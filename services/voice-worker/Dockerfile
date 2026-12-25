FROM node:22.22.2-bookworm-slim
ARG CODEX_VERSION=0.162.1
ARG CLAUDE_VERSION=2.1.296
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g @openai/codex@${CODEX_VERSION} @anthropic-ai/claude-code@${CLAUDE_VERSION} \
    && npm cache clean --force
USER node
WORKDIR /job
ENV HOME=/home/node
CMD ["codex", "--version"]
