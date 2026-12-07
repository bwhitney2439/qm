import { randomUUID } from "node:crypto";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { sleep } from "../util/async.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { errMessage, swallow } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { createExecProcessSessions, type ExecProcessIo } from "./exec-process-session.ts";
import {
  createBackendBlobStaging,
  createExecExport,
  createExecFileOps,
  type BlobStagingOptions,
} from "./exec-file-ops.ts";
import type { CredentialPathSpec } from "../credentials/resident-paths.ts";
import { ephemeralCredLinkPaths } from "../credentials/resident-paths.ts";
import { CapabilityUnsupportedError, visibleNotInstalled, visibleTools } from "./sandbox.ts";
import { createExecSandboxBase, sandboxScopeName } from "./exec-sandbox-base.ts";
import { createLayerToolInstaller } from "./layer-tool-install.ts";
import {
  attemptSnapshot,
  createHomeSnapshotOps,
  HOME_SNAPSHOT_PRUNE,
  snapshotDue,
  type HomeSnapshotStore,
  type SnapshotBookkeeping,
} from "./home-snapshot.ts";
import type { LayerInstallFile } from "../deployment/load-layer.ts";
import { isSandboxNotRunning, type AzureSandboxClient, type AzureSandboxSource } from "./azure-client.ts";
import type {
  AgentComputerProfile,
  ComputerStatus,
  ExecResult,
  Sandbox,
  SandboxHandle,
  TeardownOptions,
} from "./sandbox.ts";

const HOME_DIR = "/root";
const HOME_TAR = `${HOME_DIR}/.qm-home.tar`;
const EXEC_CAP_SEC = 590;
const OUTPUT_CAP_BYTES = 1_000_000;
const INLINE_SCRIPT_BYTES = 64 * 1024;
const GUEST_PROBE_TIMEOUT_SEC = 15;
const SNAPSHOT_INTERVAL_MS = 5 * 60_000;
const SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60_000;
const RUNNING_POLL_MS = 500;
const RUNNING_DEADLINE_MS = 120_000;
const RESUMABLE_STATES: ReadonlySet<string> = new Set(["Stopped", "Idle", "Stopping"]);

export interface StoredAzureSandbox extends SnapshotBookkeeping {
  sandboxId?: string;
  pending?: boolean;
  snapshotId?: string;
  snapshotAtMs?: number;
}

export interface AzureSandboxOptions extends BlobStagingOptions {
  client: AzureSandboxClient;
  image: AzureSandboxSource;
  memoryGib?: number;
  namePrefix?: string;
  defaultTimeoutSec?: number;
  keepWarmSec: number;
  egressProxyUrl?: string;
  snapshotIntervalMs?: number;
  snapshots?: HomeSnapshotStore;
  store: DurableMap<StoredAzureSandbox>;
  advisoryLock: AdvisoryLock;
  extraTools?: string[];
  credentialPaths?: CredentialPathSpec[];
  layerToolFiles?: () => readonly LayerInstallFile[];
  onError?: (e: { category: string; code: string; message: string; scopeLabel?: string }) => void;
}

function capturedExecScript(script: string, timeoutSec: number): string {
  const uid = randomUUID();
  const body = `/tmp/.qm-exec-${uid}.sh`;
  const out = `/tmp/.qm-exec-${uid}.out`;
  const err = `/tmp/.qm-exec-${uid}.err`;
  const eof = `__QM_EOF_${uid}__`;
  const notice = (stream: string) =>
    `printf '\\n[azure: ${stream} truncated at ${OUTPUT_CAP_BYTES} bytes; redirect large output to a file]\\n'`;
  return [
    `cat > ${body} <<'${eof}'`,
    script,
    eof,
    `timeout -k 5 ${timeoutSec} sh ${body} > ${out} 2> ${err}; rc=$?`,
    `head -c ${OUTPUT_CAP_BYTES} ${out}`,
    `[ "$(wc -c < ${out})" -gt ${OUTPUT_CAP_BYTES} ] && ${notice("stdout")} >&2`,
    `head -c ${OUTPUT_CAP_BYTES} ${err} >&2`,
    `[ "$(wc -c < ${err})" -gt ${OUTPUT_CAP_BYTES} ] && ${notice("stderr")} >&2`,
    `rm -f ${body} ${out} ${err}`,
    `exit $rc`,
  ].join("\n");
}

