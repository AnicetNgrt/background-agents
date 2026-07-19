/**
 * Ascii Box sandbox provider.
 *
 * Boxes are full Ubuntu dev VMs (https://docs.ascii.dev) with git, Node,
 * Python, and the box tooling pre-installed. Sessions run on either a fresh
 * box or — much faster — a fork of a template box that already contains the
 * Open-Inspect sandbox runtime (built once with packages/box-infra).
 *
 * Runtime bootstrap: the Box commands API caps each command at 60 seconds and
 * per-box env vars are reserved-name constrained, so the provider persists the
 * session env and an idempotent start script into the box work directory
 * (`.openinspect/`) via the files API, then launches the runtime detached with
 * one short command. Because `stop` snapshots the filesystem and `resume`
 * restores it (files survive, processes don't), resume just re-runs the same
 * persisted script — no env re-delivery needed, mirroring how the E2B launcher
 * re-reads its session env file.
 *
 * Lifecycle mapping:
 * - stop  -> POST /boxes/{id}/stop   (archive with snapshot; resumable)
 * - resume-> POST /boxes/{id}/resume + re-run start script
 * - terminal stop (never-connected sandbox) -> DELETE /boxes/{id}
 *
 * Boxes are created with `noEnv: true` by default so sandboxes never inherit
 * the Box account's secrets, credentials, or SSH identity — sessions get
 * exactly the env the control plane delivers, and git auth stays brokered
 * through the credential helper.
 */

import type { SandboxSettings } from "@open-inspect/shared";
import { createLogger } from "../../logger";
import {
  buildSandboxEnvVars,
  deriveCodeServerPassword,
  legacyScmCloneIdentity,
} from "../sandbox-env";
import { resolveServicePorts, resolveTunnelPorts } from "./port-resolution";
import type { SourceControlProviderName } from "../../source-control";
import type { BoxInfo, BoxRestClient } from "../box-rest-client";
import { BoxApiError, BoxNotFoundError, BOX_ACTIVE_STATES } from "../box-rest-client";
import {
  DEFAULT_SANDBOX_TIMEOUT_SECONDS,
  SandboxProviderError,
  type CreateSandboxConfig,
  type CreateSandboxResult,
  type ResumeConfig,
  type ResumeResult,
  type SandboxProvider,
  type SandboxProviderCapabilities,
  type StopConfig,
  type StopResult,
} from "../provider";

const log = createLogger("box-provider");

export const DEFAULT_BOX_SANDBOX_TIMEOUT_SECONDS = DEFAULT_SANDBOX_TIMEOUT_SECONDS;
/** Withhold the Box account's secrets/credentials from sandboxes by default. */
export const DEFAULT_BOX_NO_ENV = true;
/** Domain serving per-port public HTTPS URLs: https://<subdomain>-<port>.<domain> */
export const DEFAULT_BOX_PREVIEW_DOMAIN = "on.ascii.dev";

/** Work-directory-relative paths persisted in the box (survive stop/resume). */
const SESSION_ENV_PATH = ".openinspect/session.env";
const START_SCRIPT_PATH = ".openinspect/start-runtime.sh";
const RUNTIME_LOG_PATH = "/tmp/oi-runtime.log";

/** Fresh boxes provision a whole VM; forks restore in seconds. */
const CREATE_READY_TIMEOUT_MS = 240_000;
const FORK_READY_TIMEOUT_MS = 180_000;
const RESUME_READY_TIMEOUT_MS = 180_000;

export interface BoxProviderConfig {
  scmProvider: SourceControlProviderName;
  /** Secret used for deterministic code-server password derivation. */
  codeServerPasswordSecret: string;
  /** Box TTL (auto-archive) in seconds; archive is a resumable stop. */
  sandboxTimeoutSeconds: number;
  /** Create boxes without the Box account's env/secrets/credentials. */
  noEnv: boolean;
  /** Domain for per-port public URLs (default on.ascii.dev). */
  previewDomain: string;
}

export class BoxSandboxProvider implements SandboxProvider {
  readonly name = "box";

