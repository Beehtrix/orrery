# syntax=docker/dockerfile:1.7

# Versions of the tools the agents use are pinned, so a rebuild gives the image you tested; raise them here to update.
ARG UV_VERSION=0.13.10
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

# ---------- build ----------
FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vite.config.ts ./
COPY server ./server
COPY web ./web
RUN npm run build && npm prune --omit=dev

# ---------- tools (shared by the runtime and the dev container) ----------
FROM node:24-bookworm-slim AS tools
ARG INSTALL_PLAYWRIGHT=true
ENV DEBIAN_FRONTEND=noninteractive

# Tools the agents and MCP servers rely on: git, gh (GitHub sign-in), glab (GitLab), az (Azure sign-in), aws (AWS sign-in),
# kinit (Windows/Kerberos sign-in), python + uv (Python MCP servers), docker CLI (MCP servers started with
# `docker run/exec`, through the host socket mounted by docker-compose.yml), tini (PID 1).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg git tini jq less openssh-client unzip \
      python3 python3-venv python3-pip krb5-user lsb-release apt-transport-https \
 && mkdir -p -m 755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && curl -fsSL https://packages.microsoft.com/keys/microsoft.asc | gpg --dearmor -o /etc/apt/keyrings/microsoft.gpg \
 && chmod go+r /etc/apt/keyrings/microsoft.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/microsoft.gpg] https://packages.microsoft.com/repos/azure-cli/ $(lsb_release -cs) main" > /etc/apt/sources.list.d/azure-cli.list \
 && curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
 && chmod go+r /etc/apt/keyrings/docker.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian $(lsb_release -cs) stable" > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh azure-cli docker-ce-cli \
 && curl -fsSL https://packages.microsoft.com/config/debian/12/prod.list -o /etc/apt/sources.list.d/mssql-release.list \
 && sed -i 's#signed-by=[^]]*#signed-by=/etc/apt/keyrings/microsoft.gpg#' /etc/apt/sources.list.d/mssql-release.list \
 && apt-get update \
 && ACCEPT_EULA=Y apt-get install -y --no-install-recommends msodbcsql18 unixodbc \
 && rm -rf /var/lib/apt/lists/*

# SQL Server MCP with Windows (Kerberos) authentication, like Trusted_Connection on Windows.
COPY mcp-runtimes/mssql/server.py /opt/mcp/mssql/server.py
RUN python3 -m venv /opt/mcp/mssql \
 && /opt/mcp/mssql/bin/pip install --no-cache-dir pyodbc "mcp<2"

COPY --from=uv /uv /uvx /usr/local/bin/

# AWS CLI v2 (AWS sign-in and the awslabs MCP servers) and the GitLab CLI.
ARG GLAB_VERSION=1.66.0
RUN ARCH="$(uname -m)" \
 && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${ARCH}.zip" -o /tmp/awscli.zip \
 && unzip -q /tmp/awscli.zip -d /tmp \
 && /tmp/aws/install \
 && rm -rf /tmp/aws /tmp/awscli.zip \
 && GARCH="$(dpkg --print-architecture)" \
 && ( curl -fsSL "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_${GARCH}.deb" -o /tmp/glab.deb \
      && dpkg -i /tmp/glab.deb || echo "glab ${GLAB_VERSION} not installed; set GLAB_VERSION to a published release" ) \
 && rm -f /tmp/glab.deb

# .NET SDK so agents build and test .NET repos here; the extra runtimes run tests of older target frameworks.
# The Azure Artifacts credential provider authenticates private feeds with a token the app passes to each agent.
ARG DOTNET_SDK_CHANNEL=10.0
ARG DOTNET_RUNTIME_CHANNELS="8.0 9.0"
ENV DOTNET_ROOT=/usr/share/dotnet \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1 \
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 \
    PATH="${PATH}:/usr/share/dotnet:/opt/dotnet-tools"
