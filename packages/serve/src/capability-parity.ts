/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The capability parity matrix (issue #15075): which `qwen serve` capability
 * tags the Managed Agent path stands behind.
 *
 * Every legacy tag carries exactly one row, so a new tag cannot land without
 * a decision on the Managed side. `managed` names Managed evidence, which
 * `capability-parity.test.ts` checks against the code; `legacy` and `absent`
 * carry a reason instead. The matrix reports; it never requires a difference
 * to be closed.
 */

import {
  SERVE_CAPABILITY_REGISTRY,
  type ServeFeature,
} from './capabilities.js';

/**
 * The Managed route labels and templates a caller supplies, read from the
 * committed twin by the test. This module stays pure data and pure functions:
 * it ships in `dist`, where a path resolved from the source tree would be
 * wrong and the fixture, which lives in another package, is absent.
 */
export interface ManagedSurfaceSet {
  /** `SurfaceRegistry` capability of each route; a twin repeats its label. */
  labels: ReadonlySet<string>;
  /** Every route template, as the twin records it. */
  routes: ReadonlySet<string>;
}

export const PARITY_COLUMNS = ['legacy only', 'both', 'managed only'] as const;

export type ParityColumn = (typeof PARITY_COLUMNS)[number];

/**
 * `managed`: the Managed path stands behind the tag, naming its evidence.
 * `legacy`: a legacy-daemon concern the Managed control plane does not own.
 * `absent`: a Managed gap, with the reason it is deliberately absent.
 */
export type ParityStanding = 'managed' | 'legacy' | 'absent';

export interface ParityRow {
  standing: ParityStanding;
  /** `managed` evidence tags, plus the row's reason for `legacy`/`absent`. */
  evidence: string;
}

/**
 * Evidence tokens name Managed code; each kind is checked against the source
 * it points at:
 *
 * - `tool:<name>`: a Hosted Workspace profile declares the tool.
 * - `surface:<capability>`: a `SurfaceRegistry.Capability` has a mounted
 *   route in the committed twin.
 * - `docs:<path>`: the file exists (documented behavior with no route or
 *   tool to point at).
 */
const LEGACY_ONLY = (reason: string): ParityRow => ({
  standing: 'legacy',
  evidence: reason,
});
const NO_MANAGED_EQUIVALENT = (reason: string): ParityRow => ({
  standing: 'absent',
  evidence: reason,
});

/** The Managed standing of each legacy tag, keyed by the registry. */
export const CAPABILITY_PARITY: Record<ServeFeature, ParityRow> = {
  // --- transport and daemon discovery: only the Control plane serves these ---
  health: LEGACY_ONLY('managed deploys behind its own probes, not /health'),
  daemon_status: LEGACY_ONLY('no daemon status document in Managed'),
  daemon_status_lightweight: LEGACY_ONLY(
    'no daemon status document in Managed',
  ),
  daemon_update: LEGACY_ONLY('Managed upgrades are deployments'),
  capabilities: NO_MANAGED_EQUIVALENT(
    'no Managed capability document; this matrix is the closest surface',
  ),
  session_create: { standing: 'managed', evidence: 'surface:SESSION_CREATE' },
  hosted_harness_private_v1: {
    standing: 'managed',
    evidence: 'docs:packages/serve/src/hosted-harness-contract.ts',
  },
  managed_session_journal_delta_v1: {
    standing: 'managed',
    evidence:
      'docs:packages/serve/src/hosted-harness-session/observation-routes.ts',
  },
  session_startup_config: LEGACY_ONLY(
    'a client startup config, not a Managed input',
  ),
  session_id_override: LEGACY_ONLY('clients do not choose Managed Session ids'),
  session_scope_override: LEGACY_ONLY(
    'Managed Session scope is workspace-bound',
  ),
  session_load: LEGACY_ONLY(
    'Managed loads a Session through its own harness load, not a tag',
  ),
  session_resume: LEGACY_ONLY(
    'Managed resume is host-owned, not legacy-shaped',
  ),
  unstable_session_resume: LEGACY_ONLY('deprecated alias of the legacy resume'),
  session_list: { standing: 'managed', evidence: 'surface:SESSION_LIST' },
  session_last_user_prompt_sort: LEGACY_ONLY(
    'no question-time sorting in Managed',
  ),
  session_recency_sort: LEGACY_ONLY('no turn-recency sorting in Managed'),
  session_parent_activity_sort: LEGACY_ONLY(
    'no parent activity sort in Managed',
  ),
  session_created_at_sort: LEGACY_ONLY('no creation-time sorting in Managed'),
  session_archived_at_sort: LEGACY_ONLY(
    'no archived-time or alphabetical sorting in Managed',
  ),
  session_catalog_batch: LEGACY_ONLY('no batched catalog route in Managed'),
  session_info: LEGACY_ONLY('aggregate counts are a legacy disk scan'),
  session_source_metadata: NO_MANAGED_EQUIVALENT(
    'no Managed session source metadata field',
  ),
  session_side_task: NO_MANAGED_EQUIVALENT('no Managed side-task surface'),
  session_sub_session_send: NO_MANAGED_EQUIVALENT(
    'no Managed sub-session send surface',
  ),
  session_sub_session_send_daemon: NO_MANAGED_EQUIVALENT(
    'no Managed sends to linked daemons',
  ),
  session_sub_session_send_managed: NO_MANAGED_EQUIVALENT(
    'only a daemon parent delegates through its same-instance bridge',
  ),
  session_prompt: { standing: 'managed', evidence: 'surface:TURN_SUBMIT' },
  session_references: LEGACY_ONLY('references local persisted sessions'),
  session_retire_if_idle: NO_MANAGED_EQUIVALENT(
    'source-native retirement is available only on trusted local daemon sessions',
  ),
  session_transcript_compact: LEGACY_ONLY(
    'Managed journals are authority-owned; only legacy transcripts are compacted',
  ),
  turn_extension_lease_only: NO_MANAGED_EQUIVALENT(
    'Reserves a local extension generation with live Skill discovery.',
  ),
  turn_extension_store_lease: NO_MANAGED_EQUIVALENT(
    'A local Serve child holds an installed extension generation through its turn.',
  ),
  session_turn_status: NO_MANAGED_EQUIVALENT(
    'Managed reads Turns by list and get, not a status route',
  ),
  session_turn_feedback: NO_MANAGED_EQUIVALENT(
    'no Managed per-turn feedback telemetry surface',
  ),
  session_attachments: NO_MANAGED_EQUIVALENT(
    'Managed prompts carry no legacy attachment references',
  ),
  session_attachment_chunk_upload: NO_MANAGED_EQUIVALENT(
    'no Managed chunked attachment upload',
  ),
  session_attachment_list: NO_MANAGED_EQUIVALENT(
    'no Managed attachment listing',
  ),
  session_mid_turn_message_mutation: {
    standing: 'managed',
    evidence: 'surface:USER_MESSAGE_COMMAND',
  },
  session_mid_turn_message_query: {
    standing: 'managed',
    evidence: 'surface:USER_MESSAGE_QUERY',
  },
  session_mid_turn_send_now: {
    standing: 'managed',
    evidence: 'surface:USER_MESSAGE_COMMAND',
  },
  session_mid_turn_reorder: NO_MANAGED_EQUIVALENT(
    'Managed does not support reordering queued guidance',
  ),
  session_async_user_questions: NO_MANAGED_EQUIVALENT(
    'The interactive daemon supports question cards with mid-turn replies',
  ),
  session_cancel: { standing: 'managed', evidence: 'surface:TURN_CANCEL' },
  session_events: { standing: 'managed', evidence: 'surface:TAIL_EVENTS' },
  session_events_multiplex: LEGACY_ONLY(
    'multiplexed REST SSE stream for local daemon HTTP/1.1 clients',
  ),
  session_artifacts: { standing: 'managed', evidence: 'surface:ARTIFACT_LIST' },
  session_artifacts_persistence: {
    standing: 'managed',
    evidence: 'surface:ARTIFACT_CONTENT',
  },
  session_artifact_library: {
    standing: 'managed',
    evidence: 'surface:ARTIFACT_GET',
  },
  workspace_artifact_library: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_ARTIFACT_LIST',
  },
  workspace_artifact_library_stream: NO_MANAGED_EQUIVALENT(
    'Managed workspace artifact reads are JSON cursor pages without progressive streaming or session-summary updates',
  ),
  session_sources: NO_MANAGED_EQUIVALENT('no Managed session source list'),
  session_source_sessions: NO_MANAGED_EQUIVALENT(
    'no Managed session source list',
  ),
  generated_ui_state: NO_MANAGED_EQUIVALENT(
    'no Managed Generated UI view state store',
  ),
  slow_client_warning: LEGACY_ONLY(
    'SSE backpressure is a legacy transport knob',
  ),
  typed_event_schema: {
    standing: 'managed',
    evidence:
      'docs:packages/serve/src/hosted-harness-session/observation-routes.ts',
  },
  session_set_model: {
    standing: 'managed',
    evidence: 'surface:SESSION_MODEL_CHANGE',
  },
  client_identity: LEGACY_ONLY(
    'Managed admission is actor- and workspace-scoped',
  ),
  client_heartbeat: LEGACY_ONLY('no Managed client heartbeat'),
  session_permission_vote: {
    standing: 'managed',
    evidence: 'surface:ACTION_RESPOND',
  },
  permission_vote: { standing: 'managed', evidence: 'surface:ACTION_RESPOND' },
  workspace_mcp: { standing: 'managed', evidence: 'surface:MCP_CATALOG' },
  workspace_skills: { standing: 'managed', evidence: 'surface:SESSION_SKILLS' },
  workspace_skills_config_runtime: NO_MANAGED_EQUIVALENT(
    'no Managed skill settings mutation',
  ),
  workspace_providers: NO_MANAGED_EQUIVALENT('no Managed provider listing'),
  workspace_acp_preheat: LEGACY_ONLY('no ACP child to preheat in Managed'),
  workspace_acp_status: LEGACY_ONLY('no ACP child status in Managed'),
  auth_provider_install: NO_MANAGED_EQUIVALENT(
    'Managed auth is the Control plane bearer and signature scheme',
  ),
  workspace_memory: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_remember: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_remember_project_scope: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_remember_user_scope: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_forget: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_forget_scope: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_dream: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  memory_import_v1: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_agents: NO_MANAGED_EQUIVALENT(
    'Managed agent definitions are tenant resources, not workspace files',
  ),
  workspace_agent_generate: NO_MANAGED_EQUIVALENT(
    'no Managed agent-definition generation',
  ),
  agent_collaboration_v1: {
    standing: 'managed',
    evidence: 'surface:AGENT_DEFINITION_CREATE',
  },
  workspace_env: NO_MANAGED_EQUIVALENT('no Managed workspace env route'),
  workspace_preflight: NO_MANAGED_EQUIVALENT('no Managed preflight route'),
  session_context: NO_MANAGED_EQUIVALENT('no Managed session context route'),
  session_context_usage: {
    standing: 'managed',
    evidence: 'surface:SESSION_CONTEXT_USAGE',
  },
  session_context_usage_content: NO_MANAGED_EQUIVALENT(
    'Managed diagnostics snapshots carry bounded token aggregates only and do not expose raw session prompt or history payloads',
  ),
  session_context_usage_messages: NO_MANAGED_EQUIVALENT(
    'Managed diagnostics snapshots carry bounded token aggregates only and do not expose raw session prompt or history payloads',
  ),
  session_supported_commands: NO_MANAGED_EQUIVALENT(
    'no Managed supported-commands route',
  ),
  session_tasks: { standing: 'managed', evidence: 'surface:TASK_LIST' },
  session_agents: NO_MANAGED_EQUIVALENT('no Managed session agent listing'),
  session_agent_trace: {
    standing: 'managed',
    evidence: 'surface:SESSION_AGENT_TRACE',
  },
  scheduled_task_session_reuse: {
    standing: 'managed',
    evidence:
      'surface:AUTOMATION_RUN,surface:STORE_AUTOMATION_CREATE,surface:STORE_AUTOMATION_LIST,surface:STORE_AUTOMATION_RETIRE',
  },
  scheduled_task_owner_selection: NO_MANAGED_EQUIVALENT(
    'Managed automations do not accept daemon session-owner selectors',
  ),
  // Fixed-interval /loop: cron_create passes a gate through to the
  // definition, probed before each firing by the same gateCommandError the
  // daemon's scheduled-task gate uses, so a quiet watch spends no turn.
  scheduled_task_gate: {
    standing: 'managed',
    evidence: 'tool:cron_create',
  },
  autofix_pr_watches: NO_MANAGED_EQUIVALENT(
    'no /autofix-pr watch in a Managed workspace',
  ),
  autofix_pr_watches_batch: NO_MANAGED_EQUIVALENT(
    'no /autofix-pr watch in a Managed workspace',
  ),
  session_monitor_tool_correlation: {
    standing: 'managed',
    evidence: 'tool:monitor',
  },
  session_stats: {
    standing: 'managed',
    evidence: 'surface:SESSION_MODEL_STATISTICS',
  },
  session_lsp: NO_MANAGED_EQUIVALENT('no LSP in the Managed execution profile'),
  session_resources: {
    standing: 'managed',
    evidence: 'surface:SESSION_RESOURCES',
  },
  session_status: NO_MANAGED_EQUIVALENT(
    'Managed Sessions are read, not status-probed',
  ),
  session_close: { standing: 'managed', evidence: 'surface:SESSION_CLOSE' },
  session_archive: { standing: 'managed', evidence: 'surface:SESSION_ARCHIVE' },
  session_archive_idle_guard: {
    standing: 'managed',
    evidence: 'surface:SESSION_UNARCHIVE',
  },
  session_delete_idle_guard: {
    standing: 'managed',
    evidence: 'surface:SESSION_DELETE',
  },
  session_delete_include_children: NO_MANAGED_EQUIVALENT(
    'Managed lifecycle deletion coordinates hosted child runs automatically rather than via a client includeChildren switch',
  ),
  session_storage_conflict_repair: NO_MANAGED_EQUIVALENT(
    'durable store owns storage conflicts',
  ),
  session_metadata: NO_MANAGED_EQUIVALENT(
    'Managed renames a Session and has no metadata bag',
  ),
  session_organization: NO_MANAGED_EQUIVALENT(
    'no Managed session organization route',
  ),
  session_export: { standing: 'managed', evidence: 'surface:TRANSCRIPT_QUERY' },
  standalone_sessions_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no standalone lane',
  ),
  standalone_session_options_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no standalone lane',
  ),
  session_transcript: {
    standing: 'managed',
    evidence: 'surface:TRANSCRIPT_QUERY',
  },
  session_transcript_pagination: {
    standing: 'managed',
    evidence: 'surface:TRANSCRIPT_QUERY',
  },
  session_turn_navigation: {
    standing: 'managed',
    evidence: 'surface:TURN_GET',
  },
  mcp_guardrails: NO_MANAGED_EQUIVALENT('no Managed MCP client budget'),
  // Managed manages a Session's MCP servers through the Harness, revision
  // checked and idempotent (add, edit, remove, enable, disable, reload,
  // restart). Two differences: the daemon's routes mutate workspace-level
  // configuration, and Managed answers `supported: false` unless the Harness
  // advertises `session-mcp-management/1`. The routes are mounted either way,
  // so the row claims the surface and records both limits here.
  workspace_mcp_manage: {
    standing: 'managed',
    evidence: 'surface:MCP_MANAGEMENT',
  },
  mcp_guardrail_events: NO_MANAGED_EQUIVALENT('no Managed MCP client budget'),
  external_tool_guard: NO_MANAGED_EQUIVALENT(
    'no external per-tool policy provider on the Managed execution boundary',
  ),
  mcp_server_runtime_mutation: {
    standing: 'managed',
    evidence: 'surface:MCP_MANAGEMENT',
  },
  workspace_file_read: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_FILES_READ',
  },
  workspace_file_bytes: NO_MANAGED_EQUIVALENT('no Managed raw byte read route'),
  workspace_file_read_cursor: NO_MANAGED_EQUIVALENT(
    'no Managed byte-cursor paging',
  ),
  workspace_file_write: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_FILES_SAVE,tool:write_file,tool:edit',
  },
  workspace_file_upload: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_FILES_UPLOAD',
  },
  workspace_file_delete: NO_MANAGED_EQUIVALENT('no Managed file delete route'),
  workspace_directory_create: NO_MANAGED_EQUIVALENT(
    'no Managed directory create route',
  ),
  workspace_directory_delete: NO_MANAGED_EQUIVALENT(
    'no Managed directory delete route',
  ),
  session_approval_mode_control: {
    standing: 'managed',
    evidence: 'surface:SESSION_APPROVAL_CHANGE',
  },
  workspace_tool_toggle: NO_MANAGED_EQUIVALENT('no Managed tool toggle route'),
  workspace_skill_settings_toggle: NO_MANAGED_EQUIVALENT(
    'no Managed skill settings mutation',
  ),
  workspace_skill_settings_batch_toggle: NO_MANAGED_EQUIVALENT(
    'no Managed skill settings mutation',
  ),
  user_skill_activation: NO_MANAGED_EQUIVALENT(
    'no Managed user skill settings mutation',
  ),
  workspace_session_refresh: NO_MANAGED_EQUIVALENT(
    'no Managed session refresh route',
  ),
  extension_batch_activation_v2: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_activation_explicit_refresh: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  workspace_skill_manage: NO_MANAGED_EQUIVALENT(
    'no Managed skill management route',
  ),
  skill_archive_install: NO_MANAGED_EQUIVALENT(
    'no Managed native Skill archive installation or receipt route',
  ),
  skill_zip_file_source: NO_MANAGED_EQUIVALENT(
    'no Managed daemon-local Skill ZIP source or receipt route',
  ),
  workspace_skill_files: NO_MANAGED_EQUIVALENT(
    'no Managed inline Skill file editor, creation, or source refresh route',
  ),
  web_shell_brand: {
    standing: 'managed',
    evidence: 'docs:packages/web-shell/README.md',
  },
  workspace_settings: NO_MANAGED_EQUIVALENT('no Managed settings route'),
  workspace_model_preferences: NO_MANAGED_EQUIVALENT(
    'no Managed model preferences route',
  ),
  workspace_permissions: NO_MANAGED_EQUIVALENT('no Managed permissions route'),
  workspace_voice: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  workspace_voice_transcription: NO_MANAGED_EQUIVALENT(
    'no Managed voice route',
  ),
  workspace_trust: NO_MANAGED_EQUIVALENT(
    'Managed Workspace admission is grants and actors, not folder trust',
  ),
  workspace_trust_grant: NO_MANAGED_EQUIVALENT(
    'Managed Workspace admission is grants and actors, not folder trust',
  ),
  workspace_trust_hot_reload: NO_MANAGED_EQUIVALENT(
    'Managed Workspace admission is grants and actors, not folder trust',
  ),
  workspace_init: NO_MANAGED_EQUIVALENT('no Managed workspace init route'),
  workspace_github_setup: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub setup route',
  ),
  workspace_github_prs: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_GITHUB_PRS',
  },
  workspace_github_prs_refresh: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_GITHUB_PRS',
  },
  workspace_github_pr_files: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_GITHUB_PR_FILES',
  },
  workspace_github_pr_discussion_summary: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR discussion summary route',
  ),
  workspace_github_pr_resolve: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_GITHUB_PR_RESOLVE',
  },
  workspace_github_pr_decision: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR decision route',
  ),
  workspace_github_pr_actions: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR maintainer actions route',
  ),
  workspace_github_pr_retarget: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR retarget route',
  ),
  workspace_github_pr_discussion: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR discussion route',
  ),
  workspace_github_pr_discussion_actions: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR discussion actions route',
  ),
  workspace_github_pr_file_diff: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR file diff route',
  ),
  workspace_github_pr_viewed_files: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR viewed-files sync route',
  ),
  workspace_github_pr_review_guide: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR review guide route',
  ),
  workspace_git_log_exclude_refs: NO_MANAGED_EQUIVALENT(
    'no Managed git log exclude-refs route',
  ),
  workspace_git_worktrees: NO_MANAGED_EQUIVALENT(
    'Managed lists, inspects and cleans up its own Session worktrees, not the repository-wide Git worktree set',
  ),
  workspace_git_worktree_artifact_release: NO_MANAGED_EQUIVALENT(
    'Managed manages its own Session worktrees and does not expose host Linux /proc-guarded repository build-output release',
  ),
  workspace_git_check_ignore: NO_MANAGED_EQUIVALENT(
    'no Managed Git ignore query route',
  ),
  workspace_input_history: NO_MANAGED_EQUIVALENT(
    'no Managed input history route',
  ),
  workspace_input_history_metadata: NO_MANAGED_EQUIVALENT(
    'no Managed input history route',
  ),
  workspace_mcp_restart: {
    standing: 'managed',
    evidence: 'surface:MCP_MANAGEMENT',
  },
  session_recap: {
    standing: 'managed',
    evidence: 'surface:SIDE_QUERY_CREATE',
  },
  session_recap_cached: NO_MANAGED_EQUIVALENT(
    'Managed does not advertise content-versioned automatic recap reuse',
  ),
  session_title_suggestion: NO_MANAGED_EQUIVALENT(
    'no Managed session title suggestion route',
  ),
  session_mod_rows: NO_MANAGED_EQUIVALENT('no Managed Mod row route'),
  session_generation: NO_MANAGED_EQUIVALENT(
    'no Managed stateless generation route',
  ),
  workspace_generation: NO_MANAGED_EQUIVALENT(
    'no Managed stateless generation route',
  ),
  workspace_generation_options: NO_MANAGED_EQUIVALENT(
    'no Managed stateless generation route',
  ),
  session_btw: {
    standing: 'managed',
    evidence: 'surface:SIDE_QUERY_CREATE',
  },
  session_btw_stream: {
    standing: 'managed',
    evidence: 'surface:SIDE_QUERY_STREAM',
  },
  session_shell_command: {
    standing: 'managed',
    evidence: 'surface:SESSION_USER_SHELL',
  },
  mcp_workspace_pool: NO_MANAGED_EQUIVALENT('no Managed MCP pool'),
  mcp_pool_restart: NO_MANAGED_EQUIVALENT('no Managed MCP pool'),
  require_auth: NO_MANAGED_EQUIVALENT(
    'every Managed route is authenticated; there is no loopback opt-out',
  ),
  allow_origin: LEGACY_ONLY('browser CORS opt-in belongs to the local daemon'),
  auth_device_flow: NO_MANAGED_EQUIVALENT(
    'Managed auth is the Control plane bearer and signature scheme',
  ),
  permission_mediation: {
    standing: 'managed',
    evidence: 'surface:ACTION_RESPOND,surface:SESSION_APPROVAL',
  },
  prompt_absolute_deadline: NO_MANAGED_EQUIVALENT(
    'no Managed prompt deadline knob',
  ),
  writer_idle_timeout: NO_MANAGED_EQUIVALENT(
    'a TUI writer timeout; Managed has no TUI writer',
  ),
  non_blocking_prompt: { standing: 'managed', evidence: 'surface:TURN_SUBMIT' },
  caller_prompt_id: NO_MANAGED_EQUIVALENT(
    'Managed turn IDs are assigned by the service',
  ),
  session_language: NO_MANAGED_EQUIVALENT('no Managed language route'),
  user_language_sync: NO_MANAGED_EQUIVALENT('no Managed language route'),
  session_message_deletion: NO_MANAGED_EQUIVALENT(
    'no Managed message deletion route',
  ),
  session_rewind: NO_MANAGED_EQUIVALENT('no Managed rewind route'),
  workspace_hooks: { standing: 'managed', evidence: 'surface:HOOK_CATALOG' },
  session_hooks: { standing: 'managed', evidence: 'surface:HOOK_CATALOG' },
  workspace_extensions: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  session_branch: NO_MANAGED_EQUIVALENT('no Managed branch route'),
  session_branch_worktree: NO_MANAGED_EQUIVALENT('no Managed branch route'),
  rate_limit: NO_MANAGED_EQUIVALENT('no Managed rate-limit knob'),
  workspace_reload: NO_MANAGED_EQUIVALENT('no Managed reload route'),
  workspace_model_reload: NO_MANAGED_EQUIVALENT(
    'the model is chosen per Session, not reloaded per workspace',
  ),
  channel_delivery: {
    standing: 'managed',
    evidence: 'surface:CHANNEL_DELIVERY_GET',
  },
  scheduled_task_multi_delivery: NO_MANAGED_EQUIVALENT(
    'no Managed multi-destination scheduled-task delivery contract',
  ),
  channel_reload: NO_MANAGED_EQUIVALENT('no Managed channel reload route'),
  channel_control: NO_MANAGED_EQUIVALENT('no Managed channel control route'),
  channel_management: { standing: 'managed', evidence: 'surface:CHANNEL_LIST' },
  channel_delete_config_loss_convergence: NO_MANAGED_EQUIVALENT(
    'no Managed channel delete route',
  ),
  workspace_channel_observed_contacts: NO_MANAGED_EQUIVALENT(
    'no Managed observed-contact route',
  ),
  multi_workspace_sessions: LEGACY_ONLY(
    'a daemon hosting several runtimes; Managed scopes by Workspace',
  ),
  multi_workspace_session_rewind: LEGACY_ONLY(
    'a daemon hosting several runtimes; Managed scopes by Workspace',
  ),
  multi_workspace_session_shell: LEGACY_ONLY(
    'a daemon hosting several runtimes; Managed scopes by Workspace',
  ),
  dynamic_workspace_registration: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_REGISTER',
  },
  persistent_workspace_registration: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_REGISTRATION_GET',
  },
  workspace_display_name: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_RENAME',
  },
  workspace_order: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_ORDER_SET',
  },
  scratch_workspace_registration: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_CREATE',
  },
  git_workspace_clone: NO_MANAGED_EQUIVALENT(
    'the Managed workspace creation surface only creates empty directories',
  ),
  workspace_runtime_removal: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_REMOVE',
  },
  workspace_directories: NO_MANAGED_EQUIVALENT(
    'a Managed Workspace exposes one root; there is no extra-directory list',
  ),
  native_directory_picker: LEGACY_ONLY(
    'a daemon-host dialog; Managed has none',
  ),
  workspace_runtime: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_DIRECTORIES',
  },
  workspace_runtime_stop: NO_MANAGED_EQUIVALENT(
    'no Managed Workspace stop route',
  ),
  workspace_local_open: LEGACY_ONLY('a daemon-host open; Managed has none'),
  workspace_local_file_open: LEGACY_ONLY(
    'a daemon-host open; Managed has none',
  ),
  workspace_local_terminal: LEGACY_ONLY(
    'a daemon-host terminal; Managed has none',
  ),
  workspace_qualified_rest_core: NO_MANAGED_EQUIVALENT(
    'Managed routes already name their Workspace in the path',
  ),
  workspace_qualified_voice: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  workspace_qualified_memory: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  extension_management_v2: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_list_details: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_state: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_git_credentials: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  local_extension_atomic_update_v1: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_local_path_install: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  versioned_workspace_extensions: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  workspace_persisted_transcript: {
    standing: 'managed',
    evidence: 'surface:TRANSCRIPT_QUERY',
  },
  workspace_session_export: {
    standing: 'managed',
    evidence: 'surface:TRANSCRIPT_QUERY',
  },
  workspace_session_bundle_export_v1: NO_MANAGED_EQUIVALENT(
    'Managed sessions have no local transcript bundle transport',
  ),
  workspace_session_bundle_export_files_v1: NO_MANAGED_EQUIVALENT(
    'Managed sessions have no local transcript bundle transport',
  ),
  workspace_session_import_v1: NO_MANAGED_EQUIVALENT(
    'Managed sessions have no local transcript bundle transport',
  ),
  workspace_session_import_files_v1: NO_MANAGED_EQUIVALENT(
    'Managed sessions have no local transcript bundle transport',
  ),
  workspace_session_transfer_v1: NO_MANAGED_EQUIVALENT(
    'Moves require two linked local daemons',
  ),
  workspace_archived_session_export: {
    standing: 'managed',
    evidence: 'surface:ITEM_LIST',
  },
  workspace_session_live_state: NO_MANAGED_EQUIVALENT(
    'no Managed live-state snapshot',
  ),
  workspace_session_live_state_batch: NO_MANAGED_EQUIVALENT(
    'no Managed live-state snapshot',
  ),
  restart_recovery: NO_MANAGED_EQUIVALENT(
    'no Managed restart recovery surface',
  ),
  restart_recovery_dismiss: NO_MANAGED_EQUIVALENT(
    'no Managed restart recovery surface',
  ),
  workspace_session_metadata: NO_MANAGED_EQUIVALENT(
    'Managed renames a Session and has no metadata bag',
  ),
  session_pr_refresh: {
    standing: 'managed',
    evidence: 'surface:SESSION_PR_REFRESH',
  },
  session_pr_actions: NO_MANAGED_EQUIVALENT(
    'Managed sessions do not expose daemon-local pull request write actions',
  ),
  session_pr_merge: NO_MANAGED_EQUIVALENT(
    'Managed sessions do not expose daemon-local pull request merge or auto-merge actions',
  ),
  session_pr_retarget: NO_MANAGED_EQUIVALENT(
    'Managed sessions do not expose daemon-local pull request base-branch retarget actions',
  ),
  session_pr_unbind: {
    standing: 'managed',
    evidence: 'surface:SESSION_PR_UNBIND',
  },
  session_worktree_persistence_v1: NO_MANAGED_EQUIVALENT(
    'Managed persists Session-owned worktrees, but its descriptor has no per-response persisted-v1 attestation',
  ),
  session_worktree_reset_v1: NO_MANAGED_EQUIVALENT(
    'Managed worktree inspect and cleanup do not transfer checkout ownership to a fresh replacement Session',
  ),
  session_worktree_restore_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no retained-chat snapshot selector, Git reconstruction, and owner-attested restore session flow',
  ),
  session_worktree_branch_v1: NO_MANAGED_EQUIVALENT(
    'Managed allocates an initial branch during worktree creation, but has no post-create create-branch-here operation',
  ),
  session_worktree_handoff_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no operation that moves a Session and its work between its worktree and the local checkout',
  ),
  session_move_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no operation that moves a Session into another Workspace',
  ),
  session_move_worktree_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no operation that moves a worktree-bound Session into another Workspace',
  ),
  workspace_qualified_acp: LEGACY_ONLY('Managed ACP uses a single /acp route'),
  client_mcp_over_ws: NO_MANAGED_EQUIVALENT(
    'no client-hosted MCP over the Managed transport',
  ),
  cdp_tunnel_over_ws: NO_MANAGED_EQUIVALENT('no Managed CDP tunnel'),
  browser_automation_mcp: NO_MANAGED_EQUIVALENT('no Managed CDP tunnel'),
  voice_transcribe: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  realtime_voice: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  realtime_voice_web: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  // The Managed terminal is a WebSocket upgrade; its admission ticket is
  // minted over the labelled terminal-ticket route, with the design as
  // secondary evidence.
  web_terminal: {
    standing: 'managed',
    evidence:
      'surface:SESSION_TERMINAL_TICKET,docs:docs/design/2026-11-10-managed-web-terminal.md',
  },
  session_search_stream: LEGACY_ONLY(
    'scans the legacy daemon local chats dir; Managed has no local transcript store to search',
  ),
  session_automatic_memory_opt_out: NO_MANAGED_EQUIVALENT(
    'no Managed per-session automatic memory opt-out policy',
  ),
  session_external_records: NO_MANAGED_EQUIVALENT(
    'Managed sessions currently refuse external agent records (managed_session_unsupported)',
  ),
  scheduled_task_webhooks: NO_MANAGED_EQUIVALENT(
    'no Managed scheduled-task webhook trigger contract',
  ),
};