  /**
   * Stop reasons that are terminal (the manager marks the session failed and
   * never resumes) — delete the box instead of archiving so it doesn't linger.
   */
  private static readonly TERMINAL_STOP_REASONS = new Set(["connecting_timeout"]);

  readonly capabilities: SandboxProviderCapabilities = {
    // Box snapshots are bound to stop/resume of one box, not an image registry
    // the manager can restore arbitrary sandboxes from — model the lifecycle
    // as persistent resume instead.
    supportsSnapshots: false,
    supportsRestore: false,
    supportsPersistentResume: true,
    supportsExplicitStop: true,
  };

  constructor(
    private readonly client: BoxRestClient,
    private readonly providerConfig: BoxProviderConfig
  ) {}

  async createSandbox(config: CreateSandboxConfig): Promise<CreateSandboxResult> {
    let providerObjectId: string | undefined;
    try {
      const codeServerPassword = config.codeServerEnabled
        ? await deriveCodeServerPassword(
            config.sandboxId,
            this.providerConfig.codeServerPasswordSecret
          )
        : undefined;
      const envVars = buildSandboxEnvVars(config, {
        scmIdentity: legacyScmCloneIdentity(this.providerConfig.scmProvider),
        codeServerPassword,
      });
      // Boxes run the runtime as a non-root user; /run is root-owned, so point
      // the git credential helper's cache at a user-writable path (same fix as
      // the E2B provider).
      envVars.OI_SCM_CRED_CACHE_DIR = "/tmp/oi";

      const ttlSeconds = config.timeoutSeconds ?? this.providerConfig.sandboxTimeoutSeconds;
      const templateBoxId = this.client.config.templateBoxId;

      const created = templateBoxId
        ? await this.client.forkBox(templateBoxId, { noEnv: this.providerConfig.noEnv })
        : await this.client.createBox({ ttlSeconds, noEnv: this.providerConfig.noEnv });
      providerObjectId = created.id;

      // Name the box after the logical sandbox for traceability; forks also
      // need their TTL set here (fork carries no ttl parameter).
      await this.client.updateBox(providerObjectId, {
        name: `open-inspect ${config.sessionId}`,
        ttlSeconds,
      });

      const box = await this.client.waitForBoxReady(providerObjectId, {
        timeoutMs: templateBoxId ? FORK_READY_TIMEOUT_MS : CREATE_READY_TIMEOUT_MS,
      });

      await this.deliverSessionEnv(providerObjectId, envVars, config.sandboxSettings, {
        codeServerEnabled: config.codeServerEnabled,
      });
      await this.startRuntime(providerObjectId);

      const tunnels = this.buildTunnelUrls(box, config.codeServerEnabled, config.sandboxSettings);

      return {
        sandboxId: config.sandboxId,
        providerObjectId,
        status: "running",
        createdAt: Date.now(),
        codeServerUrl: tunnels.codeServerUrl,
        codeServerPassword,
        tunnelUrls: tunnels.tunnelUrls,
      };
    } catch (error) {
      // The box exists but will never run its session — delete it rather than
      // leak a machine until its TTL.
      if (providerObjectId) {
        try {
          await this.client.deleteBox(providerObjectId);
        } catch (cleanupError) {
          log.warn("box.cleanup_delete_failed", {
            box_id: providerObjectId,
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          });
        }
      }
      throw this.classifyError("Failed to create Box sandbox", error, "create");
    }
  }