RUN apt-get update \
 && apt-get install -y --no-install-recommends libicu72 libssl3 libgssapi-krb5-2 zlib1g \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh \
 && bash /tmp/dotnet-install.sh --channel "$DOTNET_SDK_CHANNEL" --install-dir "$DOTNET_ROOT" \
 && for c in $DOTNET_RUNTIME_CHANNELS; do \
      bash /tmp/dotnet-install.sh --channel "$c" --runtime dotnet --install-dir "$DOTNET_ROOT" \
      && bash /tmp/dotnet-install.sh --channel "$c" --runtime aspnetcore --install-dir "$DOTNET_ROOT"; \
    done \
 && dotnet tool install --tool-path /opt/dotnet-tools Microsoft.Artifacts.CredentialProvider.NuGet.Tool --version '2.*' \
      --source https://api.nuget.org/v3/index.json \
 && chmod -R a+rx /opt/dotnet-tools \
 && rm -rf /tmp/dotnet-install.sh /root/.nuget /root/.dotnet /root/.local

# Coding agents driven over ACP (GitHub Copilot CLI, Claude Code, Codex, Gemini CLI), the Snyk CLI (official Snyk MCP:
# `snyk mcp -t stdio`) and the Playwright MCP server with its matching Chromium.
ARG COPILOT_VERSION=1.0.117
ARG CLAUDE_ACP_VERSION=0.113.0
ARG CODEX_ACP_VERSION=2.12.1
ARG GEMINI_CLI_VERSION=0.71.1
ARG SNYK_VERSION=1.1309.0
ARG PLAYWRIGHT_MCP_VERSION=0.0.86
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm install -g --no-audit --no-fund "@github/copilot@${COPILOT_VERSION}" "@agentclientprotocol/claude-agent-acp@${CLAUDE_ACP_VERSION}" "@agentclientprotocol/codex-acp@${CODEX_ACP_VERSION}" "@google/gemini-cli@${GEMINI_CLI_VERSION}" "snyk@${SNYK_VERSION}" \
 && if [ "$INSTALL_PLAYWRIGHT" = "true" ]; then \
      npm install -g --no-audit --no-fund "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
      && PW_CLI="$(find /usr/local/lib/node_modules/@playwright/mcp -path '*/node_modules/playwright/cli.js' | head -n1)" \
      && node "${PW_CLI:-/usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright/cli.js}" install --with-deps chromium \
      && chmod -R a+rx /ms-playwright; \
    fi \
 && npm cache clean --force

# kubectl and kubelogin (RabbitMQ page and agents reach AKS-hosted services through `kubectl port-forward`).
RUN az aks install-cli \
 && rm -rf /root/.azure

RUN mkdir -p /data /import && chown node:node /data

ENV NODE_ENV=production \
    PORT=8080 \
    ORRERY_CONTAINER=1 \
    ORRERY_DATA=/data \
    HOME=/data/home \
    COPILOT_AUTO_UPDATE=false \
    PYTHONUNBUFFERED=1

# ---------- dev container (sources are bind-mounted, nothing is built here) ----------
FROM tools AS dev
RUN apt-get update \
 && apt-get install -y --no-install-recommends sudo procps \
 && rm -rf /var/lib/apt/lists/* \
 && echo "node ALL=(root) NOPASSWD:ALL" > /etc/sudoers.d/node \
 && chmod 0440 /etc/sudoers.d/node
USER node

# ---------- revision: the commit checked out in the build context, read from .git (a stale GIT_SHA variable cannot lie) ----------
FROM node:24-bookworm-slim AS revision
ARG GIT_SHA=
COPY .git /git
RUN head="$(cat /git/HEAD 2>/dev/null || true)"; \
    case "$head" in \
      "ref: "*) ref="${head#ref: }"; \
        if [ -f "/git/$ref" ]; then sha="$(cat "/git/$ref")"; \
        else sha="$(grep " $ref\$" /git/packed-refs 2>/dev/null | cut -d' ' -f1 || true)"; fi ;; \
      *) sha="$head" ;; \
    esac; \
    printf '%s' "${sha:-$GIT_SHA}" > /revision

# ---------- runtime ----------
FROM tools
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY assets ./assets

# Commit the image was built from; the update check compares it with origin/main. Last, so it never busts the cache above.
COPY --from=revision /revision ./revision

USER node
VOLUME ["/data"]
EXPOSE 8181
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD curl -fsS http://127.0.0.1:8080/api/health || exit 1
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server/index.js"]

