# syntax=docker/dockerfile:1
# ----------------------------------------------------------------------------
# opencode-daytona workspace base snapshot.
#
# Full-fat multi-language devcontainer suitable for use as
# `daytona.workspace.snapshot` in opencode.jsonc. Ships with:
#
#   * Up-to-date opencode-ai (matches the host's experimental_workspace API)
#   * The Rust `opencode-daytona-proxy` binary pre-baked at
#     /usr/local/bin/opencode-daytona-proxy — the plugin detects this and
#     skips the per-workspace upload step.
#   * Python / Node / Go / Rust / Java toolchains + LSPs
#   * ripgrep, fd, gh, ffmpeg, rsync, openssh-client for code seeding
#   * xvfb / x11vnc / xfce4 for the optional computer-use plugin
#
# Adapted from codeany/images/default/Dockerfile — we removed
# vendor-specific plugins (oh-my-openagent, openclaw, claude-code) and
# swapped opencode-ai 1.3.14 for the current version.
#
# Build (from the repo root, so the COPY of bin/opencode-daytona-proxy-*
# resolves):
#   npm run build:proxy                                    # produces bin/*
#   docker build -f images/workspace/Dockerfile \
#     -t <registry>/<org>/opencode-daytona-workspace:0.1.0 .
#   docker push <registry>/<org>/opencode-daytona-workspace:0.1.0
# ----------------------------------------------------------------------------

FROM mcr.microsoft.com/devcontainers/python:3.14

