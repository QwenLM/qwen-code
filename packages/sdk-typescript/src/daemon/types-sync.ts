/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  HookLifecycleEvent as CoreHookLifecycleEvent,
  HookTurnPage as CoreHookTurnPage,
} from '@qwen-code/qwen-code-core/telemetry/hook-lifecycle-contract.js';
import type {
  GitHubPrDiscussionReviewDecision as CoreGitHubPrDiscussionReviewDecision,
  GitHubPrDiscussionState as CoreGitHubPrDiscussionState,
  GitHubPrRecentComment as CoreGitHubPrRecentComment,
  GitHubPrRecentCommentKind as CoreGitHubPrRecentCommentKind,
  GitHubPrThreadComment as CoreGitHubPrThreadComment,
  GitHubPrThreadSeverity as CoreGitHubPrThreadSeverity,
  GitHubPrUnresolvedThread as CoreGitHubPrUnresolvedThread,
  GitHubPrVerificationReason as CoreGitHubPrVerificationReason,
  GitHubPrVerificationReport as CoreGitHubPrVerificationReport,
  GitHubPrVerificationStatus as CoreGitHubPrVerificationStatus,
  GitHubPullRequestDiscussionSummary as CoreGitHubPullRequestDiscussionSummary,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion-summary.js';
import type {
  DaemonGitHubPrDiscussionReviewDecision,
  DaemonGitHubPrDiscussionState,
  DaemonGitHubPrSummaryRecentComment,
  DaemonGitHubPrRecentCommentKind,
  DaemonGitHubPrThreadComment,
  DaemonGitHubPrThreadSeverity,
  DaemonGitHubPrUnresolvedThread,
  DaemonGitHubPrVerificationReason,
  DaemonGitHubPrVerificationReport,
  DaemonGitHubPrVerificationStatus,
  DaemonGitHubPullRequestDiscussion,
} from './github-pr-discussion-summary.js';
import type { HookLifecycleEvent, HookTurnPage } from './ui/hook-lifecycle.js';

import type {
  BridgePendingInteractionOption,
  BridgePendingPermissionInteraction,
  BridgePendingUserQuestion,
  BridgePendingUserQuestionInteraction,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  ServeHookEntry,
  ServeWorkspaceMcpServerStatus,
  ServeWorkspaceSkillsStatus,
} from '@qwen-code/acp-bridge/status';
import type { TranscriptTimingMeta as BridgeTranscriptTimingMeta } from '@qwen-code/acp-bridge/transcriptReplay';
import type {
  DaemonTranscriptTimingMeta as ProtocolDaemonTranscriptTimingMeta,
  DaemonTranscriptToolPhaseBreakdown as ProtocolDaemonTranscriptToolPhaseBreakdown,
} from '@qwen-code/sdk-protocol';
import type {
  DaemonTranscriptTimingMeta as DaemonEntryTranscriptTimingMeta,
  DaemonTranscriptToolPhaseBreakdown as DaemonEntryTranscriptToolPhaseBreakdown,
} from './index.js';
import type {
  DaemonTranscriptTimingMeta as DaemonUiTranscriptTimingMeta,
  DaemonTranscriptToolPhaseBreakdown as DaemonUiTranscriptToolPhaseBreakdown,
} from './ui/index.js';
import type {
  DaemonHookEntry,
  DaemonPendingInteractionOption,
  DaemonPendingPermissionInteraction,
  DaemonPendingUserQuestion,
  DaemonPendingUserQuestionInteraction,
  DaemonWorkspaceMcpServerStatus,
  DaemonWorkspaceSkillsStatus,
} from './types.js';

type Assert<T extends true> = T;
type MutuallyAssignable<A, B> = A extends B
  ? B extends A
    ? true
    : false
  : false;
type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2
    ? true
    : false;

export const hookLifecycleTypesInSync: [
  Assert<Equal<CoreHookLifecycleEvent, HookLifecycleEvent>>,
  Assert<Equal<CoreHookTurnPage, HookTurnPage>>,
] = [true, true];

type PendingInteractionOptionStaysInSync = Assert<
  MutuallyAssignable<
    BridgePendingInteractionOption,
    DaemonPendingInteractionOption
  >
>;
type PendingPermissionInteractionStaysInSync = Assert<
  MutuallyAssignable<
    BridgePendingPermissionInteraction,
    DaemonPendingPermissionInteraction
  >
>;
type PendingUserQuestionStaysInSync = Assert<
  Equal<BridgePendingUserQuestion, DaemonPendingUserQuestion>
>;
type PendingUserQuestionOptionStaysInSync = Assert<
  Equal<
    NonNullable<BridgePendingUserQuestion['options']>[number],
    NonNullable<DaemonPendingUserQuestion['options']>[number]
  >
>;
type PendingUserQuestionInteractionStaysInSync = Assert<
  MutuallyAssignable<
    BridgePendingUserQuestionInteraction,
    DaemonPendingUserQuestionInteraction
  >
>;

/** Compile-time assertion for bridge/SDK pending-interaction wire mirrors. */
export const pendingInteractionWireTypesInSync: [
  PendingInteractionOptionStaysInSync,
  PendingPermissionInteractionStaysInSync,
  PendingUserQuestionStaysInSync,
  PendingUserQuestionOptionStaysInSync,
  PendingUserQuestionInteractionStaysInSync,
] = [true, true, true, true, true];

type HookStatusFieldsStaysInSync = Assert<
  Equal<
    Pick<ServeHookEntry, 'hookKey' | 'health' | 'muteMessage'>,
    Pick<DaemonHookEntry, 'hookKey' | 'health' | 'muteMessage'>
  >
>;

export const hookStatusWireTypesInSync: [HookStatusFieldsStaysInSync] = [true];

type SkillsSnapshotKeysInSync = Assert<
  Equal<
    keyof NonNullable<ServeWorkspaceSkillsStatus['snapshot']>,
    keyof NonNullable<DaemonWorkspaceSkillsStatus['snapshot']>
  >
>;
type SkillsSnapshotOptionalityInSync = Assert<
  Equal<
    undefined extends ServeWorkspaceSkillsStatus['snapshot'] ? true : false,
    undefined extends DaemonWorkspaceSkillsStatus['snapshot'] ? true : false
  >
>;

export const skillsSnapshotWireTypesInSync: [
  Assert<
    MutuallyAssignable<
      NonNullable<ServeWorkspaceSkillsStatus['snapshot']>,
      NonNullable<DaemonWorkspaceSkillsStatus['snapshot']>
    >
  >,
  SkillsSnapshotKeysInSync,
  SkillsSnapshotOptionalityInSync,
] = [true, true, true];

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type TimingMetaDaemonUiInSync = Assert<
  Equal<ProtocolDaemonTranscriptTimingMeta, DaemonUiTranscriptTimingMeta>
>;
type TimingMetaDaemonEntryInSync = Assert<
  Equal<ProtocolDaemonTranscriptTimingMeta, DaemonEntryTranscriptTimingMeta>
>;
type ToolPhaseBreakdownDaemonUiInSync = Assert<
  Equal<
    ProtocolDaemonTranscriptToolPhaseBreakdown,
    DaemonUiTranscriptToolPhaseBreakdown
  >
>;
type ToolPhaseBreakdownDaemonEntryInSync = Assert<
  Equal<
    ProtocolDaemonTranscriptToolPhaseBreakdown,
    DaemonEntryTranscriptToolPhaseBreakdown
  >
>;
type BridgeTimingMetaAssignableToProtocol = Assert<
  BridgeTranscriptTimingMeta extends ProtocolDaemonTranscriptTimingMeta
    ? true
    : false
>;
type TimingMetaLegacyFieldsMatchBridge = Assert<
  Equal<
    Omit<ProtocolDaemonTranscriptTimingMeta, 'traceId' | 'phaseBreakdown'>,
    Mutable<BridgeTranscriptTimingMeta>
  >
>;

export const transcriptTimingWireTypesInSync: [
  TimingMetaDaemonUiInSync,
  TimingMetaDaemonEntryInSync,
  ToolPhaseBreakdownDaemonUiInSync,
  ToolPhaseBreakdownDaemonEntryInSync,
  BridgeTimingMetaAssignableToProtocol,
  TimingMetaLegacyFieldsMatchBridge,
] = [true, true, true, true, true, true];

type McpServerStatusObservabilityInSync = Assert<
  Equal<
    Pick<
      ServeWorkspaceMcpServerStatus,
      | 'configOrigin'
      | 'source'
      | 'removable'
      | 'transportState'
      | 'configuredEndpointStatus'
      | 'entryCount'
      | 'entrySummary'
    >,
    Pick<
      DaemonWorkspaceMcpServerStatus,
      | 'configOrigin'
      | 'source'
      | 'removable'
      | 'transportState'
      | 'configuredEndpointStatus'
      | 'entryCount'
      | 'entrySummary'
    >
  >
>;

export const mcpServerStatusWireTypesInSync: [
  McpServerStatusObservabilityInSync,
] = [true];

/** Compile-time assertion pinning SDK PR discussion wire types and closed enums to Core. */
export const githubPrDiscussionWireTypesInSync: [
  Assert<
    Equal<CoreGitHubPrVerificationStatus, DaemonGitHubPrVerificationStatus>
  >,
  Assert<
    Equal<CoreGitHubPrVerificationReason, DaemonGitHubPrVerificationReason>
  >,
  Assert<Equal<CoreGitHubPrThreadSeverity, DaemonGitHubPrThreadSeverity>>,
  Assert<Equal<CoreGitHubPrRecentCommentKind, DaemonGitHubPrRecentCommentKind>>,
  Assert<Equal<CoreGitHubPrDiscussionState, DaemonGitHubPrDiscussionState>>,
  Assert<
    Equal<
      CoreGitHubPrDiscussionReviewDecision,
      DaemonGitHubPrDiscussionReviewDecision
    >
  >,
  Assert<
    Equal<CoreGitHubPrVerificationReport, DaemonGitHubPrVerificationReport>
  >,
  Assert<Equal<CoreGitHubPrThreadComment, DaemonGitHubPrThreadComment>>,
  Assert<Equal<CoreGitHubPrUnresolvedThread, DaemonGitHubPrUnresolvedThread>>,
  Assert<Equal<CoreGitHubPrRecentComment, DaemonGitHubPrSummaryRecentComment>>,
  Assert<
    Equal<
      CoreGitHubPullRequestDiscussionSummary,
      DaemonGitHubPullRequestDiscussion
    >
  >,
] = [true, true, true, true, true, true, true, true, true, true, true];