export interface CapabilityParityMatrix {
  'legacy only': ServeFeature[];
  both: ServeFeature[];
  'managed only': string[];
}

/**
 * Managed route labels with no legacy tag behind them, and why each is not a
 * parity claim. These are Managed operations the daemon models differently
 * rather than capabilities the daemon lacks; the two-column reading above
 * already accounts for them, so listing them as "managed only" would only
 * restate that.
 */
export const MANAGED_ONLY_NOT_A_GAP = new Set([
  // Covered by a legacy tag the row maps at a different granularity.
  // Daemon exposes process-global GET/POST /daemon/model-health without a
  // separate SERVE_CAPABILITY_REGISTRY tag.
  'MODEL_HEALTH',
  'SESSION_GET',
  'SESSION_SEARCH',
  'SESSION_RENAME',
  'SESSION_DELETE',
  'SESSION_OPERATION_GET',
  'SESSION_MODELS',
  'SESSION_MCP',
  'SESSION_OPTIONS',
  'ITEM_LIST',
  'TOOL_RESULT_GET',
  'DELIVERABLE_LIST',
  'DELIVERABLE_GET',
  'DELIVERABLE_CREATE',
  'DELIVERABLE_DELETE',
  'DELIVERABLE_CONTENT',
  'TURN_LIST',
  'TASK_GET',
  'TASK_CANCEL',
  'TASK_EVENT_LIST',
  'ACTION_GET',
  'ACTION_LIST',
  'WORKSPACE_GET',
  'WORKSPACE_LIST',
  'WORKSPACE_ORDER_GET',
  'WORKSPACE_DIRECTORY_CHECK',
  'WORKSPACE_FILES_QUERY',
  'WORKSPACE_FILES_READ',
  'WORKSPACE_FILES_UPLOAD_QUERY',
  // Tenant resources and admission the daemon has no counterpart for.
  'AGENT_DEFINITION_GET',
  'AGENT_DEFINITION_UPDATE',
  'AUTOMATION_CREATE',
  'AUTOMATION_GET',
  'AUTOMATION_LIST',
  'AUTOMATION_RETIRE',
  'AUTOMATION_RUN_LIST',
  'AUTOMATION_UPDATE',
  'CHANNEL_DELIVERY_LIST',
  'RUNTIME_NODE_LIST',
  // Loopback operator registration and instruction maintenance have no client
  // capability.
  'EXTERNAL_STORAGE_REGISTER',
  'EXTERNAL_STORAGE_UPDATE_CAPABILITIES',
  'EXTERNAL_WORKSPACE_MANAGE',
  'EXTERNAL_WORKSPACE_MATERIALIZE',
  'DEFAULT_USER_INSTRUCTIONS_GET',
  'DEFAULT_USER_INSTRUCTIONS_SET',
  'OPERATOR_WORKSPACE_INSTRUCTIONS_GET',
  'WORKSPACE_INSTRUCTIONS_SYNC',
  'OPERATOR_WORKSPACE_RULES_GET',
  'WORKSPACE_RULES_SYNC',
  // Internal relay MCP leg the Hosted Harness connects back to, behind the
  // relay credential, never a client capability.
  'INTERNAL_CLIENT_FILES_MCP',
  // Internal work poll, request replies and claim refusals the Hosted Harness
  // calls with its bearer token to claim released Sessions, answer requests
  // for the ones it holds and give back a claim it refused, never a client
  // capability.
  'HARNESS_WORK_POLL',
  'HARNESS_WORK_REPLY',
  'HARNESS_WORK_ABANDON',
  // Internal control-plane status probe the local daemon diagnostics read with
  // the harness token, never a client capability.
  'MANAGED_OPS_STATUS',
  // Internal writer and publication routes: between the control plane and its
  // own stores, behind writer credentials, never a client capability.
  'PUB_ADMISSION_PREPARE',
  'PUB_FINISH',
  'PUB_FINISHED',
  'PUB_GRANT',
  'PUB_OPERATION_GET',
  'PUB_OPERATION_RECOVER',
  'PUB_RANGE',
  'PUB_RECEIPT_COMMIT',
  'PUB_RECEIPT_VERIFY',
  'PUB_RESOURCE',
  'PUB_SEGMENT',
  'PUB_STREAM_PREFIX',
  'PUB_STREAM_SEAL',
  'STORE_APPROVAL_QUERY',
  'STORE_MODEL_CONFIG_QUERY',
  'STORE_SHELL_ENVIRONMENT_QUERY',
  'STORE_TURN_SETTINGS_QUERY',
  'STORE_SKILL_GRANTS_QUERY',
  'STORE_MEMORY_QUERY',
  'STORE_USER_MESSAGE_CLAIM',
  'STORE_EVENT_INGEST',
  'STORE_EXECUTION_AUTHORIZE',
  'STORE_LIFECYCLE_AUTHORIZE',
  'STORE_RECOVERY_BLOCK',
  'STORE_RECOVERY_IMAGE_GET',
  'STORE_RECOVERY_IMAGE_PUBLISH',
  'STORE_RESOURCE_GET',
  'STORE_RESOURCE_ALLOCATE',
  'STORE_RESOURCE_UPLOAD',
  'STORE_RESOURCE_FINALIZE',
  'STORE_DELIVERABLE_RECORD',
  'STORE_DELIVERABLE_UPLOAD',
  'STORE_SESSION_PR_RECORD',
  'STORE_DELEGATION_DISPATCH',
  'STORE_RESTORE',
  'STORE_SESSION_IMPORT',
  'STORE_SIDE_QUERY',
  'STORE_SNAPSHOT_GET',
  'STORE_SNAPSHOT_PAGES',
  'STORE_SNAPSHOT_PUBLISH',
  'STORE_TOOL_RESULT_PUBLISH',
  'STORE_TRANSACTION_COMMIT',
  'STORE_TRANSACTION_LIST',
  'STORE_WRITER_ACQUIRE',
  'STORE_WRITER_RENEW',
  'STORE_WRITER_SEAL',
  // Internal channel-adapter surface: between the control plane and its trusted
  // adapter deployment (tenant header + isolated internal listener), never a
  // client capability. The PR-watch binding/injection routes are the same
  // trusted-adapter surface for bound-session proactive delivery.
  'CHANNEL_ADAPTER_REGISTER',
  'CHANNEL_ADAPTER_DISCONNECT',
  'CHANNEL_ADAPTER_INBOUND',
  'CHANNEL_ADAPTER_DELIVERY_CLAIM',
  'CHANNEL_ADAPTER_DELIVERY_RECEIPT',
  'CHANNEL_ADAPTER_DELIVERY_RESEND',
  'PR_WATCH_BINDING_CREATE',
  'PR_WATCH_BINDING_LIST',
  'PR_WATCH_BINDING_RETIRE',
  'PR_WATCH_INJECT',
  // Internal operator fleet-ops API and embedded console on the isolated
  // internal listener (operator credential required), never a client
  // capability.
  'OPS_CLUSTER_SUMMARY',
  'OPS_HARNESS_DRAIN',
  'OPS_HARNESS_FLEET',
  'OPS_QUEUES_SUMMARY',
  'OPS_RECOVERY_INBOX',
  'OPS_RUNTIME_WORK',
  'OPS_TENANTS_TOP',
  'OPS_TENANT_THROTTLE',
  'OPS_UI_INDEX',
  'OPS_UI_SCRIPT',
  'OPS_UI_STYLES',
  // Internal operator host model-catalog routes on the isolated internal
  // listener (operator credential required), never a client capability.
  'MODEL_CATALOG_GET',
  'MODEL_CATALOG_PUT',
  'MODEL_CATALOG_DELETE',
  // Admission-only partial clone route; the matrix's git_workspace_clone row
  // stays absent until a Managed executor serves real clone operations.
  'WORKSPACE_GIT_CLONE',
]);

