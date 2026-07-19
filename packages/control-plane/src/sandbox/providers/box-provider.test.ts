import { describe, it, expect, vi, beforeEach } from "vitest";
import { computeHmacHex } from "@open-inspect/shared";
import {
  BoxSandboxProvider,
  buildStartScript,
  serializeEnvFile,
  type BoxProviderConfig,
} from "./box-provider";
import { SandboxProviderError } from "../provider";
import {
  BoxApiError,
  BoxNotFoundError,
  type BoxCommandResult,
  type BoxInfo,
  type BoxRestClient,
} from "../box-rest-client";

const providerConfig: BoxProviderConfig = {
  scmProvider: "github",
  codeServerPasswordSecret: "secret",
  sandboxTimeoutSeconds: 1800,
  noEnv: true,
  previewDomain: "on.ascii.dev",
};

const readyBox: BoxInfo = {
  id: "bx_test1234",
  name: "open-inspect sess-1",
  state: "ready",
  subdomain: "frazil-pneuma-rallye",
};

const okCommand: BoxCommandResult = {
  success: true,
  exitCode: 0,
  stdout: "sandbox runtime started",
  stderr: "",
  timedOut: false,
};

function mockClient(overrides: Partial<BoxRestClient> = {}): BoxRestClient {
  return {
    config: { apiUrl: "https://ascii.dev/api/box/v1", apiKey: "secret" },
    createBox: vi.fn(async () => ({ ...readyBox, state: "provisioning" })),
    forkBox: vi.fn(async () => ({ ...readyBox, state: "provisioning" })),
    getBox: vi.fn(async () => readyBox),
    updateBox: vi.fn(async () => readyBox),
    stopBox: vi.fn(async () => {}),
    resumeBox: vi.fn(async () => {}),
    deleteBox: vi.fn(async () => {}),
    runCommand: vi.fn(async () => okCommand),
    writeFile: vi.fn(async () => {}),
    waitForBoxReady: vi.fn(async () => readyBox),
    ...overrides,
  } as unknown as BoxRestClient;
}

const baseCreateConfig = {
  sessionId: "sess-1",
  sandboxId: "sandbox-logical",
  repoOwner: "o",
  repoName: "r",
  controlPlaneUrl: "https://cp.test",
  sandboxAuthToken: "tok",
  provider: "anthropic",
  model: "claude",
  codeServerEnabled: true,
};

