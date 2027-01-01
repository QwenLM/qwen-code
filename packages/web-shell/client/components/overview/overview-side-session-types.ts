/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionArtifact,
  DaemonSessionMonitorTaskStatus,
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
import type { SessionCard } from './overview-model';

/**
 * Host callbacks and app-scoped options forwarded from App.tsx into the
 * embedded interactive ChatPane rendered beside SessionOverviewPanel.
 * When omitted, SessionOverviewPanel falls back to full-page navigation.
 */
export interface OverviewSideSessionHost {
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
  sessionWorkflowEnabled?: boolean;
  showResponseTokensPerSecond?: boolean;
  planControlVisible?: boolean;
  onAssistantTurnSettled?: (event: WebShellAssistantTurnSettledEvent) => void;
}

export interface OverviewSideSessionTarget {
  identity: string;
  snapshot: SessionCard;
}
