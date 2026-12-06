# Replacing Sprites with an Azure agent computer (design)

Status: phase 0 probes done (see "Probe results"). Phase 1 backend built, tested against a fake client, and run once against a real sandbox group (see "Live run"). Azure facts are from Microsoft's ACA Sandboxes docs, Microsoft Learn and the
`@azure/containerapps-sandbox` npm package, as of December 2026. Items marked
**probe** must be tested on a real subscription before we build on them.

Read [`azure.md`](./azure.md) first for core, Postgres, storage and sign-in on Azure.

## Decision

Build a new QM sandbox backend, `azure`, on **Azure Container Apps (ACA) Sandboxes**.

- ACA Sandboxes gives one microVM per sandbox, with its own Linux kernel.
- It has the same building blocks as Sprites: a disk that persists, an exec API, a files
  API, stop and resume, snapshots, and per-sandbox egress rules.
- It went GA in September 2026, in 41 regions. Its Node SDK
  (`@azure/containerapps-sandbox`) is still beta, and its data-plane API version is
  still a preview version.
- Sprites and `azure` can run side by side. QM picks a backend per computer, so users
  move over one at a time.

Effort: about **4 weeks** for one engineer. That is 3 days of live probes, about
2.5 weeks to build and test, and 1 week to migrate and harden.

Fallback, if the probes fail: AKS with Kata pod sandboxing, built like the existing
`porter` backend. It works, but it needs a Kubernetes cluster to run.

## What Sprites gives QM today

