# Several Workspaces in one external Worker process

[English](2026-12-31-managed-external-shared-worker.md) | [简体中文](2026-12-31-managed-external-shared-worker.zh-CN.md)

Status: steps 1 to 6 and step 8 are implemented, see [Results](#results). Date: 2026-12-31. Code facts were checked against main (`d5aa63819a`). Issue: #23473.

## Problem

An external Worker process serves exactly one Workspace. A deployment that gives a user one container with several projects needs one Worker process, one port and one endpoint for each project. The projects cannot share the process, although they belong to the same user and lie on the same machine.

The [local pool](2026-12-27-managed-physical-worker-pool.md) (#22734) already runs up to 16 Workspaces in one process, but only for Workers that the Broker starts itself. It refuses external Workers and extension packages.

## Terms

- **Binding:** the Broker's record that one Workspace runs on one Runtime. It has its own lease and token.
- **Slot:** the part of a shared Worker process that serves one binding.
- **Provider:** the service of the deployment that starts and stops containers for the Broker.
- **Pool token:** a secret that only the provider and the Worker know. It allows the provider to add slots.
- **Dedicated Worker:** a Worker process for one binding, as today.

## Goals and non-goals

- Two Workspaces with separate storage registrations run Turns at the same time in one Worker process, with extension packages, Hooks and MCP servers.
- Each request reaches only its own binding. A problem in one registration does not affect the other slots.
- One Workspace can be drained while the others work.
- After a restart of the process, all Workspaces go on, as with a dedicated Worker.
- A deployment that does not opt in does not change.
- Not a goal: several Workspaces on one storage registration. That is #23044.
- Not a goal: protection between Workspaces of one process. See [Trust](#7-trust).
- Not a goal: moving a Workspace between a shared and a dedicated Worker while it is in use.

The first version shares only Workers that run extension packages in `developer-process-group` mode with workspace isolation. Files-only Workers, the session-isolated external Shell, the cgroup mode and a private root keep a dedicated Worker. A shared Worker refuses them with `managed_runtime_pool_profile_unsupported`.

## What the deployment registers

Each project has its own storage registration, as today. For durable storage, the owner of a registration is derived from `providerId` and `physicalKey`, and it is unique across all tenants. Two projects in one container therefore need two different `physicalKey` values. With the same value, the second registration fails with `409 alias_conflict`.

| Field               | Project A             | Project B             | Rule                      |
| ------------------- | --------------------- | --------------------- | ------------------------- |
| `tenantWorkspaceId` | `ws-a`                | `ws-b`                | Same as the Workspace ID  |
| `physicalKey`       | `vol-1.project-a`     | `vol-1.project-b`     | Unique per provider       |
| `aliasPath`         | `/tenant-1/project-a` | `/tenant-1/project-b` | Unique across all tenants |
| `mountRoot`         | `/projects/a`         | `/projects/b`         | Must not contain another  |

The key names the directory, not the registration. The same directory must always get the same key. Otherwise two owners could write to it, and the server cannot detect that.

## Design

```
Broker ── provision, observe ──> Provider ── writes contexts/<name>/, register ──┐
   │                                                                             v
   └────────── one endpoint, one token per binding ──────────────> Worker process
                                                                   slot A │ slot B
```

The Broker does not change for steps 1 to 6. It sees several bindings that happen to have the same endpoint.

### 1. One directory for each binding

The provider starts the Worker with the existing options, `--container-boot <pool>/boot.json --port <port>`. The file is a pool boot document, the same as for the local pool, plus the tenant:

```json
{
  "type": "pool-boot",
  "version": 1,
  "token": "<pool token>",
  "physicalWorkerId": "<id>",
  "physicalWorkerIncarnation": "<id>",
  "tenantId": "<tenant>"
}
```

Each binding has a private directory (`0700`) next to it, with the two files that a dedicated Worker gets today:

```
<pool>/boot.json
<pool>/contexts/<name>/boot.json           from the provision request
<pool>/contexts/<name>/registration.json
<pool>/contexts/<name>/drained.json        written by the Worker, see step 5
```

`<name>` has 1 to 128 characters from `A-Z a-z 0-9 . _ -` and starts with a letter or a digit. A hash of the `provisionRequestId` works. The provider writes the directory under a name that starts with a dot and then renames it, so the Worker never reads half of it.

`<pool>` is a private directory (`0700`) too, and the Worker creates `contexts` if it is missing.

The Worker opens one port. The publication routes are already on the main port, so the second publication port is not needed.

### 2. The provider adds a slot

For a new binding, the provider writes the directory and calls the existing route of the local pool:

```
POST /internal/managed-runtime-pool/v1/contexts/register
Authorization: Bearer <pool token>
{ "protocolVersion": 1, "context": "<name>" }
```

The request carries a name and not a path, so the pool token cannot make the Worker read other files. The Worker checks the directory exactly as it checks a dedicated boot today, and then builds the slot.

- **Next generation.** The extension cache outlives a binding. On the first registration of a binding, the Worker forgets which packages the Sessions of this Workspace had installed under an earlier one. The Sessions install them again, from the archives in the cache.
- **Repeated requests.** The same name gives the same answer. After a lost answer, the provider repeats the call.
- **One at a time for each identity.** Today two overlapping registrations of one identity both build a slot, and one is thrown away. With extension packages this is dangerous: the second one could take the process ledger of the first for the ledger of an earlier process, and stop its commands. The second request now waits for the first.
- **Overlapping directories.** If the `mountRoot` equals, contains or lies in the one of a live slot, the answer is `409 managed_runtime_pool_mount_conflict`. This includes registrations that are still running. Storage registration does not check this today.
- **Refused bindings.** Another tenant gets `409 managed_runtime_identity_conflict`, and a drained binding `409 managed_runtime_pool_drained` (step 5). A directory that is missing, incomplete or not private gets `400`.
- **Limit.** A process has at most 16 live slots. The next one gets `503 managed_runtime_pool_full`, and the provider starts another process.

The provider answers `RUNNING` for a binding only after its registration has succeeded.

### 3. What a slot owns

Each slot has its own mount, installed contexts, file history, publication channel, process ledger, Hooks, MCP connections and terminals. The ledger lies in a directory that is derived from tenant, Workspace, Runtime and generation, so two slots never share one, although all slots use the same extension cache directory.

These things belong to the process and are shared:

- `HOME`, the environment, the user and the memory.
- The 64 MiB limit for output of background commands that the Broker has not pulled yet. Today each registry has its own limit, which would allow 1 GiB for 16 slots. The slots share one limit. The rule that an empty outbox always takes one entry keeps one slot from stopping another.

A request finds its slot through its token. The slot then checks lease, generation and mount as today.

### 4. The process restarts in place

**The Worker restores all slots from their directories before it opens the port.**

This is the point that a prototype changed. The first plan relied on the provider: the Worker starts empty, the provider answers `UNKNOWN`, and the Broker calls `reattach`. This does not work:

- When a Session acquires its Runtime, the Broker only calls `observe`. On `UNKNOWN` it fails the Turn with `503 runtime_external_unavailable` and never calls `reattach`.
- Between the start of the process and the return of a slot, the Worker answers a call for this slot with `401`. The Broker stores this call as `UNKNOWN`, although it never started. With a closed port the connection fails, and the Broker stores `not_started`, which is right.

With the restore, a container that restarts by itself needs no help from the provider, as with a dedicated Worker. Each slot settles its own ledger, so commands of the old process are stopped and proven gone for each Workspace separately.

A slot can fail to come back, for example because its mount is missing. The other slots start anyway, and the Worker writes one line with the name of the binding to its error output. It still knows the token of the slot, so it can answer for it:

- An attestation gets `503`, and the Broker tries again later. A `401` or `409` would count as proof of another identity, and the Broker would block the binding until an operator helps.
- Every other call gets the existing `409 managed_context_unavailable`, which the Broker stores as `not_started`.

The provider can register the slot again after the cause is gone. Only a directory with an unreadable boot document has no known token, so its calls get `401`.

### 5. Drain

The Broker sends `stop-drained` with the token of the binding, as today. Today this only blocks new work: the old lease still passes attestation, and a restarted process has forgotten the drain. That matters more in a shared process, which goes on for the other Workspaces. Therefore:

1. The Worker writes the proof to `drained.json` **before** it answers `drained`. If it cannot write the file, it answers `unknown`.
2. From then on, the token opens nothing except `stop-drained`, which returns the same proof.
3. The Worker closes the terminals and the MCP connections of the slot. The slot no longer counts for the limit, and its directory can be used by a new binding.
4. A restarted Worker does not serve a directory with `drained.json`. It only returns the saved proof. It reads all these directories before it starts any slot, so that a second directory with the same identity cannot start a drained binding again. A registration of such a directory gets `409 managed_runtime_pool_drained`. A binding whose `drained.json` is unreadable or incomplete counts as not restored (step 4), so it is not served either.

When the Broker has released the binding, the provider removes the slot with the existing unregister route and deletes the directory.

### 6. The container is gone, or the provider does not know

- As long as the process does not run, the provider answers `STARTING` or `UNKNOWN`. It never answers `GONE` for a process that may come back.
- After the platform has confirmed that the container is gone for good, the provider returns one [termination record](2026-12-27-managed-external-worker-termination.md) for each binding, with the IDs of that binding. The existing recovery then runs for each Workspace separately.
- A provider that restarts must find its bindings again by itself, from the directories or from its own store. This is already true for a dedicated Worker, because the acquire only observes.

### 7. Trust

All slots run as the same operating system user. A command in project A can read the files of project B, and also the boot documents with the tokens of all slots. Slots prevent mistakes, not attacks.

- **The provider must put only projects of one user into one process.** The boot document does not name the user, so the Worker cannot check this.
- The Worker checks the tenant: a boot document with another `tenantId` than the pool boot is refused.
- A crash or a full heap ends all slots. The limit of 16 slots bounds this.

### 8. Release of an idle slot

Without this step, a shared binding is released only together with its storage, or after a termination. So a Workspace that is drained alone could not get a new Runtime.

The deployment asks for the release. There is no timer, because the changes of earlier Turns can no longer be undone afterwards, as after a termination. It is also not urgent: 15 more idle slots cost about 6 MiB. It is needed when a process reaches 16 slots, or to stop the MCP processes of idle Sessions.

```
POST /internal/managed-workspaces/v1/workspace:release-external
Authorization: Bearer <operator token>
X-Qwen-Tenant-Id: <tenant>
{ "workspaceId": "<id>", "provisionRequestId": "<id>" }
```

The `provisionRequestId` is the one from the provision request of the slot. It names one generation, so a repeated request never reaches the next one.

1. **Check.** The Broker starts the drain only if no Session of the Workspace has an active Turn, a pending call, a background run, a terminal, a queued message, an open operation or staged output. Otherwise the answer is `409 workspace_busy`, and nothing changes. Existing idle checks cover only session-isolated local Runtimes, so this rule is new. It runs in the transaction that starts the drain, under the locks of the Sessions. The admission of a Turn takes the same lock, so a Turn is either seen by the check, or it finds the binding draining and waits for the next generation.
2. **Drain.** The Worker returns the proof (step 5). The Broker records it as evidence, in the same place as a termination record. The binding becomes `RELEASED`, and the storage is free for the next generation. The answer is `200 {"released":true}`.
3. **Sessions move.** A Session with extension packages is tied to its generation. It moves when the Broker reports the generation as terminated. A drain proof says the same as a termination record: nothing of this generation can write any more. The Broker gives the same answer for both, and the Harness needs no change.
4. **Next Turn.** The Broker provisions a new generation, and the provider adds a new slot.

**A release that is cut off** leaves the binding `DRAINING`, for example because the server restarts or the Worker does not answer. The host gets `503` and repeats the request. The next request of a Session finishes the release too, so a Workspace does not stay blocked when nobody repeats it. The release never goes back to `READY`, because the Worker may have stopped already.

The Worker cannot prove the drain while it holds Shell output that the Broker never collected, for example after such a call was given up. The check in the database does not see every such case. A restart of the process in place ends this, because the Worker keeps its list of these outputs only in memory. Otherwise a termination record of the provider ends the release.

**Limits**, all the same as after a termination: a child Session stays tied to its generation and is refused with `409 runtime_binding_changed`. The Broker releases only shared bindings of external Workers. Every other binding gets `404 runtime_binding_not_found`.

## Contract for the provider

1. One user, one tenant and one extension cache directory for each shared process.
2. Write the directory completely, then register, then answer `RUNNING`.
3. Keep the directory until the binding is released or terminated, and delete it then. The answer of the release request (step 8) is such a point. Otherwise a restarted Worker serves it again. It contains secrets, so keep it at `0700` and its files at `0600`, outside every `mountRoot`.
4. Keep port and endpoint for the life of the container.
5. Use HTTP/1.1 for the pool routes. The default client of Java tries to upgrade to HTTP/2. The Worker takes every upgrade for a terminal connection and answers `401`.

## Alternatives

- **The provider registers all slots again after a restart.** Rejected as the only way: until it has done so, calls end as `UNKNOWN`, and a container that restarts by itself stays unusable.
- **The Broker calls `reattach` when an acquire sees `UNKNOWN`.** This would help providers that lose their state, but it changes the acquire for all external Workers and does not close the `401` gap.
- **The Broker registers the slots.** It would need the pool token and a second protocol to the Worker. The provider already receives the boot document.
- **The full boot document in the register request.** The local pool does this. The Worker could then not restore the slot after a restart.

## Results

The cases ran with a real server, Harness, Worker and MySQL 8.4, and a provider stub. Both Workspaces used an extension package with an MCP server and a command Hook. The last four rows drive the Worker directly, without a server. All cases passed.

| Case                                           | Result                                                                                                                                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Turns of A and B at the same time              | Same process ID for both. The same relative file name returned the content of the own project. Shell, Hooks and MCP servers ran in the own `mountRoot`    |
| Lease of A with the identity of B              | `409`. Also for a stale generation and another mount. A wrong lease epoch and the token of A with the lease of B are refused with a `4xx`                 |
| Failed registration                            | `400`, and the other slot runs its next Turn                                                                                                              |
| Drain of A while a command of B runs           | A gets `401` at once, B completes and runs another Turn in the same process. After a restart, A still gets `401`                                          |
| Process killed while a command of A runs       | Both Workspaces go on without a call from the provider. The command of A is stopped, its call is `ABANDONED`, it ran once, and A accepts the next message |
| Lost provision answer, then a server restart   | The provider is asked again. Both Workspaces go on in the same process, with two slots                                                                    |
| Container deleted, termination confirmed       | Both Workspaces go on in a new container, each in a new slot with the next lease epoch                                                                    |
| Release of idle A while a command of B runs    | The release of B is refused with `409 workspace_busy`. A gets a new slot with its next Turn. B completes, all in the same process                         |
| Worker hangs during a release, both restart    | The server and the Worker process are restarted. The next Turn of A finishes the release and runs in a new slot                                           |
| A slot that cannot be restored                 | The other slot works. Attestation gets `503`, other calls `409 managed_context_unavailable`, and the slot works after a new registration                  |
| 16 slots                                       | The 17th is refused, and accepted after a drain. The directory of a drained slot can be used by a new binding                                             |
| Overlapping directories, also at the same time | Exactly one is accepted                                                                                                                                   |
| Restart with 16 live and 2 drained slots       | Port open after 185 ms, without slots after 82 ms (one run). Drained slots still return their proof                                                       |

Memory (PSS, Linux arm64 with Node.js 24, one run each; the rows after Turns come from the prototype):

| Worker process                                     | Memory          |
| -------------------------------------------------- | --------------- |
| 1 idle slot / 16 idle slots, no Session            | 55 / 61 MiB     |
| Dedicated, one Workspace, after its Turns          | 119 and 124 MiB |
| Shared, two Workspaces, after their Turns          | 141 MiB         |
| MCP server of one Session, in addition, both cases | About 30 MiB    |

So each further Workspace saves about 100 MiB. The MCP servers cost the same as before.

The idle check is tested on H2 and MySQL 8.4. One test goes through its conditions one by one, and another one admits a Turn while a release starts.

Not covered: the common output limit under load. A unit test only shows that all slots get the same limit.

## Delivery

1. This design and the Worker (steps 1 to 6), with unit tests and five real-process cases.
2. The release of an idle slot (step 8), with SQL tests and two real-process cases. It changes the Broker and adds the operator route, and needs no schema change.

## Acceptance

- Two separately registered Workspaces run Turns at the same time in one process, read the same file name with different content, and use Shell, Hooks and MCP in their own directory.
- A lease with another identity, a stale generation or another mount is refused. A failed registration leaves the other slots usable.
- While B runs a Turn, A is drained. The old lease of A stops working and stays so after a restart. B completes and runs another Turn in the same process.
- An idle Workspace is released on request, and its Sessions go on in a new slot. A Workspace in use is not released. A release that was cut off is finished by the next request.
- A lost provision answer and a restart of the Broker create no second slot.
- After a crash, each Workspace is settled from its own ledger. No command runs twice.
- Unsupported profiles are refused with their own error code. Dedicated Workers and the local pool pass their existing tests.

## Open questions

1. Can each deployment give every project its own stable `physicalKey`? This does not affect the design, only who can use it.
2. Does the storage belong to the container or to a volume that outlives it? A key made from a container ID names a different storage after the container is replaced.
