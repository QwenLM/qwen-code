/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SERVE_STATUS_EXT_METHODS = {
  channelPing: 'qwen/status/channel/ping',
  workspaceMcp: 'qwen/status/workspace/mcp',
  workspaceMcpTools: 'qwen/status/workspace/mcp/tools',
  workspaceMcpResources: 'qwen/status/workspace/mcp/resources',
  workspaceSkills: 'qwen/status/workspace/skills',
  workspaceTools: 'qwen/status/workspace/tools',
  workspaceProviders: 'qwen/status/workspace/providers',
  workspacePreflight: 'qwen/status/workspace/preflight',
  sessionContext: 'qwen/status/session/context',
  sessionContextUsage: 'qwen/status/session/context_usage',
  sessionSupportedCommands: 'qwen/status/session/supported_commands',
  sessionTasks: 'qwen/status/session/tasks',
  sessionTaskRuntime: 'qwen/status/session/task_runtime',
  sessionAgents: 'qwen/status/session/agents',
  sessionTeam: 'qwen/status/session/team',
  sessionAgentTrace: 'qwen/status/session/agent_trace',
  sessionStats: 'qwen/status/session/stats',
  sessionLspStatus: 'qwen/status/session/lsp',
  sessionResources: 'qwen/status/session/resources',
  /**
   * Read one saved workflow definition (script + parsed `meta`). Params:
   * `{ sessionId, name }`; result: `ServeSessionSavedWorkflowStatus`, whose
   * `workflow` is null when the name is unknown or Workflow controls are
   * unavailable.
   */
  sessionSavedWorkflow: 'qwen/status/session/saved_workflow',
  sessionTranscript: 'qwen/status/session/transcript',
  sessionTurnIndex: 'qwen/status/session/turn_index',
  sessionMessageGroups: 'qwen/status/session/message_groups',
  sessionRewindSnapshots: 'qwen/status/session/rewind_snapshots',
  workspaceHooks: 'qwen/status/workspace/hooks',
  sessionHooks: 'qwen/status/session/hooks',
  workspaceExtensions: 'qwen/status/workspace/extensions',
  // Process-wide rss/cpu of this ACP child, self-reported to the daemon for
  // the Daemon Status resource charts (workspace-scoped; no sessionId).
  workspaceResource: 'qwen/status/workspace/resource',
} as const;

/**
 * Control-plane (mutation) ACP extMethods introduced in Mutation control.
 * Distinct from `SERVE_STATUS_EXT_METHODS` so reviewers can grep mutation
 * surface independently from read-only diagnostics. Each route in
 * `server.ts` forwards through the matching extMethod into `acpAgent.ts`
 * which then mutates Config / ToolRegistry / McpClientManager state.
 */
