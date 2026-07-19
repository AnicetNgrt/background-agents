/**
 * Direct REST client for the Ascii Box public API (v1).
 *
 * Box (https://docs.ascii.dev) exposes cloud dev machines over a plain REST
 * API: create/fork/stop/resume boxes, run commands, and read/write files in
 * the box work directory. Every response is a JSON envelope with an `ok`
 * boolean; errors carry `code`/`message`. This client normalizes that envelope
 * and maps 404s to BoxNotFoundError so the provider can distinguish "sandbox
 * gone" from real failures.
 *
 * Notable API constraints the provider designs around:
 * - `POST /boxes/{id}/commands` is capped at 60 seconds per command, so
 *   long-running processes (the sandbox runtime) must be started detached
 *   (nohup) by a short-lived command.
 * - `stop` archives the box with a filesystem snapshot; `resume` restores it
 *   on a fresh machine. Files survive, processes do not — the provider re-runs
 *   its persisted start script after resume.
 */

import { createLogger } from "../logger";

const log = createLogger("box-rest-client");

/** Default public Box API base URL. */
export const DEFAULT_BOX_API_URL = "https://ascii.dev/api/box/v1";

const TIMEOUT_CREATE_MS = 90_000;
const TIMEOUT_ACTION_MS = 60_000;
const TIMEOUT_GET_MS = 15_000;
const TIMEOUT_FILE_MS = 30_000;
/** Command requests allow up to 60s of execution; leave headroom for transit. */
const TIMEOUT_COMMAND_MS = 75_000;

/** Box states in which the machine accepts commands. */
export const BOX_ACTIVE_STATES = new Set(["ready", "idle", "running"]);
/** Transitional states while a box is being provisioned or restored. */
export const BOX_PENDING_STATES = new Set(["init", "provisioning", "provisioned", "cloning"]);
/** States of a stopped (resumable) box. */
export const BOX_ARCHIVED_STATES = new Set(["archiving", "archived"]);

export interface BoxRestConfig {
  /** Box API base URL, e.g. https://ascii.dev/api/box/v1 */
  apiUrl: string;
  /** Box API key (Bearer auth) */
  apiKey: string;
  /**
   * Optional template box to fork per session instead of provisioning fresh
   * machines. The template must contain the Open-Inspect sandbox runtime —
   * see packages/box-infra.
   */
  templateBoxId?: string;
}

export interface BoxInfo {
  id: string;
  name: string;
  state: string;
  url?: string | null;
  subdomain?: string | null;
  archiveAfter?: string | null;
}

export interface BoxCommandResult {
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export class BoxApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string
  ) {
    super(message);
    this.name = "BoxApiError";
  }
}

export class BoxNotFoundError extends BoxApiError {
  constructor(message: string) {
    super(message, 404, "not_found");
    this.name = "BoxNotFoundError";
  }
}

export class BoxRestClient {
  private readonly baseUrl: string;

  constructor(public readonly config: BoxRestConfig) {
    if (!config.apiUrl) throw new Error("BoxRestClient requires apiUrl");
    if (!config.apiKey) throw new Error("BoxRestClient requires apiKey");
    this.baseUrl = config.apiUrl.replace(/\/+$/, "");
  }

  async createBox(params: { ttlSeconds?: number | null; noEnv?: boolean }): Promise<BoxInfo> {
    const startMs = Date.now();
    try {
      const json = await this.request<{ box: BoxInfo }>("POST", "/boxes", TIMEOUT_CREATE_MS, {
        ...(params.ttlSeconds !== undefined ? { ttlSeconds: params.ttlSeconds } : {}),
        ...(params.noEnv !== undefined ? { noEnv: params.noEnv } : {}),
      });
      return json.box;
    } finally {
      log.info("box.create", { duration_ms: Date.now() - startMs });
    }
  }

  /**
   * Fork a box from a source (template) box. The fork inherits the whole
   * filesystem — including the pre-installed sandbox runtime — and is usable
   * in seconds. `env: {}` deliberately breaks per-box env inheritance from the
   * template; the session env travels via the persisted env file instead.
   */
  async forkBox(sourceBoxId: string, params: { noEnv?: boolean }): Promise<BoxInfo> {
    const startMs = Date.now();
    try {
      const json = await this.request<{ id: string; box?: BoxInfo | null }>(
        "POST",
        `/boxes/${encodeURIComponent(sourceBoxId)}/fork`,
        TIMEOUT_CREATE_MS,
        { env: {}, ...(params.noEnv !== undefined ? { noEnv: params.noEnv } : {}) }
      );
      return json.box ?? ({ id: json.id, name: "", state: "provisioning" } as BoxInfo);
    } finally {
      log.info("box.fork", { duration_ms: Date.now() - startMs, source_box_id: sourceBoxId });
    }
  }