  async resumeSandbox(config: ResumeConfig): Promise<ResumeResult> {
    try {
      let box: BoxInfo;
      try {
        box = await this.client.getBox(config.providerObjectId);
      } catch (error) {
        if (error instanceof BoxNotFoundError) {
          return {
            success: false,
            error: "Box no longer exists",
            shouldSpawnFresh: true,
          };
        }
        throw error;
      }

      if (box.state === "error") {
        return {
          success: false,
          error: "Box is in error state",
          shouldSpawnFresh: true,
        };
      }

      const wasActive = BOX_ACTIVE_STATES.has(box.state);
      if (!wasActive) {
        try {
          await this.client.resumeBox(config.providerObjectId);
        } catch (error) {
          if (error instanceof BoxNotFoundError) {
            return {
              success: false,
              error: "Box no longer exists",
              shouldSpawnFresh: true,
            };
          }
          throw error;
        }
        box = await this.client.waitForBoxReady(config.providerObjectId, {
          timeoutMs: RESUME_READY_TIMEOUT_MS,
        });
      }

      // Extend the TTL for the new lease regardless of prior state.
      const ttlSeconds = config.timeoutSeconds ?? this.providerConfig.sandboxTimeoutSeconds;
      await this.client.updateBox(config.providerObjectId, { ttlSeconds });

      // Resume restores files but not processes; the start script is
      // idempotent (pgrep guard), so re-running it is safe when already active.
      await this.startRuntime(config.providerObjectId);

      const codeServerPassword = config.codeServerEnabled
        ? await deriveCodeServerPassword(
            config.sandboxId,
            this.providerConfig.codeServerPasswordSecret
          )
        : undefined;
      const tunnels = this.buildTunnelUrls(box, config.codeServerEnabled, config.sandboxSettings);

      return {
        success: true,
        providerObjectId: box.id,
        codeServerUrl: tunnels.codeServerUrl,
        codeServerPassword,
        tunnelUrls: tunnels.tunnelUrls,
      };
    } catch (error) {
      throw this.classifyError("Failed to resume Box sandbox", error, "resume");
    }
  }

  /**
   * Idle/heartbeat stops archive the box (snapshot-backed, resumable via
   * resumeSandbox). Terminal stops delete it: the manager marks that session
   * failed and never resumes, so archiving would orphan the box.
   */
  async stopSandbox(config: StopConfig): Promise<StopResult> {
    const terminal = BoxSandboxProvider.TERMINAL_STOP_REASONS.has(config.reason);
    try {
      try {
        if (terminal) {
          await this.client.deleteBox(config.providerObjectId);
        } else {
          await this.client.stopBox(config.providerObjectId);
        }
      } catch (error) {
        // Already gone, or already archiving/archived — nothing to do.
        if (
          error instanceof BoxNotFoundError ||
          (error instanceof BoxApiError && error.status === 409)
        ) {
          return { success: true };
        }
        throw error;
      }
      return { success: true };
    } catch (error) {
      throw this.classifyError(
        `Failed to stop (${terminal ? "delete" : "archive"}) Box sandbox`,
        error,
        "stop"
      );
    }
  }

  /**
   * Persist the session env and an idempotent start script in the box work
   * directory. Both survive stop/resume via the box snapshot, which is what
   * lets resumeSandbox restart the runtime without re-delivering env.
   */
  private async deliverSessionEnv(
    boxId: string,
    envVars: Record<string, string>,
    sandboxSettings: SandboxSettings | undefined,
    opts: { codeServerEnabled?: boolean }
  ): Promise<void> {
    const hostPorts: number[] = [];
    if (opts.codeServerEnabled) {
      hostPorts.push(resolveServicePorts(sandboxSettings).codeServerPort);
    }
    for (const port of resolveTunnelPorts(sandboxSettings?.tunnelPorts)) {
      if (!hostPorts.includes(port)) hostPorts.push(port);
    }

    await this.client.writeFile(boxId, SESSION_ENV_PATH, serializeEnvFile(envVars));
    await this.client.writeFile(boxId, START_SCRIPT_PATH, buildStartScript(hostPorts));
  }

  /** Launch the sandbox runtime detached; the command itself returns fast. */
  private async startRuntime(boxId: string): Promise<void> {
    const result = await this.client.runCommand(boxId, {
      command: `bash ${START_SCRIPT_PATH}`,
      timeoutSeconds: 55,
    });
    if (!result.success) {
      throw new SandboxProviderError(
        `Box runtime start script failed (exit ${result.exitCode}): ${truncate(
          result.stderr || result.stdout,
          500
        )}`,
        "permanent"
      );
    }
  }

