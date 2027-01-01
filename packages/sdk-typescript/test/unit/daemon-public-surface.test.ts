/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, expectTypeOf } from 'vitest';
import type {
  DaemonContinueSessionResult,
  DaemonSessionPrActivity,
  DaemonSessionPrInfo,
  DaemonSessionPrRole,
  DaemonSessionPrUnresolvedReviewThreadAuthor,
  PrAttention,
  PrAttentionReason,
} from '../../src/daemon/index.js';
import * as Public from '../../src/index.js';
import * as DaemonPublic from '../../src/daemon/index.js';

import {
  DAEMON_KNOWN_EVENT_TYPE_VALUES,
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
  SWARM_UPDATED_EVENT,
  asKnownDaemonEvent,
} from '../../src/daemon/events.js';
// Type-only imports also exercise the public entry: any name missing
// from `src/index.ts` is a tsc compile error and the suite refuses to
// build, which is the regression fence for the kind of "exists in
// `src/daemon/index.ts` but not re-exported by the published entry"
// gap that two-layer SDK re-exports are easy to drift on.
import type {
  DaemonCapabilities,
  DaemonCapabilitiesPolicy,
  DaemonClient,
  CreateStandaloneSessionOptions,
  DaemonArchiveStandaloneSessionsResult,
  DaemonDeleteStandaloneSessionsResult,
  DaemonRestoredStandaloneSession,
  DaemonSessionRestoreStrategy,
  DaemonStandaloneBatchError,
  DaemonStandaloneCreationRecovery,
  DaemonStandaloneDirectoryResult,
  DaemonStandaloneFields,
  DaemonStandaloneMetadataResult,
  DaemonStandaloneSession,
  DaemonStandaloneSessionOptions,
  DaemonStandaloneSessionCreating,
  DaemonStandaloneSessionListOptions,
  DaemonStandaloneSessionListPage,
  DaemonStandaloneSessionLookup,
  DaemonStandaloneSessionSummary,
  DaemonStandaloneWorkingDirectory,
  DaemonUnarchiveStandaloneSessionsResult,
  RestoreStandaloneSessionRequest,
  WorkspaceDaemonClient,
  DaemonClientEvictedData,
  DaemonClientEvictedEvent,
  DaemonChannelControlState,
  DaemonChannelControlTransition,
  DaemonChannelDelivery,
  DaemonChannelNotifyRequest,
  DaemonChannelNotifyResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingSubject,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
  DaemonChannelDeliveryErrorCode,
  DaemonChannelDeliveryResultData,
  DaemonChannelDeliveryResultEvent,
  DaemonChannelSelection,
  DaemonChannelSetResult,
  DaemonChannelStartupAttemptFailure,
  DaemonChannelStartupFailure,
  DaemonChannelStopResult,
  DaemonChannelWorkerStartErrorResponse,
  DaemonControlEvent,
  DaemonEvent,
  DaemonEventEnvelope,
  DaemonGithubSetupCompletedData,
  DaemonGithubSetupCompletedEvent,
  DaemonGithubSetupGitignoreResult,
  DaemonGithubSetupRequest,
  DaemonGithubSetupResult,
  DaemonGithubSetupWorkflowResult,
  DaemonHistoryTruncatedData,
  DaemonHistoryTruncatedEvent,
  DaemonKnownEventType,
  DaemonModelSwitchedData,
  DaemonModelSwitchedEvent,
  DaemonModelSwitchFailedData,
  DaemonModelSwitchFailedEvent,
  DaemonLspServerStatus,
  DaemonPermissionOption,
  DaemonPermissionRequestData,
  DaemonPermissionRequestEvent,
  DaemonPermissionResolvedData,
  DaemonPermissionResolvedEvent,
  DaemonPendingPromptAddedData,
  DaemonPendingPromptAddedEvent,
  DaemonPendingPromptStartedData,
  DaemonPendingPromptStartedEvent,
  DaemonPendingPromptCompletedData,
  DaemonPendingPromptCompletedEvent,
  DaemonPendingPromptEvent,
  DaemonPendingPromptSummary,
  DaemonPendingPromptsResult,
  DaemonSessionLspStatus,
  DaemonSessionAgentsStatus,
  DaemonSessionSwarmQuery,
  DaemonSessionSwarmResponse,
  DaemonSessionSwarmSnapshotResponse,
  DaemonSessionSwarmUnchangedResponse,
  DaemonSessionSwarmNotFoundResponse,
  DaemonSessionSwarmBoardMessage,
  DaemonSessionSwarmMember,
  DaemonSessionSwarmPlan,
  DaemonSessionSwarmSummary,
  DaemonSessionSwarmBoardMessageType,
  DaemonSessionSwarmReasoningEffort,
  DaemonSessionSwarmWorkflowRunStatus,
  DaemonSessionSwarmWorkflowRunUsage,
  DaemonSessionSwarmUsageLedger,
  DaemonSessionSwarmDreamStatus,
  DaemonSessionSwarmDreamResult,
  DaemonSessionSwarmActivateBudget,
  DaemonSessionSwarmKvCacheWarmingConfig,
  DaemonSessionSwarmDreamConsolidationConfig,
  DaemonSwarmUpdatedData,
  DaemonSwarmUpdatedEvent,
  DaemonUiSessionSwarmUpdatedEvent,
  DaemonAgentTrace,
  DaemonAgentTraceNode,
  DaemonSessionResourcesStatus,
  DaemonRuntimeMcpAddRequest,
  DaemonRuntimeMcpAddResult,
  DaemonRuntimeMcpRemoveResult,
  DaemonSessionDiedData,
  DaemonSessionDiedEvent,
  DaemonSessionEvent,
  DaemonSessionCatalogVersion,
  DaemonSessionCatalogWorkspace,
  DaemonSessionCatalogRequest,
  DaemonSessionCatalogPage,
  DaemonSessionCatalogNotModified,
  DaemonSessionCatalogError,
  DaemonSessionCatalogResult,
  DaemonSessionLiveState,
  DaemonSessionLiveStateBatchRequest,
  DaemonSessionLiveStateBatchSnapshot,
  DaemonSessionLiveStateBatchError,
  DaemonSessionLiveStateBatchResult,
  DaemonRestartRecoveryBatchRequest,
  DaemonRestartRecoveryBatchResult,
  DaemonRestartRecoveryContinueRequest,
  DaemonRestartRecoveryContinueResult,
  DaemonRestartRecoveryDismissBatchResult,
  DaemonRestartRecoveryDismissRequest,
  DaemonRestartRecoveryDismissResult,
  DaemonSessionTurnBookmark,
  DaemonSessionTurnBookmarksResult,
  DaemonSessionTurnChapter,
  DaemonSessionTurnChapterTitleRequest,
  DaemonSessionTurnIndexEntry,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonWorkspaceSessionLiveState,
  DaemonSessionRecapResult,
  DaemonSessionTitleSuggestionOptions,
  DaemonSessionTitleSuggestionReason,
  DaemonSessionTitleSuggestionResult,
  DaemonModRow,
  DaemonModRowAnswer,
  DaemonModLogEvent,
  DaemonSkillBatchToggleError,
  DaemonSkillBatchToggleErrorCode,
  DaemonSkillBatchToggleItem,
  DaemonSkillBatchToggleResult,
  DaemonUserSkillActivation,
  DaemonUserSkillsActivationResult,
  ExtensionDefaultActivationBatchItem,
  ExtensionMutationResponse,
  ExtensionWorkspaceActivationBatchItem,
  ExtensionWorkspaceBatchActivationState,
  DaemonSessionRecordingDegradedData,
  DaemonSessionRecordingDegradedEvent,
  DaemonSessionUpdateData,
  DaemonSessionUpdateEvent,
  DaemonSessionViewState,
  DaemonLogHealth,
  DaemonLogIssue,
  DaemonLogMode,
  DaemonLogEntry,
  DaemonLogEntryLevel,
  DaemonLogLevelFilter,
  DaemonLogsQuery,
  DaemonLogsResponse,
  DaemonLogsUnavailableReason,
  DaemonStatusReport,
  DaemonStatusHealthReport,
  DaemonStatusReportDetail,
  DaemonStatusRequestOptions,
  DaemonStatusReportIssue,
  DaemonStatusReportLevel,
  DaemonStatusReportSection,
  DaemonStatusReportSession,
  DaemonDiskHeadroomSummary,
  DaemonDiskSpaceLevel,
  DaemonDiskSpaceMountSnapshot,
  DaemonDiskSpaceSnapshot,
  DaemonHostMemoryLevel,
  DaemonHostMemoryScope,
  DaemonHostMemorySnapshot,
  DaemonHostMemorySource,
  DaemonHostResourceAcpControlRpcSnapshot,
  DaemonHostResourceFdSnapshot,
  DaemonHostResourceInotifySnapshot,
  DaemonHostResourceLevel,
  DaemonHostResourceLimitsSnapshot,
  DaemonHostResourceProcessTreeSnapshot,
  DaemonCleanupCategory,
  DaemonCleanupCategoryReport,
  DaemonCleanupReason,
  DaemonCleanupReport,
  DaemonCleanupRunRequest,
  DaemonCleanupRunResponse,
  DaemonCleanupSnapshot,
  DaemonCleanupLastRunSummary,
  DaemonCleanupStatusResponse,
  DaemonStatusQuarantinedChannel,
  DaemonStreamErrorData,
  DaemonStreamErrorEvent,
  DaemonStreamLifecycleEvent,
  DaemonTrustChangeRequestedData,
  DaemonTrustChangeRequestedEvent,
  DaemonWorkspaceTrustChangeRequest,
  DaemonWorkspaceTrustChangeResult,
  DaemonWorkspaceTrustDesiredState,
  DaemonWorkspaceTrustLevel,
  DaemonWorkspaceTrustSource,
  DaemonWorkspaceTrustState,
  DaemonWorkspaceTrustStatus,
  DaemonWorkspaceUpdate,
  DaemonWorkspaceMemoryDreamOptions,
  DaemonWorkspaceMemoryDreamResult,
  DaemonWorkspaceMemoryDreamTask,
  DaemonWorkspaceMemoryForgetMatch,
  DaemonWorkspaceMemoryForgetOptions,
  DaemonWorkspaceMemoryForgetResult,
  DaemonWorkspaceMemoryForgetTask,
  DaemonVoiceAudioInput,
  DaemonVoiceMode,
  DaemonVoiceModelDescriptor,
  DaemonVoiceTransport,
  DaemonWorkspaceMemoryRememberContextMode,
  DaemonWorkspaceMemoryRememberOptions,
  DaemonWorkspaceMemoryRememberResult,
  DaemonWorkspaceMemoryRememberTask,
  DaemonWorkspaceMemoryRememberTaskStatus,
  DaemonWorkspaceMemoryTaskStatus,
  DaemonWorkspaceMemoryTopic,
  DaemonWorkspaceVoiceStatus,
  DaemonWorkspaceVoiceTranscribeOptions,
  DaemonWorkspaceVoiceTranscriptionResult,
  DaemonWorkspaceVoiceUpdate,
  DaemonModelHealthResponse,
  DaemonModelRouteHealth,
  DaemonModelRouteHealthError,
  DaemonModelRouteHealthMetrics,
  DaemonModelRouteHealthSource,
  DaemonModelRouteHealthStatus,
  DaemonProviderModelHealthInput,
  DaemonProviderModelHealthPushResponse,
  KnownDaemonEvent,
} from '../../src/index.js';
import {
  DAEMON_UI_DEBUG_REASONS,
  DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS,
  isTaskExecutionMode,
  selectUnrecognizedDiagnostics,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
} from '../../src/daemon/index.js';
import type {
  DaemonResourceLink,
  DaemonUiUserResourceLinkEvent,
  PromptContentBlock,
  DaemonChannelStartupAttemptFailure as DaemonEntryChannelStartupAttemptFailure,
  DaemonChannelStartupFailure as DaemonEntryChannelStartupFailure,
  DaemonChannelWorkerStartErrorResponse as DaemonEntryChannelWorkerStartErrorResponse,
  DaemonSessionResourcesStatus as DaemonEntrySessionResourcesStatus,
  DaemonUiDebugReason as DaemonEntryUiDebugReason,
  DaemonUnrecognizedDiagnostic as DaemonEntryUnrecognizedDiagnostic,
  DaemonUnrecognizedDiagnosticReason as DaemonEntryUnrecognizedDiagnosticReason,
} from '../../src/daemon/index.js';