  async getBox(boxId: string): Promise<BoxInfo> {
    const json = await this.request<{ box: BoxInfo }>(
      "GET",
      `/boxes/${encodeURIComponent(boxId)}`,
      TIMEOUT_GET_MS
    );
    return json.box;
  }

  async updateBox(
    boxId: string,
    params: { name?: string; ttlSeconds?: number | null }
  ): Promise<BoxInfo> {
    const json = await this.request<{ box: BoxInfo }>(
      "PATCH",
      `/boxes/${encodeURIComponent(boxId)}`,
      TIMEOUT_GET_MS,
      params
    );
    return json.box;
  }

  /** Stop and archive the box (snapshot-backed; resumable via resumeBox). */
  async stopBox(boxId: string): Promise<void> {
    await this.request<unknown>(
      "POST",
      `/boxes/${encodeURIComponent(boxId)}/stop`,
      TIMEOUT_ACTION_MS
    );
  }

  /** Resume an archived box from its snapshot onto a fresh machine. */
  async resumeBox(boxId: string): Promise<void> {
    await this.request<unknown>(
      "POST",
      `/boxes/${encodeURIComponent(boxId)}/resume`,
      TIMEOUT_ACTION_MS
    );
  }

  /** Permanently delete a box. */
  async deleteBox(boxId: string): Promise<void> {
    await this.request<unknown>("DELETE", `/boxes/${encodeURIComponent(boxId)}`, TIMEOUT_ACTION_MS);
  }

  /** Execute a command in the box work directory (max 60s — detach long work). */
  async runCommand(
    boxId: string,
    params: { command: string; cwd?: string; timeoutSeconds?: number }
  ): Promise<BoxCommandResult> {
    const json = await this.request<BoxCommandResult>(
      "POST",
      `/boxes/${encodeURIComponent(boxId)}/commands`,
      TIMEOUT_COMMAND_MS,
      {
        command: params.command,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.timeoutSeconds ? { timeoutSeconds: params.timeoutSeconds } : {}),
      }
    );
    return json;
  }

  /** Write a UTF-8 file at a path relative to the box work directory. */
  async writeFile(boxId: string, path: string, content: string): Promise<void> {
    await this.request<unknown>(
      "PUT",
      `/boxes/${encodeURIComponent(boxId)}/files`,
      TIMEOUT_FILE_MS,
      { path, content, encoding: "utf8" }
    );
  }

  /**
   * Poll until the box reaches an active (command-accepting) state.
   * Throws BoxApiError on `error` state or when the deadline passes.
   */
  async waitForBoxReady(
    boxId: string,
    opts: { timeoutMs: number; pollMs?: number }
  ): Promise<BoxInfo> {
    const pollMs = opts.pollMs ?? 3000;
    const deadline = Date.now() + opts.timeoutMs;
    let lastState = "unknown";
    for (;;) {
      const box = await this.getBox(boxId);
      lastState = box.state;
      if (BOX_ACTIVE_STATES.has(box.state)) return box;
      if (box.state === "error") {
        throw new BoxApiError(`Box ${boxId} entered error state`, 500, "box_error");
      }
      if (Date.now() + pollMs > deadline) break;
      await sleep(pollMs);
    }
    throw new BoxApiError(
      `Box ${boxId} not ready after ${opts.timeoutMs}ms (last state: ${lastState})`,
      504,
      "box_ready_timeout"
    );
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    timeoutMs: number,
    body?: unknown
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const init: RequestInit = {
        method,
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      };
      if (body !== undefined) init.body = JSON.stringify(body);

      let response: Response;
      try {
        response = await fetch(url, init);
      } catch (error) {
        if (controller.signal.aborted) {
          throw new BoxApiError(`Box API request timed out after ${timeoutMs}ms: ${path}`, 504);
        }
        throw error;
      }

      const text = await response.text();
      let json: Record<string, unknown> = {};
      if (text) {
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch {
          json = {};
        }
      }

      if (response.status === 404) {
        throw new BoxNotFoundError(
          (json.message as string) ?? `Box API resource not found: ${path}`
        );
      }
      if (!response.ok || json.ok === false) {
        const errObj = (json.error ?? {}) as Record<string, unknown>;
        const code = (json.code as string) ?? (errObj.code as string | undefined);
        const message =
          (json.message as string) ??
          (errObj.message as string | undefined) ??
          response.statusText ??
          "Box API error";
        throw new BoxApiError(`${message} (${method} ${path})`, response.status, code);
      }

      return json as T;
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createBoxRestClient(config: BoxRestConfig): BoxRestClient {
  return new BoxRestClient(config);
}
