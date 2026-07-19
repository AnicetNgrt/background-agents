# Box Sandbox Provider (Ascii)

Open-Inspect can use [Ascii Box](https://docs.ascii.dev) as the sandbox provider for coding
sessions. Boxes are full Ubuntu cloud dev machines exposed over a plain REST API; the control plane
talks to it directly from Cloudflare Workers — there is no separate service to deploy. The only
build artifact is an optional (but recommended) **template box** provisioned once with
`packages/box-infra`.

## When to Use It

Use `SANDBOX_PROVIDER=box` when you want sandbox sessions to run on Ascii Box machines while keeping
the same Open-Inspect control plane, web app, GitHub OAuth, and Slack/GitHub integrations. Boxes
support stop/resume with a filesystem snapshot, so idle sessions are archived (not destroyed) and
resumed on the next prompt. Every box also gets public HTTPS preview URLs per port
(`https://<subdomain>-<port>.on.ascii.dev`), which the provider uses for code-server and preview
tunnels.

## Required Configuration

Control-plane environment (`.dev.vars` locally, Worker secrets in production):

```text
SANDBOX_PROVIDER=box
BOX_API_KEY=...                    # Ascii dashboard → API keys

# Strongly recommended
BOX_TEMPLATE_BOX_ID=bx_...         # template box built with packages/box-infra

# Optional
# BOX_API_URL=https://ascii.dev/api/box/v1   # API base URL
# BOX_SANDBOX_TIMEOUT_SECONDS=7200           # box TTL (default 2h)
# BOX_NO_ENV=true                            # never inherit account env into sandboxes (default true)
# BOX_PREVIEW_DOMAIN=on.ascii.dev            # public preview URL domain
```

The Box provider also needs the normal Open-Inspect values such as Cloudflare, GitHub App,
Anthropic, and web app configuration. See [GETTING_STARTED.md](./GETTING_STARTED.md) for the full
deployment flow.

## Template Box

Box has no custom-image build step — fresh boxes are identical Ubuntu VMs (Node, Python 3, uv, git,
gh preinstalled). To avoid installing the Open-Inspect toolchain per session, build a **template
box** once and let the control plane **fork** it per session (forks inherit the whole filesystem and
are usable in seconds):

```bash
cd packages/box-infra
export BOX_API_KEY=...
./build-template-box.sh
# prints: BOX_TEMPLATE_BOX_ID=bx_...
```

The template contains:

- the Open-Inspect sandbox runtime (`packages/sandbox-runtime`, pip-installed)
- OpenCode and the OpenCode plugin dependencies
- `code-server`, `agent-browser`, and browser/terminal tooling used by the agent runtime
- the system-wide Git credential helper (`/usr/local/bin/oi-git-credentials`)

See [`packages/box-infra/README.md`](../packages/box-infra/README.md) for build options and how to
pin the runtime source ref. Rebuild the template whenever `packages/sandbox-runtime` or the pinned
toolchain versions change, then update `BOX_TEMPLATE_BOX_ID`.

Without `BOX_TEMPLATE_BOX_ID` the provider provisions fresh boxes, which only works if the runtime
toolchain is otherwise available at session start — use a template.

## Runtime Behavior

Per session the provider:

1. **Forks** the template box (or creates a fresh one) with `noEnv: true` and an empty env override,
   so the sandbox never inherits the Box account's env vars, credentials, or SSH identity.
2. Writes two files into the box work directory over the files API:
   - `.openinspect/session.env` — the per-session env (`SESSION_CONFIG`, `SANDBOX_ID`,
     `CONTROL_PLANE_URL`, `SANDBOX_AUTH_TOKEN`, code-server settings, user env vars). Git tokens are
     **never** included — the credential helper brokers them from the control plane per-operation.
   - `.openinspect/start-runtime.sh` — an idempotent start script.
3. Runs the start script as a short-lived command (the Box commands API caps each command at 60
   seconds). The script sources the env file, starts the supervisor
   (`python3 -m sandbox_runtime.entrypoint`) detached under `nohup`, and registers the
   code-server/preview ports with the box-local `host` command so they get public
   `https://<subdomain>-<port>.<preview-domain>` URLs.
4. The supervisor clones the repositories, starts OpenCode and code-server, and connects the
   Open-Inspect bridge back to the control plane; agent events stream back through it.

## Lifecycle: Archive and Resume

Box `stop` archives the machine with a **filesystem snapshot**; `resume` restores that snapshot onto
a fresh machine. Files survive, processes do not. The provider designs around this:

- Idle sessions are **stopped (archived)** by the shared lifecycle manager after the inactivity
  timeout.
- The next prompt **resumes** the archived box, refreshes its TTL, and **re-runs the persisted start
  script** — the workspace is intact, and the runtime and port registrations are recreated.
- If the box has since been deleted (TTL lapse or manual deletion), the provider signals the control
  plane to spawn a fresh sandbox.
- Only sandboxes that fail before becoming usable (a spawn that never connects, or a failed runtime
  start) are **deleted**, to avoid orphaning boxes.

The box TTL (`BOX_SANDBOX_TIMEOUT_SECONDS`) is refreshed on create and on every resume.

## Required Secrets

- `BOX_API_KEY` — used for the Box REST API **and** the code-server password HMAC
- `BOX_TEMPLATE_BOX_ID` — recommended (see above)
- `ANTHROPIC_API_KEY`

The runtime also receives repository credentials from Open-Inspect for Git operations. If you use
additional model providers or custom agent tools, add those keys through Open-Inspect's secrets
settings. See [SECRETS.md](./SECRETS.md).

## Verify

1. The control plane is healthy (`/health`).
2. `packages/box-infra/build-template-box.sh` printed a `BOX_TEMPLATE_BOX_ID` and the box shows as
   archived in the Ascii dashboard.
3. Starting a session in the web app forks a box (visible in the dashboard) and reaches `Connected`.
4. Inside the session, ask a simple repo question such as `tell me about this repository`.

If a session starts but never produces agent output, check the control-plane Worker logs and, in the
box (dashboard terminal or commands API), `/tmp/oi-runtime.log` for runtime startup, bridge
connection, and OpenCode health events.

## Common Issues

### `BOX_API_KEY is required when SANDBOX_PROVIDER=box`

Set `BOX_API_KEY` in the control-plane environment (Worker secret or `.dev.vars`).

### Session sandbox has no toolchain

You are provisioning fresh boxes without a template. Build one with
`packages/box-infra/build-template-box.sh` and set `BOX_TEMPLATE_BOX_ID`.

### Preview/code-server URL 404s right after start

Port registration waits for the process to listen on `127.0.0.1:<port>` before running `host`, so
the public URL can lag a few seconds behind session start. If it never appears, check
`/tmp/oi-host-<port>.log` in the box.

### Missing Repository Access

Repository access comes from the configured GitHub App installation. If a sandbox cannot clone a
repo, check the GitHub App installation permissions before debugging Box.

## References

- [Ascii Box documentation](https://docs.ascii.dev)
- Provider implementation: `packages/control-plane/src/sandbox/providers/box-provider.ts`
- REST client: `packages/control-plane/src/sandbox/box-rest-client.ts`
- Template tooling: `packages/box-infra/`