it('exports PR attention reason and snapshot types from the daemon entry', () => {
  expectTypeOf<DaemonPublic.PrAttention>().toEqualTypeOf<PrAttention>();
  expectTypeOf<DaemonPublic.PrAttentionReason>().toEqualTypeOf<PrAttentionReason>();
  expectTypeOf<
    NonNullable<DaemonSessionPrActivity['inboxAttention']>
  >().toEqualTypeOf<PrAttention>();
});

it('exports hook page contracts from the root and daemon entry points', () => {
  expectTypeOf<DaemonPublic.DaemonHookEntry['health']>().toEqualTypeOf<
    DaemonPublic.DaemonHookHealthStatus | undefined
  >();
  expectTypeOf<
    Public.DaemonSessionTurnIndexEntry['historyPromptId']
  >().toEqualTypeOf<string | undefined>();
  expectTypeOf<Public.DaemonSessionTurnHooksPage>().toEqualTypeOf<DaemonPublic.DaemonSessionTurnHooksPage>();
  expectTypeOf<Public.DaemonSessionTurnHooksPageOptions>().toEqualTypeOf<DaemonPublic.DaemonSessionTurnHooksPageOptions>();
  expectTypeOf<
    ReturnType<Public.DaemonClient['getSessionTurnHooksPage']>
  >().toEqualTypeOf<Promise<Public.DaemonSessionTurnHooksPage>>();
  expectTypeOf<
    ReturnType<Public.WorkspaceDaemonClient['getSessionTurnHooksPage']>
  >().toEqualTypeOf<Promise<Public.DaemonSessionTurnHooksPage>>();
});

it('exports native Skill archive contracts without widening legacy runtime sources', () => {
  expect(Public.DaemonSkillInstallError).toBe(
    DaemonPublic.DaemonSkillInstallError,
  );
  expectTypeOf<Public.DaemonSkillArchiveInstallRequest>().toEqualTypeOf<DaemonPublic.DaemonSkillArchiveInstallRequest>();
  expectTypeOf<Public.DaemonSkillArchiveInstallResult>().toEqualTypeOf<DaemonPublic.DaemonSkillArchiveInstallResult>();
  expectTypeOf<Public.DaemonSkillInstallAttempt>().toEqualTypeOf<DaemonPublic.DaemonSkillInstallAttempt>();
  expectTypeOf<Public.DaemonSkillInstallOptions>().toEqualTypeOf<DaemonPublic.DaemonSkillInstallOptions>();
  expectTypeOf<
    Extract<Public.DaemonSkillInstallSource, { type: 'zip-file' }>
  >().toBeNever();
  expectTypeOf<
    Extract<
      Public.DaemonSkillConfigInstallRequest['source'],
      { type: 'zip-file' }
    >
  >().toEqualTypeOf<{ type: 'zip-file'; path: string; sha256?: string }>();
});