# ── System packages ────────────────────────────────────────────────────────
RUN apt-get update && apt-get install -y \
    curl \
    sudo \
    python3-pip \
    python3-venv \
    ripgrep \
    fd-find \
    jq \
    chromium \
    iputils-ping \
    bind9-dnsutils \
    inotify-tools \
    rsync \
    openssh-client \
    ca-certificates \
    # Java development
    default-jdk \
    maven \
    gradle \
    # X11 libraries required for the optional computer-use plugin
    libx11-6 \
    libxrandr2 \
    libxext6 \
    libxrender1 \
    libxfixes3 \
    libxss1 \
    libxtst6 \
    libxi6 \
    # XCB libraries for screen recording
    libxcb1 \
    libxcb-shm0 \
    libxcb-shape0 \
    libxcb-xfixes0 \
    # FFmpeg for screen recording
    ffmpeg \
    # VNC and desktop environment for computer use
    xvfb \
    x11vnc \
    novnc \
    xfce4 \
    xfce4-terminal \
    dbus-x11 \
    && rm -rf /var/lib/apt/lists/*

# ── Python tooling ─────────────────────────────────────────────────────────
RUN python3 -m pip install --no-cache-dir pipx==1.8.0 && pipx ensurepath && pipx install uv==0.9.26

RUN python3 -m pip install --no-cache-dir python-lsp-server==1.14.0

RUN python3 -m pip install --no-cache-dir \
    numpy==2.4.1 \
    pandas==2.3.3 \
    scikit-learn==1.8.0 \
    keras==3.13.0 \
    torch==2.10.0 \
    scipy==1.17.0 \
    seaborn==0.13.2 \
    matplotlib==3.10.8 \
    django==6.0.1 \
    flask==3.1.2 \
    beautifulsoup4==4.14.3 \
    requests==2.32.5 \
    opencv-python==4.13.0.90 \
    pillow==12.1.0 \
    sqlalchemy==2.0.46 \
    daytona==0.134.0 \
    pydantic-ai==1.47.0 \
    langchain==1.2.7 \
    transformers==4.57.6 \
    openai==2.15.0 \
    anthropic==0.76.0 \
    llama-index==0.14.13 \
    instructor==1.14.4 \
    huggingface-hub==0.36.0 \
    ollama==0.6.1 \
    claude-agent-sdk==0.1.22

# ── GitHub CLI ─────────────────────────────────────────────────────────────
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y gh \
    && rm -rf /var/lib/apt/lists/*

# ── Daytona user (matches the snapshot's default user) ─────────────────────
RUN useradd -m daytona && echo "daytona ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/91-daytona

# ── Go ─────────────────────────────────────────────────────────────────────
ARG TARGETARCH
RUN curl -fsSL "https://go.dev/dl/go1.26.1.linux-${TARGETARCH}.tar.gz" | tar -C /usr/local -xzf -
ENV PATH="/usr/local/go/bin:${PATH}" \
    GOBIN=/usr/local/bin

RUN go install golang.org/x/tools/gopls@latest

# ── Eclipse JDT Language Server (Java LSP) ────────────────────────────────
RUN mkdir -p /opt/jdtls \
    && curl -fsSL "https://download.eclipse.org/jdtls/milestones/1.57.0/jdt-language-server-1.57.0-202602261110.tar.gz" \
       | tar -xzf - -C /opt/jdtls \
    && printf '#!/bin/sh\nexec java \\\n  -Declipse.application=org.eclipse.jdt.ls.core.id1 \\\n  -Dosgi.bundles.defaultStartLevel=4 \\\n  -Xmx1G \\\n  --add-modules=ALL-SYSTEM \\\n  --add-opens java.base/java.util=ALL-UNNAMED \\\n  --add-opens java.base/java.lang=ALL-UNNAMED \\\n  -jar /opt/jdtls/plugins/org.eclipse.equinox.launcher_*.jar \\\n  -configuration /opt/jdtls/config_linux \\\n  -data "${1:-/tmp/jdtls-workspace}" "$@"\n' > /usr/local/bin/jdtls \
    && chmod +x /usr/local/bin/jdtls

# ── Rust toolchain (system-wide) ──────────────────────────────────────────
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo
ENV PATH="/usr/local/cargo/bin:${PATH}"
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable \
    && rustup component add rust-analyzer \
    && chmod -R a+rX,g+w,o+w $RUSTUP_HOME $CARGO_HOME

# ── Node.js (latest LTS via nvm, per-user writable) ────────────────────────
RUN bash -c "source /usr/local/share/nvm/nvm.sh && nvm install 22 && nvm use 22 && nvm alias default 22" \
  && chown -R daytona:daytona /usr/local/share/nvm

ENV COREPACK_HOME=/usr/local/share/corepack
RUN mkdir -p /usr/local/share/corepack && chmod 777 /usr/local/share/corepack
RUN corepack enable && corepack prepare yarn@stable --activate

# Pin opencode-ai to the version the host expects. Bump this in lockstep
# with the host-side opencode-ai bump to keep API surfaces aligned.
ARG OPENCODE_VERSION=1.14.18
RUN bash -c "source /usr/local/share/nvm/nvm.sh \
  && npm install -g \
      ts-node@10.9.2 \
      typescript@5.9.3 \
      typescript-language-server@5.1.3 \
      bun@1.3.6 \
      opencode-ai@${OPENCODE_VERSION}"

# ── Daytona daemon (Daytona-specific agent) ────────────────────────────────
COPY images/workspace/assets/daytona-daemon-${TARGETARCH} /usr/local/bin/daytona-daemon
RUN chmod +x /usr/local/bin/daytona-daemon

# ── opencode-daytona Rust proxy (pre-baked so the plugin can skip upload) ─
# Expects `npm run build:proxy` to have emitted the musl binaries into
# ./bin at build-context root. If those files are missing the layer fails
# fast — regenerate and re-build.
COPY bin/opencode-daytona-proxy-linux-${TARGETARCH} /usr/local/bin/opencode-daytona-proxy
RUN chmod +x /usr/local/bin/opencode-daytona-proxy

# ── Computer-use plugin dir (kept for compat with codeany's bridge) ────────
RUN mkdir -p /usr/local/lib && chown daytona:daytona /usr/local/lib

ENV LANG=en_US.UTF-8 \
    LC_ALL=en_US.UTF-8 \
    JAVA_HOME=/usr/lib/jvm/default-java \
    GOPATH=/home/daytona/go \
    DAYTONA_SANDBOX_USER=daytona
ENV PATH="${GOPATH}/bin:${JAVA_HOME}/bin:${PATH}"

USER daytona

# ── Pretty prompts (unchanged from codeany) ────────────────────────────────
RUN cat << 'ZSHRC' > ~/.zshrc
autoload -Uz vcs_info
zstyle ':vcs_info:git:*' formats ' (%b)'
zstyle ':vcs_info:git*+set-message:*' hooks git-truncate
+vi-git-truncate() {
    local max=30
    if (( ${#hook_com[branch]} > max )); then
        hook_com[branch]="${hook_com[branch]:0:$max}…"
    fi
}
precmd() { vcs_info }
setopt PROMPT_SUBST
PROMPT='%F{green}%n%f %F{cyan}➜%f %F{blue}%20<…<%1~%<<%f%F{yellow}${vcs_info_msg_0_}%f $ '
ZSHRC

RUN cat << 'BASHRC' >> ~/.bashrc
__git_branch() {
    local branch max=30
    branch=$(git branch --show-current 2>/dev/null)
    if [ -n "$branch" ]; then
        if [ ${#branch} -gt $max ]; then
            branch="${branch:0:$max}…"
        fi
        echo " ($branch)"
    fi
}
__short_dir() { local d; d=$(basename "$PWD"); if [ "$PWD" = "$HOME" ]; then d="~"; fi; if [ ${#d} -gt 20 ]; then d="${d:0:20}…"; fi; echo "$d"; }
PS1='\[\033[32m\]\u\[\033[0m\] \[\033[36m\]➜\[\033[0m\] \[\033[34m\]$(__short_dir)\[\033[0m\]\[\033[33m\]$(__git_branch)\[\033[0m\] $ '
BASHRC

# Pre-warm opencode's one-time DB migration so the first `opencode serve`
# in a freshly provisioned workspace doesn't spend ~5s on sqlite setup.
RUN bash -lc 'source /usr/local/share/nvm/nvm.sh 2>/dev/null || true; opencode --version >/dev/null 2>&1 || true'

# Start the Daytona daemon in the background, then keep the container
# alive. The opencode-daytona plugin itself starts `opencode serve` and
# the Rust proxy via Daytona supervisor sessions — NOT as ENTRYPOINTs.
ENTRYPOINT [ "/bin/sh", "-c", "/usr/local/bin/daytona-daemon & sleep infinity" ]