`src/sandbox/sprites-sandbox.ts` and `docs/sandbox-preservation.md` define the
behaviour the replacement must keep. The agent must get the same machine on every
provider (the spec's "provider drift" rule).

| Need                            | How Sprites does it                                        | ACA Sandboxes match                                                        |
| ------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| One durable computer per scope  | One sprite per scope, whole disk persists                  | One sandbox per scope; disk kept while stopped                             |
| Run a command                   | WebSocket exec, stdin carries the script                   | `executeShellCommand` → `{exitCode, stdout, stderr}`                       |
| Read and write files            | Filesystem API                                             | `files`, `files/list`, `files/stat`, `files/mkdir`                         |
| Sleep when idle, wake fast      | Sprite sleeps; wakes on use                                | `stop` / `resume` (under a second, per Microsoft)                          |
| Keep background processes alive | Tasks API holds the sprite awake                           | Turn off provider auto-suspend; QM decides when to stop (see below)        |
| Rollback point                  | Copy-on-write checkpoint every used turn (max 1 per 5 min) | `snapshot` (memory + disk); restore = create from snapshot                 |
| Survive delete                  | Export home tar to S3 before delete                        | Same tar export, to Blob through the S3 shim                               |
| Egress only through QM's proxy  | Network policy: allow proxy host only                      | `egressPolicy`: default Deny, allow proxy host                             |
| Size the memory                 | Resources policy, in place                                 | Pick a tier at create; resize = commit to an image, create bigger (tested) |
| Tenant separation               | Token and name prefix per tenant                           | One sandbox group per tenant, or one per deployment                        |
| Health and status               | `check`, checkpoint list                                   | `GET` sandbox state, snapshot records                                      |

## Architecture

```mermaid
flowchart LR
  subgraph ACA["Azure Container Apps environment (VNet)"]
    CORE["QM core<br/>managed identity"]
    EGRESS["Egress proxy<br/>(deploy/egress-proxy)"]
    S3["s3proxy<br/>(S3 → Blob)"]
  end
  PG[("Postgres<br/>azure_sandbox_bodies")]
  BLOB[("Blob Storage<br/>home tars")]
  ACR[("Container Registry<br/>qm agent image")]
  subgraph GROUP["Sandbox group (one region)"]
    IMG["Disk image<br/>qm-agent:&lt;release&gt;"]
    SB1["Sandbox: scope A<br/>microVM, disk"]
    SB2["Sandbox: scope B"]
    SNAP["Snapshots<br/>newest per scope"]
  end

  CORE -- "Entra token<br/>exec · files · stop/resume · snapshot" --> GROUP
  CORE <--> PG
  CORE --> S3 --> BLOB
  ACR -- "import (managed identity)" --> IMG
  IMG --> SB1
  IMG --> SB2
  SB1 -- "egress: proxy only" --> EGRESS
  SB2 -- "egress: proxy only" --> EGRESS
  SB1 -. "home tar via presigned URL" .-> S3
```

- **Control path.** Core calls the data plane at `https://management.<region>.azuredevcompute.io`
  with an Entra token for its managed identity (scope
  `https://management.azuredevcompute.io/.default`). The identity has the role
  "Container Apps SandboxGroup Data Owner" on the sandbox group only. No secret is
  stored.
- **Data path.** Commands and files go over the data-plane API. Sandboxes have no
  inbound ports.
- **Egress path.** Each sandbox gets an egress policy that denies everything except the
  QM egress proxy. The proxy runs as a container app. With a VNet connection on the
  group, the sandboxes reach it on a private address.
- **State.** Postgres holds one record per computer: sandbox id, newest snapshot id,
  last capture time, pending marker, and errors. A cross-core advisory lock guards
  create, snapshot, restore and delete, the same as Sprites.

## How the `Sandbox` interface maps

The backend is built on `createExecSandboxBase` (`src/sandbox/exec-sandbox-base.ts`),
like Sprites, E2B and Modal. The base needs only: exec, read and write a file, make sure
the machine exists, and delete it. Process sessions, file ops, blob staging and export
reuse the shared helpers (`exec-process-session.ts`, `exec-file-ops.ts`,
`home-snapshot.ts`).

| QM call                    | ACA Sandboxes calls                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `provision`                | Read the record. If a sandbox exists: `GET`, and `resume` if Stopped. If not: write a pending record, then `POST /sandboxes` from the release disk image (or the newest snapshot), with labels `qm-org`, `qm-scope`, `qm-kind`, the tier, the egress policy and lifecycle `autoSuspend: off`, `autoDelete: off`. Poll `GET` until Running. Hydrate the home tar if there is no snapshot. Clear the pending marker. |
| `run`                      | `executeShellCommand` with the script wrapped in `timeout <n>`. A script over 64 KiB is written to `/tmp` with the files API first, then run (Modal does the same).                                                                                                                                                                                                                                                |
| `readFile` / `writeFile`   | Files API. Large files go through blob staging (presigned S3 URL fetched inside the sandbox), the same as other backends.                                                                                                                                                                                                                                                                                          |
| `startProcess` and friends | Shared `createExecProcessSessions`: `nohup` plus a process directory. No provider hold is needed, because QM, not Azure, decides when to stop.                                                                                                                                                                                                                                                                     |
| `teardown` (used turn)     | If a snapshot is due (max 1 per 5 min): `POST /sandboxes/{id}/snapshot`, store its id, delete the older one. Then `stop`, unless `keepWarm` keeps background work running.                                                                                                                                                                                                                                         |
| `teardown` with `destroy`  | Export the home tar to Blob, then delete the sandbox and its snapshots. A failed export refuses the delete.                                                                                                                                                                                                                                                                                                        |
| `computerStatus`           | `GET` sandbox state (Running / Stopped / …) and the snapshot record → `recovery.strategy: "provider_snapshot"`.                                                                                                                                                                                                                                                                                                    |
| `restartComputer`          | Stop and resume. If the sandbox is unhealthy, create a new sandbox from the newest snapshot, re-apply the egress policy (snapshots do not keep it), then delete the broken one. A new `memoryGb` commits the sandbox to a disk image and creates a bigger sandbox from it (a snapshot cannot change size).                                                                                                         |
| `reapDeepIdle`             | List Running sandboxes by label. Stop each one with no running process and no use for `DEEP_IDLE_MACHINE_MS`. Delete untracked sandboxes after ten minutes, like Modal.                                                                                                                                                                                                                                            |
| `destroyScope`             | Same as destroy teardown.                                                                                                                                                                                                                                                                                                                                                                                          |

Profile the agent sees:

```ts
{
  backend: "azure",
  writablePersistence: "resident_disk",
  parksOnTeardown: true,
  processSessions: true,
  sizesMemory: true,
  egressEnforcement: "domain",
  spec: { os: "Ubuntu", cpus: 4, memoryMb: 8192, diskGb: 80, homeDir: "/home/user" }
}
```

The default tier is XL (4 vCPU, 8 GiB, 80 GiB). Sprites give 8 CPUs and 100 GB, so pick
2XL (8 vCPU, 16 GiB, 160 GiB) if users need the same headroom. It costs about twice as
much while running.

### Why Azure's auto-suspend is only a backstop

Azure counts a sandbox as idle when it gets no exec, file or ingress call. A background
process (a dev server, a long build) makes none of those, so Azure would freeze it. QM
already knows which processes run, so QM decides: it stops the computer after a used
turn unless work is running. QM keeps Azure's auto-suspend on, with the interval set to
the longest background job lifetime (`BACKGROUND_JOB_TTL_MAX_MS`), so a computer QM
forgets still stops. A frozen process resumes when the computer wakes (probe 5).

## The agent image

1. Build the shared agent image. Use `deploy/e2b/e2b.Dockerfile` as the model, so the
   agent gets the same tools as on other providers.
2. Push it to Azure Container Registry, tagged by QM release.
3. Import it into the sandbox group as a disk image (`diskImages.create`, pulled with
   the group's managed identity). One core does this at boot under a leader lease, and
   records the image in Postgres. The Render backend's golden-image flow
   (`render-base.ts`) is the pattern.
4. A computer keeps the image it was created from. A new release only affects new
   computers and re-creates.

## Configuration

New settings, all on core. There is no secret: the client gets a token from
`DefaultAzureCredential` (managed identity on Azure, `az login` locally). The identity
needs the "Container Apps SandboxGroup Data Owner" role on the group.

| Variable                                                                                | Meaning                                                                              |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `SANDBOX_BACKEND=azure`                                                                 | Make `azure` the default for new computers                                           |
| `AZURE_SANDBOX_GROUP`                                                                   | Turns the backend on. Without it, the other `AZURE_SANDBOX_*` settings are ignored   |
| `AZURE_SANDBOX_SUBSCRIPTION_ID`, `AZURE_SANDBOX_RESOURCE_GROUP`, `AZURE_SANDBOX_REGION` | Where the group is. Required when the group is set                                   |
| `AZURE_SANDBOX_IMAGE`                                                                   | Disk image id in the group. `public:ubuntu` names a Microsoft public image. Required |
| `AZURE_SANDBOX_VNET_CONNECTION`                                                         | Optional VNet connection name in the group. New computers join that private network  |
| `AZURE_SANDBOX_MEMORY_GIB`                                                              | Optional size for new computers: 1, 2, 4, 8, 16 or 32. CPU is half a core per GiB    |
| `AZURE_SANDBOX_SNAPSHOT_S3_BUCKET`                                                      | Optional bucket for portable home tars (Blob through the shim)                       |
| `AZURE_SANDBOX_SNAPSHOT_INTERVAL_SEC`                                                   | Optional. Least time between provider snapshots of one computer. Default 300         |

`EGRESS_PROXY_URL` (or its `azure` form) keeps its meaning: with it set, a computer is
created with an egress policy that denies all hosts except the proxy host.

## Code (phase 1)

| File                                          | What                                                                                                     |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `src/sandbox/azure-client.ts`                 | REST client for the data plane: create, get, delete, stop, resume, exec, files, snapshot. No SDK         |
| `src/sandbox/azure-sandbox.ts`                | The `Sandbox`, on `createExecSandboxBase`                                                                |
| `src/sandbox/sandbox-routing.ts`              | `"azure"` in `SandboxBackendName`. Not tenant-separated: one group serves one deployment                 |
| `src/sandbox/sandbox-settings.ts`             | The settings above, strict parsing                                                                       |
| `src/wiring.ts`                               | `buildAzure()`                                                                                           |
| `db/migrations/0027-azure-sandbox-bodies.sql` | Table `azure_sandbox_bodies` for computer records                                                        |
| `test/azure-sandbox.test.ts`                  | Fake client: create, run, teardown snapshot and stop, wake on 409, restore from snapshot, status, retire |

How it works:

- **Run.** Each command runs through `executeShellCommand`, wrapped so it stops at 590 s
  (Azure ends the call at 600 s but leaves the process running) and so each stream is cut
  at 1 MB with a notice (Azure kills a command whose output passes 1 MiB). A script
  over 64 KiB is uploaded as a file first.
- **Wake.** A call that gets `409 SandboxNotRunning` resumes the computer and tries once more.
- **Teardown.** QM snapshots the computer (at most once per 5 minutes), deletes the
  previous snapshot, and stops the computer unless a background job runs.
- **Lost computer.** When Azure no longer has the computer, QM creates a new one from the
  newest snapshot, with the egress policy passed again (probe 7).
- **Restart.** Stop and resume. If that fails, QM re-creates from the newest snapshot.
  A restart with `memory_gib` is refused: Azure cannot resize a computer made from a snapshot.

### Live run (6 December 2026)

The backend code ran against a real sandbox group in UK South, from a local script with
an `az login` token and Microsoft's public `ubuntu` image. All steps passed in 33 s:

- Create: cold start in about 4 s, including the Postgres record and lock.
- Run: exit code, stdout and stderr came back. 2 MB of output was cut to 1 MB with the
  notice, and the command was not killed.
- Egress: with the proxy host set to `example.com`, that host returned 200 and another
  host 403. After a restore from snapshot, the other host still returned 403.
- Teardown: one snapshot, then the computer was Stopped. The next provision woke the same
  computer, with the file kept.
- A stop outside QM: the next command woke the computer and ran.
- A delete outside QM: the next provision made a new computer from the newest snapshot,
  with the file kept.
- `destroyScope`: the computer and its snapshots were deleted. `DELETE /sandboxes/{id}`
  (204, then 404) and `DELETE /snapshots/{id}` both work.

The run found one bug, now fixed: Azure requires `resources` when it creates from a disk
image, so the client now sends a default of 2 GiB (1 CPU) when no size is set.

Not built yet: the disk-image import at boot, the maintenance sweep for deep-idle
computers, the Bicep for the group, and a live smoke test.

Schema change: one new table, `azure_sandbox_bodies` (`id text`, `json jsonb`,
`tenant_id uuid`, primary key `(tenant_id, id)`, row-level security and claim functions
like the other `*_sandbox_bodies` tables). A row looks like this (invented example):
`{"sandboxId":"sbx-1","snapshotId":"snap-2","snapshotAtMs":1796000000000,"pending":false,"lastSnapshotMs":1796000000000}`.

## Moving users off Sprites

QM stores a backend per computer, so both backends run at once.

1. Set `SANDBOX_BACKEND=azure`. New computers go to Azure. Existing ones stay on Sprites.
2. For each Sprites computer: retire it. With `SPRITES_SNAPSHOT_S3_BUCKET` set, retire
   exports the home tar first.
3. Copy the tar from the Sprites prefix to the Azure prefix in the bucket (a small
   script; **probe** the key layout in `home-snapshot.ts`).
4. The user's next turn creates an Azure computer, which hydrates from the tar.
5. Files and installed tools in the home move. Running processes and system-wide
   installs do not. Tell users before the move.

## Phases

| Phase              | Work                                                                                                | Time      |
| ------------------ | --------------------------------------------------------------------------------------------------- | --------- |
| 0. Probes          | Create one sandbox group in a test subscription. Run the unknowns below with a script. Go or no-go. | 3 days    |
| 1. Backend         | Client, backend, wiring, fake-client tests (done)                                                   | 1.5 weeks |
| 2. Image and infra | Agent image, ACR import, Bicep for the group, VNet, egress proxy                                    | 4 days    |
| 3. Live            | Smoke test, dev instance on Azure, run real agent turns                                             | 3 days    |
| 4. Migrate         | Move pilot users from Sprites; watch errors and cost                                                | 1 week    |

## Probe results (phase 0, run 6 December 2026)

Run on a Free Trial subscription in UK South with [`deploy/azure/sandbox-api.sh`](../deploy/azure/sandbox-api.sh)
and Microsoft's public `ubuntu` image, size 1 vCPU / 2 GiB. **Verdict: go.** No probe
failed. Five findings change the design; they are marked **design change**.

| #   | Probe                | Result                                                                                                                                                                                                                                                                                                                                              |
| --- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Exec                 | Works: exit code, stdout and stderr come back. A 5-minute command finished. **Design change:** one call is capped at 600 seconds; at the cap the call returns exit 137 but the process keeps running. Each of stdout and stderr is capped at 1 MiB, and Azure kills the command when output goes over. Two commands can run at once on one sandbox. |
| 2   | Background process   | With Azure auto-suspend on (the default: 300 s, memory mode), the sandbox was stopped about 6 minutes after the last call **while a background process ran**; the process froze and carried on after resume. With auto-suspend off, it ran with no gaps. Confirms the design: QM turns auto-suspend off and stops computers itself.                 |
| 3   | Stop and resume      | Stop took about 6 s, resume about 1 s. Files, running processes and the egress policy all survived. **Design change:** a command sent to a stopped sandbox fails with `409 SandboxNotRunning`; it does not wake the sandbox, so QM must `resume` first.                                                                                             |
| 4   | Snapshot and restore | A snapshot of a sandbox holding 500 MB of new data took 5.3 s (1 GB stored). Restore made a running sandbox in 0.7 s with the files intact. Snapshots auto-delete after 30 days by default.                                                                                                                                                         |
| 5   | Egress policy        | `defaultAction: Deny` plus one allowed host: the allowed host returned 200, others 403, a raw IP failed. **Design change:** a sandbox restored from a snapshot has no egress policy unless the create request passes it again (passing it works).                                                                                                   |
| 6   | Resize               | **Design change:** a create from a snapshot refuses `resources`, and there is no resize call. What works: `commit` the sandbox to a disk image (2.5 s), then create from that image with the bigger size (2 s). Files are kept and the disk grows with the tier (20 → 40 GiB); memory and processes are not kept, the same as a Sprites restart.    |
| 7   | Auth                 | A user token for `https://management.azuredevcompute.io` works with the data-plane role. Not yet tested with a managed identity (phase 3).                                                                                                                                                                                                          |
| 8   | API versions         | ARM: `Microsoft.App/sandboxGroups@2026-07-01` (GA) and `2026-02-01-preview`; the group reports its endpoint as `https://management.uksouth.azuredevcompute.io`. Data plane: `2026-09-01-preview` and `2026-02-01-preview` work; `2026-07-01` returns 401. Unknown routes or methods also return 401, not 404 or 405.                                |
| 9   | Cost                 | Pending: Cost Management shows usage about a day later.                                                                                                                                                                                                                                                                                             |

Other facts seen:

- A new sandbox from a public image was Running in under 1 second.
- The `ubuntu` image is Ubuntu 26.04, user `root`, home `/root`, with git, curl and Python 3
  but no Node. QM's own image (phase 2) adds the rest.
- Files API: `POST files?path=` with the raw bytes uploads (20 MB in 3.6 s); `GET files?path=`
  downloads (0.4 s). Checksums matched.
- Default disk is 10× the memory in GiB (2 GiB → 20 GiB).

What the findings change in the backend:

- `run`: wrap every script in `timeout` below 600 s and cap output inside the sandbox
  (write to a file, return the tail), as `superserve-sandbox.ts` does with its 2 MiB cap.
  Kill the process group when the call times out. Commands longer than 10 minutes use
  process sessions.
- `provision`: `resume` a Stopped sandbox before any call.
- Every create from a snapshot or image passes the egress policy again.
- `restartComputer` with a new `memoryGb`: commit, create from the image with the new tier,
  delete the old sandbox and the image.

## Risks

| Risk                                                | Impact                        | What we do                                                               |
| --------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------ |
| SDK is beta; data-plane API is a preview version    | Breaking changes              | Pin the version; one wrapper file; smoke test in CI against a test group |
| No published SLA found                              | Hard to promise uptime        | Ask Microsoft before a production rollout; fine for a pilot              |
| Background processes frozen by the platform         | Lost work                     | QM controls suspend (above); confirmed by probe 2                        |
| Snapshots auto-delete after 30 days                 | Lost rollback points          | Keep the portable tar export as the durable copy                         |
| Quota: 300 active cores per region per subscription | About 75 running XL computers | Stop idle computers fast; request more quota                             |
| Cost unknown                                        | Budget risk                   | Probe 9; stop idle computers; pick the smallest tier that works          |
| Region lock: a group stays in one region            | No region failover            | Pick the region next to core; tars in Blob are the recovery path         |

## Not in scope

- Published web apps (`DEPLOY_PROVIDER`). ACA Sandboxes can expose ports, so a later
  `azure` deploy provider could reuse this client.
- Credential injection with egress `Transform` rules. It could replace parts of QM's
  egress proxy later, but QM's proxy already does this on every provider.
