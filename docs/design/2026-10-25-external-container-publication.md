# External container boot and publication

[English](2026-10-25-external-container-publication.md) | [简体中文](2026-10-25-external-container-publication.zh-CN.md)

## Scope and current state

This is the worker-side step of [#15512](https://github.com/QwenLM/qwen-code/issues/15512), following the [phase-2 design](https://github.com/QwenLM/qwen-code/pull/15520). Container mode previously admitted boot-v1 session workers and the dedicated CSI profiles, but rejected ordinary boot-v2. The change admits an explicit external-storage extension and exposes foreground publication. Local boot-v2 and CSI boot documents remain separate contracts. The broker, adapter, registration HTTP API, provider probe and PUBLIC K8s path are outside this change.

The worker remains session-isolated. It uses the existing workspace capability digest, context installation and activation checks. Publication covers foreground process pipes (`stdout` and `stderr`); PTY, background Shell, monitor, hook and MCP execution are not admitted by this external profile. The adapter and broker consumers are follow-up work; this surface is inert until they supply the registration descriptor, install context, activate it and begin each capture.

## Registered storage admission

Container boot-v2 retains its existing context fields and adds exactly:

```json
{
  "storage": {
    "kind": "external",
    "physicalKey": "physical-a",
    "aliasPath": "/external/workspace-a",
    "mountRoot": "/workspace",
    "registrationRevision": 1
  }
}
```

The context `mountRoot` must equal the storage `mountRoot`. Paths must be normalized absolute POSIX paths other than `/`, without dot segments, trailing separators or symbolic-link resolution. Identifiers and path components use ASCII letters, digits, dot, underscore and hyphen, with at most 128 characters per component and 2048 characters per path. The revision is a positive safe integer.

Boot cannot prove registration by comparing its fields with themselves. Before starting the worker, the adapter must write a sibling `registration.json` in the canonical, owner-owned `0700` boot directory, outside the workspace. This closed JSON document contains exactly `providerId`, `physicalKey`, `aliasPath`, `mountRoot` and `registrationRevision`. The worker requires an owner-owned regular `0600` file, rejects symlinks and extra hard links, bounds it to 16 KiB and decodes UTF-8 strictly. All four storage fields must equal boot. Provider identity comes from this trusted adapter channel; boot does not independently select a provider.

The trust chain is central registration → broker storage provision → adapter durable journal → private descriptor → worker comparison. This PR implements only the final read and comparison. A missing, malformed or mismatched descriptor fails startup with a generic error. No fallback physical key is selected. The worker creates a missing mount root as `0700`, checks ownership and read/write/search access, and pins its filesystem identity before admitting tools. Later mount checks reject replacement or permission changes. Registration data and filesystem failure details are not echoed in responses.

## Publication contract

Successful external admission starts the ordinary worker listener on port `43190` and a separate publication listener on `43191`, both inside the container. The ready receipt adds `publication: { url, paths }`. The adapter must forward the publication port explicitly. It is not a public HTTP service. Publication paths are absent from the ordinary listener and from v1, local v2 and CSI workers.

All publication routes are POST, use `Cache-Control: no-store`, the existing bearer token and lease ID/epoch headers, and additionally require `X-Qwen-Managed-Runtime-Incarnation` and `X-Qwen-Managed-Storage-Revision`. Request bodies are closed JSON bounded to 64 KiB; responses remain within 64 KiB except `publication:read`, which is bounded to 512 KiB to accommodate a 256 KiB base64-encoded block plus receipt metadata. Authentication, lease, revision and incarnation failures return `401` or `409 managed_runtime_identity_conflict` without leaking storage identity or raw error details.

- `/internal/managed-runtime/v2/publication:begin`: `{ protocolVersion: 3, reference, capture, expiresAt, captureId }`. Reference and capture use the existing Tool-v3 parsers and exact captured-input identity. `captureId` is the reserved publication binding's own token (`[a-z0-9_-]{1,128}`); the worker adopts it rather than minting one. `expiresAt` is an absolute millisecond timestamp supplied by the authenticated broker. It must remain in the future, and a retry may only move it forward: a recovered dispatch re-runs `begin` with the identical captured input and its own current horizon, which revives the channel rather than refusing it. The response contains an opaque `channelId`. At most 64 foreground channels may be installed per worker. Retrying the same execution and input returns the same channel; rebinding it fails closed.
- `/internal/managed-runtime/v2/publication:read`: `{ protocolVersion: 3, channelId, streamId, sequence, acknowledgedSequence }`. Stream is `stdout` or `stderr`. Sequence starts at zero; acknowledgement starts at `-1` and may only advance over a delivered sequence. Reads return `pending` until the foreground capture is finalized, then `ready` with base64 bytes and a durable receipt containing channel, stream, sequence, length, SHA-256 digest and EOF. Every `ready` body also carries the process outcome's `exitCode` and `signal`, each an explicit JSON null when absent (a signal kill leaves the exit code null; an ordinary exit leaves the signal null). `exitCode` is a signed 32-bit-range integer, `signal` matches `SIG[A-Z0-9]{1,16}`, and both keys are always present. Each chunk is at most 256 KiB. EOF is folded directly onto the final data block (`eof: true` on `lastSequence = max(0, ceil(byteLength / 256 KiB) - 1)`), or delivered as an empty sequence `0` with `eof: true` for an empty stream. Older sequences remain replayable after stopping.
- `/internal/managed-runtime/v2/publication:renew`: `{ protocolVersion: 3, channelId, expiresAt }`. Extends (or revives) a channel's horizon monotonically forward to the Broker's current grant horizon.
- `/internal/managed-runtime/v2/publication:ack`: `{ protocolVersion: 3, channelId, acknowledged: { stdout, stderr } }`. Acknowledges both streams' delivered final sequences in a single round trip without re-reading payload bytes; each value must be an integer in `[-1, delivered[stream]]` and advances `acknowledged[stream]` monotonically and idempotently.
- `/internal/managed-runtime/v2/publication:stop-drained`: `{ protocolVersion: 3, channel: "all" }`. This seals new executions and publications. Unfinished or unacknowledged channels return `undrained` with channel IDs. Once every stream's final EOF sequence is acknowledged, the existing executor retirement checks require committed result acknowledgement and proof that its process groups are stopped. A missing or failed proof returns `unknown`. Successful retirement persists a worker-domain stop receipt before returning `drained`; retries return the same proof while every channel lease remains live.

An unknown channel, expired publication lease, conflicting input or stale Runtime domain fails closed for reads. The worker holds up to 64 resident captures. To make room, it can reclaim one whose EOF has been acknowledged on every stream; expiration alone is not proof of drain. A foreground Shell that settles as `not_started` has no bytes to drain, so its channel is retired immediately; a started execution (including one that fails or settles without a complete capture) keeps its channel until drained. After reclamation, a matching `begin` still returns the original channel ID but does not reopen the capture or make its bytes readable. The worker-local stop proof includes reclaimed receipts; the bounded response lists only resident receipts. Restart creates a new private publication directory and cannot certify the drain of old channels. Capture never falls back to an uncaptured execution.

Every publication request and response carries `protocolVersion: 3`, and so does the worker's closed refusal (`{ protocolVersion: 3, code: "managed_runtime_publication_closed", error }`). The version changes whenever the two halves would misread each other's blocks or receipts. Version 3 is the contract above (EOF folded onto the final block, 256 KiB blocks, `ack`). Its first release kept the label 2, which also named the earlier contract (an empty EOF sequence, 32 KiB blocks, acknowledgement by re-reading), so a version-3 Broker refuses every version-2 worker. The worker refuses a request on any other version with `409 { protocolVersion: 3, code: "managed_runtime_publication_protocol_unsupported", error }` before it touches a channel. The Broker reads an unversioned closed refusal, which is how a version-2 worker answers every request it cannot parse, as the same mismatch.

While external foreground Shell remains pre-GA and gated behind its capability digest, the broker and worker images roll forward and roll back in lockstep; mixed-version pairs are unsupported and are not negotiated down to older chunk sizes or EOF layouts. A mixed pair is refused when the placement is established: the Broker's publication readiness probe fails with `managed_runtime_publication_protocol_unsupported`, a permanent refusal, so no foreground Shell runs. Before this version gate, such a pair passed the probe and only failed mid-drain, leaving the execution `UNKNOWN` and the worker's stop `undrained` indefinitely.

## Storage and failure semantics

Publication reuses the local foreground capture, segment store, Session resource store and writer lease. Begin, final, read, acknowledgement and stop receipts are persisted in worker-private `0700` directories beside boot, outside the workspace; resource files are private and synced before receipts are acknowledged. Raw bytes retain existing local capture limits. The authenticated read endpoint intentionally delivers the captured bytes; it does not redact or filter them. Credentials, registration descriptors and private filesystem paths are excluded from publication metadata and error responses.

Read replay is available after admission is sealed. Incomplete capture, unacknowledged results, physical-stop uncertainty, storage failure and lease expiry cannot become successful drain. Worker shutdown closes both listeners after executor shutdown and releases local writer leases. Retained output is not automatically deleted; retention and recovery belong to the later adapter/broker integration.

## Validation and acceptance

| Instrument                                    | What it can falsify                                                                                 | Limit                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Real private boot files and filesystem checks | Missing/mismatched registration, unsafe paths and permissions, accidental mount creation on refusal | Local POSIX filesystem, not a production sandbox    |
| Real HTTP listeners                           | Port separation, authentication and stale lease/revision/incarnation rejection                      | No adapter forwarding                               |
| Actual subprocess and local durable capture   | Binary stdout/stderr integrity, bounded replay, explicit EOF acknowledgement                        | Foreground process pipes only                       |
| Real executor and process ledger              | No drain before result acknowledgement; persisted, replayable stop proof                            | No broker Session transaction or crash-recovery E2E |
| Existing container, worker and Tool-v3 suites | Regressions in previously admitted worker profiles                                                  | Full cross-platform CI remains separate             |

Acceptance requires successful external boot only after matching registration, private output, byte-exact bounded reads, and fail-closed unknown/expired/drain paths. Linux container and real-adapter E2E verification remain follow-up integration work. Windows does not admit this POSIX external-storage profile.