/**
 * The Managed capabilities the matrix reports with no legacy counterpart.
 * Each entry is a real gap, not an exclusion: the Managed path serves it and
 * `SERVE_CAPABILITY_REGISTRY` has no tag for it. Pinning the list makes the
 * column checked — a route added or removed without a decision fails the
 * suite — while the signal stays visible to whoever reads the matrix.
 *
 * The extension labels describe the Managed package lifecycle, whose
 * Session-pinned contract differs from the daemon's extension APIs.
 * `SESSION_CONTEXT_COMPRESSION` compresses a Session's context,
 * `SESSION_RECOVERY_QUERY` reads a Session's recovery state and
 * `SESSION_RECOVERY_RECHECK` re-runs its recovery checks.
 * Personal MemoryStore create/list differs from Workspace memory-file CRUD.
 * Workspace and user instructions and Workspace rules are stored records pinned
 * per Session, not the daemon's QWEN.md and rule files.
 * The `STATUS_*` labels expose the tenant-scoped Managed Service Status
 * surface (summary, sessions, incidents, channel-delivery retry, usage, and
 * performance) rather than the single-host daemon status document.
 * `SESSION_IMPORT_*` covers cloud-native staged OSS JSONL Session import
 * (distinct from the local daemon's workspace `.tar.gz` bundle import routes).
 */
