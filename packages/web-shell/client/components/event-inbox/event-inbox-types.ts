/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionArtifact,
  DaemonSessionMonitorTaskStatus,
  DaemonStatusReportIssue,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { WebShellSlashCommandHandler } from '../../App';
import type {
  WebShellAssistantTurnSettledEvent,
  WebShellCustomization,
} from '../../customization';
import type { RegisterContextUsageControls } from '../../hooks/useContextUsageControls';
import type { WebShellModelManagementOptions } from '../../modelManagement';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../../unavailableModels';
import type {
  TurnOutputKind,
  TurnOutputOpenRequest,
} from '../artifacts/TurnOutputs';
import type {
  OverviewPrSignalKind,
  SessionCard,
} from '../overview/overview-model';

export type EventInboxSeverity = 'p0' | 'p1' | 'p2';

export type EventInboxKind =
  | 'permission_requested'
  | 'question_asked'
  | 'sub_session_failed'
  | 'turn_errored'
  | 'daemon_issue'
  | 'pr_attention'
  | 'sub_session_completed'
  | 'turn_completed'
  | 'pr_merged_cleanup'
  | 'pr_ready_to_merge'
  | 'background_running'
  | 'session_idle_resident';

export type EventInboxTab = 'inbox' | 'all' | 'resolved';

export type EventInboxFilter =
  | 'all'
  | 'blocking'
  | 'error'
  | 'completed'
  | 'pr'
  | 'ops';

export interface EventInboxItem {
  /** Stable key `${entityKey}\0${kind}` used for deduplication and selection. */
  id: string;
  entityKey: string;
  kind: EventInboxKind;
  severity: EventInboxSeverity;
  /** True for items shown in the default actionable Inbox tab. */
  inInbox: boolean;
  /** False for active blocking approvals/questions that must be resolved by action. */
  ackable: boolean;
  /** Semantic fingerprint so unchanged acked items stay quiet while fresh changes wake up. */
  fingerprint: string;
  /** Epoch ms when this event occurred or was last refreshed. */
  occurredAt: number;
  /** True when observed as a real-time transition while the workbench was open. */
  isLiveEdge: boolean;
  /** Number of times this deduplicated event fired in the current session. */
  occurrences: number;
  /** Observed active duration (ms) when a live running -> idle edge is captured. */
  durationMs?: number;
  /** Previous PR signal kind when a live PR state transition is observed. */
  previousPrSignal?: OverviewPrSignalKind;
  /** Problem-level PR baseline metadata used for cross-session acknowledgement. */
  prAttention?: {
    correlationKey: string;
    currentKeys: readonly string[];
    reliable: boolean;
  };
  /** Human-readable evidence for an S1 PR attention snapshot. */
  prAttentionReasons?: ReadonlyArray<{
    kind: 'review' | 'thread' | 'ci' | 'conflict' | 'behind';
    key: string;
    state: 'action' | 'waiting' | 'unknown' | 'cleared';
    evidence: string;
  }>;
  /** Backing session card for session-scoped events. */
  card?: SessionCard;
  /** Parent session label for child-session events when known in the catalog. */
  parentLabel?: string;
  /** Backing issue payload for daemon-level health events. */
  daemonIssue?: DaemonStatusReportIssue;
}

export type EventInboxResolutionReason = 'auto_resolved' | 'acked';

export interface ResolvedInboxItem {
  item: EventInboxItem;
  resolvedAt: number;
  reason: EventInboxResolutionReason;
}

export interface EventInboxSideSessionHost {
  customization?: WebShellCustomization;
  mcpAppsVisible?: boolean;
  onError?: (error: unknown, fallback: string) => void;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  onSlashCommand?: WebShellSlashCommandHandler;
  modelManagement?: WebShellModelManagementOptions;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  onOpenGoals?: () => void;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onOpenMonitor?: (
    task: DaemonSessionMonitorTaskStatus,
    sessionId: string,
    sessionActions: DaemonSessionActions,
  ) => void;
  onPaneArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  registerContextUsageControls?: RegisterContextUsageControls;
  onBeforeContextCompress?: (sessionId: string) => void;
  onOpenContextUsage?: (
    sessionId: string,
    sessionActions: DaemonSessionActions,
  ) => void;
  messageTurnOutputs?: readonly TurnOutputKind[];
  restartSseOnPrompt?: boolean;
  historyPageSize?: number;
  voiceUserRevision?: number;
  voiceWorkspaceRevisions?: Readonly<Record<string, number>>;
  voiceWorkspaces?: readonly DaemonWorkspaceCapability[];
  sessionWorkflowEnabled?: boolean;
  showResponseTokensPerSecond?: boolean;
  planControlVisible?: boolean;
  onAssistantTurnSettled?: (event: WebShellAssistantTurnSettledEvent) => void;
}