  /**
   * Public per-port URLs follow https://<subdomain>-<port>.<previewDomain>.
   * The start script registers each port with the box `host` tool; ports also
   * auto-register when a server binds 0.0.0.0.
   */
  private buildTunnelUrls(
    box: BoxInfo,
    codeServerEnabled: boolean | undefined,
    sandboxSettings: SandboxSettings | undefined
  ): { codeServerUrl?: string; tunnelUrls?: Record<string, string> } {
    if (!box.subdomain) {
      log.warn("box.subdomain_missing", { box_id: box.id });
      return {};
    }

    const urlFor = (port: number) =>
      `https://${box.subdomain}-${port}.${this.providerConfig.previewDomain}`;

    let tunnelPorts = resolveTunnelPorts(sandboxSettings?.tunnelPorts);
    let codeServerUrl: string | undefined;
    if (codeServerEnabled) {
      const { codeServerPort } = resolveServicePorts(sandboxSettings);
      codeServerUrl = urlFor(codeServerPort);
      tunnelPorts = tunnelPorts.filter((p) => p !== codeServerPort);
    }

    const tunnelUrls =
      tunnelPorts.length > 0
        ? Object.fromEntries(tunnelPorts.map((p) => [String(p), urlFor(p)]))
        : undefined;

    return { codeServerUrl, tunnelUrls };
  }

  private classifyError(
    message: string,
    error: unknown,
    operation: "create" | "resume" | "stop"
  ): SandboxProviderError {
    if (error instanceof SandboxProviderError) return error;
    if (error instanceof BoxApiError) {
      if (error.status === 429) {
        // Rate limiting is temporary — don't count it toward the circuit breaker.
        return new SandboxProviderError(
          `${message} (rate-limited during ${operation})`,
          "transient",
          error
        );
      }
      return SandboxProviderError.fromFetchError(
        `${message}: ${error.message}`,
        error,
        error.status
      );
    }
    return SandboxProviderError.fromFetchError(message, error);
  }
}

/** Serialize env vars as `KEY='value'` lines safe to `source` with `set -a`. */
export function serializeEnvFile(envVars: Record<string, string>): string {
  return (
    Object.entries(envVars)
      .map(([key, value]) => `${key}=${shellQuote(value)}`)
      .join("\n") + "\n"
  );
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Idempotent runtime launcher persisted in the box. Sources the session env,
 * starts the sandbox runtime detached, and registers public ports with the
 * box `host` tool once their servers are listening.
 */
export function buildStartScript(hostPorts: number[]): string {
  // /tmp markers gate duplicate waiters within one machine lease; a resumed
  // box boots a fresh machine, so hosting re-registers automatically.
  const hostBlocks = hostPorts
    .map(
      (port) => `
if [ ! -f /tmp/oi-host-${port}.started ]; then
  touch /tmp/oi-host-${port}.started
  nohup bash -c 'for i in $(seq 1 150); do
    if (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null; then
      exec 3>&-
      host ${port} >>/tmp/oi-host-${port}.log 2>&1 || true
      exit 0
    fi
    sleep 2
  done' >/dev/null 2>&1 < /dev/null &
fi`
    )
    .join("\n");

  return `#!/bin/bash
# Open-Inspect runtime launcher (generated by the Box sandbox provider).
# Idempotent: safe to re-run on resume or duplicate starts.
set -uo pipefail
cd "$(dirname "$0")"

if pgrep -f 'sandbox_runtime.entrypoint' >/dev/null 2>&1; then
  echo "sandbox runtime already running"
else
  set -a
  . ./session.env
  set +a
  mkdir -p /tmp/oi
  nohup python3 -m sandbox_runtime.entrypoint >> ${RUNTIME_LOG_PATH} 2>&1 < /dev/null &
  echo "sandbox runtime started (pid $!)"
fi
${hostBlocks}
exit 0
`;
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

export function createBoxProvider(
  client: BoxRestClient,
  providerConfig: BoxProviderConfig
): BoxSandboxProvider {
  return new BoxSandboxProvider(client, providerConfig);
}
