/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import * as metaKeys from './meta-keys.js';

// The keys on the wire. They are spelled out here so that a changed or swapped
// constant fails a test.
const KEYS_ON_THE_WIRE = {
  PRIVATE_PARENT_CAPABILITY_META_KEY: 'qwen-code/private-parent-capability',
  MODEL_ROUTE_HEALTH_META_KEY: 'qwen.daemon.modelRouteHealth',
  SESSION_RETIREMENT_RECEIPT_META_KEY: 'qwen.dev/sessionRetirementReceipt',
  ACTIVE_WORK_HEARTBEAT_META_KEY: 'qwen.daemon.activeWorkHeartbeat',
  CHANNEL_STARTUP_PROFILE_META_KEY: 'qwen.daemon.channelStartupProfile',
  CHANNEL_LIVENESS_META_KEY: 'qwen.daemon.channelLiveness',
  QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY: 'qwen.structuredQuestions',
  DESKTOP_PROJECT_CAPABILITY: 'qwen.desktopProject',
  MOD_ROWS_CLIENT_CAPABILITY: 'qwen.modRows',
  SAME_HOST_STAGING_CAPABILITY_META_KEY: 'qwenSameHostStaging',
  RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY: 'qwen.recoveredShellReportsAck',
  EXTERNAL_TOOL_GUARD_READY_META_KEY: 'qwen-code/external-tool-guard-ready',
  SESSION_SOURCE_META_KEY: 'qwen.session.source',
  SESSION_EXECUTION_ENGINE_META_KEY: 'qwen.session.executionEngine',
  SESSION_INITIAL_CWD_META_KEY: 'qwen.session.initialCwd',
  REQUESTED_SESSION_ID_META_KEY: 'qwen-code/sessionId',
  SESSION_INITIALIZATION_DEADLINE_META_KEY:
    'qwen.daemon.sessionInitializationDeadlineMs',
  SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY:
    'qwen.session.startupSubscriptionModel',
  WORKTREE_MCP_DEFER_META_KEY: 'qwen.session.deferMcpDiscovery',
  SESSION_AUTOMATIC_MEMORY_META_KEY: 'automaticMemory',
  LOAD_REPLAY_MODE_META_KEY: 'qwen.session.loadReplayMode',
  LOAD_REPLAY_PAGE_SIZE_META_KEY: 'qwen.session.loadReplayPageSize',
  LOAD_REPLAY_HIDE_INHERITED_META_KEY: 'qwen.session.loadReplayHideInherited',
  SESSION_PROMPT_RECONCILIATION_META_KEY: 'qwen.session.promptReconciliation',
  DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY:
    'qwen.daemon.suppressRestoreAskUserQuestion',
  DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY:
    'qwen.daemon.suppressWorktreeContextRestore',
  DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY:
    'qwen.daemon.deferAutomaticWorkUntilCwdRestore',
  SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY: 'qwen.automaticMemoryOptOut',
  LOAD_REPLAY_META_KEY: 'qwen.session.loadReplay',
  STAGED_LOAD_REPLAY_META_KEY: 'qwenLoadReplayStaged',
  DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY:
    'qwen.daemon.restoreAskUserQuestion',
  INVOCATION_CONTEXT_META_KEY: 'qwen-code/invocation',
  TURN_SKILL_LEASE_META_KEY: 'qwen.daemon.turnSkillLease',
  TURN_TIMING_REQUEST_META_KEY: 'qwen.includeTurnTiming',
  DAEMON_MODEL_PROMPT_META_KEY: 'qwen.daemon.modelPrompt',
  DAEMON_TURN_MODEL_OVERRIDE_META_KEY: 'qwen.daemon.turnModelOverride',
  DAEMON_EXPECTED_APPROVAL_MODE_META_KEY: 'qwen.daemon.expectedApprovalMode',
  DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY:
    'qwen.daemon.approvalModeBeforeStart',
  DAEMON_CHANNEL_DELIVERY_META_KEY: 'qwen.daemon.channelDelivery',
  DAEMON_SUBMITTED_PROMPT_META_KEY: 'qwen.daemon.submittedPrompt',
  DAEMON_USER_PROMPT_META_KEY: 'qwen.daemon.userPrompt',
  DAEMON_PROMPT_SOURCE_META_KEY: 'qwen.daemon.promptSource',
  DAEMON_PROMPT_DISPLAY_TEXT_META_KEY: 'qwen.daemon.promptDisplayText',
  DAEMON_INPUT_ANNOTATIONS_META_KEY: 'inputAnnotations',
  CHANNEL_ATTENDANCE_META_KEY: 'qwen.channel.attendance',
  CHANNEL_PROMPT_META_KEY: 'qwen.channel.prompt',
  CHANNEL_OUTPUT_MODE_META_KEY: 'qwen.channel.outputMode',
  CHANNEL_WORKFLOW_ORIGIN_META_KEY: 'qwen.channel.workflowOrigin',
  DAEMON_ATTACHMENT_REFERENCES_META_KEY: 'qwen.daemon.attachmentReferences',
  DAEMON_ATTACHMENT_CONTEXT_META_KEY: 'qwen.daemon.attachmentContext',
  DAEMON_ATTACHMENT_PATH_META_KEY: 'qwen.daemon.attachmentPath',
  TURN_TIMING_META_KEY: 'qwen.turnTiming',
  PROMPT_CANCEL_REASON_META_KEY: 'qwen.cancelReason',
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY: 'qwen.session.modelPersistDefault',
  SESSION_MODEL_SWITCH_ROUTE_META_KEY: 'qwenModelSwitchRoute',
  PERSIST_REASONING_SELECTION_META_KEY: 'qwenCode/persistReasoningSelection',
  SEED_REASONING_DEFAULT_META_KEY: 'qwenCode/seedReasoningDefault',
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY:
    'qwenCode/persistModelReasoningPreference',
  REASONING_SELECTION_PERSISTED_META_KEY:
    'qwenCode/reasoningSelectionPersisted',
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY:
    'qwenCode/reasoningSelectionPersistedScope',
  REASONING_SELECTION_PERSISTED_KEY_META_KEY:
    'qwenCode/reasoningSelectionPersistedKey',
  QWEN_AGENT_MESSAGE_META_KEY: 'qwenAgentMessage',
  DAEMON_PERMISSION_CANCEL_REASON_META_KEY:
    'qwen.daemon.permissionCancelReason',
  DESKTOP_PROJECT_RESULT_META_KEY: 'qwen.desktopProjectResult',
  STAGED_WRITE_META_KEY: 'qwenStagedWrite',
  DAEMON_TRACEPARENT_META_KEY: 'qwen.telemetry.traceparent',
  DAEMON_TRACESTATE_META_KEY: 'qwen.telemetry.tracestate',
  META_KEYS: {
    goalProposals: 'qwen.goalProposals',
    asyncQuestions: 'qwen.asyncUserQuestions',
    videoArtifacts: 'qwen.videoArtifacts',
    mcpAppHost: 'qwen.mcpAppHost',
    subSessionDepthLimited: 'qwen.session.subSessionDepthLimited',
    retry: 'qwen.daemon.retry',
    continueLastTurn: 'qwen.daemon.continueLastTurn',
    confirmCancellation: 'qwen.daemon.confirmCancellation',
    followupSuggestionCount: 'qwen.daemon.followupSuggestionCount',
    goalProposalApproval: 'qwen.goalProposalApproval',
    branchPoint: 'qwen.branchPoint',
    promptBlocked: 'qwen.promptBlocked',
    promptCancelled: 'qwen.promptCancelled',
    modelSwitch: 'qwenModelSwitch',
    reasoning: 'qwenCode/reasoning',
    discreteMessage: 'qwenDiscreteMessage',
    transcript: 'qwenTranscript',
    recordId: 'qwen.session.recordId',
    childPermissionRequestId: 'qwen.childPermissionRequestId',
    interactionKind: 'qwenInteractionKind',
    questions: 'qwenQuestions',
    backgroundApproval: 'backgroundWorkflowApproval',
  },
};

it('pins every constant to its key on the wire', () => {
  expect({ ...metaKeys }).toEqual(KEYS_ON_THE_WIRE);
});

it('gives every constant its own key', () => {
  const { META_KEYS, ...constants } = metaKeys;
  const keys = [...Object.values(constants), ...Object.values(META_KEYS)];
  expect(new Set(keys).size).toBe(keys.length);
});
