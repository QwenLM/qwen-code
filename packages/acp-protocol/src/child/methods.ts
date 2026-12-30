/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Private channel capability and RPC. Acknowledged before tree termination. */
export const PREPARE_SHUTDOWN_EXT_METHOD =
  'qwen/control/channel/prepare_shutdown';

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
  /**
   * The session's single pending loop wakeup (`/loop`), or null. Session-only
   * state — lost when the session ends; `prompt` is truncated to 200 chars.
   */
  sessionWakeupStatus: 'qwen/status/session/wakeup_status',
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
  sessionUserMessageAccepted: 'qwen/control/session/user_message_accepted',
  sessionRecoveredShellsDelivered:
    'qwen/control/session/recovered-shells-delivered',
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
  compiledIndexReload: 'qwen/control/compiled-index/reload',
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
  resolveSessionAccess: 'qwen/control/resolve-session-access',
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

/** Wake an active model-retry backoff wait in the child session runtime. */
export const SKIP_RETRY_DELAY_EXT_METHOD = '_qwencode/skip_retry_delay';

export const TURN_SKILL_LEASE_METHOD = 'qwen/control/session/turnSkillLease';

export const RESTRICTED_TURN_METHOD = 'qwen/control/session/restrictedTurn';

export const PERMISSIONS_SET_RULES_METHOD = 'qwen/permissions/setRules';

export const SESSION_LOAD_UPDATES_METHOD = 'qwen/session/loadUpdates';

export const MCP_APP_METHODS = {
  call: 'qwen/session/mcp-app/call',
  cancel: 'qwen/session/mcp-app/cancel',
} as const;

export const GENERATED_UI_STATE_GET_METHOD =
  'qwen/session/generated-ui/state/get';
export const GENERATED_UI_STATE_SET_METHOD =
  'qwen/session/generated-ui/state/set';

export const SESSION_SOURCES_METHODS = {
  list: 'qwen/session/sources/list',
  upsert: 'qwen/session/sources/upsert',
  remove: 'qwen/session/sources/remove',
  copy: 'qwen/session/sources/copy',
} as const;

/**
 * ACP ext-method the spawned `qwen --acp` child calls between tool batches to
 * pull user messages the browser queued mid-turn. The child-side caller
 * (`cli/src/acp-integration/session/Session.ts`) and the daemon-side answerer
 * (`bridgeClient.ts`) both import THIS single definition, so a rename can't
 * silently desync them into a runtime `-32601 methodNotFound` (which would
 * latch the drain off for the session). The desktop ACP client answers the same
 * method from its own in-memory queue; in `qwen serve` the daemon answers it
 * from `SessionEntry.midTurnMessageQueue`.
 */
export const MID_TURN_QUEUE_DRAIN_METHOD = 'craft/drainMidTurnQueue';
// A drain with `userInputOnly: true` (sent for send-now) takes only messages
// that are not queue-only; hosts that ignore the flag drain everything.

/**
 * Parent-to-agent request asking the agent to deliver the session's queued
 * mid-turn messages now (`{ sessionId }`), sent when the user chooses to send
 * them now. An agent streaming a model response may drain the queue at once
 * and cut that response short, so the messages reach the model now instead of
 * after the response and its tool batch. Advisory only: agents that do not
 * know the method answer `-32601`, and the queue is still drained at the next
 * tool boundary.
 */
export const MID_TURN_SEND_NOW_METHOD = 'craft/midTurnSendNow';

/** Child-to-host wait for the prompt FIFO to settle after a Send now handoff. */
export const MID_TURN_GOAL_HANDOFF_METHOD = 'craft/waitForGoalHandoff';

/** Parent-to-agent request that acknowledges prompt cancellation handling. */
export const PROMPT_CANCEL_METHOD = 'craft/cancelPendingPrompt';

export const WORKFLOW_ANCESTOR_TRUST_METHOD =
  'qwen/control/workflow/ancestor-trust';

export const PUBLISH_VIDEO_ARTIFACT_METHOD = '_qwencode/publish_video_artifact';

/**
 * The child sends this name both as a request, to have a background turn
 * admitted, and as a notification that a turn has started.
 */
export const START_TURN_METHOD = '_qwencode/start_turn';

export const ACTIVE_WORK_NOTIFICATION_METHOD =
  'qwen/notify/channel/active-work';

export const RETRY_STATUS_NOTIFICATION_METHOD =
  'qwen/notify/session/retry-status';

export const MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD =
  'qwen/notify/daemon/model-route-health' as const;

/** The notification each Mod log line reaches the client with. */
export const MOD_LOG_NOTIFICATION = 'qwen/notify/session/mod-log';

/** Notifications from the child that have no constant of their own above. */
export const CHILD_NOTIFICATIONS = {
  endTurn: '_qwencode/end_turn',
  artifactEvent: 'qwen/notify/session/artifact-event',
  sessionGenerationEvent: 'qwen/notify/session/generation/event',
  goalChanged: 'qwen/notify/session/goal-changed',
  lastUserPrompt: 'qwen/notify/session/last-user-prompt',
  llmRequestDispatched: 'qwen/notify/session/llm-request-dispatched',
  mcpBudgetEvent: 'qwen/notify/session/mcp-budget-event',
  mcpChanged: 'qwen/notify/session/mcp-changed',
  modeUpdate: 'qwen/notify/session/mode-update',
  modelUpdate: 'qwen/notify/session/model-update',
  permissionCancelled: 'qwen/notify/session/permission-cancelled',
  prBinding: 'qwen/notify/session/pr-binding',
  promptSuggestion: 'qwen/notify/session/prompt-suggestion',
  recency: 'qwen/notify/session/recency',
  recordingDegraded: 'qwen/notify/session/recording-degraded',
  sourcesChanged: 'qwen/notify/session/sources-changed',
  terminalSequence: 'qwen/notify/session/terminal-sequence',
  titleUpdate: 'qwen/notify/session/title-update',
  workspaceGenerationEvent: 'qwen/notify/workspace/generation/event',
} as const;