export const SERVE_CONTROL_EXT_METHODS = {
  sessionClose: 'qwen/control/session/close',
  sessionApprovalMode: 'qwen/control/session/approval_mode',
  sessionBranch: 'qwen/control/session/branch',
  sessionSideTask: 'qwen/control/session/side_task',
  sessionForkAgent: 'qwen/control/session/fork_agent',
  sessionRecap: 'qwen/control/session/recap',
  sessionChapterTitle: 'qwen/control/session/chapter_title',
  /**
   * Ask a session's Mods for a transcript row the client draws. Params:
   * `{ sessionId, component, props }`; result: `BridgeModRowAnswer`.
   */
  sessionModRow: 'qwen/control/session/mod_row',
  sessionGenerationStart: 'qwen/control/session/generation/start',
  sessionGenerationCancel: 'qwen/control/session/generation/cancel',
  sessionBtw: 'qwen/control/session/btw',
  sessionShellHistory: 'qwen/control/session/shell_history',
  sessionLanguage: 'qwen/control/session/language',
  sessionMessagesDelete: 'qwen/control/session/messages_delete',
  sessionRewind: 'qwen/control/session/rewind',
  sessionContinue: 'qwen/control/session/continue',
  sessionTitle: 'qwen/control/session/title',
  sessionTitleSuggest: 'qwen/control/session/title/suggest',
  sessionTitleSuggestCancel: 'qwen/control/session/title/suggest/cancel',
  sessionParent: 'qwen/control/session/parent',
  sessionSource: 'qwen/control/session/source',
  sessionLiveConversation: 'qwen/control/session/live-conversation',
  sessionLiveTranscript: 'qwen/control/session/live-transcript',
  /** Record a daemon-side model call (Live, voice) as session API usage. */
  sessionModelUsage: 'qwen/control/session/model-usage',
  sessionBackgroundNotification: 'qwen/control/session/background_notification',
  /**
   * Session multi-agent: write an `agent_mention` / `agent_message` record
   * into the chat session (durable record + main-model history, no turn).
   * Params/result: `SessionExternalRecordRequest` / `SessionExternalRecordResponse`
   * (core `agents/session-agents/contract.ts`).
   */
  sessionExternalRecord: 'qwen/control/session/external_record',
  sessionArtifactsPersist: 'qwen/control/session/artifacts/persist',
  workspaceMcpRestart: 'qwen/control/workspace/mcp/restart',
  workspaceMcpManage: 'qwen/control/workspace/mcp/manage',
  workspaceMcpInitialize: 'qwen/control/workspace/mcp/initialize',
  workspaceMcpReload: 'qwen/control/workspace/mcp/reload',
  /**
   * Record the user's decision on the workspace's pending project hooks.
   * A dedicated control route, not session/request_permission: permission
   * prompts are auto-answered by automation clients, while this decision
   * persists a hash-bound approval and must be an explicit user act.
   * Params: `{ decision: 'approve' | 'reject' }`; result:
   * `{ decision, reloaded }`.
   */
  projectHooksApprove: 'qwen/control/workspace/hooks/approve',
  /**
   * Re-read settings and reload the hook registry of every live config bound
   * to the workspace root, after the daemon persisted a hooks management
   * write (disable/enable/delete/disableAllHooks). Params: `{ cwd }`; result:
   * `{ reloaded }`. Best-effort: a cold daemon simply skips the call.
   */
  workspaceHooksReload: 'qwen/control/workspace/hooks/reload',
  workspaceAgentGenerate: 'qwen/control/workspace/agents/generate',
  workspaceGenerationStart: 'qwen/control/workspace/generation/start',
  workspaceGenerationCancel: 'qwen/control/workspace/generation/cancel',
  workspaceSessionWorkflow: 'qwen/control/workspace/session-workflow',
  /**
   * Add or remove one extra directory in the workspace context. Applies to
   * every live session of the runtime and persists the resulting list to the
   * workspace setting `context.includeDirectories`. Params:
   * `{ action: 'add' | 'remove', path }`; result:
   * `{ primaryDirectory, directories, changed, warnings }`.
   */
  workspaceDirectories: 'qwen/control/workspace/directories',
  workspaceMemoryRememberAvailability:
    'qwen/control/workspace/memory/remember/availability',
  workspaceMemoryRemember: 'qwen/control/workspace/memory/remember',
  workspaceMemoryImportPlan: 'qwen/control/workspace/memory/import/plan',
  workspaceMemoryForget: 'qwen/control/workspace/memory/forget',
  workspaceMemoryDream: 'qwen/control/workspace/memory/dream',
  /**
   * Sessionless user-level language sync: the runtime switches its process
   * UI language, reloads the user-scope settings the daemon already
   * persisted, and, when `syncOutputLanguage` is true, refreshes every local
   * session's system instruction.
   * Params: `{ language, syncOutputLanguage }`; result:
   * `{ language, sessions, failed }`.
   */
  userLanguage: 'qwen/control/user/language',
  // Runtime MCP server mutation ext-methods
  retryVideoDownload: 'qwen/control/session/task/retry-download',
  sessionTaskCancel: 'qwen/control/session/task/cancel',
  /**
   * Control a workflow run, delete its history, or start a new run from a
   * saved definition or a caller-supplied script. Params:
   * `{ sessionId, taskId, action }` plus the optional start input
   * ({@link ServeWorkflowActionInput}) the two start actions read.
   */
  sessionWorkflowTaskAction: 'qwen/control/session/task/workflow-action',
  sessionGoalControl: 'qwen/control/session/goal/control',
  sessionGoalClear: 'qwen/control/session/goal/clear',
  /**
   * Read a live session's `/goal` state from the child's Goal runtime. Params:
   * `{ sessionId }`; result: `BridgeSessionGoal` — the runtime's
   * `GoalSnapshotV2` plus `active`, a projection of it for clients that still
   * read the older shape.
   */
  sessionGoalGet: 'qwen/control/session/goal/get',
  sessionMcpRuntimeAdd: 'qwen/control/session/mcp/runtime-add',
  sessionMcpRuntimeRemove: 'qwen/control/session/mcp/runtime-remove',
  /** Read a bounded settled `turn_result` from the active transcript. */
  sessionTurnStatus: 'qwen/control/session/turn_status',
  /**
   * Record a per-turn satisfied/not-satisfied mark into the session's
   * telemetry pipeline. Params: `{ sessionId, promptId, rating: 'up' |
   * 'down' }`; result: `{ recorded }` — false when the session workspace's
   * `ui.enableUserFeedback` setting suppresses collection. The child maps
   * the rating onto `UserFeedbackRating` and calls `logUserFeedback` with
   * its own session Config.
   */
  sessionFeedback: 'qwen/control/session/feedback',
  workspaceMcpRuntimeAdd: 'qwen/control/workspace/mcp/runtime-add',
  workspaceMcpRuntimeRemove: 'qwen/control/workspace/mcp/runtime-remove',
  workspaceModelProvidersReload:
    'qwen/control/workspace/model-providers/reload',
  workspaceReload: 'qwen/control/workspace/reload',
  workspaceSkillsRefresh: 'qwen/control/workspace/skills/refresh',
  workspaceExtensionsRefresh: 'qwen/control/workspace/extensions/refresh',
  /**
   * A paired Bridge sends a session-affecting workspace change, already
   * persisted by the workspace-control engine or the daemon, to every other
   * live engine. Params: `{ v: 1, revision, kind, tightening, cwd }` plus
   * `enabled` for `sessionWorkflow` and `reason` for `skills`. The engine
   * re-reads that setting, applies it to every live session before the
   * session's next prompt, model request or tool dispatch, cancels a turn it
   * cannot revalidate, and only then answers `{ v: 1, revision,
   * acknowledged: true }`. Any other answer is not an acknowledgement.
   */
  workspaceChange: 'qwen/control/workspace/change',
  /**
   * Reverse tool channel (issue #5626, Phase 2). Unlike every other entry
   * here — which the PARENT serve process calls DOWN into the `qwen --acp`
   * child — this one is called by the CHILD UP into the parent: a
   * client-hosted (extension) MCP server's `sendSdkMcpMessage` round-trips a
   * JSON-RPC `mcp_message` from the child's `McpClientManager` back to the
   * parent's `ClientMcpRegistrar`, which pushes it down the daemon WS to the
   * client and returns the correlated response. Params: `{ server, payload }`;
   * result: `{ payload }`.
   */
  clientMcpMessage: 'qwen/control/client_mcp/message',
  /**
   * Called by a private ACP CHILD immediately before a tool executor. The
   * parent validates the runtime-owned session/prompt identity, invokes its
   * configured external provider once, and returns allow/deny. Unavailable
   * unless the daemon explicitly enabled required external guarding.
   */
  externalToolGuardPrepare: 'qwen/control/external_tool_guard/prepare',
  sessionCd: 'qwen/control/session/cd',
  sessionManagedConversationBindingCommit:
    'qwen/control/session/managed-conversation-binding/commit',
  sessionManagedConversationBindingRelease:
    'qwen/control/session/managed-conversation-binding/release',
  resolveSubSessionWorkspace: 'qwen/control/resolve-sub-session-workspace',
  /**
   * Also called by the CHILD UP into the parent (like `clientMcpMessage`): the
   * `create_sub_session` tool, running inside a child's agent turn, asks the
   * daemon to spawn a fresh top-level sub-session and run a prompt in it. Params:
   * `{ prompt, completion:'sent'|'first-turn', model?, name?, callerSessionId? }`;
   * result: `{ sessionId, result?, stopReason? }` (result present only for the
   * `first-turn` mode, which waits for the sub-session's first turn to finish).
   */
  createSubSession: 'qwen/control/create-sub-session',
  querySubSessions: 'qwen/control/query-sub-sessions',
  cancelSubSessionQuery: 'qwen/control/cancel-sub-session-query',
  sessionReference: 'qwen/control/session-reference',
  updateAutofixWatch: 'qwen/control/autofix-watch/update',
  createCurrentSessionScheduledTask:
    'qwen/control/scheduled-task/create-current',
  liveCaptureScreenContext: 'qwen/control/live/capture-screen-context',
  liveTaskTool: 'qwen/control/live/task-tool',
  liveSpeakToUser: 'qwen/control/live/speak-to-user',
  channelDelivery: 'qwen/control/channel-delivery',
} as const;
