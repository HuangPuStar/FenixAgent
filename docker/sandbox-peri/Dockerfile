# ── 本地构建 acp-runtime-cli（不依赖 npm 发布的 @fenix-agent/acp-runtime-cli）──
FROM oven/bun:1 AS acp-runtime-build
WORKDIR /build
COPY package.json bun.lock ./
COPY packages ./packages
RUN bun install --frozen-lockfile
# 安全上传包含 C 文件资源，必须按目录输出并完整交付。
RUN bun build packages/acp-runtime-cli/src/bin.ts --target=bun \
    --outdir /tmp/acp-runtime/dist --entry-naming acp-runtime.js

# ── CCB Sandbox 运行时 (Node.js / Peri) ────────────────────────
FROM ghcr.io/astral-sh/uv:latest AS uv

FROM node:22-bookworm-slim
WORKDIR /app/workspaces

COPY --from=uv /uv /uvx /usr/local/bin/

ENV NODE_ENV=production

# CCB 运行需要的系统工具（python3/curl/jq/zip/unzip 等）
RUN sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null; \
    sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list 2>/dev/null; \
    apt-get update
RUN apt-get install -y --no-install-recommends \
       python3 python3-pip python3-venv \
       curl jq git ripgrep zip unzip
RUN rm -rf /var/lib/apt/lists/*
RUN printf 'registry=%s\n' \
    'https://registry.npmmirror.com/' > /root/.npmrc

# bun 运行时：本地构建的 bundle 使用 Bun.serve，需以 bun 执行
COPY --from=oven/bun:1 /usr/local/bin/bun /usr/local/bin/bun
COPY --from=acp-runtime-build /tmp/acp-runtime/dist/ /usr/local/bin/

# 与根 Dockerfile 保持同一官方安装方式；该镜像独立构建，不能复用控制面镜像层，故保留此处安装。
RUN export PERI_INSTALL_DIR=/opt/.peri-binary PERI_INSTALL_VERSION=agent-v4.6.5-rc-langfuse.2 \
    && curl -fsSL https://raw.githubusercontent.com/konghayao/peri/main/scripts/install.sh | bash
ENV PATH="/opt/.peri-binary:$PATH"

RUN mkdir -p /app/workspaces
VOLUME ["/app/workspaces"]

# peri 的插件存储复用 Claude Code 布局（`~/.claude/plugins`），插件随镜像固化在 /root/.claude。
# 插件走 KonghaYao/hindsight-plugin：纯 JSON 清单 + `npx @peri-code/hindsight` 单文件 CLI（见该仓库 plugin/）。
# 插件内容由远端仓库默认分支决定，Docker 层缓存看不见它：命令串不变就直接复用旧层，
# 于是「重建镜像以拿到新插件」会静默装回旧版本。CACHE_BUST 由工作流按每次构建注入。
ARG CACHE_BUST=unset
RUN echo "hindsight plugin refresh: ${CACHE_BUST}" \
    && peri plugin marketplace add KonghaYao/hindsight-plugin \
    && peri plugin install hindsight-memory

# The marketplace installs manifests. Bundle the CLI so hooks can start without reaching npm.
RUN set -eu; \
    plugin_dir="$(jq -er '.plugins[] | select(.id == "hindsight-memory@hindsight-plugin") | .install_path' /root/.claude/plugins/installed_plugins.json)"; \
    hooks="$plugin_dir/hooks/hooks.json"; \
    mcp="$plugin_dir/.mcp.json"; \
    version="$(jq -er '.hooks.UserPromptSubmit[].hooks[].command | capture("^npx -y -p npm:@peri-code/hindsight@(?<version>[0-9]+[.][0-9]+[.][0-9]+) hindsight hook recall$").version' "$hooks")"; \
    package="npm:@peri-code/hindsight@$version"; \
    cli=/usr/local/bin/hindsight; \
    npm install --global --prefix /usr/local "@peri-code/hindsight@$version"; \
    test "$("$cli" --version)" = "@peri-code/hindsight $version"; \
    jq -e --arg prefix "npx -y -p $package hindsight " --arg cli "$cli" ' \
        .hooks |= with_entries(.value |= map(.hooks |= map( \
            if .type == "command" then \
                if (.command | startswith($prefix)) then \
                    .command |= ($cli + " " + ltrimstr($prefix)) \
                else error("unexpected Hindsight hook command") end \
            else . end)))' "$hooks" > "$hooks.tmp"; \
    jq -e --arg package "$package" --arg cli "$cli" ' \
        .mcpServers.hindsight |= ( \
            if .command == "npx" and .args == ["-y", "-p", $package, "hindsight", "mcp"] then \
                .command = $cli | .args = ["mcp"] \
            else error("unexpected Hindsight MCP command") end)' "$mcp" > "$mcp.tmp"; \
    mv "$hooks.tmp" "$hooks"; \
    mv "$mcp.tmp" "$mcp"

# peri ultracode 依赖 workflow 库
RUN npm i -g @peri-code/workflow

# peri 是独立引擎插件（@fenix/peri）：节点直接以 peri handler 启动 peri CLI。
# 不再走「ccb 槽位跑 peri」，因此也不需要 IS_PERI 与 RCS_CCB_COMMAND/RCS_CCB_ARGS——
# workspace 物化由 peri handler 完成，`.peri/settings.json` 无条件写出。
ENV AGENT_TYPE=peri
# acp-runtime 启动 peri agent 并注册到 RCS
CMD ["bun", "/usr/local/bin/acp-runtime.js", "peri", "acp"]