export const MANAGED_ONLY_REPORTED: readonly string[] = [
  'CLIENT_FILES_REGISTER',
  'CLIENT_FILES_RESPOND',
  'CLIENT_FILES_STATUS',
  'CLIENT_FILES_STREAM',
  'CLIENT_FILES_UNREGISTER',
  'EXTENSION_ARCHIVE',
  'EXTENSION_CONFIG_APPLY',
  'EXTENSION_CONFIG_GET',
  'EXTENSION_GET',
  'EXTENSION_INSPECTION',
  'EXTENSION_LIST',
  'EXTENSION_OPERATION',
  'EXTENSION_PUBLISH',
  'EXTENSION_SETTINGS_GET',
  'EXTENSION_SETTINGS_SET',
  'MANAGED_ACP',
  'MEMORY_STORE_CREATE',
  'MEMORY_STORE_LIST',
  'RUNTIME_SKILL_IMPORT',
  'SESSION_ACTIVITY',
  'SESSION_ACTIVITY_STATS',
  'SESSION_COMPONENT_TIMINGS',
  'SESSION_CONTEXT_COMPRESSION',
  'SESSION_DISABLED_SKILLS_GET',
  'SESSION_DISABLED_SKILLS_REPLACE',
  'SESSION_ENVIRONMENT_GET',
  'SESSION_ENVIRONMENT_REPLACE',
  'SESSION_IMPORT_CANCEL',
  'SESSION_IMPORT_CREATE',
  'SESSION_IMPORT_GET',
  'SESSION_INSTRUCTIONS_GET',
  'SESSION_INSTRUCTIONS_REPLACE',
  'SESSION_PR_BIND',
  'SESSION_RECOVERY_CONFIRM_REATTACH',
  'SESSION_RECOVERY_QUERY',
  'SESSION_RECOVERY_RECHECK',
  'SESSION_RUNTIME_RETRY',
  'SESSION_TURN_TIMELINE',
  'SESSION_TURN_TIMINGS',
  'SESSION_WORKTREE',
  'SIDE_QUERY_CANCEL',
  'SIDE_QUERY_CONTEXT',
  'SIDE_QUERY_GET',
  'SIDE_QUERY_LIST',
  'STATUS_CHANNEL_DELIVERIES_RETRY',
  'STATUS_INCIDENTS_QUERY',
  'STATUS_PERFORMANCE_QUERY',
  'STATUS_SESSIONS_QUERY',
  'STATUS_SUMMARY',
  'STATUS_USAGE_QUERY',
  'USER_INSTRUCTIONS_GET',
  'USER_INSTRUCTIONS_SET',
  'USER_MESSAGE_GET',
  'WORKSPACE_GITHUB_CREDENTIALS_SET',
  'WORKSPACE_GITHUB_CREDENTIALS_STATUS',
  'WORKSPACE_GITHUB_PRS_PREVIEW',
  'WORKSPACE_GITHUB_PRS_PREVIEW_CHECKS',
  'WORKSPACE_GIT_INSPECT',
  'WORKSPACE_GIT_MUTATE',
  'WORKSPACE_GIT_READ',
  'WORKSPACE_INSTRUCTIONS_GET',
  'WORKSPACE_INSTRUCTIONS_SET',
  'WORKSPACE_REMOVED_QUERY',
  'WORKSPACE_RESTORE',
  'WORKSPACE_RULES_GET',
  'WORKSPACE_RULES_IMPORT',
];

