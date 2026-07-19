#!/bin/bash
# Provisions an Ascii Box as an Open-Inspect template box.
#
# Runs INSIDE the box (uploaded and launched by build-template-box.sh). Installs
# the pinned sandbox toolchain plus the Open-Inspect sandbox runtime, then writes
# a status marker the builder polls. After this script succeeds the box is
# stopped (archived) and its id becomes BOX_TEMPLATE_BOX_ID: the control plane
# forks it per session instead of provisioning from scratch.
#
# Keep the pinned versions in sync with the other sandbox providers
# (packages/e2b-infra/e2b.Dockerfile, packages/daytona-infra/src/toolchain.py).
set -uo pipefail

OPENCODE_VERSION="${OPENCODE_VERSION:-1.17.18}"
CODE_SERVER_VERSION="${CODE_SERVER_VERSION:-4.109.5}"
AGENT_BROWSER_VERSION="${AGENT_BROWSER_VERSION:-0.21.2}"
OI_REPO_URL="${OI_REPO_URL:-https://github.com/ColeMurray/background-agents.git}"
OI_REPO_REF="${OI_REPO_REF:-main}"

STATUS_FILE="$HOME/.openinspect/provision.status"
LOG_FILE="$HOME/.openinspect/provision.log"
mkdir -p "$HOME/.openinspect"

fail() {
  echo "FAILED: $1" | tee -a "$LOG_FILE"
  echo "failed: $1" > "$STATUS_FILE"
  exit 1
}

step() {
  echo "==> $1" | tee -a "$LOG_FILE"
}

echo "running" > "$STATUS_FILE"
exec >> "$LOG_FILE" 2>&1

step "System packages"
sudo apt-get update -y || fail "apt-get update"
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  jq unzip ffmpeg build-essential \
  libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
  libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
  libgbm1 libasound2t64 libpango-1.0-0 libcairo2 \
  || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
    jq unzip ffmpeg build-essential \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
    libgbm1 libasound2 libpango-1.0-0 libcairo2 \
  || fail "apt-get install"

step "Sandbox runtime (pip)"
SRC_DIR="$HOME/.openinspect/background-agents"
rm -rf "$SRC_DIR"
git clone --depth 1 --branch "$OI_REPO_REF" "$OI_REPO_URL" "$SRC_DIR" || fail "git clone $OI_REPO_URL@$OI_REPO_REF"
python3 -m pip install --break-system-packages "$SRC_DIR/packages/sandbox-runtime" || fail "pip install sandbox-runtime"
python3 -c "import sandbox_runtime" || fail "sandbox_runtime import check"

step "OpenCode + agent-browser (npm)"
sudo npm install -g "opencode-ai@${OPENCODE_VERSION}" "@opencode-ai/plugin@${OPENCODE_VERSION}" zod \
  || fail "npm install opencode"
sudo npm install -g "agent-browser@${AGENT_BROWSER_VERSION}" || fail "npm install agent-browser"
agent-browser install || fail "agent-browser install"

step "code-server ${CODE_SERVER_VERSION}"
curl -fsSL -o /tmp/code-server.deb \
  "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server_${CODE_SERVER_VERSION}_amd64.deb" \
  || fail "code-server download"
sudo dpkg -i /tmp/code-server.deb || fail "code-server install"
rm -f /tmp/code-server.deb

step "Git credential helper shim"
printf '%s\n' '#!/bin/sh' 'exec python3 -m sandbox_runtime.credentials.git_credential_helper "$@"' \
  | sudo tee /usr/local/bin/oi-git-credentials > /dev/null || fail "write credential shim"
sudo chmod 0755 /usr/local/bin/oi-git-credentials
sudo git config --system credential.helper /usr/local/bin/oi-git-credentials || fail "git config helper"
sudo git config --system credential.useHttpPath true || fail "git config useHttpPath"

step "Cleanup"
rm -rf "$SRC_DIR"
sudo apt-get clean

echo "done" > "$STATUS_FILE"
step "Provisioning complete"
