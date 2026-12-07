import { lookup } from "node:dns/promises";
import { DefaultAzureCredential, type TokenCredential } from "@azure/identity";
import { fetchWithRetry } from "../util/async.ts";

const AZURE_SANDBOX_API_VERSION = "2026-09-01-preview";
const DATA_PLANE_SCOPE = "https://management.azuredevcompute.io/.default";
const CONTROL_TIMEOUT_MS = 60_000;
const EXEC_GRACE_MS = 30_000;
const DEFAULT_MEMORY_GIB = 2;

export type AzureDiskImage = { name: string; isPublic: true } | { id: string; isPublic: false };
export type AzureSandboxSource = { diskImage: AzureDiskImage } | { snapshot: { id: string } };

export interface AzureSandboxInfo {
  id: string;
  state: string;
  labels: Record<string, string>;
  resources: { cpu: string; memory: string; disk?: string };
}

interface AzureExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AzureCreateRequest {
  source: AzureSandboxSource;
  memoryGib?: number;
  labels: Record<string, string>;
  egressProxy?: { host: string; port: number };
  suspendAfterIdleSec: number;
}

export interface AzureSandboxClient {
  create(request: AzureCreateRequest): Promise<AzureSandboxInfo>;
  get(id: string): Promise<AzureSandboxInfo | undefined>;
  remove(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  exec(id: string, command: string, timeoutMs: number): Promise<AzureExecResult>;
  writeFile(id: string, path: string, data: Uint8Array): Promise<void>;
  readFile(id: string, path: string): Promise<Uint8Array | null>;
  snapshot(id: string, name: string): Promise<{ id: string }>;
  removeSnapshot(id: string): Promise<void>;
}

export class AzureSandboxApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(what: string, status: number, code: string | undefined, detail: string) {
    super(`azure ${what}: HTTP ${status}${code ? ` ${code}` : ""}${detail ? `: ${detail}` : ""}`);
    this.name = "AzureSandboxApiError";
    this.status = status;
    this.code = code;
  }
}

export const isSandboxNotRunning = (error: unknown): boolean =>
  error instanceof AzureSandboxApiError && error.code === "SandboxNotRunning";

export interface AzureSandboxClientOptions {
  subscriptionId: string;
  resourceGroup: string;
  group: string;
  region: string;
  vnetConnection?: string;
  credential?: TokenCredential;
  fetch?: typeof fetch;
}

