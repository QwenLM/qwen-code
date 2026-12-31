# Remote session access for delegated work

[English](2026-12-03-remote-session-access.md) | [简体中文](2026-12-03-remote-session-access.zh-CN.md)

## Status and problem

Draft proposal, 2026-12-03. No runtime changes or runtime verification accompany this document. It defines the remaining work in [#18776](https://github.com/QwenLM/qwen-code/issues/18776) and the shared access boundary with [#18964](https://github.com/QwenLM/qwen-code/pull/18964).

A person should be able to keep the source conversation open, inspect delegated work in a side panel, answer its pending interaction, and return to the same target later. Returning after a restart is a later delivery stage: the first increment resolves only the current generation, so until durable ownership lands a restart leaves the reference unavailable. Showing a run card is already useful, but does not establish that its native session can be opened or resumed. A native session ID, workspace path, daemon URL, and Host ID each describe different things.

The proposal shares target resolution and panel infrastructure between cross-daemon sub-sessions and managed Host runs. Their execution ledgers, credentials, scheduling, and approval paths remain owned by their existing producers.

## Current evidence

Source observations below are pinned to main at [d6a7128438d7](https://github.com/QwenLM/qwen-code/tree/d6a7128438d7ab959c251e48837f1d09c105265a). These are static observations, not E2E results.

- [The merged chip design](managed-host-composer-chip.md) uses session-agent snapshots and events. Selecting a Host entry focuses the source conversation's run card. It does not open the native session.
- [Host execution](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/cli/src/serve/agent-host-client.ts) binds Qwen turns to hidden agent sessions on the Host bridge. Other programs execute through adapters.
- [The contract](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/core/src/agents/session-agents/contract.ts) defines native IDs as Qwen session IDs, Claude session IDs, or Codex thread IDs. Host assignments and events carry run attempts and leases. The ID alone is not a Qwen session API address.
- [Session routes](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/cli/src/serve/routes/session.ts) reject client requests to assign reserved agent session sources. Opening a view must not relabel or restore a hidden session as an ordinary chat.
- [The orchestrator](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/cli/src/serve/session-agents/orchestrator.ts) resumes a binding only on a matching runtime/program. Moving execution can start fresh, and adapters can report `resumeRejected`. Its ordinary scheduling behavior is not an exact-session continuation promise.
- [The focused-daemon controller](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/web-shell/client/config/daemon-target.tsx) switches the interactive provider. [The current panel opener](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/web-shell/client/App.tsx) keys session tabs by session ID and uses the current page context. Neither provides two independently interactive daemons in one source conversation.
- [The cross-daemon sub-session design](2026-12-02-cross-instance-sub-sessions.md) already requires workspace ID and generation matching, browser-owned credentials, and no local fallback. It remains a proposal; merging its document did not implement its routes.

## Decisions and scope

1. Reuse the existing chip and run card. Add an explicit “Open session” action when a validated target is available; do not remove working card navigation while native viewing is unavailable.
2. First implement direct browser access for ordinary Qwen sub-sessions and read-only inspection of supported hidden Qwen sessions. Host mutations remain coordinator-owned. Unsupported adapters keep the run card.
3. Preserve the source conversation and its connection. A remote panel owns its own API client, subscriptions, workspace context, and permitted actions.
4. Separate a durable session identity from its current live runtime binding. A stale generation never authorizes a request.
5. Keep exact-session continuation distinct from ordinary delegation. Do not silently migrate, fork, or create a new native session.
6. Relay is a later, explicitly authorized transport. Existing approval and `session_send` relays do not imply a general session-view proxy.

Non-goals: merging the two execution ledgers, changing Agent Host scheduling globally, implementing non-Qwen transcript adapters, generic URL proxying, session migration, or restoring a lost cross-daemon launch stream. The public API attribution work in #13785 and user-level definitions in #15682 are not prerequisites for this access contract.

## Target identity and ownership

### Shared reference

The following is a proposed semantic shape, not a shipped SDK interface. Producers expose it in their own snapshots and durable result records; a shared resolver consumes it.

```ts
interface RemoteSessionTarget {
  version: 1;
  kind: 'qwen-session' | 'qwen-agent-session' | 'adapter-session';
  ownerId: string;
  workspaceId: string;
  program: string;
  nativeSessionId: string;
  workspaceGeneration: string;
}
```

The durable identity is `(ownerId, workspaceId, program, nativeSessionId)`. The generation identifies the currently registered runtime, not the conversation's permanent identity. `kind` selects a supported access path; an adapter session is not promoted to a Qwen session by having a UUID-shaped ID.

`ownerId` is a proposed persistent random identity for a daemon installation, kept in daemon-owned storage outside shared workspace transcripts. It is new state: no existing daemon store already holds an installation-wide identity to reuse. `workspaceGeneration` is a per-workspace value that changes when that workspace's runtime re-registers, and the install-source identity in `packages/harness/cli` records how the CLI was installed (npm/binary/homebrew), not a runtime identity; neither is a stable per-installation ID. `ownerId` is public routing metadata, not a credential. Concurrent daemons must not clone that identity or its ownership registry. Replacing or restoring an installation requires an explicit ownership-transfer design, outside this proposal; without it, old references stay unavailable. Matching public IDs never replaces authenticating an operator-approved connection.

A producer also keeps its own binding:

- Host run: source workspace/session, agent, run, attempt, Host ID, and the reported target. Accept a target only through the authenticated current Host lease.
- Cross-daemon launch: source workspace/session, launch ID, configured daemon link and its configuration revision, and the target returned by the authenticated launch.

Names and URLs are display/connection hints. A link being repointed or a Host being replaced must not rewrite historical targets. Queued runs without a native session keep their run card and have no fabricated target.

### Incremental compatibility

The direct-access increment can use #18964's `workspaceId + workspaceGeneration + nativeSessionId` binding before durable ownership is available. #18964 does not define this as a named binding type: `workspaceId` and `workspaceGeneration` are the fields its resolve route returns (the generation is the random UUID assigned when the target registers that workspace's launcher), and `nativeSessionId` is the child session id from its `accepted` launch event. This document treats the three-field tuple as the binding. In that mode, opening requires an exact current-generation match, and restart leaves the reference unavailable. The UI must not claim restart continuity for this mode.

Durable resolution adds `ownerId` only with target-side ownership records and source-side persistence. Older target records are not upgraded by guessing from a path, session catalog, or current agent binding. Producers advertise support; clients request the new remote projection explicitly. Old clients keep existing run frames/local rows and receive no remote ID in a field they interpret as local.

## Direct access and the side panel

This section is the day-one contract (delivery stage 1): current-generation resolution, ordinary sub-session panels, and the read-only hidden Qwen projection. Clauses that require durable ownership or strict continuation take effect in stage 2; unsupported adapters keep the run card until then.

1. Clicking “Open session” resolves only through browser connections the operator already saved and authorized. Never fetch a model-provided URL or send the source daemon's token to another origin.
2. Match the authenticated target's advertised workspace generation, then ask that target to validate the full reference. With durable ownership enabled, resolve through the same installation's ownership record. A session catalog hit alone is insufficient, even when only one connected daemon reports it.
3. If several origins identify the same owner and generation, use an explicitly saved preferred connection; otherwise ask the person to select the connection. Do not choose by response speed: loopback and remote access can have different approval rights. A different owner with the same session ID is not a candidate.
4. The target returns the validated binding and operations available to this browser principal. Capabilities guide UI only; every operation repeats authorization and ownership checks at dispatch.
5. Create an isolated panel connection. Its key includes owner, workspace, program, native session, and generation. The source provider is never switched. Reloading restores the target reference, then reauthorizes; it does not restore credentials or an access grant from chat history.
6. Bind transcript loading, event replay, questions, file previews, attachments, artifact links, and disposal to the panel's target context. No helper may silently use the page daemon. Unsupported auxiliary surfaces are visibly unavailable until they have a target-aware implementation.
7. Respect the document's CSP and the target's CORS. A connection outside the current CSP cannot be opened by switching focus in place; offer the existing explicit connect/reload flow with draft preservation. Do not auto-navigate away from the source conversation.
8. On credential revocation, owner/generation change, removal, or an untrusted workspace, stop live subscriptions and disable mutations. Previously displayed content may remain visibly stale; it must not look live. Closing the panel unsubscribes only, never cancels work.

Host-page restrictions still apply: an embedded Web Shell locked to one workspace or daemon cannot open another target through this feature. Target access is the intersection of the embedding policy and the target's own permissions.

Multiple panels for the same target share the existing target client where practical. This does not require a global multi-daemon UI rewrite.

## Operation authority

| Operation                   | Ordinary remote Qwen sub-session                              | Hidden Qwen Host session                                                     |
| --------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Read transcript / subscribe | Target browser API, after binding validation                  | Dedicated read-only target projection, authorized from stored Host ownership |
| Answer a question           | Target's original pending request                             | Coordinator-mediated run interaction, only when supported end to end         |
| Approve a tool              | Target's existing approval policy                             | Existing coordinator run permission route                                    |
| Stop work                   | Target's active turn, with turn identity                      | Coordinator's run cancel path                                                |
| Send another prompt         | Target session, only when follow-up capability is implemented | Coordinator scheduling with an explicit continuation constraint              |
| Unsupported adapter view    | Not applicable                                                | Keep the run card; no generic session API call                               |

The hidden-session projection is a view of existing state. It must not create an ACP child, start a turn, acquire execution ownership, accept client-supplied reserved source fields, or restore the session as an ordinary chat. Completed transcripts may be read from their owning persisted workspace without reviving a runtime. The target verifies the authenticated browser's access and a stored mapping for this hidden session; possession of a source run ID is insufficient.

Host panel controls may visually sit beside the transcript, but use the coordinator client and source run identity. A run attempt, binding revision, and original request ID fence interactions against reassignment. A stale answer fails without being applied to the current request. If a Host question cannot travel through the existing protocol, show it as unsupported with the card entry point; do not turn an answer into a fresh prompt. Adding question support is an explicit protocol change with its own acceptance case.

Target approval policy remains the ceiling. In particular, a remote request cannot become “local” because a proxy sends it over loopback. `local-only` restrictions and `consensus` eligibility remain enforced by the authority that owns the pending request. This proposal does not add consensus support to #18964's first version.

## Persistence, restart, and continuation

### Persist before advertising

The target persists ownership of the native session before exposing a durable reference. The source persists the reference with its launch/run result, including the attempt that produced it. Failure to save a reference can leave a usable run card, but must not advertise durable reopening.

For Host runs, save a target per attempt/result, not merely the latest mutable agent binding. An old card must still point to the session that produced that result after the agent moves to a different Host. For sub-sessions, persist a minimal link in the source's durable launch/result record; this does not persist the whole in-memory launcher or imply resumed execution monitoring.

The active chip remains derived from the owning execution ledger. Saved links survive completion in history; they do not resurrect completed tasks in the chip. A disconnected sub-session whose final state is unknown stays “unknown”, not “completed”.

### Resolve after restart

The installation's ownership record maps the stable target to its registered workspace and provenance. After restart, an authorized resolver may issue the new generation only if that owner still holds the same session and the relevant workspace is trusted and ready. It never scans other machines to “find” the same UUID. Concurrent ownership claims fail closed. Lost ownership metadata or a replaced installation requires explicit recovery outside this flow.

Revalidation may update the current generation while preserving the original reference's history. It does not grant permission to resume execution. Historical transcript reading can be allowed when there is no live turn; live controls require the current owner and pending-request state.

### Exact continuation

Offer “Continue this session” only when the entire execution path supports a strict existing-session mode.

For a Host run, the coordinator checks that the selected historical target still matches the current agent binding, program, and runtime, and that no conflicting run is active. The new run carries that expected target/binding revision through pickup. The Host checks it again before dispatch. If the binding moved, the Host is unavailable, or the program cannot guarantee an existing-session resume, reject the continuation with a useful reason. Do not fall back to normal scheduling.

The adapter must refuse a missing native session before starting a new one in this mode. Observing `resumeRejected` after new work began is too late. Adapters without a strict resume primitive do not advertise this capability.

A historical result can refer to a session that has since advanced. Show that continuation appends to its current state, not a snapshot at that old result. Continuing an older, no-longer-current binding is unsupported. Offer ordinary “Send to agent” separately when the person wants a new delegation with normal scheduling semantics.

Remote sub-session follow-up likewise validates the same owner and existing session and cannot create a replacement. This is a later increment, outside #18964's initial launch contract. Submit mutations with a persistent operation ID and target-scoped deduplication; a lost response must not cause a second prompt or run. If acknowledgement is uncertain and safe reconciliation is unavailable, show “delivery unknown” and do not replay automatically.

## Relay boundary

A later relay may implement the same panel access interface when the browser cannot reach the target. It requires two independent facts: the source authorizes this person to access this delegation, and the target explicitly grants the source the requested operations on that target. An enrollment credential or a link's launch grant alone does not authorize transcript reading, arbitrary files, approvals, or follow-up.

For Host targets that can only dial out, this needs a new bounded operation channel over an authenticated Host connection. Existing pickup/heartbeat/events/result traffic is not a generic reverse tunnel. For directly reachable sub-session targets, the source can relay through an authenticated target connection with a separate view/interaction grant.

The grant binds owner, workspace, target, allowed operations, expiry, and the originating access context. The target must preserve remote provenance and its own approval policy; no caller-controlled “local” flag. A revoke closes subscriptions and prevents subsequent dispatch. The source enforces its own user/workspace authorization on every request and never exposes upstream secrets.

The relay accepts typed session operations, not arbitrary paths, origins, methods, or browser cookies. Subscriptions have bounded buffers, per-client/target admission, cancellation, and expiry. Event cursors allow supported replay; a gap requests a fresh snapshot. Mutations use deduplication and are never rerouted from direct to relay after an uncertain response. Panel closure only detaches the subscriber.

Wire framing, numerical limits, and target grant issuance need a separate relay design before implementation. Until then, unreachable targets keep their run card and an unavailable-view reason. Relay is part of completing the broader request, not a hidden prerequisite for the direct-access increment.

## Route ownership and failure semantics

The names below describe proposed operation families; final URLs must follow existing routing conventions.

| Operation family              | Scope and authority                                                       | Failure behavior                                                              |
| ----------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Authenticated capabilities    | Process-global advertisement; lists only permitted workspace metadata     | No target credential or session contents                                      |
| Target resolution             | Selected-runtime for live access; persisted-workspace for historical read | Unknown/ambiguous owner or absent record: unavailable; never primary fallback |
| Session read/subscription     | Validated live-session-owner, or explicit persisted-workspace read        | Generation change ends live access; no implicit restore                       |
| Hidden-session read           | Same scope plus stored agent/Host provenance                              | Reserved source claims from a client cannot authorize it                      |
| Host interaction/continuation | Selected coordinator runtime and source session/run/attempt               | Stale attempt, binding, or request: conflict; no dispatch                     |
| Future relay                  | Authorized source delegation plus target operation grant                  | Expired/revoked grant: deny; upstream outage: unavailable, not local retry    |

Bootstrapping and draining block new live access. Removed or untrusted workspaces deny access. Authentication failure offers reconnect, unsupported adapter/capability explains the limitation, and ambiguous ownership requires explicit resolution. None falls back to the primary runtime. Return only metadata the requesting principal is allowed to see.

## Delivery and acceptance

1. **Direct view and bounded interaction.** Extend producer metadata and capability negotiation; implement current-generation resolution, ordinary session panels, and the hidden Qwen read projection. Keep Host approvals/cancel on their existing coordinator paths. Follow #18964's target/caller work without duplicating its transport. This is useful even before restart continuity and follow-up.
2. **Durable reopening and strict continuation.** Add installation ownership, source result references, authenticated generation refresh, and strict resume for supported paths. Do not enable continuation until the adapter can honor it. Durable reopening alone does not recover a lost launch stream.
3. **Restricted relay.** Finalize its grants, channel, limits, and recovery protocol, then implement unreachable-target access. Unsupported programs remain explicitly limited until they gain adapters.

One consolidated verification pass follows each completed implementation increment. The design-only PR runs no runtime tests. Implementation acceptance must include:

- Two real daemons with a local send and a remote task: opening the remote side panel leaves the source conversation, draft, and source connection intact.
- The target is reached through a different browser URL than the caller uses. A second daemon contains the same session UUID. Only the validated runtime receives reads and mutations.
- File/attachment previews resolve on the panel daemon; a blocked CSP origin cannot cause an automatic source navigation.
- Hidden Qwen inspection starts no new turn or child. Its approval reaches the original coordinator run/request once; a reassigned attempt rejects a stale answer.
- An unsupported program and an older daemon preserve card behavior without constructing local session links.
- Revocation, disconnect, draining, generation changes between lookup and dispatch, and restart expose explicit unavailable/stale states with no primary fallback.
- Durable history still opens the original target after a later run changes the agent binding. Lost ownership records cannot be repaired by a catalog hit.
- Strict continuation stays on the same native session. Missing sessions, changed Host/program/binding, and unsupported strict resume dispatch nothing. Lost acknowledgements do not duplicate prompts.
- Relay acceptance additionally covers an outbound-only Host, grant revocation during streaming, remote approval policy, bounded subscribers, and uncertain mutation responses.

Controlled fixtures and real daemon/model evidence must be reported separately. #18776 stays open after this design PR and after partial implementation; closing it requires explicit accounting for the remaining view, question, continuation, and unreachable-target cases.

## Alternatives and review questions

Using `subSessions` as a universal ledger would duplicate Host lifecycle state and still not make native IDs local. Searching catalogs by UUID cannot establish live ownership. Switching the focused daemon loses the required source-plus-panel experience. Directly sending prompts into hidden sessions bypasses scheduling. A general proxy would expand authority beyond the requested operations.

The proposed defaults are direct access first, coordinator-owned Host mutations, an installation-owned durable identity, and no automatic ownership transfer. Remaining review questions are which adapters can support strict resume and the separate relay grant/channel design. These are design questions, not claims of existing functionality.
