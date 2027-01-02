/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SERVE_PROTOCOL_VERSION = 'v1' as const;

export const SUPPORTED_SERVE_PROTOCOL_VERSIONS = [
  SERVE_PROTOCOL_VERSION,
] as const;

export type ServeProtocolVersion =
  (typeof SUPPORTED_SERVE_PROTOCOL_VERSIONS)[number];

export interface ServeProtocolVersions {
  current: ServeProtocolVersion;
  supported: ServeProtocolVersion[];
}

export interface ServeCapabilityDescriptor {
  since: ServeProtocolVersion;
  /**
   * Marks this tag as part of the hosted persona's curated wire set
   * (`hostedPersonaServeFeatures`). Declared only here, in the registry:
   * the persona adds a tag by setting this field, never by editing a list
   * at the route.
   */
  hostedPersona?: boolean;
  /**
   * Sub-mode names supported by this capability, when the feature has
   * more than one operating mode and clients benefit from feature-
   * detecting the active set. Optional — baseline tags (always-on,
   * single behavior) omit this field.
   */
  modes?: readonly string[];
}

export const SESSION_PR_REFRESH_CAPABILITY = 'session_pr_refresh' as const;
export const SESSION_PR_ACTIONS_CAPABILITY = 'session_pr_actions' as const;
export const SESSION_PR_MERGE_CAPABILITY = 'session_pr_merge' as const;
export const SESSION_PR_RETARGET_CAPABILITY = 'session_pr_retarget' as const;
export const WORKSPACE_GITHUB_PR_DECISION_CAPABILITY =
  'workspace_github_pr_decision' as const;
export const WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY =
  'workspace_github_pr_actions' as const;
export const WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY =
  'workspace_github_pr_retarget' as const;
export const WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY =
  'workspace_github_pr_discussion' as const;
export const SCHEDULED_TASK_WEBHOOKS_CAPABILITY =
  'scheduled_task_webhooks' as const;
export const WORKSPACE_GITHUB_PR_DISCUSSION_ACTIONS_CAPABILITY =
  'workspace_github_pr_discussion_actions' as const;
export const WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY =
  'workspace_github_pr_file_diff' as const;
export const WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY =
  'workspace_github_pr_viewed_files' as const;
export const WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY =
  'workspace_github_pr_review_guide' as const;