describe('memory import public types', () => {
  it('exports the complete wire contract through both entries', () => {
    expectTypeOf<Public.DaemonMemoryImportScope>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportScope>();
    expectTypeOf<Public.DaemonMemoryImportSourceFile>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportSourceFile>();
    expectTypeOf<Public.DaemonMemoryImportSource>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportSource>();
    expectTypeOf<Public.DaemonMemoryImportSection>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportSection>();
    expectTypeOf<Public.DaemonMemoryImportEstimate>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportEstimate>();
    expectTypeOf<Public.DaemonMemoryImportPreview>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportPreview>();
    expectTypeOf<Public.DaemonMemoryImportSelection>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportSelection>();
    expectTypeOf<Public.DaemonMemoryImportRequest>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportRequest>();
    expectTypeOf<Public.DaemonMemoryImportItemResult>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportItemResult>();
    expectTypeOf<Public.DaemonMemoryImportResult>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportResult>();
    expectTypeOf<Public.DaemonMemoryImportTask>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportTask>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['previewMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportPreview>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['submitMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['listMemoryImports']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask[]>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['getMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['getMemoryImportSource']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportSection>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['cancelMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['retryMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask>>();
  });
});

describe('resource-link public surface', () => {
  it('keeps the ACP discriminator and nullable metadata in the daemon API', () => {
    const resourceLink: DaemonResourceLink = {
      type: 'resource_link',
      uri: 'transit://attachment',
      name: 'report.pdf',
      mimeType: null,
      size: null,
      description: null,
      title: null,
      annotations: {
        audience: null,
        lastModified: null,
        priority: null,
        _meta: null,
      },
      _meta: null,
    };
    const event: DaemonUiUserResourceLinkEvent = {
      type: 'user.resource_link.delta',
      resourceLink,
    };
    const promptContent: PromptContentBlock[] = [resourceLink];
    expect(event.resourceLink).toBe(resourceLink);
    expect(promptContent[0]).toBe(resourceLink);
    expectTypeOf(event.resourceLink.type).toEqualTypeOf<'resource_link'>();
  });
});

describe('continuation compatibility', () => {
  it('accepts an older daemon response without an event epoch', () => {
    const accepted: DaemonContinueSessionResult = {
      accepted: true,
      interruption: 'interrupted_prompt',
      promptId: 'continue-1',
      lastEventId: 17,
    };
    expect(accepted.eventEpoch).toBeUndefined();
    expectTypeOf(accepted.eventEpoch).toEqualTypeOf<string | undefined>();
  });
});
describe('public SDK entry — typed daemon event surface (#4217)', () => {
  it('exports the runtime narrow + reducer surface', () => {
    expect(typeof Public.DaemonAttachmentUploadError).toBe('function');
    expect(typeof Public.asKnownDaemonEvent).toBe('function');
    expect(typeof Public.isKnownDaemonEvent).toBe('function');
    expect(typeof Public.isDaemonEventType).toBe('function');
    expect(typeof Public.reduceDaemonSessionEvent).toBe('function');
    expect(typeof Public.reduceDaemonSessionEvents).toBe('function');
    expect(typeof Public.createDaemonSessionViewState).toBe('function');
    expect(Public.PENDING_PROMPT_ADDED_EVENT).toBe(PENDING_PROMPT_ADDED_EVENT);
    expect(Public.PENDING_PROMPT_STARTED_EVENT).toBe(
      PENDING_PROMPT_STARTED_EVENT,
    );
    expect(Public.PENDING_PROMPT_COMPLETED_EVENT).toBe(
      PENDING_PROMPT_COMPLETED_EVENT,
    );
    expect(Public.SWARM_UPDATED_EVENT).toBe(SWARM_UPDATED_EVENT);
    expect(DaemonPublic.SWARM_UPDATED_EVENT).toBe(SWARM_UPDATED_EVENT);
    const swarmQuery: DaemonSessionSwarmQuery = {
      swarmId: 'sw-1',
      sinceSeq: 0,
      etag: 'etag-1',
      rosterKey: 'rk-1',
    };
    const swarmResp: DaemonSessionSwarmResponse = {
      state: 'not_found',
      unchanged: false,
      swarm: null,
    };
    const swarmEvt: DaemonSwarmUpdatedEvent = {
      id: 1,
      v: 1,
      type: SWARM_UPDATED_EVENT,
      data: { sessionId: 's-1', swarmId: 'sw-1', head: 2, revision: 3 },
    };
    expect(swarmQuery.swarmId).toBe('sw-1');
    expect(swarmResp.state).toBe('not_found');
    expect(asKnownDaemonEvent(swarmEvt)).toBe(swarmEvt);
    expectTypeOf<DaemonSessionSwarmSnapshotResponse>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmUnchangedResponse>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmNotFoundResponse>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmBoardMessage>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmMember>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmPlan>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmSummary>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmBoardMessageType>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmReasoningEffort>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmWorkflowRunStatus>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmWorkflowRunUsage>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmUsageLedger>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmDreamStatus>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmDreamResult>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmActivateBudget>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmKvCacheWarmingConfig>().not.toBeNever();
    expectTypeOf<DaemonSessionSwarmDreamConsolidationConfig>().not.toBeNever();
    expectTypeOf<DaemonSwarmUpdatedData>().not.toBeNever();
    expectTypeOf<DaemonUiSessionSwarmUpdatedEvent>().not.toBeNever();
    // F2 (#4175 commit 6 review fix — claude-opus-4-7 W121): pin
    // `isWorkspaceScopedBudgetEvent` to the SDK public surface. PR
    // description + event JSDoc tell consumers to use this helper to
    // branch on `scope === 'workspace'`; without this pinning the
    // export could silently drop on a future barrel reshuffle (same
    // failure mode caught for PR-21 auth surface).
    expect(typeof Public.isWorkspaceScopedBudgetEvent).toBe('function');
    expect('projectChatRecordsToDaemonTranscript' in Public).toBe(false);
    expect(Public.STANDALONE_SESSIONS_CAPABILITY).toBe(
      'standalone_sessions_v1',
    );
    expect(Public.STANDALONE_SESSION_OPTIONS_CAPABILITY).toBe(
      'standalone_session_options_v1',
    );
    expect(Public.SESSION_PR_REFRESH_CAPABILITY).toBe('session_pr_refresh');
    expect(Public.SESSION_PR_ACTIONS_CAPABILITY).toBe('session_pr_actions');
    expect(Public.SESSION_PR_MERGE_CAPABILITY).toBe('session_pr_merge');
    expect(typeof Public.isStandaloneSessionNotFoundError).toBe('function');
    expect(typeof Public.isStandaloneCreationOutcomeUnknown).toBe('function');
    expect(typeof Public.DaemonStandaloneProtocolError).toBe('function');
    expect(typeof Public.DaemonStandaloneCreationOutcomeUnknownError).toBe(
      'function',
    );
  });

  it('exports standalone session SDK types from the package entry', () => {
    expectTypeOf<CreateStandaloneSessionOptions>().not.toBeNever();
    expectTypeOf<RestoreStandaloneSessionRequest>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSession>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionOptions>().not.toBeNever();
    expectTypeOf<DaemonRestoredStandaloneSession>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionSummary>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionLookup>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionListOptions>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionListPage>().not.toBeNever();
    expectTypeOf<DaemonStandaloneDirectoryResult>().not.toBeNever();
    expectTypeOf<DaemonStandaloneMetadataResult>().not.toBeNever();
    expectTypeOf<DaemonArchiveStandaloneSessionsResult>().not.toBeNever();
    expectTypeOf<DaemonUnarchiveStandaloneSessionsResult>().not.toBeNever();
    expectTypeOf<DaemonDeleteStandaloneSessionsResult>().not.toBeNever();
    expectTypeOf<DaemonStandaloneBatchError>().not.toBeNever();
    expectTypeOf<DaemonStandaloneFields>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionCreating>().not.toBeNever();
    expectTypeOf<DaemonStandaloneWorkingDirectory>().not.toBeNever();
    expectTypeOf<DaemonStandaloneCreationRecovery>().not.toBeNever();
    expectTypeOf<DaemonSessionRestoreStrategy>().not.toBeNever();
    expectTypeOf<DaemonSessionTurnIndexEntry>().not.toBeNever();
    expectTypeOf<DaemonSessionTurnIndexPage['chapters']>().toEqualTypeOf<
      DaemonSessionTurnChapter[] | undefined
    >();
    expectTypeOf<DaemonSessionTurnIndexPage['bookmarks']>().toEqualTypeOf<
      DaemonSessionTurnBookmark[] | undefined
    >();
    expectTypeOf<DaemonSessionTurnBookmarksResult['bookmarks']>().toEqualTypeOf<
      DaemonSessionTurnBookmark[]
    >();
    expectTypeOf<
      DaemonSessionTurnChapterTitleRequest['chapterTimeZone']
    >().toEqualTypeOf<string>();
    expectTypeOf<DaemonSessionTurnIndexPageOptions>().not.toBeNever();
  });

  it('exports session agent types from the package entry', () => {
    expectTypeOf<DaemonSessionAgentsStatus>().not.toBeNever();
    expectTypeOf<DaemonAgentTrace>().not.toBeNever();
    expectTypeOf<DaemonAgentTraceNode>().not.toBeNever();
  });

  it('round-trips a raw DaemonEvent through the public narrow helper', () => {
    // Pin the user-facing contract: `import { asKnownDaemonEvent }
    // from '@qwen-code/sdk'` must work end-to-end via the published
    // entry, not just exist as a re-export inside src/daemon/index.ts.
    const evt: DaemonEvent = {
      id: 1,
      v: 1,
      type: 'model_switched',
      data: { sessionId: 'sess-1', modelId: 'qwen-plus' },
    };
    const narrowed = Public.asKnownDaemonEvent(evt);
    if (narrowed?.type === 'model_switched') {
      expect(narrowed.data.modelId).toBe('qwen-plus');
    } else {
      expect.fail('expected typed model_switched');
    }
  });

  it('exposes the typed event schema types at the public entry (compile-time)', () => {
    // The type-only imports at the top of this file would fail to
    // compile if any of these names were absent from src/index.ts.
    // The runtime expectations below document the surface set the
    // SDK promises to ship and give tooling that ignores type-only
    // imports a runtime assertion trail.
    expectTypeOf<KnownDaemonEvent>().not.toBeNever();
    expectTypeOf<DaemonSessionEvent>().not.toBeNever();
    expectTypeOf<DaemonControlEvent>().not.toBeNever();
    expectTypeOf<DaemonStreamLifecycleEvent>().not.toBeNever();
    expectTypeOf<DaemonSessionViewState>().not.toBeNever();
    expectTypeOf<DaemonKnownEventType>().not.toBeNever();
    expectTypeOf<DaemonEventEnvelope<'foo', { x: 1 }>>().not.toBeNever();

    expectTypeOf<DaemonSessionUpdateEvent>().not.toBeNever();
    expectTypeOf<DaemonPermissionRequestEvent>().not.toBeNever();
    expectTypeOf<DaemonPermissionResolvedEvent>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptAddedEvent>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptStartedEvent>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptCompletedEvent>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptEvent>().not.toBeNever();
    expectTypeOf<DaemonModelSwitchedEvent>().not.toBeNever();
    expectTypeOf<DaemonModelSwitchFailedEvent>().not.toBeNever();
    expectTypeOf<DaemonSessionDiedEvent>().not.toBeNever();
    expectTypeOf<DaemonSessionRecordingDegradedEvent>().not.toBeNever();
    expectTypeOf<DaemonClientEvictedEvent>().not.toBeNever();
    expectTypeOf<DaemonHistoryTruncatedEvent>().not.toBeNever();
    expectTypeOf<DaemonStreamErrorEvent>().not.toBeNever();

    expectTypeOf<DaemonSessionUpdateData>().not.toBeNever();
    expectTypeOf<DaemonPermissionRequestData>().not.toBeNever();
    expectTypeOf<DaemonPermissionResolvedData>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptAddedData>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptStartedData>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptCompletedData>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptSummary>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptsResult>().not.toBeNever();
    expectTypeOf<DaemonModelSwitchedData>().not.toBeNever();
    expectTypeOf<DaemonModelSwitchFailedData>().not.toBeNever();
    expectTypeOf<DaemonSessionDiedData>().not.toBeNever();
    expectTypeOf<DaemonSessionRecordingDegradedData>().not.toBeNever();
    expectTypeOf<DaemonClientEvictedData>().not.toBeNever();
    expectTypeOf<DaemonChannelSelection>().not.toBeNever();
    expectTypeOf<DaemonChannelDelivery>().not.toBeNever();
    expectTypeOf<DaemonChannelNotifyRequest>().not.toBeNever();
    expectTypeOf<DaemonChannelNotifyResult>().not.toBeNever();
    expectTypeOf<DaemonChannelPairingApprovalsSnapshot>().not.toBeNever();
    expectTypeOf<DaemonChannelPairingSubject>().not.toBeNever();
    expectTypeOf<DaemonChannelPairingRevocationRequest>().not.toBeNever();
    expectTypeOf<DaemonChannelPairingRevocationResult>().not.toBeNever();
    expectTypeOf<DaemonChannelDeliveryErrorCode>().not.toBeNever();
    expectTypeOf<DaemonChannelDeliveryResultData>().not.toBeNever();
    expectTypeOf<DaemonChannelDeliveryResultEvent>().not.toBeNever();
    expectTypeOf<DaemonChannelControlTransition>().not.toBeNever();
    expectTypeOf<DaemonChannelControlState>().not.toBeNever();
    expectTypeOf<DaemonChannelSetResult>().not.toBeNever();
    expectTypeOf<DaemonChannelStartupFailure>().not.toBeNever();
    expectTypeOf<DaemonChannelStartupAttemptFailure>().not.toBeNever();
    expectTypeOf<DaemonChannelStopResult>().not.toBeNever();
    expectTypeOf<DaemonChannelWorkerStartErrorResponse>().not.toBeNever();
    expectTypeOf<DaemonChannelStartupFailure>().toEqualTypeOf<DaemonEntryChannelStartupFailure>();
    expectTypeOf<DaemonChannelStartupAttemptFailure>().toEqualTypeOf<DaemonEntryChannelStartupAttemptFailure>();
    expectTypeOf<DaemonChannelWorkerStartErrorResponse>().toEqualTypeOf<DaemonEntryChannelWorkerStartErrorResponse>();
    expectTypeOf<DaemonHistoryTruncatedData>().not.toBeNever();
    expectTypeOf<DaemonStreamErrorData>().not.toBeNever();
    expectTypeOf<DaemonPermissionOption>().not.toBeNever();
    expectTypeOf<DaemonLspServerStatus>().not.toBeNever();
    expectTypeOf<DaemonSessionLspStatus>().not.toBeNever();
    expectTypeOf<DaemonSessionResourcesStatus>().toEqualTypeOf<DaemonEntrySessionResourcesStatus>();
    expectTypeOf<DaemonTrustChangeRequestedData>().not.toBeNever();
    expectTypeOf<DaemonTrustChangeRequestedEvent>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustChangeRequest>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustChangeResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustDesiredState>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustLevel>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustSource>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustState>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustStatus>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceUpdate>().toEqualTypeOf<{
      displayName: string | null;
    }>();
    expectTypeOf<DaemonVoiceAudioInput>().not.toBeNever();
    expectTypeOf<DaemonVoiceMode>().not.toBeNever();
    expectTypeOf<DaemonVoiceModelDescriptor>().not.toBeNever();
    expectTypeOf<DaemonVoiceTransport>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceVoiceStatus>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceVoiceTranscribeOptions>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceVoiceTranscriptionResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceVoiceUpdate>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberContextMode>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberOptions>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberTask>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberTaskStatus>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryTaskStatus>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryTopic>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryForgetMatch>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryForgetOptions>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryForgetResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryForgetTask>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryDreamOptions>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryDreamResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryDreamTask>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupCompletedData>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupCompletedEvent>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupGitignoreResult>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupRequest>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupResult>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupWorkflowResult>().not.toBeNever();
    // #4175 follow-up: the recap result type lives under the daemon
    // sub-barrel and is re-exported at the top-level. Without this
    // assertion a future barrel reshuffle could silently drop the
    // result type SDK consumers need to type `client.recapSession`.
    expectTypeOf<DaemonSessionRecapResult>().not.toBeNever();
    expectTypeOf<DaemonSessionTitleSuggestionResult>().not.toBeNever();
    expectTypeOf<DaemonSessionTitleSuggestionReason>().not.toBeNever();
    expectTypeOf<DaemonSessionTitleSuggestionOptions>().not.toBeNever();
    expectTypeOf<DaemonModRow>().not.toBeNever();
    expectTypeOf<DaemonModRowAnswer>().not.toBeNever();
    expectTypeOf<DaemonModLogEvent>().not.toBeNever();
    expect(typeof Public.DaemonClient.prototype.setUserSkillsActivation).toBe(
      'function',
    );
    expectTypeOf<
      Awaited<ReturnType<DaemonClient['setUserSkillsActivation']>>
    >().toEqualTypeOf<DaemonUserSkillsActivationResult>();
    expectTypeOf<
      Parameters<DaemonClient['setUserSkillsActivation']>[1]
    >().toEqualTypeOf<DaemonUserSkillActivation>();
    expectTypeOf<DaemonLspServerStatus>().not.toBeNever();
    expectTypeOf<DaemonSessionLspStatus>().not.toBeNever();
    // Batch Skill toggle surface: type-only imports are erased at vitest
    // runtime, so the prototype check is the fence that actually executes
    // here; the shape assertions pin the contract for any tsc pass.
    expect(typeof Public.DaemonClient.prototype.setWorkspaceSkillsEnabled).toBe(
      'function',
    );
    expectTypeOf<
      Awaited<ReturnType<DaemonClient['setWorkspaceSkillsEnabled']>>
    >().toEqualTypeOf<DaemonSkillBatchToggleResult>();
    expectTypeOf<DaemonSkillBatchToggleItem>().toEqualTypeOf<{
      skillName: string;
      enabled: boolean;
      changed: boolean;
    }>();
    expectTypeOf<DaemonSkillBatchToggleError>().toEqualTypeOf<{
      skillName: string;
      code: DaemonSkillBatchToggleErrorCode;
      error: string;
      reason?: 'not_user_invocable' | 'inactive_extension' | 'locked';
      lockedScope?: 'system' | 'user' | 'systemDefaults';
    }>();
    expect(
      typeof Public.DaemonClient.prototype.setExtensionDefaultActivations,
    ).toBe('function');
    expect(
      typeof Public.WorkspaceDaemonClient.prototype.setExtensionActivations,
    ).toBe('function');
    expectTypeOf<
      Awaited<ReturnType<DaemonClient['setExtensionDefaultActivations']>>
    >().toEqualTypeOf<ExtensionMutationResponse>();
    expectTypeOf<
      Awaited<ReturnType<WorkspaceDaemonClient['setExtensionActivations']>>
    >().toEqualTypeOf<ExtensionMutationResponse>();
    expectTypeOf<
      Parameters<DaemonClient['setExtensionDefaultActivations']>
    >().toEqualTypeOf<
      [
        extensionNames: readonly string[],
        state: 'enabled' | 'disabled',
        clientId?: string,
      ]
    >();
    expectTypeOf<
      Parameters<WorkspaceDaemonClient['setExtensionActivations']>
    >().toEqualTypeOf<
      [
        extensionNames: readonly string[],
        state: ExtensionWorkspaceBatchActivationState,
        clientId?: string,
      ]
    >();
    expectTypeOf<ExtensionWorkspaceBatchActivationState>().toEqualTypeOf<
      'enabled' | 'disabled' | 'inherit'
    >();
    expectTypeOf<ExtensionDefaultActivationBatchItem>().toEqualTypeOf<{
      name: string;
      defaultActivation: 'enabled' | 'disabled';
    }>();
    expectTypeOf<ExtensionWorkspaceActivationBatchItem>().toEqualTypeOf<{
      name: string;
      workspaceActivation: 'enabled' | 'disabled' | null;
      effectiveActivation: 'enabled' | 'disabled';
    }>();
    expectTypeOf<
      NonNullable<
        NonNullable<
          Awaited<ReturnType<DaemonClient['extensionOperation']>>['result']
        >['results']
      >
    >().toEqualTypeOf<
      Array<
        | ExtensionDefaultActivationBatchItem
        | ExtensionWorkspaceActivationBatchItem
      >
    >();
    // `GET /daemon/status` report surface (PR 5174 client coverage): the
    // envelope plus the sub-shapes UI dashboards need to type against.
    expectTypeOf<DaemonStatusReport>().not.toBeNever();
    expectTypeOf<DaemonStatusHealthReport>().not.toBeNever();
    expectTypeOf<DaemonStatusReport['detail']>().toEqualTypeOf<
      'summary' | 'full'
    >();
    expectTypeOf<DaemonStatusRequestOptions>().toEqualTypeOf<{
      includeMetrics?: boolean;
      metricsSince?: number;
      workspace?: string;
    }>();
    const detailVar = 'summary' as DaemonStatusReportDetail;
    const typedClient = {
      daemonStatus: async () => ({}) as DaemonStatusReport,
    } as unknown as DaemonClient;
    expectTypeOf(typedClient.daemonStatus(detailVar)).toEqualTypeOf<
      Promise<DaemonStatusReport>
    >();
    expectTypeOf(typedClient.daemonStatus('health')).toEqualTypeOf<
      Promise<DaemonStatusHealthReport>
    >();
    expectTypeOf<DaemonLogMode>().not.toBeNever();
    expectTypeOf<DaemonLogHealth>().not.toBeNever();
    expectTypeOf<DaemonLogIssue>().not.toBeNever();
    expectTypeOf<DaemonLogEntry>().toEqualTypeOf<DaemonPublic.DaemonLogEntry>();
    expectTypeOf<DaemonLogEntryLevel>().toEqualTypeOf<DaemonPublic.DaemonLogEntryLevel>();
    expectTypeOf<DaemonLogLevelFilter>().toEqualTypeOf<DaemonPublic.DaemonLogLevelFilter>();
    expectTypeOf<DaemonLogsQuery>().toEqualTypeOf<DaemonPublic.DaemonLogsQuery>();
    expectTypeOf<DaemonLogsResponse>().toEqualTypeOf<DaemonPublic.DaemonLogsResponse>();
    expectTypeOf<DaemonLogsUnavailableReason>().toEqualTypeOf<DaemonPublic.DaemonLogsUnavailableReason>();
    expectTypeOf<
      Extract<DaemonLogsResponse, { available: false }>['reason']
    >().toEqualTypeOf<DaemonLogsUnavailableReason>();
    expectTypeOf<
      DaemonStatusReport['limits']['compactedReplayMaxBytes']
    >().toEqualTypeOf<number>();
    expectTypeOf<
      Pick<
        DaemonStatusReport['limits'],
        | 'acpPreAttachMaxFramesPerStream'
        | 'acpPreAttachMaxFramesPerConnection'
        | 'acpPreAttachMaxFramesGlobal'
        | 'acpPreAttachMaxPayloadBytesPerConnection'
        | 'acpPreAttachMaxPayloadBytesGlobal'
      >
    >().toEqualTypeOf<{
      acpPreAttachMaxFramesPerStream?: number | null;
      acpPreAttachMaxFramesPerConnection?: number | null;
      acpPreAttachMaxFramesGlobal?: number | null;
      acpPreAttachMaxPayloadBytesPerConnection?: number | null;
      acpPreAttachMaxPayloadBytesGlobal?: number | null;
    }>();
    expectTypeOf<
      DaemonStatusReport['limits']['acpPreAttachMaxPayloadBytesGlobal']
    >().toEqualTypeOf<number | null | undefined>();
    expectTypeOf<
      Pick<DaemonStatusReport['runtime']['transport']['acp'], 'preAttach'>
    >().toEqualTypeOf<{
      preAttach?: {
        bufferedConnectionFrames: number;
        bufferedSessionFrames: number;
        pendingDeliveryFrames: number;
        usedFrames: number;
        usedBytes: number;
        highWaterFrames: number;
        highWaterBytes: number;
        guardFailures: number;
      };
    }>();
    expectTypeOf<undefined>().toMatchTypeOf<
      DaemonStatusReport['runtime']['transport']['acp']['preAttach']
    >();
    expectTypeOf<
      Pick<
        NonNullable<DaemonStatusReport['full']>['acpConnections'][number],
        | 'bufferedConnectionFrames'
        | 'bufferedSessionFrames'
        | 'pendingDeliveryFrames'
        | 'preAttachOwnedFrames'
        | 'preAttachOwnedBytes'
      >
    >().toEqualTypeOf<{
      bufferedConnectionFrames?: number;
      bufferedSessionFrames?: number;
      pendingDeliveryFrames?: number;
      preAttachOwnedFrames?: number;
      preAttachOwnedBytes?: number;
    }>();
    expectTypeOf<
      NonNullable<
        DaemonStatusReport['full']
      >['acpConnections'][number]['preAttachOwnedFrames']
    >().toEqualTypeOf<number | undefined>();
    const legacyAcpConnections: NonNullable<
      DaemonStatusReport['full']
    >['acpConnections'] = [{}];
    expect(legacyAcpConnections).toHaveLength(1);
    expectTypeOf<
      NonNullable<
        DaemonStatusReport['full']
      >['acpConnections'][number]['connectionIdPrefix']
    >().toEqualTypeOf<string | undefined>();
    expectTypeOf<undefined>().toMatchTypeOf<
      NonNullable<DaemonStatusReport['full']>['acpMounts']
    >();
    expectTypeOf<
      NonNullable<
        NonNullable<DaemonStatusReport['full']>['acpMounts']
      >[number]['preAttachGuardFailures']
    >().toEqualTypeOf<number>();
    expectTypeOf<DaemonStatusReport['daemon']>().toMatchTypeOf<{
      runId?: string;
      logMode?: DaemonLogMode;
      logHealth?: DaemonLogHealth;
      logIssues?: readonly DaemonLogIssue[];
      logDroppedRecords?: number;
      logDroppedBytes?: number;
    }>();
    expectTypeOf<DaemonStatusReportDetail>().not.toBeNever();
    expectTypeOf<DaemonStatusReportIssue>().not.toBeNever();
    expectTypeOf<DaemonStatusReportLevel>().not.toBeNever();
    expectTypeOf<DaemonStatusReportSection>().not.toBeNever();
    expectTypeOf<DaemonStatusReportSession>().not.toBeNever();
  });

  it('exposes batched session catalogs at the public entry', () => {
    expect(typeof Public.DaemonClient.prototype.listSessionsCatalog).toBe(
      'function',
    );
    expectTypeOf<DaemonSessionCatalogWorkspace>().toEqualTypeOf<{
      workspace: string;
      cursor?: string;
      etag?: string;
    }>();
    expectTypeOf<Public.DaemonSessionListPageOptions['sortBy']>().toEqualTypeOf<
      | 'updatedAt'
      | 'lastUserPromptAt'
      | 'recencyAt'
      | 'createdAt'
      | 'archivedAt'
      | 'alphabetical'
      | undefined
    >();
    expectTypeOf<DaemonStandaloneSessionListOptions['sortBy']>().toEqualTypeOf<
      Public.DaemonSessionListPageOptions['sortBy']
    >();
    expectTypeOf<DaemonSessionCatalogRequest>().toEqualTypeOf<{
      workspaces: 'all' | DaemonSessionCatalogWorkspace[];
      options?: Omit<
        Public.DaemonSessionListPageOptions,
        'cursor' | 'liveOnly'
      >;
      includeGroups?: boolean;
    }>();
    expectTypeOf<DaemonSessionCatalogPage>().toEqualTypeOf<{
      sessions: Public.DaemonSessionSummary[];
      nextCursor?: string;
      liveMergeFailed?: boolean;
      truncated?: boolean;
      workspace: string;
      workspaceId: string;
      cwd: string;
      groups?: Public.DaemonSessionGroupCatalog;
      etag?: string;
    }>();
    expectTypeOf<DaemonSessionCatalogNotModified>().toEqualTypeOf<{
      workspace: string;
      workspaceId: string;
      cwd: string;
      ok: true;
      status: 304;
      notModified: true;
      etag: string;
    }>();
    expectTypeOf<DaemonSessionCatalogError>().toEqualTypeOf<{
      workspace: string;
      workspaceId?: string;
      cwd?: string;
      error: { code: string; message: string; status: number };
    }>();
    expectTypeOf<DaemonSessionCatalogResult>().toEqualTypeOf<{
      workspaces: Array<
        | DaemonSessionCatalogPage
        | DaemonSessionCatalogNotModified
        | DaemonSessionCatalogError
      >;
    }>();
    expectTypeOf<DaemonClient['listSessionsCatalog']>().toEqualTypeOf<
      (
        request: DaemonSessionCatalogRequest,
        opts?: { signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<DaemonSessionCatalogResult>
    >();
  });

  it('parses every kind of background turn a daemon emits', () => {
    // A consumer built against an older SDK would reject a kind it has
    // never seen and lose the turn, so every kind the daemon can emit has
    // to be listed here as well as in the type.
    for (const kind of [
      'agent',
      'monitor',
      'shell',
      'workflow',
      'peer',
    ] as const) {
      expect(
        Public.parseDaemonBackgroundTurn({
          turnId: 't1',
          taskId: 'k1',
          kind,
          startedAt: 1,
        }),
      ).toMatchObject({ kind });
    }
    expect(
      Public.parseDaemonBackgroundTurn({
        turnId: 't1',
        taskId: 'k1',
        kind: 'something-else',
        startedAt: 1,
      }),
    ).toBeUndefined();
  });

  it('exposes the workspace session live-state surface at the public entry', () => {
    expect(typeof Public.parseDaemonBackgroundTurn).toBe('function');
    // The prototype checks execute under vitest (type-only imports are
    // erased). The type shape assertions pin the wire contract via the
    // package typecheck, which compiles this file through
    // tsconfig.test-fence.json — the default tsconfig excludes test/.
    expect(
      typeof Public.DaemonClient.prototype.getWorkspaceSessionLiveState,
    ).toBe('function');
    expect(
      typeof Public.WorkspaceDaemonClient.prototype.getSessionLiveState,
    ).toBe('function');
    expectTypeOf<DaemonSessionCatalogVersion>().toEqualTypeOf<{
      generation: string;
      revision: number;
    }>();
    expectTypeOf<DaemonSessionLiveState>().toEqualTypeOf<{
      sessionId: string;
      clientCount: number;
      hasActivePrompt: boolean;
      activeWorkState?: 'active' | 'idle' | 'unknown' | 'unsupported';
      backgroundTurn?: Public.DaemonBackgroundTurn;
      retryStatus?: Public.DaemonSessionRetryStatus;
      hasRunningBackgroundTasks?: boolean;
      isWaitingForPermission: boolean;
      isWaitingForUserQuestion: boolean;
      hasTurnError?: boolean;
      updatedAt?: string;
      recencyAt?: string;
    }>();
    expectTypeOf<DaemonWorkspaceSessionLiveState>().toEqualTypeOf<{
      v: 1;
      catalogVersion: DaemonSessionCatalogVersion;
      sessions: DaemonSessionLiveState[];
    }>();
    expect(typeof Public.DaemonClient.prototype.getSessionsLiveState).toBe(
      'function',
    );
    expectTypeOf<DaemonSessionLiveStateBatchRequest>().toEqualTypeOf<{
      workspaces: string[];
    }>();
    expectTypeOf<DaemonSessionLiveStateBatchSnapshot>().toEqualTypeOf<{
      workspace: string;
      workspaceId: string;
      cwd: string;
      v: 1;
      catalogVersion: DaemonSessionCatalogVersion;
      sessions: DaemonSessionLiveState[];
    }>();
    expectTypeOf<DaemonSessionLiveStateBatchError>().toEqualTypeOf<{
      workspace: string;
      workspaceId?: string;
      cwd?: string;
      error: { code: string; message: string; status: number };
    }>();
    expectTypeOf<DaemonSessionLiveStateBatchResult>().toEqualTypeOf<{
      workspaces: Array<
        DaemonSessionLiveStateBatchSnapshot | DaemonSessionLiveStateBatchError
      >;
    }>();
    expectTypeOf<DaemonClient['getSessionsLiveState']>().toEqualTypeOf<
      (
        request: DaemonSessionLiveStateBatchRequest,
        opts?: { signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<DaemonSessionLiveStateBatchResult>
    >();
  });

  it('exposes the restart recovery batch surface', () => {
    expect(typeof Public.DaemonClient.prototype.getRestartRecoveries).toBe(
      'function',
    );
    expect(typeof Public.DaemonClient.prototype.continueRestartRecoveries).toBe(
      'function',
    );
    expect(typeof Public.DaemonClient.prototype.dismissRestartRecoveries).toBe(
      'function',
    );
    expectTypeOf<DaemonRestartRecoveryBatchRequest>().toEqualTypeOf<{
      workspaces: string[];
      sinceMs?: number;
    }>();
    expectTypeOf<DaemonRestartRecoveryContinueRequest>().toEqualTypeOf<{
      sessions: Array<{ workspace: string; sessionId: string }>;
      confirmToolTurn?: boolean;
    }>();
    expectTypeOf<DaemonRestartRecoveryDismissRequest>().toEqualTypeOf<{
      sessions: Array<{ workspace: string; sessionId: string }>;
    }>();
    expectTypeOf<DaemonRestartRecoveryDismissResult['status']>().toEqualTypeOf<
      'dismissed' | 'already_settled' | 'rejected' | 'error'
    >();
    expectTypeOf<DaemonClient['dismissRestartRecoveries']>().toEqualTypeOf<
      (
        request: DaemonRestartRecoveryDismissRequest,
        opts?: { signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<DaemonRestartRecoveryDismissBatchResult>
    >();
    expectTypeOf<DaemonRestartRecoveryContinueResult['status']>().toEqualTypeOf<
      | 'accepted'
      | 'not_continuable'
      | 'confirmation_required'
      | 'rejected'
      | 'error'
    >();
    expectTypeOf<DaemonRestartRecoveryContinueResult['reason']>().toEqualTypeOf<
      'restore_in_progress' | 'awaiting_abandoned_cleanup' | undefined
    >();
    expectTypeOf<
      DaemonRestartRecoveryContinueResult['retryable']
    >().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<
      DaemonRestartRecoveryContinueResult['retryAfterSeconds']
    >().toEqualTypeOf<number | undefined>();
    expectTypeOf<DaemonClient['getRestartRecoveries']>().toEqualTypeOf<
      (
        request: DaemonRestartRecoveryBatchRequest,
        opts?: { signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<DaemonRestartRecoveryBatchResult>
    >();
  });

  it('exposes the PR 21 auth device-flow surface at the public entry', () => {
    // PR #4255 fold-in 9 review thread #11: the auth surface had
    // been re-exported from `src/daemon/index.ts` but never from
    // the published `src/index.ts`, so SDK consumers got
    // `undefined` for everything except `client.auth.start()`
    // (which traveled through the already-exported `DaemonClient`).
    expect(typeof Public.DaemonAuthFlow).toBe('function');
    expect(typeof Public.reduceDaemonAuthEvent).toBe('function');
    expect(typeof Public.reduceDaemonAuthEvents).toBe('function');
    expect(typeof Public.createDaemonAuthState).toBe('function');
    expect(typeof Public.DEVICE_FLOW_EXPIRY_GRACE_MS).toBe('number');
  });

  it('mirrors the T2.9 errorKind additions in DAEMON_ERROR_KINDS (issue #4514)', () => {
    // The SDK-side `DAEMON_ERROR_KINDS` is hand-mirrored from the
    // serve-side `SERVE_ERROR_KINDS` in `acp-bridge/src/status.ts`.
    // T2.9 added two kinds (`prompt_deadline_exceeded` for the
    // POST /session/:id/prompt 504, `writer_idle_timeout` for the
    // terminal SSE client_evicted frame). Lock them so a future PR
    // that bumps the serve list without touching the SDK list fails
    // here instead of shipping a typed-on-server-but-unknown-on-SDK
    // mismatch.
    expect(Public.DAEMON_ERROR_KINDS).toContain('prompt_deadline_exceeded');
    expect(Public.DAEMON_ERROR_KINDS).toContain('writer_idle_timeout');
    expect(Public.DAEMON_ERROR_KINDS).toContain('restore_timeout');
  });
});

describe('mcp_server_added event drift insurance', () => {
  it('is exported in DAEMON_KNOWN_EVENT_TYPE_VALUES', () => {
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain('mcp_server_added');
  });

  it('asKnownDaemonEvent returns the right discriminator', () => {
    const evt: DaemonEvent = {
      v: 1,
      type: 'mcp_server_added',
      data: {
        name: 'echo',
        transport: 'stdio',
        replaced: false,
        shadowedSettings: false,
        toolCount: 3,
        originatorClientId: 'client-1',
      },
    };
    const known = asKnownDaemonEvent(evt);
    expect(known?.type).toBe('mcp_server_added');
    if (known?.type === 'mcp_server_added') {
      expect(known.data.name).toBe('echo');
      expect(known.data.transport).toBe('stdio');
      expect(known.data.replaced).toBe(false);
      expect(known.data.shadowedSettings).toBe(false);
      expect(known.data.toolCount).toBe(3);
      expect(known.data.originatorClientId).toBe('client-1');
    }
  });
});

describe('mcp_server_removed event drift insurance', () => {
  it('is exported in DAEMON_KNOWN_EVENT_TYPE_VALUES', () => {
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain('mcp_server_removed');
  });

  it('asKnownDaemonEvent returns the right discriminator', () => {
    const evt: DaemonEvent = {
      v: 1,
      type: 'mcp_server_removed',
      data: {
        name: 'echo',
        wasShadowingSettings: true,
        originatorClientId: 'client-2',
      },
    };
    const known = asKnownDaemonEvent(evt);
    expect(known?.type).toBe('mcp_server_removed');
    if (known?.type === 'mcp_server_removed') {
      expect(known.data.name).toBe('echo');
      expect(known.data.wasShadowingSettings).toBe(true);
      expect(known.data.originatorClientId).toBe('client-2');
    }
  });
});

describe('sub_session_prepare event drift insurance (#19254)', () => {
  it('is exported in DAEMON_KNOWN_EVENT_TYPE_VALUES', () => {
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain('sub_session_prepare');
  });

  it('asKnownDaemonEvent returns the right discriminator', () => {
    const evt: DaemonEvent = {
      v: 1,
      type: 'sub_session_prepare',
      data: {
        sessionId: 'parent-1',
        requestId: 'req-99',
        parentSessionId: 'parent-1',
        childSessionId: 'child-1',
        workspaceCwd: '/ws/child',
        parentWorkspaceCwd: '/ws/parent',
      },
    };
    const known = asKnownDaemonEvent(evt);
    expect(known?.type).toBe('sub_session_prepare');
    if (known?.type === 'sub_session_prepare') {
      expect(known.data.requestId).toBe('req-99');
      expect(known.data.parentSessionId).toBe('parent-1');
      expect(known.data.childSessionId).toBe('child-1');
      expect(known.data.workspaceCwd).toBe('/ws/child');
      expect(known.data.parentWorkspaceCwd).toBe('/ws/parent');
    }
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'sub_session_prepare',
        data: { sessionId: 'parent-1', requestId: 'req-99' },
      }),
    ).toBeUndefined();
  });
});

describe('runtime MCP add/remove SDK types', () => {
  it('request type compiles', () => {
    const req: DaemonRuntimeMcpAddRequest = {
      name: 'echo',
      config: {
        command: 'node',
        args: ['echo.js'],
        type: 'stdio',
        appResourceMaxBytes: 4_194_304,
        appResourceTimeoutMs: 30_000,
      },
      displayName: 'Echo Server',
    };
    expect(req.name).toBe('echo');
  });

  it('add result has right shape', () => {
    const res: DaemonRuntimeMcpAddResult = {
      name: 'echo',
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 0,
      originatorClientId: 'client-x',
    };
    expect(res.replaced).toBe(false);
  });

  it('add soft-refuse has right shape', () => {
    const res: DaemonRuntimeMcpAddResult = {
      name: 'echo',
      skipped: true,
      reason: 'budget_warning_only',
    };
    expect(res.skipped).toBe(true);
  });

  it('remove result has right shape', () => {
    const res: DaemonRuntimeMcpRemoveResult = {
      name: 'echo',
      removed: true,
      wasShadowingSettings: false,
      originatorClientId: 'client-x',
    };
    expect(res.removed).toBe(true);
  });
});

describe('daemon UI debug-reason public surface', () => {
  it('pins the union shipped by @qwen-code/sdk/daemon', () => {
    // A type-only guard would not hold here: vitest transpiles through
    // esbuild, which erases `export type` without checking it, and this
    // package's tsconfig excludes `test/`, so nothing type-checks this file.
    // The union therefore ships as a closed enum value — matching
    // DAEMON_ERROR_KINDS and friends — and the runtime assertion below is
    // what actually fails if the re-export is dropped or the members drift.
    expect(DAEMON_UI_DEBUG_REASONS).toEqual([
      'unrecognized_event',
      'unrecognized_session_update',
      'malformed_payload',
    ]);
    expectTypeOf<DaemonEntryUiDebugReason>().toEqualTypeOf<
      'unrecognized_event' | 'unrecognized_session_update' | 'malformed_payload'
    >();
  });
});

describe('unrecognized-diagnostic sidechannel public surface (#8823)', () => {
  it('pins the routed reason subset as a runtime value', () => {
    // Same esbuild-erasure hazard as DAEMON_UI_DEBUG_REASONS: the router
    // keys on this array at runtime, so it must ship as a value, and the
    // subset must stay inside the parent union.
    expect(DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS).toEqual([
      'unrecognized_event',
      'unrecognized_session_update',
    ]);
    for (const reason of DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS) {
      expect(DAEMON_UI_DEBUG_REASONS).toContain(reason);
    }
    expectTypeOf<DaemonEntryUnrecognizedDiagnosticReason>().toEqualTypeOf<
      'unrecognized_event' | 'unrecognized_session_update'
    >();
  });

  it('routes every unrecognized_*-prefixed debug reason (#8823)', () => {
    // Membership is what the router tests, but Web Shell hides debug blocks
    // by the `unrecognized_` prefix — so any reason added to
    // DAEMON_UI_DEBUG_REASONS under that prefix must join the routed
    // subset, otherwise those frames fall through to `appendStatusBlock`
    // (finalizing the streaming block, consuming the maxBlocks budget)
    // while renderers hide the resulting block: the #8823 symptoms,
    // invisible until usage-loss reports arrive.
    for (const reason of DAEMON_UI_DEBUG_REASONS) {
      if (!reason.startsWith('unrecognized_')) continue;
      expect(DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS).toContain(reason);
    }
  });

  it('reaches the selector and the cap through the daemon entry', () => {
    // The PR's Risk & Scope points adapters at `@qwen-code/sdk/daemon`; an
    // export missing from the barrel is a compile error for every consumer,
    // so pin reachability the way DAEMON_UI_DEBUG_REASONS is pinned.
    expect(typeof selectUnrecognizedDiagnostics).toBe('function');
    expect(UNRECOGNIZED_DIAGNOSTICS_LIMIT).toBe(50);
    expectTypeOf<DaemonEntryUnrecognizedDiagnostic>().toHaveProperty(
      'debugReason',
    );
  });
});

describe('task executionMode guard public surface', () => {
  it('pins the fail-closed literal whitelist at the daemon entry', () => {
    // webui's projection (`projectSubagentToolUpdate`) and the web-shell
    // adapter (`daemonToolBlockToToolCall`) both import this guard from
    // @qwen-code/sdk/daemon; a dropped re-export is a compile error for
    // them, and a widened or narrowed literal set silently re-routes live
    // vs recorded classification. Pin the runtime behavior here the way
    // DAEMON_UI_DEBUG_REASONS pins its closed union.
    expect(typeof isTaskExecutionMode).toBe('function');
    expect(isTaskExecutionMode('foreground')).toBe(true);
    expect(isTaskExecutionMode('background')).toBe(true);
    expect(isTaskExecutionMode('detached')).toBe(false);
    expect(isTaskExecutionMode('')).toBe(false);
    expect(isTaskExecutionMode(undefined)).toBe(false);
    expect(isTaskExecutionMode(42)).toBe(false);
    expect(isTaskExecutionMode({})).toBe(false);
  });
});

it('mirrors runtime.loadAdmission and runtime.metrics.slowRoutes as additive optional members', () => {
  expectTypeOf<DaemonStatusReport['runtime']['loadAdmission']>().toEqualTypeOf<
    | {
        enabled: boolean;
        overloaded: boolean;
        reason: string | null;
        loadRatio: number;
        eventLoopLagP99Ms: number;
        sampledAtMs: number;
        thresholds?: {
          loadRatioEnter: number;
          loadRatioExit: number;
          loadCorroborationEnterMs: number;
          loadCorroborationExitMs: number;
          eventLoopLagEnterMs: number;
          eventLoopLagExitMs: number;
          sustainSamples: number;
          sampleIntervalMs: number;
        };
      }
    | undefined
  >();
  expectTypeOf<
    NonNullable<DaemonStatusReport['runtime']['metrics']>['slowRoutes']
  >().toEqualTypeOf<
    | Array<{
        route: string;
        count: number;
        maxMs: number;
        avgMs: number;
        slowCount: number;
        lastSeenAtMs: number;
      }>
    | undefined
  >();
});

it('mirrors runtime.diskSpace as an additive optional member', () => {
  expectTypeOf<DaemonStatusReport['runtime']['diskSpace']>().toEqualTypeOf<
    DaemonDiskSpaceSnapshot | undefined
  >();
  expectTypeOf<
    DaemonDiskSpaceSnapshot['level']
  >().toEqualTypeOf<DaemonDiskSpaceLevel>();
  expectTypeOf<DaemonDiskSpaceSnapshot['mounts']>().toEqualTypeOf<
    readonly DaemonDiskSpaceMountSnapshot[]
  >();
  expectTypeOf<DaemonDiskSpaceMountSnapshot['sampledAtMs']>().toEqualTypeOf<
    number | undefined
  >();
  expectTypeOf<
    DaemonDiskSpaceMountSnapshot['inodesSampledAtMs']
  >().toEqualTypeOf<number | undefined>();
  expectTypeOf<DaemonDiskSpaceSnapshot['tickSampledAtMs']>().toEqualTypeOf<
    number | undefined
  >();
  expectTypeOf<DaemonDiskSpaceSnapshot['headroom']>().toEqualTypeOf<
    DaemonDiskHeadroomSummary | undefined
  >();
});

it('mirrors runtime.hostMemory as an additive optional member', () => {
  expectTypeOf<DaemonStatusReport['runtime']['hostMemory']>().toEqualTypeOf<
    DaemonHostMemorySnapshot | undefined
  >();
  expectTypeOf<
    DaemonStatusHealthReport['runtime']['hostMemory']
  >().toEqualTypeOf<DaemonHostMemorySnapshot | undefined>();
  expectTypeOf<
    DaemonHostMemorySnapshot['level']
  >().toEqualTypeOf<DaemonHostMemoryLevel>();
  expectTypeOf<
    DaemonHostMemorySnapshot['source']
  >().toEqualTypeOf<DaemonHostMemorySource>();
  expectTypeOf<
    DaemonHostMemorySnapshot['scope']
  >().toEqualTypeOf<DaemonHostMemoryScope>();
});

it('mirrors runtime.hostResources as an additive optional member', () => {
  expectTypeOf<DaemonStatusReport['runtime']['hostResources']>().toEqualTypeOf<
    DaemonHostResourceLimitsSnapshot | undefined
  >();
  expectTypeOf<
    DaemonStatusHealthReport['runtime']['hostResources']
  >().toEqualTypeOf<DaemonHostResourceLimitsSnapshot | undefined>();
  expectTypeOf<
    DaemonHostResourceLimitsSnapshot['fd']
  >().toEqualTypeOf<DaemonHostResourceFdSnapshot>();
  expectTypeOf<
    DaemonHostResourceLimitsSnapshot['inotify']
  >().toEqualTypeOf<DaemonHostResourceInotifySnapshot>();
  expectTypeOf<
    DaemonHostResourceLimitsSnapshot['processTree']
  >().toEqualTypeOf<DaemonHostResourceProcessTreeSnapshot>();
  expectTypeOf<
    DaemonHostResourceLimitsSnapshot['acpControlRpc']
  >().toEqualTypeOf<DaemonHostResourceAcpControlRpcSnapshot>();
  expectTypeOf<
    DaemonHostResourceFdSnapshot['level']
  >().toEqualTypeOf<DaemonHostResourceLevel>();
});

it('exports runtime.cleanup from the main SDK entry', () => {
  expectTypeOf<DaemonStatusReport['runtime']['cleanup']>().toEqualTypeOf<
    DaemonCleanupSnapshot | undefined
  >();
  expectTypeOf<
    NonNullable<DaemonCleanupSnapshot['lastRun']>
  >().toEqualTypeOf<DaemonCleanupLastRunSummary>();
  expectTypeOf<DaemonCleanupStatusResponse>().toEqualTypeOf<{
    categories: DaemonCleanupCategory[];
    cleanupStatus: DaemonCleanupSnapshot;
  }>();
  expectTypeOf<DaemonCleanupRunRequest>().toEqualTypeOf<{
    dryRun?: boolean;
    categories?: DaemonCleanupCategory[];
  }>();
  expectTypeOf<DaemonCleanupRunResponse>().toEqualTypeOf<{
    cleanup: DaemonCleanupReport;
    cleanupStatus: DaemonCleanupSnapshot;
  }>();
  expectTypeOf<DaemonCleanupReport['categories']>().toEqualTypeOf<
    DaemonCleanupCategoryReport[]
  >();
  expectTypeOf<
    DaemonCleanupLastRunSummary['reason']
  >().toEqualTypeOf<DaemonCleanupReason>();
});

it('mirrors runtime.nativeScanner as an additive path-free optional member', () => {
  expectTypeOf<DaemonStatusReport['runtime']['nativeScanner']>().toEqualTypeOf<
    | {
        available: boolean;
        disabled: boolean;
        sessionScanShipped: boolean;
        expectedPackage?: string;
        unavailableReason?: 'missing_package' | 'env_override' | 'retired';
        retired?: true;
        retiredReason?: string;
      }
    | undefined
  >();
});

it('mirrors runtime.channel quarantine fields as additive optional members', () => {
  expectTypeOf<DaemonStatusReport['runtime']['channel']>().toEqualTypeOf<{
    live: boolean;
    quarantinedCount?: number;
    quarantined?: DaemonStatusQuarantinedChannel[];
  }>();
});

it('exposes DaemonCapabilities.policy as an optional mediation policy namespace', () => {
  expectTypeOf<DaemonCapabilities['policy']>().toEqualTypeOf<
    DaemonCapabilitiesPolicy | undefined
  >();
  expectTypeOf<DaemonCapabilitiesPolicy['permission']>().toEqualTypeOf<
    | 'first-responder'
    | 'designated'
    | 'consensus'
    | 'local-only'
    | (string & {})
    | undefined
  >();
});

it('narrows DaemonSessionPrActivity.unresolvedReviewThreadsTruncated to literal true', () => {
  expectTypeOf<
    DaemonSessionPrActivity['unresolvedReviewThreadsTruncated']
  >().toEqualTypeOf<true | undefined>();
  const rejectedFalse: DaemonSessionPrActivity = {
    observedAt: '2026-12-09T00:00:00Z',
    unresolvedReviewThreads: 2,
    // @ts-expect-error runtime guards reject false; only true or absent is valid
    unresolvedReviewThreadsTruncated: false,
  };
  expect(rejectedFalse.observedAt).toBe('2026-12-09T00:00:00Z');
  expectTypeOf<DaemonSessionPrInfo['role']>().toEqualTypeOf<
    DaemonSessionPrRole | undefined
  >();
  expectTypeOf<DaemonSessionPrActivity['changesRequestedBy']>().toEqualTypeOf<
    string[] | undefined
  >();
  expectTypeOf<
    DaemonSessionPrActivity['unresolvedReviewThreadAuthors']
  >().toEqualTypeOf<
    DaemonSessionPrUnresolvedReviewThreadAuthor[] | undefined
  >();
});

it('exports model route health types from the published root entry', () => {
  expectTypeOf<DaemonModelHealthResponse>().not.toBeNever();
  expectTypeOf<DaemonModelRouteHealth>().not.toBeNever();
  expectTypeOf<DaemonModelRouteHealthError>().not.toBeNever();
  expectTypeOf<DaemonModelRouteHealthMetrics>().not.toBeNever();
  expectTypeOf<DaemonModelRouteHealthSource>().not.toBeNever();
  expectTypeOf<DaemonModelRouteHealthStatus>().not.toBeNever();
  expectTypeOf<DaemonProviderModelHealthInput>().not.toBeNever();
  expectTypeOf<DaemonProviderModelHealthPushResponse>().not.toBeNever();
});

it('exports workspace PR discussion contracts from the root and daemon entries', () => {
  expect(Public.WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY).toBe(
    'workspace_github_pr_discussion',
  );
  expect(DaemonPublic.WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY).toBe(
    'workspace_github_pr_discussion',
  );
  expect(Public.fetchWorkspaceGitHubPrDiscussion).toBe(
    DaemonPublic.fetchWorkspaceGitHubPrDiscussion,
  );
  expect(Public.createWorkspaceGitHubPrComment).toBe(
    DaemonPublic.createWorkspaceGitHubPrComment,
  );
  expect(Public.isDaemonGitHubPrDiscussionResponse).toBe(
    DaemonPublic.isDaemonGitHubPrDiscussionResponse,
  );
  expect(Public.isDaemonWorkspacePrCreateCommentResult).toBe(
    DaemonPublic.isDaemonWorkspacePrCreateCommentResult,
  );
  expectTypeOf<Public.DaemonGitHubPrDiscussionComment>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrDiscussionComment>();
  expectTypeOf<Public.DaemonGitHubPrReviewThreadComment>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrReviewThreadComment>();
  expectTypeOf<Public.DaemonGitHubPrReviewThread>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrReviewThread>();
  expectTypeOf<Public.DaemonGitHubPrDiscussion>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrDiscussion>();
  expectTypeOf<Public.DaemonGitHubPrDiscussionResponse>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrDiscussionResponse>();
  expectTypeOf<Public.DaemonWorkspacePrDiscussionOptions>().toEqualTypeOf<DaemonPublic.DaemonWorkspacePrDiscussionOptions>();
  expectTypeOf<Public.DaemonWorkspacePrCreateCommentRequest>().toEqualTypeOf<DaemonPublic.DaemonWorkspacePrCreateCommentRequest>();
  expectTypeOf<Public.DaemonWorkspacePrCreateCommentResult>().toEqualTypeOf<DaemonPublic.DaemonWorkspacePrCreateCommentResult>();
});

it('exports workspace PR file diff contracts from the root and daemon entries', () => {
  expect(Public.WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY).toBe(
    'workspace_github_pr_file_diff',
  );
  expect(DaemonPublic.WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY).toBe(
    'workspace_github_pr_file_diff',
  );
  expect(Public.fetchWorkspaceGitHubPrFileDiff).toBe(
    DaemonPublic.fetchWorkspaceGitHubPrFileDiff,
  );
  expect(Public.isDaemonGitHubPrFileDiffResponse).toBe(
    DaemonPublic.isDaemonGitHubPrFileDiffResponse,
  );
  expectTypeOf<Public.DaemonGitHubPrFileStatus>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrFileStatus>();
  expectTypeOf<Public.DaemonGitHubPrFileNoPatchReason>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrFileNoPatchReason>();
  expectTypeOf<Public.DaemonGitHubPrFileDiff>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrFileDiff>();
  expectTypeOf<Public.DaemonGitHubPrFileDiffResponse>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrFileDiffResponse>();
  expectTypeOf<Public.DaemonWorkspacePrFileDiffOptions>().toEqualTypeOf<DaemonPublic.DaemonWorkspacePrFileDiffOptions>();
});

it('exports workspace PR discussion action contracts from the root and daemon entries', () => {
  expect(Public.WORKSPACE_GITHUB_PR_DISCUSSION_ACTIONS_CAPABILITY).toBe(
    'workspace_github_pr_discussion_actions',
  );
  expect(DaemonPublic.WORKSPACE_GITHUB_PR_DISCUSSION_ACTIONS_CAPABILITY).toBe(
    'workspace_github_pr_discussion_actions',
  );
  expect(Public.DAEMON_GITHUB_PR_REACTION_CONTENTS).toBe(
    DaemonPublic.DAEMON_GITHUB_PR_REACTION_CONTENTS,
  );
  expect(Public.replyToWorkspaceGitHubPrReviewThread).toBe(
    DaemonPublic.replyToWorkspaceGitHubPrReviewThread,
  );
  expect(Public.setWorkspaceGitHubPrReviewThreadResolution).toBe(
    DaemonPublic.setWorkspaceGitHubPrReviewThreadResolution,
  );
  expect(Public.setWorkspaceGitHubPrReaction).toBe(
    DaemonPublic.setWorkspaceGitHubPrReaction,
  );
  expect(Public.isDaemonWorkspacePrReviewThreadReplyResult).toBe(
    DaemonPublic.isDaemonWorkspacePrReviewThreadReplyResult,
  );
  expect(Public.isDaemonWorkspacePrReviewThreadResolutionResult).toBe(
    DaemonPublic.isDaemonWorkspacePrReviewThreadResolutionResult,
  );
  expect(Public.isDaemonWorkspacePrReactionResult).toBe(
    DaemonPublic.isDaemonWorkspacePrReactionResult,
  );
  expectTypeOf<Public.DaemonGitHubPrReactionContent>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrReactionContent>();
  expectTypeOf<Public.DaemonGitHubPrReactionGroup>().toEqualTypeOf<DaemonPublic.DaemonGitHubPrReactionGroup>();
  expectTypeOf<Public.DaemonWorkspacePrReviewThreadReplyResult>().toEqualTypeOf<DaemonPublic.DaemonWorkspacePrReviewThreadReplyResult>();
  expectTypeOf<Public.DaemonWorkspacePrReviewThreadResolutionResult>().toEqualTypeOf<DaemonPublic.DaemonWorkspacePrReviewThreadResolutionResult>();
  expectTypeOf<Public.DaemonWorkspacePrReactionResult>().toEqualTypeOf<DaemonPublic.DaemonWorkspacePrReactionResult>();
});
