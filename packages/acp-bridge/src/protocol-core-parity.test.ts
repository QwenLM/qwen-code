/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as agents from '@qwen-code/acp-protocol/child/families/agents.js';
import type * as artifacts from '@qwen-code/acp-protocol/child/families/artifacts.js';
import type * as channel from '@qwen-code/acp-protocol/child/families/channel.js';
import type * as contextStatus from '@qwen-code/acp-protocol/child/families/context-status.js';
import type * as extensions from '@qwen-code/acp-protocol/child/families/extensions.js';
import type * as generation from '@qwen-code/acp-protocol/child/families/generation.js';
import type * as goal from '@qwen-code/acp-protocol/child/families/goal.js';
import type * as history from '@qwen-code/acp-protocol/child/families/history.js';
import type * as mcp from '@qwen-code/acp-protocol/child/families/mcp.js';
import type * as memory from '@qwen-code/acp-protocol/child/families/memory.js';
import type * as modeModel from '@qwen-code/acp-protocol/child/families/mode-model.js';
import type * as sessionRecords from '@qwen-code/acp-protocol/child/families/session-records.js';
import type * as sources from '@qwen-code/acp-protocol/child/families/sources.js';
import type * as subSessions from '@qwen-code/acp-protocol/child/families/sub-sessions.js';
import type * as tasks from '@qwen-code/acp-protocol/child/families/tasks.js';
import type * as turnControl from '@qwen-code/acp-protocol/child/families/turn-control.js';
import type * as ui from '@qwen-code/acp-protocol/child/families/ui.js';
import type { AgentTrace } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import type {
  SessionExternalRecordRequest,
  SessionExternalRecordResponse,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { SessionTeamSnapshotResult } from '@qwen-code/qwen-code-core/agents/team/team-snapshot.js';
import type {
  ApprovalMode,
  ExtensionInstallMetadata,
  ExtensionOriginSource,
} from '@qwen-code/qwen-code-core/config/config.js';
import type { RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG } from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import type {
  SubSessionSpawnRequest,
  SubSessionSpawnResult,
  SubSessionWorkspaceBinding,
} from '@qwen-code/qwen-code-core/config/sub-session-spawner.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import type {
  GOAL_PAUSE_REASON_MAX_CHARACTERS,
  GoalControlRequest,
  GoalSnapshotV2,
  GoalStateResponse,
} from '@qwen-code/qwen-code-core/goals/goal-protocol.js';
import type {
  TitleSource,
  TurnResultCode,
  TurnResultErrorPayload,
  TurnResultRecordPayload,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { CronTaskDelivery } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import type {
  GeneratedUiStateError,
  GeneratedUiStateSnapshot,
  GeneratedUiStateWriteResult,
} from '@qwen-code/qwen-code-core/services/generated-ui-state.js';
import type {
  SessionArtifactEventRecordPayload,
  SessionArtifactSnapshotRecordPayload,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import type { SessionReferenceService } from '@qwen-code/qwen-code-core/services/session-reference-service.js';
import type {
  SessionSourceError,
  SessionSourceInput,
  SessionSourceRemoveResult,
  SessionSourcesResult,
  SessionSourceUpsertResult,
} from '@qwen-code/qwen-code-core/services/session-sources.js';
import type { SessionTranscriptTurnIndexPage } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type {
  VideoArtifact,
  VideoTaskSnapshot,
} from '@qwen-code/qwen-code-core/services/video-task-manager.js';
import type { AutoMemoryDreamResult } from '@qwen-code/qwen-code-core/memory/dream.js';
import type { AutoMemoryForgetResult } from '@qwen-code/qwen-code-core/memory/forget.js';
import type {
  MemoryImportBatchProposal,
  MemoryImportModelInput,
} from '@qwen-code/qwen-code-core/memory/import-model.js';
import type { ManagedRememberResult } from '@qwen-code/qwen-code-core/memory/remember.js';
import type { ModelFailureReason } from '@qwen-code/qwen-code-core/telemetry/constants.js';
import type { ModelRouteHealthEvent } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import type { UsageHistory } from '@qwen-code/qwen-code-core/telemetry/usage-history.js';
import type {
  AddRuntimeMcpServerResult,
  McpBudgetEvent,
  RemoveRuntimeMcpServerResult,
} from '@qwen-code/qwen-code-core/tools/mcp-client-manager.js';
import type { SubSessionQuery } from '@qwen-code/qwen-code-core/tools/sub-session-constants.js';
import type {
  McpAppToolResult,
  ToolArtifact,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { BackgroundNotificationTurn } from '@qwen-code/qwen-code-core/utils/background-turn-context.js';
import type {
  DeleteMessageGroupsRequest,
  DeleteMessageGroupsResult,
  MessageGroupsSnapshot,
} from '@qwen-code/qwen-code-core/utils/message-group-deletion.js';
import type { SubagentGeneratedContent } from '@qwen-code/qwen-code-core/utils/subagentGenerator.js';
import type { SubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { expectTypeOf, it } from 'vitest';

// The protocol package and core each define these shapes and neither takes them
// from the other. This package sees both. A mismatch is a type error here.
it('describes what core puts on the wire as the protocol does', () => {
  expectTypeOf<BackgroundNotificationTurn>().toEqualTypeOf<turnControl.BackgroundNotificationTurn>();
  expectTypeOf<SubscriptionQuotaDisplay>().toEqualTypeOf<turnControl.SubscriptionQuotaDisplay>();
  expectTypeOf<TurnResultCode>().toEqualTypeOf<turnControl.TurnResultCode>();
  expectTypeOf<TurnResultErrorPayload>().toEqualTypeOf<turnControl.TurnResultErrorPayload>();
  expectTypeOf<TurnResultRecordPayload>().toEqualTypeOf<turnControl.TurnResultRecordPayload>();
  expectTypeOf<VideoArtifact>().toEqualTypeOf<turnControl.PublishVideoArtifactParams>();
  expectTypeOf<`${ApprovalMode}`>().toEqualTypeOf<modeModel.ApprovalModeValue>();
  expectTypeOf<ModelFailureReason>().toEqualTypeOf<modeModel.ModelFailureReason>();
  expectTypeOf<ModelRouteHealthEvent>().toEqualTypeOf<modeModel.ModelRouteHealthEvent>();
  expectTypeOf<ReturnType<UsageHistory['snapshot']>>().toEqualTypeOf<
    Required<
      Pick<
        contextStatus.ServeSessionStatsStatus,
        'usageHistory' | 'executionSpans' | 'executionSpansTruncated'
      >
    >
  >();
  // The child does not ask the reader for chapters or bookmarks.
  expectTypeOf<
    Omit<SessionTranscriptTurnIndexPage, 'chapters' | 'bookmarks'>
  >().toEqualTypeOf<history.BridgeSessionTurnIndexPage>();
  expectTypeOf<MessageGroupsSnapshot>().toEqualTypeOf<history.MessageGroupsSnapshot>();
  expectTypeOf<DeleteMessageGroupsRequest>().toEqualTypeOf<history.DeleteMessageGroupsRequest>();
  expectTypeOf<
    Omit<DeleteMessageGroupsResult, 'removedApiPromptIds'>
  >().toEqualTypeOf<history.DeleteMessageGroupsResponse>();
  expectTypeOf<AddRuntimeMcpServerResult>().toEqualTypeOf<mcp.RuntimeMcpServerAddResult>();
  expectTypeOf<RemoveRuntimeMcpServerResult>().toEqualTypeOf<mcp.RuntimeMcpServerRemoveResult>();
  expectTypeOf<McpBudgetEvent>().toEqualTypeOf<mcp.McpBudgetEvent>();
  expectTypeOf<McpAppToolResult>().toEqualTypeOf<mcp.BridgeMcpAppToolResult>();
  expectTypeOf<typeof RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG>().toEqualTypeOf<
    typeof mcp.RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG
  >();
  expectTypeOf<TitleSource>().toEqualTypeOf<generation.SessionTitleSource>();
  expectTypeOf<ReasoningEffort | 'none'>().toEqualTypeOf<
    NonNullable<generation.BridgeWorkspaceGenerationOptions['reasoningEffort']>
  >();
  expectTypeOf<VideoTaskSnapshot>().toEqualTypeOf<tasks.VideoTaskSnapshot>();
  expectTypeOf<GoalSnapshotV2>().toEqualTypeOf<goal.GoalSnapshotV2>();
  expectTypeOf<GoalControlRequest>().toEqualTypeOf<goal.GoalControlRequest>();
  expectTypeOf<GoalStateResponse>().toEqualTypeOf<goal.GoalStateResponse>();
  expectTypeOf<typeof GOAL_PAUSE_REASON_MAX_CHARACTERS>().toEqualTypeOf<
    typeof goal.GOAL_PAUSE_REASON_MAX_CHARACTERS
  >();
  expectTypeOf<SubagentGeneratedContent>().toEqualTypeOf<agents.WorkspaceAgentGenerateResult>();
  expectTypeOf<AgentTrace>().toEqualTypeOf<
    Omit<agents.ServeSessionAgentTrace, 'v' | 'sessionId'>
  >();
  expectTypeOf<SessionTeamSnapshotResult>().toEqualTypeOf<
    Omit<agents.ServeSessionTeamStatus, 'v' | 'sessionId'>
  >();
  // The spawner's callers do not run scheduled tasks.
  expectTypeOf<SubSessionSpawnRequest>().toEqualTypeOf<
    Omit<
      subSessions.CreateSubSessionParams,
      'callerSessionId' | 'groupId' | 'sourceType' | 'sourceId' | 'approvalMode'
    >
  >();
  expectTypeOf<SubSessionSpawnResult>().toEqualTypeOf<subSessions.CreateSubSessionResult>();
  expectTypeOf<SubSessionWorkspaceBinding>().toEqualTypeOf<subSessions.SubSessionWorkspaceBinding>();
  expectTypeOf<SubSessionQuery>().toEqualTypeOf<
    Omit<subSessions.QuerySubSessionsParams, 'callerSessionId' | 'requestId'>
  >();
  expectTypeOf<
    Awaited<ReturnType<SessionReferenceService['readPage']>>
  >().toEqualTypeOf<subSessions.SessionReferencePage>();
  expectTypeOf<SessionSourceInput>().toEqualTypeOf<sources.SessionSourceInput>();
  expectTypeOf<SessionSourcesResult>().toEqualTypeOf<sources.SessionSourcesResult>();
  expectTypeOf<SessionSourceUpsertResult>().toEqualTypeOf<sources.SessionSourceUpsertResult>();
  expectTypeOf<SessionSourceRemoveResult>().toEqualTypeOf<sources.SessionSourceRemoveResult>();
  expectTypeOf<SessionSourceError['code']>().toEqualTypeOf<
    sources.SessionSourceFailure['sourceError']['code']
  >();
  expectTypeOf<SessionArtifactEventRecordPayload>().toEqualTypeOf<artifacts.SessionArtifactEventRecordPayload>();
  expectTypeOf<SessionArtifactSnapshotRecordPayload>().toEqualTypeOf<artifacts.SessionArtifactSnapshotRecordPayload>();
  expectTypeOf<ToolArtifact>().toEqualTypeOf<artifacts.ToolArtifact>();
  expectTypeOf<SessionExternalRecordRequest>().toEqualTypeOf<sessionRecords.SessionExternalRecordRequest>();
  expectTypeOf<SessionExternalRecordResponse>().toEqualTypeOf<sessionRecords.SessionExternalRecordResponse>();
  expectTypeOf<
    ExtensionInstallMetadata['type']
  >().toEqualTypeOf<extensions.ServeExtensionInstallType>();
  expectTypeOf<ExtensionOriginSource>().toEqualTypeOf<extensions.ServeExtensionOriginSource>();
  expectTypeOf<ManagedRememberResult>().toEqualTypeOf<memory.BridgeWorkspaceMemoryRememberResult>();
  // The daemon does not read the position of an entry that is gone.
  expectTypeOf<
    Omit<
      AutoMemoryForgetResult['removedEntries'][number],
      'entryIndex' | 'sourceHash'
    >
  >().toEqualTypeOf<memory.BridgeWorkspaceMemoryForgetMatch>();
  expectTypeOf<
    Pick<AutoMemoryForgetResult, 'touchedTopics' | 'touchedScopes'>
  >().toEqualTypeOf<
    Pick<
      memory.BridgeWorkspaceMemoryForgetResult,
      'touchedTopics' | 'touchedScopes'
    >
  >();
  expectTypeOf<
    Pick<AutoMemoryDreamResult, 'touchedTopics' | 'dedupedEntries'>
  >().toEqualTypeOf<Omit<memory.BridgeWorkspaceMemoryDreamResult, 'summary'>>();
  expectTypeOf<MemoryImportModelInput>().toEqualTypeOf<memory.MemoryImportPlanParams>();
  type ImportItem = MemoryImportBatchProposal['items'][number];
  expectTypeOf<Pick<ImportItem, keyof ImportItem>>().toEqualTypeOf<
    memory.MemoryImportPlanResult['items'][number]
  >();

  expectTypeOf<GeneratedUiStateSnapshot>().toEqualTypeOf<ui.GeneratedUiStateSnapshot>();
  expectTypeOf<GeneratedUiStateWriteResult>().toEqualTypeOf<ui.GeneratedUiStateWriteResult>();
  expectTypeOf<GeneratedUiStateError['code']>().toEqualTypeOf<
    ui.GeneratedUiStateFailure['stateError']['code']
  >();
  expectTypeOf<
    CronTaskDelivery['target']
  >().toEqualTypeOf<channel.ChannelDeliveryTarget>();

  // The comparison notices a field that one of the two lacks.
  expectTypeOf<
    Omit<TurnResultRecordPayload, 'cancelReason'>
  >().not.toEqualTypeOf<turnControl.TurnResultRecordPayload>();
  expectTypeOf<
    Omit<GoalSnapshotV2, 'clearedGoal'>
  >().not.toEqualTypeOf<goal.GoalSnapshotV2>();
});
