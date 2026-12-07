import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createAzureSandbox } from "../src/sandbox/azure-sandbox.ts";
import {
  AzureSandboxApiError,
  type AzureCreateRequest,
  type AzureSandboxClient,
  type AzureSandboxInfo,
} from "../src/sandbox/azure-client.ts";
import { scopeId } from "../src/types.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { testAdvisoryLock, testMap } from "./support/test-database.ts";

const run = promisify(execFile);
const scope = scopeId("personal", "tester");

interface FakeBox {
  info: AzureSandboxInfo;
  root: string;
  request: AzureCreateRequest;
}

let work: string;
let boxes: Map<string, FakeBox>;
let snapshots: Map<string, string>;
let calls: string[];

function fakeClient(): AzureSandboxClient {
  let next = 0;
  const box = (id: string): FakeBox => {
    const found = boxes.get(id);
    if (!found) throw new AzureSandboxApiError(`sandbox ${id}`, 404, "NotFound", "");
    return found;
  };
  const local = (b: FakeBox, path: string) => join(b.root, path);
  return {
    async create(request) {
      const id = `sbx-${++next}`;
      const root = join(work, id);
      await mkdir(join(root, "root"), { recursive: true });
      await mkdir(join(root, "tmp"), { recursive: true });
      if ("snapshot" in request.source) await cp(snapshots.get(request.source.snapshot.id)!, root, { recursive: true });
      const info = { id, state: "Running", labels: request.labels, resources: { cpu: "1000m", memory: "2048Mi" } };
      boxes.set(id, { info, root, request });
      calls.push(`create ${"snapshot" in request.source ? "snapshot" : "image"}`);
      return info;
    },
    async get(id) {
      return boxes.get(id)?.info;
    },
    async remove(id) {
      boxes.delete(id);
      calls.push(`remove ${id}`);
    },
    async stop(id) {
      box(id).info.state = "Stopped";
      calls.push(`stop ${id}`);
    },
    async resume(id) {
      box(id).info.state = "Running";
      calls.push(`resume ${id}`);
    },
    async exec(id, command) {
      const b = box(id);
      if (b.info.state !== "Running") throw new AzureSandboxApiError("exec", 409, "SandboxNotRunning", "");
      const shim = join(work, "bin");
      const script = command.replaceAll("/root", join(b.root, "root")).replaceAll("/tmp/", join(b.root, "tmp/"));
      const r = await run("sh", ["-c", script], { env: { PATH: `${shim}:${process.env.PATH}` } }).then(
        (ok) => ({ exitCode: 0, stdout: ok.stdout, stderr: ok.stderr }),
        (e: { code: number; stdout: string; stderr: string }) => ({
          exitCode: e.code,
          stdout: e.stdout,
          stderr: e.stderr,
        }),
      );
      return r;
    },
    async writeFile(id, path, data) {
      const target = local(box(id), path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
    },
    async readFile(id, path) {
      return readFile(local(box(id), path)).catch(() => null);
    },
    async snapshot(id) {
      const snap = `snap-${++next}`;
      const dir = join(work, snap);
      await cp(box(id).root, dir, { recursive: true });
      snapshots.set(snap, dir);
      calls.push(`snapshot ${id}`);
      return { id: snap };
    },
    async removeSnapshot(id) {
      snapshots.delete(id);
      calls.push(`remove-snapshot ${id}`);
    },
  };
}

function make(extra: Partial<Parameters<typeof createAzureSandbox>[0]> = {}): Sandbox {
  return createAzureSandbox({
    client: fakeClient(),
    image: { diskImage: { name: "ubuntu", isPublic: true } },
    keepWarmSec: 3600,
    egressProxyUrl: "https://proxy.example.com:443",
    snapshotIntervalMs: 0,
    store: testMap(),
    advisoryLock: testAdvisoryLock(),
    ...extra,
  });
}

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "qm-azure-"));
  await mkdir(join(work, "bin"));
  await writeFile(join(work, "bin", "timeout"), '#!/bin/sh\n[ "$1" = "-k" ] && shift 2\nshift\nexec "$@"\n', {
    mode: 0o755,
  });
  boxes = new Map();
  snapshots = new Map();
  calls = [];
});
afterEach(() => rm(work, { recursive: true, force: true }));

test("a new computer is created from the image with the egress proxy and Azure's idle stop as a backstop", async () => {
  const sandbox = make();
  const handle = await sandbox.provision(scope);
  assert.equal(handle.coldStart, true);
  const [created] = [...boxes.values()];
  assert.deepEqual(created!.request.egressProxy, { host: "proxy.example.com", port: 443 });
  assert.equal(created!.request.suspendAfterIdleSec, 3600);
  const r = await sandbox.run(handle, "echo out; echo err >&2; exit 3");
  assert.deepEqual([r.code, r.stdout.trim(), r.stderr.trim(), r.timedOut], [3, "out", "err", false]);
});

test("teardown snapshots and stops the computer, and the next turn wakes the same one", async () => {
  const sandbox = make();
  const handle = await sandbox.provision(scope);
  await sandbox.writeFile(handle, "note.txt", "kept");
  await sandbox.teardown(handle);
  const [id] = [...boxes.keys()];
  assert.equal(boxes.get(id!)!.info.state, "Stopped");
  const again = await sandbox.provision(scope);
  assert.equal(again.coldStart, false);
  assert.equal(await sandbox.readFile(again, "note.txt"), "kept");
  assert.deepEqual(calls, ["create image", `snapshot ${id}`, `stop ${id}`, `resume ${id}`]);
});

test("a command sent to a computer stopped elsewhere wakes it first", async () => {
  const sandbox = make();
  const handle = await sandbox.provision(scope);
  const [b] = [...boxes.values()];
  b!.info.state = "Stopped";
  const r = await sandbox.run(handle, "echo awake");
  assert.equal(r.stdout.trim(), "awake");
});

test("a computer that Azure lost comes back from its newest snapshot", async () => {
  const sandbox = make();
  const handle = await sandbox.provision(scope);
  await sandbox.writeFile(handle, "note.txt", "from snapshot");
  await sandbox.teardown(handle);
  boxes.clear();
  const restored = await sandbox.provision(scope);
  assert.equal(restored.coldStart, false);
  assert.equal(await sandbox.readFile(restored, "note.txt"), "from snapshot");
  assert.equal(calls.at(-1), "create snapshot");
});

test("status reports a stopped computer as paused with its snapshot, and retire deletes both", async () => {
  const sandbox = make();
  await sandbox.teardown(await sandbox.provision(scope));
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.lifecycleState, "paused");
  assert.equal(status.recovery?.strategy, "provider_snapshot");
  assert.ok(status.recovery?.checkpointId);
  await sandbox.destroyScope!(scope);
  assert.equal(boxes.size, 0);
  assert.equal(snapshots.size, 0);
  assert.equal((await sandbox.computerStatus!(scope)).provisioned, false);
});

test("the sweep deletes the Azure computer a failed start left behind, and a later start still works", async () => {
  let fail = true;
  const snapshots = {
    async open() {
      if (fail) throw new Error("Region is missing");
      return null;
    },
    put: async () => {},
    createUpload: () => Promise.reject(new Error("unused")),
  };
  const sandbox = make({ snapshots });
  await assert.rejects(sandbox.provision(scope), /Region is missing/);
  assert.equal(boxes.size, 1);
  assert.deepEqual(await sandbox.reapDeepIdle!(0), { reaped: 1 });
  assert.equal(boxes.size, 0);
  fail = false;
  await sandbox.provision(scope);
  assert.equal(boxes.size, 1);
});