export function createAzureSandboxClient(opts: AzureSandboxClientOptions): AzureSandboxClient {
  const credential = opts.credential ?? new DefaultAzureCredential();
  const send = opts.fetch ?? fetch;
  const base =
    `https://management.${opts.region}.azuredevcompute.io/subscriptions/${encodeURIComponent(opts.subscriptionId)}` +
    `/resourceGroups/${encodeURIComponent(opts.resourceGroup)}/sandboxGroups/${encodeURIComponent(opts.group)}`;

  const urlFor = (path: string, query: Record<string, string> = {}): string => {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    url.searchParams.set("api-version", AZURE_SANDBOX_API_VERSION);
    return url.toString();
  };

  async function token(): Promise<string> {
    const issued = await credential.getToken(DATA_PLANE_SCOPE);
    if (!issued?.token) throw new Error("azure sandbox: no data-plane token from the Azure credential");
    return issued.token;
  }

  async function call(
    what: string,
    method: string,
    path: string,
    init: {
      query?: Record<string, string>;
      json?: unknown;
      bytes?: Uint8Array;
      retry?: "idempotent" | "refused";
      timeoutMs?: number;
    } = {},
  ): Promise<Response> {
    const bearer = await token();
    const headers: Record<string, string> = { authorization: `Bearer ${bearer}` };
    let body: string | Buffer | undefined;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.bytes) {
      headers["content-type"] = "application/octet-stream";
      body = Buffer.from(init.bytes);
    }
    const url = urlFor(path, init.query);
    const timeoutMs = init.timeoutMs ?? CONTROL_TIMEOUT_MS;
    return fetchWithRetry(
      (signal) => send(url, { method, headers, ...(body !== undefined ? { body } : {}), signal }),
      init.retry ?? "idempotent",
      { timeoutMs },
    ).catch((error: unknown) => {
      throw new Error(`azure ${what}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    });
  }

  async function fail(what: string, res: Response): Promise<never> {
    const text = await res.text().catch(() => "");
    let code: string | undefined;
    let detail = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as {
        error?: { code?: string; message?: string; details?: { message?: string }[] };
      };
      code = parsed.error?.code;
      detail =
        [parsed.error?.message, ...(parsed.error?.details ?? []).map((d) => d.message)].filter(Boolean).join(" ") ||
        detail;
    } catch {
      code = undefined;
    }
    throw new AzureSandboxApiError(what, res.status, code, detail);
  }

  async function json<T>(what: string, res: Response): Promise<T> {
    if (!res.ok) return fail(what, res);
    return (await res.json()) as T;
  }

  async function ok(what: string, res: Response, allowMissing = false): Promise<void> {
    if (res.ok || (allowMissing && res.status === 404)) {
      await res.body?.cancel().catch(() => undefined);
      return;
    }
    await fail(what, res);
  }

  const resourcesFor = (memoryGib: number) => ({ cpu: `${memoryGib * 500}m`, memory: `${memoryGib * 1024}Mi` });

  const egressPolicy = async ({ host, port }: { host: string; port: number }) => ({
    defaultAction: "Deny",
    rules: [{ name: "qm-egress-proxy", match: { host }, action: { type: "Allow" } }],
    transportRules: {
      defaultAction: "Deny",
      rules: (await lookup(host, { all: true, family: 4 })).map(({ address }) => ({
        action: "Allow",
        protocol: "Tcp",
        destination: `${address}/32`,
        port,
      })),
    },
  });

  return {
    async create(request) {
      const fromSnapshot = "snapshot" in request.source;
      const body = {
        sourcesRef: request.source,
        labels: request.labels,
        lifecycle: {
          autoSuspendPolicy: { enabled: true, interval: request.suspendAfterIdleSec, mode: "Memory" },
          autoDeletePolicy: { enabled: false },
        },
        ...(fromSnapshot ? {} : { resources: resourcesFor(request.memoryGib ?? DEFAULT_MEMORY_GIB) }),
        ...(request.egressProxy ? { egressPolicy: await egressPolicy(request.egressProxy) } : {}),
        ...(opts.vnetConnection ? { vnetConnectionName: opts.vnetConnection } : {}),
      };
      const res = await call("create sandbox", "POST", "/sandboxes", { json: body, retry: "refused" });
      return json<AzureSandboxInfo>("create sandbox", res);
    },
    async get(id) {
      const res = await call(`get sandbox ${id}`, "GET", `/sandboxes/${encodeURIComponent(id)}`);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }
      return json<AzureSandboxInfo>(`get sandbox ${id}`, res);
    },
    async remove(id) {
      await ok(
        `delete sandbox ${id}`,
        await call(`delete sandbox ${id}`, "DELETE", `/sandboxes/${encodeURIComponent(id)}`),
        true,
      );
    },
    async stop(id) {
      await ok(
        `stop sandbox ${id}`,
        await call(`stop sandbox ${id}`, "POST", `/sandboxes/${encodeURIComponent(id)}/stop`),
      );
    },
    async resume(id) {
      await ok(
        `resume sandbox ${id}`,
        await call(`resume sandbox ${id}`, "POST", `/sandboxes/${encodeURIComponent(id)}/resume`),
      );
    },
    async exec(id, command, timeoutMs) {
      const what = `exec in sandbox ${id}`;
      const res = await call(what, "POST", `/sandboxes/${encodeURIComponent(id)}/executeShellCommand`, {
        json: { command },
        retry: "refused",
        timeoutMs: timeoutMs + EXEC_GRACE_MS,
      });
      const result = await json<Partial<AzureExecResult>>(what, res);
      if (typeof result.exitCode !== "number") throw new Error(`azure ${what}: response has no exit code`);
      return { exitCode: result.exitCode, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    },
    async writeFile(id, path, data) {
      const what = `write ${path} in sandbox ${id}`;
      await ok(
        what,
        await call(what, "POST", `/sandboxes/${encodeURIComponent(id)}/files`, {
          query: { path },
          bytes: data,
          retry: "refused",
        }),
      );
    },
    async readFile(id, path) {
      const what = `read ${path} in sandbox ${id}`;
      const res = await call(what, "GET", `/sandboxes/${encodeURIComponent(id)}/files`, { query: { path } });
      if (res.status === 404) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!res.ok) return fail(what, res);
      return new Uint8Array(await res.arrayBuffer());
    },
    async snapshot(id, name) {
      const what = `snapshot sandbox ${id}`;
      const res = await call(what, "POST", `/sandboxes/${encodeURIComponent(id)}/snapshot`, {
        json: { name },
        retry: "refused",
        timeoutMs: 5 * CONTROL_TIMEOUT_MS,
      });
      const snap = await json<{ id?: string }>(what, res);
      if (!snap.id) throw new Error(`azure ${what}: response has no snapshot id`);
      return { id: snap.id };
    },
    async removeSnapshot(id) {
      const what = `delete snapshot ${id}`;
      await ok(what, await call(what, "DELETE", `/snapshots/${encodeURIComponent(id)}`), true);
    },
  };
}