export const SERVE_CAPABILITY_REGISTRY = {
  health: { since: 'v1' },
  daemon_status: { since: 'v1' },
  daemon_status_lightweight: { since: 'v1' },
  daemon_update: { since: 'v1' },
  capabilities: { since: 'v1' },
  session_create: { since: 'v1' },
  hosted_harness_private_v1: { since: 'v1', hostedPersona: true },
  // The Hosted Harness can open journals containing message.delta records;
  // a control plane refuses older Harness builds at negotiation instead of
  // failing every Session open (G3).
  managed_session_journal_delta_v1: { since: 'v1', hostedPersona: true },
  session_startup_config: { since: 'v1' },
  session_id_override: { since: 'v1' },
  session_scope_override: { since: 'v1' },
  session_load: { since: 'v1' },
  session_resume: { since: 'v1' },
  // Deprecated alias — kept until @agentclientprotocol/sdk graduates
  // the underlying ACP method from unstable_resumeSession to resumeSession.
  unstable_session_resume: { since: 'v1' },
  session_list: { since: 'v1' },
  session_last_user_prompt_sort: { since: 'v1' },
  session_recency_sort: { since: 'v1' },
  session_parent_activity_sort: { since: 'v1' },
  session_created_at_sort: { since: 'v1' },
  session_archived_at_sort: { since: 'v1' },
  session_catalog_batch: { since: 'v1' },
  // Aggregate persisted session counts via
  // `GET /workspace/:id/session-info` (and the plural
  // `/workspaces/:workspace/session-info` twin). Performs a disk scan of
  // local JSONL files — advertised so clients can discover it, but the
  // response itself marks `expensive: true` / `cost: "disk_scan"` and
  // must not be polled in a tight loop.
  session_info: { since: 'v1' },
  session_source_metadata: { since: 'v1' },
  session_side_task: { since: 'v1' },
  // `POST /session/:id/sub-sessions`: a person starts or follows up a
  // sub-session of the open session, in its workspace or another one.
  session_sub_session_send: { since: 'v1' },
  // Older daemons ignore `daemon` on this route and would send locally.
  session_sub_session_send_daemon: { since: 'v1' },
  session_sub_session_send_managed: { since: 'v1' },
  session_prompt: { since: 'v1' },
  session_references: { since: 'v1' },
  session_turn_status: { since: 'v1' },
  // `POST /session/:id/feedback` records a per-turn satisfied/not-satisfied
  // mark into the owning session's telemetry pipeline (`user_feedback`).
  // Clients pre-flight this tag before offering the marks; older daemons
  // keep the answer footer unchanged.
  session_turn_feedback: { since: 'v1' },
  // Prompts and mid-turn messages reference session-scoped image and file
  // attachments by their stored filename.
  session_attachments: { since: 'v1' },
  session_attachment_chunk_upload: { since: 'v1' },
  session_attachment_list: { since: 'v1' },
  session_mid_turn_message_mutation: { since: 'v1' },
  // Daemon-owned reconciliation surface for mid-turn messages:
  // `GET /session/:id/mid-turn-messages` returns the messages still waiting
  // in the queue plus bounded settled/promoted id rings. Clients pre-flight
  // this tag before calling the route; an
  // older daemon without it leaves them on the legacy client-fallback
  // behavior. Client-generated message ids make retries idempotent.
  session_mid_turn_message_query: { since: 'v1' },
  // `POST /session/:id/mid-turn-messages/send-now` asks the agent to deliver
  // the queued mid-turn messages now instead of at its next tool boundary:
  // a streaming model response is cut short, and a turn whose response has
  // started a tool call, or whose tools run, ends and the queued messages
  // follow the prompt FIFO.
  session_mid_turn_send_now: { since: 'v1' },
  session_mid_turn_reorder: { since: 'v1' },
  // An attached client can opt in to non-blocking question cards per prompt.
  session_async_user_questions: { since: 'v1' },
  session_cancel: { since: 'v1' },
  session_events: { since: 'v1' },
  session_events_multiplex: { since: 'v1' },
  session_artifacts: { since: 'v1' },
  session_artifacts_persistence: { since: 'v1' },
  session_artifact_library: { since: 'v1' },
  workspace_artifact_library: { since: 'v1' },
  workspace_artifact_library_stream: { since: 'v1' },
  session_sources: { since: 'v1' },
  // Opt into delegated sessions on GET /session/:id/sources?includeSessions=true.
  session_source_sessions: { since: 'v1' },
  generated_ui_state: { since: 'v1' },
  // Daemon emits `slow_client_warning` synthetic frames at 75% queue
  // fill and honors `?maxQueued=N` (range [16, 2048]) on
  // `GET /session/:id/events`. Old daemons silently lack both — SDK
  // clients pre-flight this tag before opting in.
  slow_client_warning: { since: 'v1' },
  // SDK consumers can detect `KnownDaemonEvent` schema support without
  // pinning against this SDK release — `narrowDaemonEvent` falls back
  // to `kind: 'unknown'` for daemons that don't advertise the tag,
  // so the tag is purely informational.
  typed_event_schema: { since: 'v1' },
  session_set_model: { since: 'v1' },
  client_identity: { since: 'v1' },
  client_heartbeat: { since: 'v1' },
  session_permission_vote: { since: 'v1' },
  permission_vote: { since: 'v1' },
  workspace_mcp: { since: 'v1' },
  workspace_skills: { since: 'v1' },
  workspace_skills_config_runtime: { since: 'v1' },
  workspace_providers: { since: 'v1' },
  workspace_acp_preheat: { since: 'v1' },
  workspace_acp_status: { since: 'v1' },
  auth_provider_install: { since: 'v1' },
  // Workspace memory CRUD (`GET/POST /workspace/memory`). Daemon exposes
  // hierarchical QWEN.md state and accepts append/replace writes scoped
  // to either the bound workspace or the global ~/.qwen directory.
  workspace_memory: { since: 'v1' },
  memory_import_v1: { since: 'v1' },
  workspace_memory_remember: {
    since: 'v1',
    modes: ['workspace', 'clean'],
  },
  // Explicit remember targets and scoped forget (`scope` parameter). Old
  // daemons silently ignore an unknown `scope`, so the SDK pre-flights the
  // matching tag before sending one. The sibling no-op behavior change — a
  // zero-write remember now fails `remember_no_update` instead of completing
  // with 'No memory files updated.' — is deliberately untagged: it changes a
  // task's terminal outcome, not the surface shape, and every client sees it
  // as a typed `failed` task status that cannot be mistaken for success.
  workspace_memory_remember_project_scope: { since: 'v1' },
  workspace_memory_remember_user_scope: { since: 'v1' },
  workspace_memory_forget: { since: 'v1' },
  workspace_memory_forget_scope: { since: 'v1' },
  workspace_memory_dream: { since: 'v1' },
  // Workspace agents CRUD (`GET/POST /workspace/agents` +
  // `GET/POST/DELETE /workspace/agents/:agentType`). Wraps
  // `SubagentManager` over HTTP so remote clients can list / read /
  // create / update / delete project- and user-level subagent
  // definitions. Built-in / extension agents stay read-only.
  workspace_agents: { since: 'v1' },
  workspace_agent_generate: { since: 'v1' },
  // Persistent workspace Agents answering @-mentions in chat sessions
  // (`/workspaces/:workspace/agent/*`). Conditional on the
  // `experimental.agentCollaboration` opt-in. Whether the routes exist at all
  // is settled at daemon startup, but the tag is recomputed per response, so a
  // workspace opting in or out afterwards is seen on the next request. A client
  // that sees it absent must not render the collaboration surface rather than
  // render it and let the calls 404. Distinct from `workspace_agents` above,
  // which is unconditional subagent-definition CRUD.
  agent_collaboration_v1: { since: 'v1' },
  workspace_env: { since: 'v1' },
  workspace_preflight: { since: 'v1' },
  session_context: { since: 'v1' },
  session_context_usage: { since: 'v1' },
  session_supported_commands: { since: 'v1' },
  session_tasks: { since: 'v1' },
  session_agents: { since: 'v1' },
  session_agent_trace: { since: 'v1' },
  scheduled_task_session_reuse: { since: 'v1' },
  // Item mutations honor expectedSessionId and reject ambiguous ids rather
  // than acting on an arbitrary matching legacy task.
  scheduled_task_owner_selection: { since: 'v1' },
  // Scheduled tasks accept a `gate`: a command run at each fire outside the
  // model, so a quiet watch costs no turn. Clients that send `gate` to an
  // older daemon would have it silently dropped on POST.
  scheduled_task_gate: { since: 'v1' },
  // `GET /autofix-pr/watches` and its workspace-qualified form: the
  // `/autofix-pr` watches of a workspace's clone, as `qwen autofix-pr status`
  // lists them.
  autofix_pr_watches: { since: 'v1' },
  // `POST /autofix-pr/watches`: read-only batch watch listing across multiple
  // registered workspaces, deduplicating shared git clones per request.
  autofix_pr_watches_batch: { since: 'v1' },
  session_monitor_tool_correlation: { since: 'v1' },
  session_stats: { since: 'v1' },
  session_lsp: { since: 'v1' },
  session_resources: { since: 'v1' },
  session_status: { since: 'v1' },
  session_close: { since: 'v1' },
  session_archive: { since: 'v1' },
  session_archive_idle_guard: { since: 'v1' },
  session_delete_idle_guard: { since: 'v1' },
  session_delete_include_children: { since: 'v1' },
  session_storage_conflict_repair: { since: 'v1' },
  session_metadata: { since: 'v1' },
  session_organization: { since: 'v1' },
  session_export: { since: 'v1' },
  standalone_sessions_v1: { since: 'v1' },
  standalone_session_options_v1: { since: 'v1' },
  session_transcript: { since: 'v1' },
  session_transcript_pagination: { since: 'v1' },
  session_turn_navigation: { since: 'v1' },
  // Daemon supports the MCP client guardrail surface: an in-process
  // counter exposed on `GET /workspace/mcp`, a `--mcp-client-budget=N`
  // flag with `--mcp-budget-mode={enforce, warn, off}`, and a
  // `disabledReason: 'budget'` tag on per-server cells when refused at
  // discovery. `modes` enumerates the implemented behaviors.
  mcp_guardrails: { since: 'v1', modes: ['warn', 'enforce'] },
  workspace_mcp_manage: { since: 'v1' },
  // Daemon emits typed push events for MCP budget state crossings:
  // `mcp_budget_warning` and `mcp_child_refused_batch`. Always-on;
  // orthogonal to `mcp_guardrails` (the snapshot surface).
  mcp_guardrail_events: { since: 'v1' },
  // Managed ACP invokes an authenticated external policy provider exactly once
  // at the final tool-execution boundary. Advertised only after the required
  // provider completed its startup handshake.
  external_tool_guard: { since: 'v1', modes: ['required'] },
  // Always-on. Daemon supports runtime MCP server mutation via
  // `POST /workspace/mcp/servers` (add) and
  // `DELETE /workspace/mcp/servers/:name` (remove). SDK clients
  // pre-flight this tag before calling those routes.
  mcp_server_runtime_mutation: { since: 'v1' },
  // Daemon supports the read-only workspace file surface:
  // `GET /file`, `GET /list`, `GET /glob`, `GET /stat`. The four
  // routes are gated as a single feature because they share the same
  // backing `WorkspaceFileSystem` boundary and failure shape.
  workspace_file_read: { since: 'v1' },
  // Daemon supports bounded raw byte reads via `GET /file/bytes`.
  // Separate from `workspace_file_read` because older daemons may
  // advertise the text/list/stat/glob surface without byte-window
  // support.
  workspace_file_bytes: { since: 'v1' },
  // Daemon supports byte-cursor paging on `GET /file`: responses carry
  // `nextCursor`/`hasMore` and requests accept `cursor`. A separate tag from
  // `workspace_file_read` because the convention here is that new behavior
  // gets a new tag — a client that preflighted the old one must not silently
  // receive a surface it cannot recognise. Same split as
  // `workspace_file_bytes` from `workspace_file_read`, and
  // `session_transcript_pagination` from `session_transcript`.
  workspace_file_read_cursor: { since: 'v1' },
  // Daemon supports hash-aware text mutation routes
  // (`POST /file/write`, `POST /file/edit`) behind the strict mutation
  // gate. Clients should still pre-flight `require_auth` separately for
  // deployment posture; this tag only means the route contract exists.
  workspace_file_write: { since: 'v1' },
  // Daemon hosts binary file upload (`POST /file/upload`) behind the strict
  // mutation gate. Uploads never overwrite; occupied names auto-number. New
  // route contract = new tag (same split as `workspace_file_bytes` from
  // `workspace_file_read`). The advertised upload byte cap is surfaced via
  // `limits.maxWorkspaceFileUploadBytes`.
  workspace_file_upload: { since: 'v1' },
  turn_extension_lease_only: { since: 'v1' },
  turn_extension_store_lease: { since: 'v1' },
  session_retire_if_idle: { since: 'v1' },
  // Lossless compaction of a historical transcript that outgrew the index cap:
  // `POST /session/:id/compact` and its workspace-qualified twin.
  session_transcript_compact: { since: 'v1' },
  // Qualified-only deletion of regular files in trusted local workspaces.
  workspace_file_delete: { since: 'v1' },
  workspace_directory_create: { since: 'v1' },
  workspace_directory_delete: { since: 'v1' },
  // Daemon hosts the session-level approval-mode
  // control route `POST /session/:id/approval-mode` (gated by the
  // mutation gate, strict). The route accepts `{mode, persist?}` —
  // `persist:true` also writes `tools.approvalMode` to workspace
  // settings via the daemon's `loadedSettings` handle. SDK helper:
  // `DaemonClient.setSessionApprovalMode`.
  session_approval_mode_control: { since: 'v1' },
  // `POST /workspace/tools/:name/enable` toggles a
  // tool name in the workspace's `tools.disabled` settings list. The
  // bridge writes the settings file directly (no ACP roundtrip) and
  // fan-outs a `tool_toggled` event to all live session SSE buses.
  // Already-registered tools in active sessions are NOT retroactively
  // unregistered — the toggle takes effect on the next ACP child spawn
  // (`tools.disabled` is consulted at `Config` construction time).
  workspace_tool_toggle: { since: 'v1' },
  workspace_skill_settings_toggle: { since: 'v1' },
  workspace_skill_settings_batch_toggle: { since: 'v1' },
  user_skill_activation: { since: 'v1' },
  workspace_session_refresh: { since: 'v1' },
  extension_batch_activation_v2: { since: 'v1' },
  // Extension activation commits do not refresh active sessions. Clients that
  // need immediate runtime application must submit the independent refresh
  // operation after the activation operation commits.
  extension_activation_explicit_refresh: { since: 'v1' },
  workspace_skill_manage: { since: 'v1' },
  // Native archive sources also support owner-scoped installation receipts.
  skill_archive_install: { since: 'v1' },
  skill_zip_file_source: { since: 'v1' },
  // Inline multi-file Skill browsing/editing, creation from template, and
  // GitHub source refresh on /workspace/config/skills and
  // /workspaces/:workspace/config/skills.
  workspace_skill_files: { since: 'v1' },
  // `GET /brand` — the Web Shell's product name and logo, resolved from the
  // operator settings scopes. Unconditional because the route is registered
  // unconditionally. Advertised so a host can preflight rather than issue the
  // request and swallow a 404 from a daemon too old to have it.
  web_shell_brand: { since: 'v1' },
  workspace_settings: { since: 'v1' },
  workspace_model_preferences: { since: 'v1' },
  // `GET /workspace/permissions` is always available when this tag is
  // advertised. `POST /workspace/permissions` updates the active ACP
  // child and returns `permission_session_required` when no live ACP
  // session exists; the tag means the route contract exists, not that
  // the current daemon state can accept a write.
  workspace_permissions: { since: 'v1' },
  workspace_voice: { since: 'v1' },
  workspace_voice_transcription: { since: 'v1', modes: ['batch'] },
  // Inspect bound workspace trust and request local operator action.
  // Recording the decision itself is the separate grant tag below.
  workspace_trust: { since: 'v1' },
  // Record the bound workspace as trusted in the local trusted-folders file.
  // This is the recovery path for Web Shell / Desktop clients, which cannot
  // render the terminal-only folder-trust prompt (#13130). The route sits
  // behind the strict mutation gate, so a caller already holds operator
  // authority over this daemon, and it has no revoke counterpart.
  // Advertised only where trust hot-reload applies the decision to the running
  // runtime without a daemon restart.
  workspace_trust_grant: { since: 'v1' },
  // Workspace trust policy changes rebuild the affected runtime generation
  // without restarting the daemon. V2 trust status exposes convergence.
  workspace_trust_hot_reload: { since: 'v1' },
  // `POST /workspace/init` scaffolds an empty `QWEN.md` (or the
  // workspace `context.fileName` value injected as `contextFilename`)
  // at the bound workspace root. Body: `{force?: boolean}`. Default
  // refuses with 409 when the file already exists; `force: true`
  // overwrites. Mechanical only — does NOT call the LLM. To AI-fill the
  // file, the caller should follow up with `POST /session/:id/prompt`.
  workspace_init: { since: 'v1' },
  // `POST /workspace/setup-github` installs the fixed
  // qwen-code-action workflow set into the bound workspace after
  // explicit consent. The route reuses the interactive `/setup-github`
  // release lookup, workflow download, and `.gitignore` update logic.
  workspace_github_setup: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs` lists the open pull requests
  // of the workspace's GitHub remote via the `gh` CLI (read-only). The tag
  // means the route contract exists; runtime availability of `gh` and its
  // auth is reported per-request through the `github_cli_unavailable` /
  // `github_prs_failed` error codes.
  workspace_github_prs: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs` accepts `?refresh=1` (or
  // `?refresh=true`) to bypass a warm TTL cache while still coalescing
  // concurrent requests, and includes epoch-ms `fetchedAt` on `ok` responses.
  // Older daemons ignore the query parameter, so clients preflight this tag
  // before sending it or offering a refresh affordance.
  workspace_github_prs_refresh: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs/:number/files` returns one PR's
  // changed-file list and +/- scale for the delivery-unit change overview
  // (read-only). A separate tag so a client that preflighted
  // `workspace_github_prs` can tell whether the files route exists rather
  // than probing it optimistically; runtime `gh` availability is reported
  // per-request through `github_cli_unavailable` / `github_pr_files_failed`.
  workspace_github_pr_files: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs/:number/discussion-summary`
  // fetches a bounded on-demand summary of one PR's verification report,
  // unresolved inline review threads, and recent comments through the host
  // `gh` channel (read-only, short TTL cached, zero background polling).
  workspace_github_pr_discussion_summary: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs/resolve?ref=<number|url>` resolves
  // one pull request reference (open, merged, or closed) via `gh pr view` in
  // the workspace or session worktree repository (read-only), enabling Web
  // Shell's `/pr` command to bind immediately without queueing behind a turn.
  workspace_github_pr_resolve: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs/:number/decision` returns one PR's
  // full maintainer decision snapshot (viewer permission, merge gate,
  // deduplicated check runs with rerun metadata, blocking reviews, comments,
  // and generic automation reports) via a single bounded GraphQL lookup.
  workspace_github_pr_decision: { since: 'v1' },
  // Workspace-scoped, session-independent PR maintainer mutation routes
  // (`review`, `state`, `labels`, `rerun-failed-checks`, `merge-info`,
  // `merge`, `auto-merge`, `update-branch`, `blocking-reviews`, `dismiss`).
  workspace_github_pr_actions: { since: 'v1' },
  // Workspace-scoped GitHub PR base-branch retarget inspection and mutation
  // (`GET`/`POST /workspaces/:workspace/github/prs/:number/retarget-info` and
  // `/retarget`) with live `expectedBaseRefName` concurrency verification.
  workspace_github_pr_retarget: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs/:number/discussion` returns one PR's
  // bounded full discussion (description, issue comments, reviews, and review
  // threads with cursor pagination), and `POST .../comments` posts a new issue
  // comment in place.
  workspace_github_pr_discussion: { since: 'v1' },
  // Inline review-thread replies (`POST .../review-threads/:threadId/replies`),
  // thread resolve/unresolve (`POST .../review-threads/:threadId/resolution`),
  // and emoji reactions (`POST .../reactions`) for PR discussion items.
  workspace_github_pr_discussion_actions: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs/:number/files/diff?path=...` loads
  // one changed file's bounded unified diff patch on demand so the Changes tab
  // never fetches all patches upfront for large PRs.
  workspace_github_pr_file_diff: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs/:number/files` includes GitHub's
  // per-file `viewedState` (`VIEWED` / `UNVIEWED` / `DISMISSED`), `prNodeId`,
  // and `viewedStateStatus`, and `POST .../files/viewed` marks or unmarks a
  // PR file as viewed via GitHub GraphQL within the trusted workspace boundary.
  workspace_github_pr_viewed_files: { since: 'v1' },
  // `GET`/`POST /workspaces/:workspace/github/prs/:number/review-guide`
  // provides an on-demand AI-generated, headSha-cached, single-flight PR
  // review guide backed by workspace stateless generation.
  workspace_github_pr_review_guide: { since: 'v1' },
  // `GET /workspaces/:workspace/git/log?exclude=<ref,ref>` excludes commits
  // reachable from the listed single refs from the log window, so the change
  // overview can drop commits already covered by a bound PR. A separate tag
  // so a client does not pass `exclude` to a daemon that would ignore it and
  // return unfiltered entries; an unsafe ref refuses the fetch
  // (`available:false`) rather than running unscoped.
  workspace_git_log_exclude_refs: { since: 'v1' },
  // `GET /workspaces/:workspace/git/worktrees` lists every worktree of the
  // workspace's repository, `GET .../git/worktrees/status?path=` reads one
  // listed worktree's working-tree counters, and
  // `POST .../git/worktrees/remove` removes one linked worktree by path,
  // leaving the repository's other registrations alone except where git
  // refuses per-path removal of a registration it has marked stale — usually
  // a directory that outlived its gitfile — which falls back to
  // `git worktree prune`. Removal refuses the main
  // worktree and any registered workspace outright, and a dirty or
  // session-hosting worktree unless the body carries `force: true` (409
  // `worktree_dirty` / `worktree_in_use` / `worktree_locked` /
  // `worktree_operation_in_progress` / `worktree_unmerged_commits` /
  // `worktree_status_unknown` / `worktree_nested_repository`, the last for a
  // submodule whose own repository the removal would delete — which git
  // itself only refuses while the checkout is still there, and which carries
  // `submodulesUnknown` instead when whether there is one could not be
  // checked). The
  // `worktree_is_workspace` refusal names the blocking workspace in
  // `workspaceCwd`, since it may be rooted below the worktree. Any
  // other refusal git makes on a non-forced removal that changed nothing,
  // for a checkout git can still reach, comes back as 409
  // `worktree_remove_refused` with git's own sentence in `detail`, so a
  // refusal `--force --force` would clear is not a dead end. A forced
  // removal's failure, and one git cannot validate, surface as git's error. Whichever
  // refusal answers, it carries everything else the same `force` would take. The session count spans every
  // registered workspace's current runtime, draining ones included, so a
  // worktree holding another workspace's session is refused too. A success
  // carries `directoryRemains` when the registration went and the directory
  // did not — an unfinished deletion, or the prune fallback, which deletes
  // no file in the working tree, though it does delete the registration's
  // admin directory and with it that worktree's HEAD, reflog and any
  // submodule repository.
  workspace_git_worktrees: { since: 'v1' },
  // Preview-then-confirm release of disposable build outputs in a linked
  // worktree (`POST /workspaces/:workspace/git/worktrees/artifacts/release/preview`
  // and `POST /workspaces/:workspace/git/worktrees/artifacts/release`).
  // Linux-only (requires `/proc` owner-process probing) and suppressed under
  // execution sandbox; non-Linux hosts omit this tag and fail closed.
  workspace_git_worktree_artifact_release: { since: 'v1' },
  // Read-only, bounded Git ignore classification for per-turn file summaries.
  workspace_git_check_ignore: { since: 'v1' },
  // Workspace-scoped composer prompt and shell input history (`GET`/`POST`
  // `/workspace/input-history` and `/workspaces/:workspace/input-history`),
  // auto-recorded from admitted prompts, mid-turn messages, and shell runs so
  // desktop and mobile Web Shell sessions share history per workspace.
  workspace_input_history: { since: 'v1' },
  // Prompt history usage metadata (count, lastUsedAt, pinned) plus `PATCH`
  // (pin/unpin) and `DELETE` management on workspace input-history routes.
  workspace_input_history_metadata: { since: 'v1' },
  // `POST /workspace/mcp/:server/restart` performs
  // a single-server MCP restart (disconnect + reconnect + rediscover)
  // through the ACP child's `McpClientManager`. Pre-checks the live
  // budget snapshot: when the target server is not
  // already in `reservedSlots` AND the live count would exceed the
  // configured budget under `enforce` mode, returns 200 with
  // `{restarted:false, skipped:true, reason:'budget_would_exceed'}`
  // rather than triggering a refusal cascade. Other skip reasons:
  // `'in_flight'` (concurrent discovery in progress), `'disabled'`
  // (server is configured but explicitly disabled).
  workspace_mcp_restart: { since: 'v1' },
  // Daemon hosts `POST /session/:id/recap`, which
  // generates a one-sentence "where did I leave off" summary by
  // running `SessionRecapGenerator` (`core/services/sessionRecap.ts`) as
  // a side-query against the fast model. Non-strict mutation gate —
  // posture mirrors `/session/:id/prompt` (token cost, not state
  // mutation). The route returns `{sessionId, recap}` where `recap`
  // may be `null` for too-short histories or transient model failures
  // (best-effort, never throws), plus optional `outcome` and
  // `contentVersion`. `session_recap_cached` advertises automatic reuse by
  // content version and concurrent generation coalescing. SDK helper:
  // `DaemonClient.recapSession`.
  session_recap: { since: 'v1' },
  session_recap_cached: { since: 'v1' },
  // Daemon hosts `POST /session/:id/title/suggest`,
  // `POST /workspaces/:workspace/session/:id/title/suggest`, and
  // `POST /standalone/sessions/:id/title/suggest` to generate a suggested
  // title for live, cold, or archived sessions without mutating state.
  // Prefers the fast model and falls back to the workspace/session main model.
  session_title_suggestion: { since: 'v1' },
  // Daemon hosts `GET /session/:id/title/history`,
  // `GET /workspaces/:workspace/session/:id/title/history`, and
  // `GET /standalone/sessions/:id/title/history` to read the bounded,
  // deduplicated title history (including original prompt and prior auto/manual
  // titles) for active or archived sessions.
  session_title_history: { since: 'v1' },
  // `POST /session/:id/mod-row` asks the session's Mods for a transcript row
  // the client draws (Mod row sites on the `desktop` surface). Returns
  // `{status:'unhooked'|'unanswered'}` or `{status:'answered', props?}`.
  // SDK helper: `DaemonClient.askSessionModRow`.
  session_mod_rows: { since: 'v1' },
  // `POST /session/:id/generate` streams a stateless, tool-free model call.
  // The ACP child prefers fastModel and falls back to the main session model.
  session_generation: { since: 'v1' },
  // `POST /workspace/generate` runs the same stateless, tool-free generation
  // protocol against the resolved workspace runtime without a live session.
  workspace_generation: { since: 'v1' },
  // Allows explicit workspace selection, fast-only routing and reasoning control.
  workspace_generation_options: { since: 'v1' },
  // Side question (/btw) against the session's conversation context.
  // Single-turn, tool-free LLM call via runForkedAgent (cache path).
  session_btw: { since: 'v1' },
  session_btw_stream: { since: 'v1' },
  // Direct daemon-side shell execution for an existing session.
  // Advertised CONDITIONALLY: operators must explicitly enable it and
  // either configure bearer auth or use trusted-loopback mode. Clients must
  // still send a session-bound X-Qwen-Client-Id when calling the route.
  session_shell_command: { since: 'v1' },
  // Daemon hosts a workspace-shared MCP transport
  // pool (`QwenAgent.mcpPool`); `GET /workspace/mcp` reflects pool-level
  // accounting (`entryCount`, `entrySummary` on each per-server cell).
  // Advertised CONDITIONALLY — the kill switch
  // `QWEN_SERVE_NO_MCP_POOL=1` env var falls back to per-session MCP
  // clients and the tag is omitted so SDK consumers
  // pre-flighting on the tag get accurate "pool is on" semantics.
  mcp_workspace_pool: { since: 'v1' },
  // `POST /workspace/mcp/:server/restart`
  // accepts an optional `?entryIndex=N` (or `*`) query parameter
  // and may return the new `{entries: RestartResult[]}` shape when
  // the pool holds multiple entries for the same server name (e.g.
  // sessions injected divergent OAuth headers). Single-entry
  // restarts continue to return the legacy `{restarted, durationMs}`
  // shape for compatibility with pre-F2 SDK clients. Advertised
  // CONDITIONALLY in lockstep with `mcp_workspace_pool`: pool
  // off → both tags absent, pool on → both tags present. Operators
  // pre-flighting on this tag can branch on whether the response
  // shape may include `entries[]`.
  mcp_pool_restart: { since: 'v1' },
  // Daemon was booted with `--require-auth` (or
  // `requireAuth: true`), so even loopback callers must carry a bearer
  // token. Advertised CONDITIONALLY — only when the flag is on — so
  // SDK clients can branch on its presence to surface a clear "this
  // deployment requires auth" hint instead of speculatively trying
  // requests and parsing the resulting 401 body. Loopback developer
  // defaults (no flag) omit the tag, preserving the bit-for-bit shape
  // older clients expect.
  require_auth: { since: 'v1' },
  // Daemon was booted with `--allow-origin <pattern>`
  // (at least one entry, including the `*` literal). Advertised
  // CONDITIONALLY — only when the flag is set — so browser SDK clients
  // can pre-flight whether the daemon will honor their cross-origin
  // request before issuing it (and parsing a 403). The configured
  // pattern list is intentionally NOT echoed in the capabilities
  // envelope — a browser client knows its own origin, and surfacing the
  // list would let an unauthenticated `/capabilities` reader
  // enumerate every trusted origin, which is useful recon for a
  // misconfigured deployment.
  allow_origin: { since: 'v1' },
  // Daemon exposes the device-flow auth surface
  // (`POST /workspace/auth/device-flow`, GET/DELETE on `/:id`, and
  // `GET /workspace/auth/status`). Advertised UNCONDITIONALLY: the
  // routes themselves return `400 unsupported_provider` if the daemon
  // can't satisfy a specific provider, so clients always probe via the
  // route. The list of supported providers is surfaced through the
  // status route (extension data on `/capabilities` would inflate the
  // descriptor shape; we keep the registry uniform).
  auth_device_flow: { since: 'v1' },
  permission_mediation: {
    since: 'v1',
    modes: ['first-responder', 'designated', 'consensus', 'local-only'],
  },
  prompt_absolute_deadline: { since: 'v1' },
  writer_idle_timeout: { since: 'v1' },
  non_blocking_prompt: { since: 'v1' },
  caller_prompt_id: { since: 'v1' },
  session_language: { since: 'v1' },
  // Sessionless user-level language sync (`POST /language`) for hosts that
  // switch language before any session exists (issue #10234). Advertised
  // CONDITIONALLY with `workspace_settings`: the route persists user-scope
  // settings, so daemons without settings persistence omit the tag and
  // return 404.
  user_language_sync: { since: 'v1' },
  session_message_deletion: { since: 'v1' },
  session_rewind: { since: 'v1' },
  workspace_hooks: { since: 'v1' },
  session_hooks: { since: 'v1' },
  workspace_extensions: { since: 'v1' },
  session_branch: { since: 'v1' },
  session_branch_worktree: { since: 'v1' },
  rate_limit: { since: 'v1' },
  workspace_reload: { since: 'v1' },
  workspace_model_reload: { since: 'v1' },
  // Immediate best-effort channel delivery for prompt/scheduled finals and
  // direct workspace notifications. Presence describes the route/event
  // contract; current worker availability is reported per delivery.
  channel_delivery: { since: 'v1' },
  // Scheduled-task CRUD accepts a list of destinations, one per Channel instance.
  scheduled_task_multi_delivery: { since: 'v1' },
  // Daemon supports reloading its daemon-managed channel worker via
  // `POST /workspace/channel/reload`. The worker is stopped and relaunched;
  // on relaunch it re-reads settings.json (channels / proxy / per-channel
  // model), so channel settings changes apply without a full daemon restart.
  // Advertised CONDITIONALLY while the runtime manager has a committed or
  // recoverable channel worker selection.
  channel_reload: { since: 'v1' },
  // Runtime GET/PUT/DELETE control for daemon-managed channel selection.
  // The route exists even when no selection was supplied at daemon boot.
  channel_control: { since: 'v1' },
  // Sanitized workspace Channel configuration, lifecycle, and pairing.
  channel_management: { since: 'v1' },
  // `DELETE /workspaces/:workspace/channels/:name` converges a Channel whose
  // configuration is gone from the merged settings view the Worker resolves
  // (system + user + workspace scopes): the runtime must be silent about the
  // Channel or confirm exactly one committed Worker owner in that workspace,
  // which is stopped before the persisted startup selection held in that
  // scope is removed, instead of reporting `channel_instance_not_found`.
  channel_delete_config_loss_convergence: { since: 'v1' },
  // Read-only workspace graph of recently observed channel contacts.
  workspace_channel_observed_contacts: { since: 'v1' },
  // Multi-workspace session routing. Advertised only when one daemon hosts
  // more than one registered workspace runtime.
  multi_workspace_sessions: { since: 'v1' },
  // Singular session rewind routes resolve the owning live workspace runtime.
  multi_workspace_session_rewind: { since: 'v1' },
  // Singular session shell routes resolve the owning live workspace runtime.
  multi_workspace_session_shell: { since: 'v1' },
  dynamic_workspace_registration: { since: 'v1' },
  persistent_workspace_registration: { since: 'v1' },
  workspace_order: { since: 'v1' },
  // Optional presentation-only names and updates to those names for workspace
  // runtimes. Workspace ids and canonical paths remain the routing identities.
  workspace_display_name: { since: 'v1' },
  scratch_workspace_registration: { since: 'v1' },
  // Clone a workspace from a Git URL into a new directory
  // (`POST /workspaces { kind: "git" }` plus the clone job routes).
  // Advertised only when dynamic registration and the daemon host's `git`
  // binary are both available.
  git_workspace_clone: { since: 'v1' },
  workspace_runtime_removal: { since: 'v1' },
  // A native OS directory picker can be opened on the daemon host
  // (osascript on macOS, PowerShell on Windows, zenity on a Linux host
  // with a display). Headless hosts omit the tag so clients hide the
  // Browse affordance instead of surfacing a guaranteed picker failure.
  native_directory_picker: { since: 'v1' },
  // Workspace-owned runtime lifecycle status and explicit on-demand startup.
  workspace_runtime: { since: 'v1' },
  workspace_runtime_stop: { since: 'v1' },
  // List, add, and remove the extra directories persisted at workspace scope
  // (`context.includeDirectories`). Advertised with `workspace_settings`: a
  // daemon without settings persistence cannot make the change durable.
  workspace_directories: { since: 'v1' },
  // The daemon host can open a workspace directory in the host's OS file
  // manager (Finder via `open` on macOS, Explorer via `explorer.exe` on
  // Windows, xdg-open on a Linux host with a display). Headless hosts omit
  // the tag so clients hide the Open-locally affordance instead of
  // surfacing a guaranteed launch failure.
  workspace_local_open: { since: 'v1' },
  workspace_local_file_open: { since: 'v1' },
  // The daemon host can open a terminal window in a workspace directory
  // (`open -a Terminal` on macOS, wt.exe/cmd.exe on Windows, a common
  // terminal emulator on a Linux host with a display). Headless hosts omit
  // the tag so clients hide the Open-in-terminal affordance instead of
  // surfacing a guaranteed launch failure.
  workspace_local_terminal: { since: 'v1' },
  // Workspace-qualified core REST routes under `/workspaces/:workspace/...`.
  // Covers core file read/write/upload/delete, status/permissions/trust/lifecycle/MCP/tool,
  // memory, workspace agent CRUD, and persisted session organization surfaces.
  // Workspace-qualified settings also require the existing
  // `workspace_settings` tag because that surface depends on settings
  // persistence. ACP/WebSocket and auth stay outside this core tag;
  // workspace-qualified Voice REST/WebSocket routes use their separate
  // `workspace_qualified_voice` capability below. V2 extension management
  // is advertised separately via `extension_management_v2`.
  workspace_qualified_rest_core: { since: 'v1' },
  // Workspace-qualified Voice REST and WebSocket routes. This tag is enough
  // to discover plural modalities because legacy Voice tags describe only
  // the primary runtime and may be absent for a secondary-only setup.
  workspace_qualified_voice: { since: 'v1' },
  // Workspace-qualified managed-memory routes
  // (`/workspaces/:workspace/memory/{remember,forget,dream}`). Each
  // registered workspace gets its own task lane; the primary lane is the
  // same instance as the singular `/workspace/memory` surface.
  workspace_qualified_memory: { since: 'v1' },
  // Global extension catalog/mutations plus workspace-qualified activation
  // projections. This is additive to the legacy primary-workspace
  // `workspace_extensions` contract.
  extension_management_v2: { since: 'v1' },
  extension_list_details: { since: 'v1' },
  extension_state: { since: 'v1' },
  extension_git_credentials: { since: 'v1' },
  extension_local_path_install: { since: 'v1' },
  local_extension_atomic_update_v1: { since: 'v1' },
  // Versioned workspace extension HTTP contract: versioned installs with
  // workspace-scoped turn-reader isolation, versionKey/versionSlot/sourceDigest
  // on workspace extension projections, workspace-scoped batch activation,
  // suppressGlobalFallback on unbind, and POST /extensions/prune.
  versioned_workspace_extensions: { since: 'v1' },
  // Workspace-qualified, daemon-local persisted transcript paging. The tag is
  // unconditional because the route also serves a trusted single-workspace
  // primary; authorization is evaluated for the selected runtime per request.
  workspace_persisted_transcript: { since: 'v1' },
  // Workspace-qualified full session export from active persisted storage.
  // This is separate from `session_export` so clients do not infer the plural
  // route from the legacy primary-workspace export capability.
  workspace_session_export: { since: 'v1' },
  workspace_session_bundle_export_v1: { since: 'v1' },
  workspace_session_bundle_export_files_v1: { since: 'v1' },
  workspace_session_import_v1: { since: 'v1' },
  workspace_session_import_files_v1: { since: 'v1' },
  workspace_session_transfer_v1: { since: 'v1' },
  // Workspace-qualified full session export from archived persisted storage.
  // This remains independent from active export so older daemons cannot ignore
  // archive intent and return an active transcript with the same session id.
  workspace_archived_session_export: { since: 'v1' },
  // Workspace-qualified, memory-only session live-state snapshot plus the
  // in-memory catalog version token
  // (`GET /workspaces/:workspace/sessions/live-state`). Independent from
  // `workspace_qualified_rest_core`: released daemons can advertise that tag
  // without implementing this route, so clients must pre-flight it directly.
  // The route stays subject to the per-workspace trust check even when the
  // tag is advertised.
  workspace_session_live_state: { since: 'v1' },
  // Trusted, memory-only live-state snapshots for selected workspaces in one
  // request (`POST /sessions/live-state`).
  workspace_session_live_state_batch: { since: 'v1' },
  // Restart recovery: `POST /sessions/recovery` lists sessions whose recovery
  // classification is interrupted (an undismissed prompt is still in_flight
  // and unsuperseded, or no such in_flight remains and the newest undismissed
  // terminal is a lifecycle interruption), and
  // `POST /sessions/recovery/continue` resumes a selected batch. The scan is
  // read-only; continuation reuses the ordinary restore and
  // live-session-owner continuation paths.
  restart_recovery: { since: 'v1' },
  // Persistent dismissal for restart-recovery inbox entries via
  // `POST /sessions/recovery/dismiss`. Independent from `restart_recovery`:
  // released daemons can advertise `restart_recovery` without implementing
  // this route, so clients must pre-flight `restart_recovery_dismiss` directly.
  restart_recovery_dismiss: { since: 'v1' },
  // Workspace-qualified metadata updates for active, inactive, and archived
  // persisted sessions.
  workspace_session_metadata: { since: 'v1' },
  // Workspace-qualified on-demand refresh for a single bound pull request
  // (`POST /workspaces/:workspace/session/:id/prs/:number/refresh`).
  // Independent from `workspace_qualified_rest_core`: released daemons can
  // advertise that tag without implementing this route or with PR refresh
  // disabled, so clients must pre-flight `session_pr_refresh` directly.
  session_pr_refresh: { since: 'v1' },
  // Workspace-qualified GitHub PR actions on a session's bound pull request:
  // update branch (`POST .../prs/:number/update-branch`), list live blocking
  // reviews (`GET .../prs/:number/blocking-reviews`), and dismiss a specific
  // review (`POST .../prs/:number/reviews/:reviewId/dismiss`).
  session_pr_actions: { since: 'v1' },
  // Workspace-qualified GitHub PR merge & auto-merge actions on a session's
  // bound pull request: inspect mergeability/allowed methods
  // (`GET .../prs/:number/merge-info`), merge (`POST .../prs/:number/merge`),
  // enable auto-merge (`POST .../prs/:number/auto-merge`), and disable
  // auto-merge (`POST .../prs/:number/auto-merge/disable`).
  session_pr_merge: { since: 'v1' },
  // Workspace-qualified GitHub PR base-branch retarget inspection and mutation
  // on a session's bound pull request (`GET .../prs/:number/retarget-info` and
  // `POST .../prs/:number/retarget`) with live `expectedBaseRefName` check.
  session_pr_retarget: { since: 'v1' },
  // Explicit removal of a bound pull request via `unbindPr` on the session
  // metadata PATCH routes and ACP `_qwen/session/update_metadata`. Clients
  // gate unbind UI and `/pr` unbind commands on this tag so older daemons
  // never receive a silent no-op request.
  session_pr_unbind: { since: 'v1' },
  // Worktree-backed session create/load responses are durably persisted and
  // carry per-response `persisted-v1` attestation.
  session_worktree_persistence_v1: { since: 'v1' },
  // Worktree ownership transfer: `POST /session/:id/worktree-reset` moves a
  // session's checkout ownership to a fresh replacement session, and the
  // restore surface reports the superseded / interrupted / missing-marker
  // classifications as typed 409s.
  session_worktree_reset_v1: { since: 'v1' },
  // Restore an owned retained-chat worktree snapshot with workspace and
  // owner validation before the ordinary session load/attestation phase.
  session_worktree_restore_v1: { since: 'v1' },
  // "Create branch here": `POST /session/:id/worktree-branch` turns a
  // detached managed worktree into a named branch at its current HEAD.
  session_worktree_branch_v1: { since: 'v1' },
  // "Hand off": `POST /session/:id/worktree-handoff` moves the same session
  // between its managed worktree and the local checkout, carrying the work.
  session_worktree_handoff_v1: { since: 'v1' },
  // `POST /session/:id/move` moves an idle session's storage into another
  // registered workspace, which then lists, loads and runs it.
  session_move_v1: { since: 'v1' },
  // `POST /session/:id/move` also moves idle worktree-bound sessions across
  // workspaces (migrating branch/commits/uncommitted changes when source and
  // target belong to the same repository, or detaching to target root across
  // different repositories).
  session_move_worktree_v1: { since: 'v1' },
  // Workspace-qualified ACP transport (issue #6378 Phase 4):
  // `/workspaces/:workspace/acp` mounts a per-runtime ACP dispatcher (HTTP +
  // WebSocket) for each registered workspace, with per-runtime device-flow and
  // reverse client-MCP. Legacy `/acp` stays bound to the primary runtime.
  // Advertised only when the daemon hosts more than one workspace runtime.
  workspace_qualified_acp: { since: 'v1' },
  // Phase 2 "reverse tool channel" (issue #5626). A connected WS client (e.g.
  // the Chrome extension) can host an MCP server that the daemon's agent
  // calls by carrying `mcp_message` JSON-RPC frames over the daemon WS,
  // reusing the SDK-MCP-server control-plane pattern. Inbound WS frame types:
  // `mcp_register` { server }, `mcp_message` { id, server, payload }
  // (bidirectional, request/response correlated by `id`), `mcp_unregister`
  // { server }. Advertised CONDITIONALLY so clients pre-flight this tag before
  // attempting to register a client-hosted server. `runQwenServe` enables it
  // only when explicitly requested by option or env.
  client_mcp_over_ws: { since: 'v1' },
  // Plan C "CDP tunnel" (issue #5626): the daemon exposes a `/cdp` WebSocket
  // where a loopback CDP client drives ONE real tab
  // via the extension's `chrome.debugger`, tunneled over `/acp` as `cdp_*`
  // frames. Advertised when explicitly enabled or when the daemon is serving a
  // Chrome extension origin.
  cdp_tunnel_over_ws: { since: 'v1' },
  // Browser automation MCP tools are available only when the CDP tunnel is on
  // and the operator has configured an external stdio adapter via
  // QWEN_CDP_MCP_COMMAND. This is separate from `cdp_tunnel_over_ws`: a daemon
  // may expose the tunnel while intentionally not bundling/registering a
  // chrome-devtools MCP adapter.
  browser_automation_mcp: { since: 'v1' },
  // Daemon hosts the `/voice/stream` WebSocket: the browser captures audio and
  // streams raw PCM, the daemon transcribes server-side via the configured
  // `voiceModel` (credentials never reach the client). Advertised
  // UNCONDITIONALLY (like `auth_device_flow`): presence means the endpoint
  // exists, not that a voice model is configured. The WS returns an `error`
  // frame when no transcribable `voiceModel` is set, so clients probe by
  // connecting rather than reading ambient settings into `/capabilities` (which
  // would make the envelope depend on the user's home config). `modes`
  // enumerates the two transcription paths (realtime vs. on-stop batch).
  voice_transcribe: { since: 'v1', modes: ['streaming', 'batch'] },
  // Process-global Live Voice control plane. Advertisement requires a macOS
  // WebShell daemon with native Host integration and the hot-applied enabled
  // gate. `/live/status` remains the dynamic readiness surface for the Host,
  // permissions, self-checks, and provider reachability.
  realtime_voice: { since: 'v1' },
  // The Web Shell page may itself be the Live Voice audio endpoint over WS
  // `/live/web`, on any platform. Separate from `realtime_voice` so clients
  // that only know the native Host never offer its macOS install flow here.
  realtime_voice_web: { since: 'v1' },
  web_terminal: { since: 'v1' },
  // Cross-workspace session search over one streaming connection
  // (`POST /sessions/search/stream`): server-side metadata matching followed by
  // bounded-concurrency transcript content search, with incremental hits and
  // per-workspace progress. Independent of the per-workspace
  // `GET /workspaces/:workspace/sessions/search` route, which stays available.
  session_search_stream: { since: 'v1' },
  // Per-session opt-out of automatic long-term memory reads and writes
  // (`automaticMemory: 'off'` on `POST /session` and ACP `session/new`),
  // acknowledging the effective policy (`'on' | 'off'`) on create/load/resume
  // and persisting it across daemon restarts and delegated child sessions.
  session_automatic_memory_opt_out: { since: 'v1' },
  // `POST /session/:id/external-records` persists idempotent (`recordKey`)
  // `agent_mention` and `agent_message` records natively in session JSONL
  // under standard session mutation auth, without requiring
  // `experimental.agentCollaboration`. Managed sessions refuse these writes
  // explicitly (`managed_session_unsupported`).
  session_external_records: { since: 'v1' },
  // Scheduled-task external webhook triggers (per-task high-entropy Bearer or
  // HMAC-SHA256 secret, lightweight event/payload filtering, per-task rate and
  // concurrency limits, and bounded redacted delivery history).
  scheduled_task_webhooks: { since: 'v1' },
} as const satisfies Record<string, ServeCapabilityDescriptor>;

export type ServeFeature = keyof typeof SERVE_CAPABILITY_REGISTRY;
