# Open-Inspect Box Template Tooling

Builds the Ascii Box **template box** that Open-Inspect Box sandboxes are forked from.

The control plane talks to the [Box public API](https://docs.ascii.dev) directly at runtime — these
scripts are only for building the template box, not runtime operations.

## Why a template box

Box has no custom-image build step: every fresh box is the same Ubuntu VM (Node, Python 3, uv, git,
gh preinstalled). Installing the Open-Inspect toolchain per session would take minutes, so instead
you provision one box once, archive it, and set its id as `BOX_TEMPLATE_BOX_ID`. The control plane
then **forks** it per session — forks inherit the whole filesystem and are usable in seconds. This
is the Box analog of the E2B/Daytona template image.

Without `BOX_TEMPLATE_BOX_ID` the provider still works — it provisions fresh boxes — but the sandbox
runtime and toolchain must then already be installable at session start, so a template is strongly
recommended.

## What's here

- **`provision-template.sh`** — runs _inside_ the box: installs headless-browser system libs +
  ffmpeg, `pip install`s `packages/sandbox-runtime` (cloned from `OI_REPO_URL`/`OI_REPO_REF`,
  default upstream `main`), the pinned agent toolchain (`opencode-ai`, `agent-browser`,
  `code-server`), and the system-wide git credential-helper shim
  (`/usr/local/bin/oi-git-credentials`). Writes `.openinspect/provision.status` for the builder to
  poll. **Toolchain versions are pinned — keep them in sync with `packages/e2b-infra/e2b.Dockerfile`
  / `packages/daytona-infra/src/toolchain.py`.**
- **`build-template-box.sh`** — runs on your machine (needs `curl` + `jq`): creates a box, uploads
  the provision script over the files API, launches it detached (the Box commands API caps each
  command at 60s, so provisioning runs under `nohup` and the builder polls the status marker), then
  names and stops (archives) the box and prints `BOX_TEMPLATE_BOX_ID`.

## Build

```bash
cd packages/box-infra
export BOX_API_KEY=…                 # Ascii dashboard → API keys
./build-template-box.sh
# … prints: BOX_TEMPLATE_BOX_ID=bx_…
```

Options (env vars):

| Variable                    | Default                                               | Purpose                                |
| --------------------------- | ----------------------------------------------------- | -------------------------------------- |
| `BOX_API_URL`               | `https://ascii.dev/api/box/v1`                        | Box API base URL                       |
| `OI_REPO_URL`               | `https://github.com/ColeMurray/background-agents.git` | Repo to install `sandbox-runtime` from |
| `OI_REPO_REF`               | `main`                                                | Branch/tag of that repo                |
| `PROVISION_TIMEOUT_SECONDS` | `1800`                                                | Max wait for provisioning              |

Rebuild whenever `packages/sandbox-runtime` or the pinned toolchain versions change, then update
`BOX_TEMPLATE_BOX_ID` on the control plane. Old template boxes can be deleted from the Ascii
dashboard once no longer referenced.

## Runtime contract (how the provider uses the template)

Per session the control plane (see `packages/control-plane/src/sandbox/providers/box-provider.ts`):

1. `POST /boxes/{template}/fork` with `env: {}` + `noEnv: true` — the fork inherits the filesystem
   but **not** the Box account env, credentials, or SSH identity.
2. Writes `.openinspect/session.env` (session env vars) and `.openinspect/start-runtime.sh` over the
   files API.
3. Runs the start script (short-lived command), which sources the env file and starts
   `python3 -m sandbox_runtime.entrypoint` detached, and registers public ports via the box-local
   `host` command (`https://<subdomain>-<port>.on.ascii.dev`).
4. On stop the box is archived (filesystem snapshot); on resume the box is restored on a fresh
   machine and the idempotent start script is re-run — files survive, processes do not.

Git credentials are never written to the box: the baked `oi-git-credentials` shim brokers them
per-operation from the control plane, matching the other providers.

## Verification

After building, fork the template manually and check the toolchain:

```bash
# via the Box API or dashboard terminal, inside a fork of the template:
python3 -c "import sandbox_runtime; print('ok')"
opencode --version && code-server --version && agent-browser --version
git config --system credential.helper   # → /usr/local/bin/oi-git-credentials
```