describe("BoxSandboxProvider", () => {
  beforeEach(() => vi.clearAllMocks());

  it("createSandbox provisions a fresh box, delivers env, and starts the runtime", async () => {
    const client = mockClient();
    const provider = new BoxSandboxProvider(client, providerConfig);
    const result = await provider.createSandbox(baseCreateConfig);

    expect(result.status).toBe("running");
    expect(result.providerObjectId).toBe("bx_test1234");
    expect(client.createBox).toHaveBeenCalledWith({ ttlSeconds: 1800, noEnv: true });
    expect(client.forkBox).not.toHaveBeenCalled();
    expect(result.codeServerUrl).toBe("https://frazil-pneuma-rallye-8080.on.ascii.dev");
    const expected = (await computeHmacHex("code-server:sandbox-logical", "secret")).slice(0, 32);
    expect(result.codeServerPassword).toBe(expected);

    // Env file + start script are persisted, then the script is launched.
    const writes = vi.mocked(client.writeFile).mock.calls;
    expect(writes.map(([, path]) => path)).toEqual([
      ".openinspect/session.env",
      ".openinspect/start-runtime.sh",
    ]);
    expect(client.runCommand).toHaveBeenCalledWith("bx_test1234", {
      command: "bash .openinspect/start-runtime.sh",
      timeoutSeconds: 55,
    });
  });

  it("createSandbox forks the template box when configured", async () => {
    const client = mockClient({
      config: {
        apiUrl: "https://ascii.dev/api/box/v1",
        apiKey: "secret",
        templateBoxId: "bx_template",
      },
    } as Partial<BoxRestClient>);
    const provider = new BoxSandboxProvider(client, providerConfig);
    await provider.createSandbox(baseCreateConfig);

    expect(client.forkBox).toHaveBeenCalledWith("bx_template", { noEnv: true });
    expect(client.createBox).not.toHaveBeenCalled();
    // Forks carry no TTL parameter, so the TTL is applied via update.
    expect(client.updateBox).toHaveBeenCalledWith("bx_test1234", {
      name: "open-inspect sess-1",
      ttlSeconds: 1800,
    });
  });

  it("createSandbox writes system vars that override user vars", async () => {
    const client = mockClient();
    const provider = new BoxSandboxProvider(client, providerConfig);
    await provider.createSandbox({ ...baseCreateConfig, userEnvVars: { SANDBOX_ID: "evil" } });

    const [, , envFile] = vi.mocked(client.writeFile).mock.calls[0];
    expect(envFile).toContain("SANDBOX_ID='sandbox-logical'");
    expect(envFile).not.toContain("evil");
    // Git auth is brokered via the credential helper, never baked into env.
    expect(envFile).not.toContain("VCS_CLONE_TOKEN");
    expect(envFile).not.toContain("GITHUB_TOKEN");
    expect(envFile).toContain("OI_SCM_CRED_CACHE_DIR='/tmp/oi'");
  });

  it("createSandbox deletes the box when the start script fails", async () => {
    const client = mockClient({
      runCommand: vi.fn(async () => ({
        ...okCommand,
        success: false,
        exitCode: 1,
        stderr: "boom",
      })),
    });
    const provider = new BoxSandboxProvider(client, providerConfig);
    await expect(provider.createSandbox(baseCreateConfig)).rejects.toThrow(SandboxProviderError);
    expect(client.deleteBox).toHaveBeenCalledWith("bx_test1234");
  });

  it("resumeSandbox resumes an archived box and re-runs the start script", async () => {
    const client = mockClient({
      getBox: vi.fn(async () => ({ ...readyBox, state: "archived" })),
    });
    const provider = new BoxSandboxProvider(client, providerConfig);
    const result = await provider.resumeSandbox({
      providerObjectId: "bx_test1234",
      sessionId: "sess-1",
      sandboxId: "sandbox-logical",
      codeServerEnabled: true,
    });

    expect(result.success).toBe(true);
    expect(client.resumeBox).toHaveBeenCalledWith("bx_test1234");
    expect(client.updateBox).toHaveBeenCalledWith("bx_test1234", { ttlSeconds: 1800 });
    expect(client.runCommand).toHaveBeenCalledWith("bx_test1234", {
      command: "bash .openinspect/start-runtime.sh",
      timeoutSeconds: 55,
    });
    expect(result.codeServerUrl).toBe("https://frazil-pneuma-rallye-8080.on.ascii.dev");
  });

  it("resumeSandbox skips resume for an already-active box", async () => {
    const client = mockClient();
    const provider = new BoxSandboxProvider(client, providerConfig);
    const result = await provider.resumeSandbox({
      providerObjectId: "bx_test1234",
      sessionId: "sess-1",
      sandboxId: "sandbox-logical",
    });

    expect(result.success).toBe(true);
    expect(client.resumeBox).not.toHaveBeenCalled();
    // The idempotent start script still runs (no-op when the runtime lives).
    expect(client.runCommand).toHaveBeenCalled();
  });

  it("resumeSandbox signals fresh spawn when the box is gone", async () => {
    const client = mockClient({
      getBox: vi.fn(async () => {
        throw new BoxNotFoundError("gone");
      }),
    });
    const provider = new BoxSandboxProvider(client, providerConfig);
    const result = await provider.resumeSandbox({
      providerObjectId: "bx_test1234",
      sessionId: "sess-1",
      sandboxId: "sandbox-logical",
    });

    expect(result.success).toBe(false);
    expect(result.shouldSpawnFresh).toBe(true);
  });

  it("stopSandbox archives by default and deletes on terminal reasons", async () => {
    const client = mockClient();
    const provider = new BoxSandboxProvider(client, providerConfig);

    await provider.stopSandbox({
      providerObjectId: "bx_test1234",
      sessionId: "sess-1",
      reason: "inactivity_timeout",
    });
    expect(client.stopBox).toHaveBeenCalledWith("bx_test1234");
    expect(client.deleteBox).not.toHaveBeenCalled();

    await provider.stopSandbox({
      providerObjectId: "bx_test1234",
      sessionId: "sess-1",
      reason: "connecting_timeout",
    });
    expect(client.deleteBox).toHaveBeenCalledWith("bx_test1234");
  });

  it("stopSandbox treats missing/conflicting boxes as success", async () => {
    const client = mockClient({
      stopBox: vi.fn(async () => {
        throw new BoxApiError("already archiving", 409, "conflict");
      }),
    });
    const provider = new BoxSandboxProvider(client, providerConfig);
    const result = await provider.stopSandbox({
      providerObjectId: "bx_test1234",
      sessionId: "sess-1",
      reason: "inactivity_timeout",
    });
    expect(result.success).toBe(true);
  });

  it("classifies 429 as transient", async () => {
    const client = mockClient({
      createBox: vi.fn(async () => {
        throw new BoxApiError("rate limited", 429, "rate_limited");
      }),
    });
    const provider = new BoxSandboxProvider(client, providerConfig);
    const error = await provider.createSandbox(baseCreateConfig).catch((e) => e);
    expect(error).toBeInstanceOf(SandboxProviderError);
    expect((error as SandboxProviderError).errorType).toBe("transient");
  });
});

describe("serializeEnvFile", () => {
  it("shell-quotes values including single quotes", () => {
    const file = serializeEnvFile({ A: "plain", B: "it's got 'quotes'" });
    expect(file).toContain("A='plain'");
    expect(file).toContain(`B='it'\\''s got '\\''quotes'\\'''`);
  });
});

describe("buildStartScript", () => {
  it("is idempotent and registers host ports", () => {
    const script = buildStartScript([8080, 3000]);
    expect(script).toContain("pgrep -f 'sandbox_runtime.entrypoint'");
    expect(script).toContain("python3 -m sandbox_runtime.entrypoint");
    expect(script).toContain("host 8080");
    expect(script).toContain("host 3000");
  });

  it("omits host blocks when no ports are exposed", () => {
    const script = buildStartScript([]);
    expect(script).not.toContain("host ");
  });
});