/**
 * Every `surface:` target a row cites, so a claim is one place only. */
function citedLabels(): Set<string> {
  const cited = new Set<string>();
  for (const row of Object.values(CAPABILITY_PARITY)) {
    if (row.standing !== 'managed') continue;
    for (const token of row.evidence.split(',')) {
      const match = /^surface:(.+)$/.exec(token.trim());
      if (match) cited.add(match[1]!);
    }
  }
  return cited;
}

/**
 * The Managed route labels no row cites: a route the Managed control plane
 * serves with no legacy tag behind it. Derived from the twin, so a newly
 * mounted route shows up here instead of needing a hand edit.
 */
export function managedOnlyLabels(surface: ManagedSurfaceSet): string[] {
  const cited = citedLabels();
  return [...surface.labels]
    .filter((label) => !cited.has(label))
    .filter((label) => !MANAGED_ONLY_NOT_A_GAP.has(label))
    .sort();
}

export function capabilityParityMatrix(
  surface: ManagedSurfaceSet,
): CapabilityParityMatrix {
  const legacyOnly: ServeFeature[] = [];
  const both: ServeFeature[] = [];
  for (const tag of Object.keys(SERVE_CAPABILITY_REGISTRY) as ServeFeature[]) {
    const row = CAPABILITY_PARITY[tag];
    (row.standing === 'managed' ? both : legacyOnly).push(tag);
  }
  return {
    'legacy only': legacyOnly,
    both,
    'managed only': managedOnlyLabels(surface),
  };
}