export function createAzureSandbox(opts: AzureSandboxOptions): Sandbox {
  const { client, store, advisoryLock } = opts;
  const prefix = opts.namePrefix ?? "qm";
  const nameFor = (scope: string): string => sandboxScopeName(prefix, scope);
  const defaultTimeoutSec = Math.min(opts.defaultTimeoutSec ?? EXEC_CAP_SEC, EXEC_CAP_SEC);
  const snapshotIntervalMs = opts.snapshotIntervalMs ?? SNAPSHOT_INTERVAL_MS;
  const proxyUrl = opts.egressProxyUrl ? new URL(opts.egressProxyUrl) : undefined;
  const egressProxy = proxyUrl && {
    host: proxyUrl.hostname,
    port: Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80),
  };
  const ensured = new Set<string>();
  const sandboxIds = new Map<string, string>();

  const lifecycleKey = (name: string): string => `azure-lifecycle:${name}`;
  const withLifecycle = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
    advisoryLock.withLock(lifecycleKey(name), fn);

  const reportError = (category: string, code: string, message: string, scopeLabel?: string): void => {
    try {
      opts.onError?.({ category, code, message, ...(scopeLabel ? { scopeLabel } : {}) });
    } catch (e) {
      swallow(`azure-sandbox: ${code} report`, e);
    }
  };

  const forget = (name: string): void => {
    ensured.delete(name);
  };

  async function sandboxIdFor(name: string): Promise<string> {
    const known = sandboxIds.get(name);
    if (known) return known;
    const id = (await store.get(name))?.sandboxId;
    if (!id) throw new Error(`azure ${name}: no sandbox is recorded for this computer`);
    sandboxIds.set(name, id);
    return id;
  }

  async function waitRunning(id: string): Promise<void> {
    const deadline = Date.now() + RUNNING_DEADLINE_MS;
    for (;;) {
      const info = await client.get(id);
      if (!info) throw new Error(`azure sandbox ${id} disappeared while starting`);
      if (info.state === "Running") return;
      if (info.state === "StopFailed") throw new Error(`azure sandbox ${id} is in state StopFailed`);
      if (Date.now() > deadline) throw new Error(`azure sandbox ${id} is still ${info.state} after 120s`);
      await sleep(RUNNING_POLL_MS);
    }
  }

  async function wake(id: string): Promise<void> {
    const info = await client.get(id);
    if (!info) throw new Error(`azure sandbox ${id} is gone`);
    if (info.state === "Stopping") await waitState(id, "Stopped");
    if (info.state !== "Running" && info.state !== "Creating") await client.resume(id);
    await waitRunning(id);
  }

  async function waitState(id: string, want: string): Promise<void> {
    const deadline = Date.now() + RUNNING_DEADLINE_MS;
    for (;;) {
      const info = await client.get(id);
      if (!info || info.state === want) return;
      if (Date.now() > deadline) throw new Error(`azure sandbox ${id} is still ${info.state} after 120s`);
      await sleep(RUNNING_POLL_MS);
    }
  }

  async function execOnce(id: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const capped = Math.min(timeoutSec, EXEC_CAP_SEC);
    let runnable = script;
    if (Buffer.byteLength(script, "utf8") > INLINE_SCRIPT_BYTES) {
      const path = `/tmp/.qm-script-${randomUUID()}.sh`;
      await client.writeFile(id, path, Buffer.from(script, "utf8"));
      runnable = `sh ${shq(path)}; rc=$?; rm -f ${shq(path)}; exit $rc`;
    }
    const r = await client.exec(id, capturedExecScript(runnable, capped), capped * 1000);
    return { stdout: r.stdout, stderr: r.stderr, code: r.exitCode, timedOut: r.exitCode === 124 };
  }

  async function execRaw(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const id = await sandboxIdFor(name);
    try {
      return await execOnce(id, script, timeoutSec);
    } catch (e) {
      if (!isSandboxNotRunning(e)) throw e;
      await wake(id);
      return execOnce(id, script, timeoutSec);
    }
  }

  async function writeAbsBytes(name: string, absPath: string, data: Uint8Array): Promise<void> {
    const id = await sandboxIdFor(name);
    const staged = `/tmp/.qm-upload-${randomUUID()}`;
    await client.writeFile(id, staged, data);
    const dir = absPath.slice(0, absPath.lastIndexOf("/")) || "/";
    const moved = await execRaw(name, `mkdir -p ${shq(dir)} && mv -f ${shq(staged)} ${shq(absPath)}`, 60);
    if (moved.code !== 0) throw new Error(`azure write ${absPath}: ${moved.stderr.trim() || `exit ${moved.code}`}`);
  }

  async function readAbsBytes(name: string, absPath: string): Promise<Uint8Array | null> {
    return client.readFile(await sandboxIdFor(name), absPath);
  }

  const homeSnapshots = opts.snapshots
    ? createHomeSnapshotOps<string>({
        label: "azure",
        homeDir: HOME_DIR,
        homeTarPath: HOME_TAR,
        prunePaths: [
          ...HOME_SNAPSHOT_PRUNE,
          ...ephemeralCredLinkPaths(opts.credentialPaths ?? []).map(({ rel }) => `./${rel}`),
        ],
        store: opts.snapshots,
        io: {
          runCommand: async (name, script, timeoutMs) => {
            const r = await execRaw(name, script, Math.ceil(timeoutMs / 1000));
            return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr };
          },
          readFileBytes: readAbsBytes,
          writeFileBytes: writeAbsBytes,
        },
      })
    : undefined;

  async function createSandbox(name: string, source: AzureSandboxSource): Promise<string> {
    const info = await client.create({
      source,
      ...(opts.memoryGib ? { memoryGib: opts.memoryGib } : {}),
      labels: { "qm-prefix": prefix, "qm-name": name },
      ...(egressProxy ? { egressProxy } : {}),
      suspendAfterIdleSec: opts.keepWarmSec,
    });
    await store.merge(name, { sandboxId: info.id });
    sandboxIds.set(name, info.id);
    await waitRunning(info.id);
    return info.id;
  }

  async function deleteSandbox(name: string): Promise<void> {
    const record = await store.get(name);
    if (record?.sandboxId) await client.remove(record.sandboxId);
    if (record?.snapshotId) await client.removeSnapshot(record.snapshotId);
    sandboxIds.delete(name);
    forget(name);
    await store.delete(name);
  }

  async function exportHome(name: string, scope: string): Promise<void> {
    const record = await store.get(name);
    if (!homeSnapshots || !record?.sandboxId || record.pending) return;
    if (!(await client.get(record.sandboxId))) return;
    await homeSnapshots.snapshotHome(scope, name);
  }

  async function snapshotIfDue(name: string, tdOpts?: TeardownOptions): Promise<void> {
    const book = await store.get(name);
    if (!book?.sandboxId || book.pending) return;
    const record = (patch: Partial<StoredAzureSandbox>) => store.merge(name, patch);
    if (!tdOpts?.homeUnchanged && book.homeDirty !== true) await record({ homeDirty: true });
    if (!snapshotDue(book, tdOpts, snapshotIntervalMs)) return;
    await attemptSnapshot(
      book,
      record,
      async () => {
        const previous = book.snapshotId;
        const snap = await client.snapshot(book.sandboxId!, `${name}-${Date.now()}`);
        const now = Date.now();
        await record({ snapshotId: snap.id, snapshotAtMs: now, lastSnapshotMs: now, homeDirty: false });
        if (previous)
          await client
            .removeSnapshot(previous)
            .catch((e) => reportError("sandbox_snapshot", "snapshot_prune_failed", errMessage(e), base.scopeFor(name)));
      },
      (message) => reportError("sandbox_snapshot", "snapshot_failed", message, base.scopeFor(name)),
    );
  }

  const base = createExecSandboxBase({
    label: "azure",
    prefix,
    homeDir: HOME_DIR,
    defaultTimeoutSec,
    credentialPaths: opts.credentialPaths ?? [],
    installLayerTools: createLayerToolInstaller(opts.layerToolFiles ?? (() => [])),
    combineLayerToolPrep: true,
    egressProxyUrl: opts.egressProxyUrl,
    deleteFailureCode: "azure_sandbox_delete_failed",
    onError: opts.onError,
    exec: execRaw,
    writeAbsBytes,
    readAbsBytes,
    ensureResident(name, onStatus) {
      return withLifecycle(name, async () => {
        const record = await store.get(name);
        if (ensured.has(name) && !record?.pending) return { coldStart: false };
        const existing = record?.sandboxId && !record.pending ? await client.get(record.sandboxId) : undefined;
        if (existing) {
          sandboxIds.set(name, existing.id);
          if (existing.state !== "Running") {
            onStatus?.("Waking the computer…");
            await wake(existing.id);
          }
          ensured.add(name);
          return { coldStart: false };
        }
        if (record?.sandboxId && record.pending) await client.remove(record.sandboxId);
        const snapshotId = record?.snapshotId;
        await store.put(name, {
          ...(snapshotId ? { snapshotId } : {}),
          ...(record?.snapshotAtMs ? { snapshotAtMs: record.snapshotAtMs } : {}),
          pending: true,
        });
        onStatus?.("Preparing the computer…");
        const scope = base.scopeFor(name);
        try {
          await createSandbox(name, snapshotId ? { snapshot: { id: snapshotId } } : opts.image);
          const hydrated = !snapshotId && homeSnapshots && scope ? await homeSnapshots.hydrateHome(scope, name) : false;
          await store.merge(name, { pending: false });
          ensured.add(name);
          return { coldStart: !snapshotId && !hydrated };
        } catch (e) {
          forget(name);
          reportError("sandbox_hydrate", "hydrate_failed", errMessage(e), scope);
          throw e;
        }
      });
    },
    isProvisioned: (name) => ensured.has(name),
    async recreateScratch(name) {
      await deleteSandbox(name);
      await store.put(name, {});
      await createSandbox(name, opts.image);
      ensured.add(name);
    },
    deleteInstance: deleteSandbox,
    forgetInstance: forget,
  });

  const profile: AgentComputerProfile = {
    backend: "azure",
    writablePersistence: "resident_disk",
    parksOnTeardown: true,
    processSessions: true,
    egressEnforcement: opts.egressProxyUrl ? "domain" : "none",
    spec: {
      os: "Ubuntu — Azure Container Apps Sandbox microVM: the disk persists; a stopped computer keeps its memory and running processes and resumes in about a second",
      get tools() {
        return visibleTools(["git", "curl", "tar", "python3", ...(opts.extraTools ?? [])]);
      },
      get notInstalled() {
        return visibleNotInstalled(["node", "gh", "aws", "gcloud", "kubectl", "az"], opts.extraTools ?? []);
      },
      ...(opts.memoryGib
        ? { cpus: opts.memoryGib / 2, memoryMb: opts.memoryGib * 1024, diskGb: opts.memoryGib * 10 }
        : {}),
      homeDir: HOME_DIR,
      workdir: base.workspaceDir,
    },
  };

  const procIo: ExecProcessIo = {
    run(handle, command, execOpts): Promise<ExecResult> {
      const timeoutSec = execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : defaultTimeoutSec;
      return execRaw(handle.id, command, timeoutSec);
    },
  };
  const procSessions = createExecProcessSessions(procIo);

  const execFileOps = createExecFileOps({
    label: "azure",
    exec: (id, script, t) => execRaw(id, script, t),
    writeInline: (id, abs, data) => writeAbsBytes(id, abs, data),
  });

  const blobStaging = createBackendBlobStaging("azure", (id, script, t) => execRaw(id, script, t), opts);

  const execExport = createExecExport({
    label: "azure",
    exec: (id, script, t) => execRaw(id, script, t),
    readAbsBytes,
    defaultHomeDir: HOME_DIR,
    ephemeralCredentialPrefixes: ephemeralCredLinkPaths(opts.credentialPaths ?? []).map(({ rel }) => rel),
  });

  return {
    profile,
    startProcess: procSessions.startProcess,
    readProcess: procSessions.readProcess,
    writeStdin: procSessions.writeStdin,
    signalProcess: procSessions.signalProcess,
    listProcesses: procSessions.listProcesses,
    ...execFileOps,
    ...blobStaging,
    provision: base.provision,
    run: base.run,
    writeFileBytes: base.writeFileBytes,
    writeFile: base.writeFile,
    readFileBytes: base.readFileBytes,
    readFile: base.readFile,
    exportFiles: execExport.exportFiles,

    async destroyScope(scopeId: string): Promise<void> {
      const name = nameFor(scopeId);
      return base.provisionQueue(scopeId, () =>
        withLifecycle(name, async () => {
          await exportHome(name, scopeId);
          await deleteSandbox(name);
        }),
      );
    },

    ...(homeSnapshots
      ? {
          async persistHomeSnapshot(scopeId: string): Promise<void> {
            const name = nameFor(scopeId);
            return base.provisionQueue(scopeId, () =>
              withLifecycle(name, async () => {
                const record = await store.get(name);
                if (!record?.sandboxId || record.pending)
                  throw new Error(`azure persistHomeSnapshot: no ready computer for ${scopeId}`);
                await homeSnapshots.snapshotHome(scopeId, name);
              }),
            );
          },
        }
      : {}),

    async computerStatus(scopeId: string): Promise<ComputerStatus> {
      const name = nameFor(scopeId);
      const record = await store.get(name);
      if (!record?.sandboxId)
        return { machine: "no Azure sandbox provisioned yet", provisioned: false, guestResponsive: false };
      const recovery: ComputerStatus["recovery"] = {
        strategy: "provider_snapshot",
        ...(record.snapshotId && record.snapshotAtMs
          ? {
              checkpointId: record.snapshotId,
              checkpointAtMs: record.snapshotAtMs,
              checkpointExpiresAtMs: record.snapshotAtMs + SNAPSHOT_RETENTION_MS,
            }
          : {}),
      };
      let info;
      try {
        info = await client.get(record.sandboxId);
      } catch (e) {
        return { machine: `status failed: ${errMessage(e)}`, provisioned: true, guestResponsive: false, recovery };
      }
      if (!info)
        return { machine: `sandbox ${record.sandboxId} is gone`, provisioned: false, guestResponsive: false, recovery };
      if (info.state !== "Running")
        return {
          machine: `sandbox ${info.id}: ${info.state}`,
          ...(RESUMABLE_STATES.has(info.state) ? { lifecycleState: "paused" as const } : {}),
          provisioned: true,
          guestResponsive: false,
          recovery,
        };
      let guestResponsive = false;
      let probeError: string | undefined;
      try {
        guestResponsive = (await execOnce(info.id, "true", GUEST_PROBE_TIMEOUT_SEC)).code === 0;
      } catch (e) {
        probeError = errMessage(e);
      }
      return {
        machine: `sandbox ${info.id}: Running`,
        lifecycleState: "running",
        provisioned: true,
        guestResponsive,
        recovery,
        ...(probeError ? { probeError } : {}),
      };
    },

    async restartComputer(scopeId: string, memoryGb?: number): Promise<void> {
      if (memoryGb !== undefined) throw new CapabilityUnsupportedError("azure", "choosing memory on restart");
      const name = nameFor(scopeId);
      return base.provisionQueue(`restart:${name}`, () =>
        withLifecycle(name, async () => {
          const record = await store.get(name);
          if (!record?.sandboxId || record.pending) throw new Error(`azure restart ${name}: no ready computer`);
          forget(name);
          const id = record.sandboxId;
          const restartFailure = await (async () => {
            const info = await client.get(id);
            if (!info) return "the sandbox is gone";
            if (info.state === "Running") await client.stop(id);
            await waitState(id, "Stopped");
            await client.resume(id);
            await waitRunning(id);
            return undefined;
          })().catch((e: unknown) => errMessage(e));
          if (restartFailure === undefined) return;
          if (!record.snapshotId) throw new Error(`azure restart ${name}: ${restartFailure}; no snapshot to restore`);
          await client.remove(id).catch((e) => swallow("azure-sandbox: delete after failed restart", e));
          await createSandbox(name, { snapshot: { id: record.snapshotId } });
          reportError(
            "agent_computer",
            "checkpoint_restored",
            `azure ${name}: restart failed (${restartFailure}); restored snapshot ${record.snapshotId} from ${new Date(record.snapshotAtMs ?? 0).toISOString()}`,
            scopeId,
          );
        }),
      );
    },

    async reapDeepIdle(): Promise<{ reaped: number }> {
      let reaped = 0;
      await claimThenBind(store.claimTenants, async () => {
        for (const [name, listed] of await store.entries())
          if (listed.pending && listed.sandboxId)
            await advisoryLock
              .tryWithLock(lifecycleKey(name), async () => {
                const { sandboxId, ...rest } = (await store.get(name)) ?? {};
                if (!rest.pending || !sandboxId) return;
                await client.remove(sandboxId);
                sandboxIds.delete(name);
                await store.put(name, rest);
                reaped++;
              })
              .catch((e) =>
                reportError("sandbox_reap", "failed_start_reap_failed", errMessage(e), base.scopeFor(name)),
              );
      });
      return { reaped };
    },

    async teardown(handle: SandboxHandle, tdOpts?: TeardownOptions): Promise<void> {
      if (handle.scratch) return base.teardown(handle, tdOpts);
      return withLifecycle(handle.id, async () => {
        if (tdOpts?.destroy) {
          await exportHome(handle.id, base.scopeFor(handle.id) ?? handle.id);
          return base.teardown(handle, tdOpts);
        }
        await snapshotIfDue(handle.id, tdOpts);
        if (tdOpts?.keepWarm) return;
        const id = (await store.get(handle.id))?.sandboxId;
        if (!id) return;
        forget(handle.id);
        await client
          .stop(id)
          .catch((e) => reportError("agent_computer", "stop_failed", errMessage(e), base.scopeFor(handle.id)));
      });
    },
  };
}
