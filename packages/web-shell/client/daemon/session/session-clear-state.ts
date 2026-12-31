/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mapProviderStatus } from './mappers.js';
import type { DaemonConnectionState } from './types.js';

export function getWorkspaceModelsAfterSessionClear(
  current: DaemonConnectionState,
): DaemonConnectionState['models'] {
  if (
    current.sessionContext !== undefined &&
    current.sessionContext.kind !== 'workspace'
  ) {
    return undefined;
  }
  return current.providers
    ? mapProviderStatus(current.providers).models
    : current.models;
}

export function getConnectionAfterSessionClear(
  current: DaemonConnectionState,
  clearedSessionId: string | undefined,
  preserveWorkspaceMetadata = current.sessionContext === undefined ||
    current.sessionContext.kind === 'workspace',
  dropSessionContext = false,
): DaemonConnectionState {
  const next = { ...current };
  if (!clearedSessionId || current.sessionId === clearedSessionId) {
    delete next.sessionId;
    delete next.runtimeStopped;
    delete next.runtimeStopPersistenceUnconfirmed;
    delete next.capacityRecovery;
    delete next.clientId;
    delete next.displayName;
    delete next.titleSource;
    delete next.tokenUsage;
    delete next.tokenCount;
    delete next.contextSummaryCount;
    delete next.goalState;
    delete next.goalReadOnly;
    delete next.freshEmptySession;
    delete next.restoredArtifacts;
    delete next.restoredArtifactsSessionId;
    delete next.artifactCountHint;
    delete next.artifactCountHintSessionId;
    delete next.displayNameHint;
    delete next.displayNameHintSessionId;
    delete next.backgroundTurn;
    delete next.finishedBackgroundTurnId;
    delete next.backgroundTurnObservedAt;
    delete next.retryStatus;
    delete next.standaloneSession;
    // Drop the session-scoped raw snapshots (both carry the cleared
    // sessionId), which also makes the effect's canReuseSessionMetadata
    // check refetch fresh data for the next session.
    delete next.supportedCommands;
    delete next.context;
    delete next.reasoning;
    delete next.workflowMode;
    delete next.workflowModePending;
    next.workflowModeStatus = 'unbound';
    if (dropSessionContext) {
      // Leaving a context (Live, in practice) has to be a real state change.
      // An undefined pending session context means "inherit from the
      // connection" downstream, so a cleared connection that still advertises
      // the old context sends the next prompt straight back into it —
      // `createSession` then rejects a live context (#12620).
      delete next.sessionContext;
    }
    if (preserveWorkspaceMetadata) {
      // Keep `commands`/`skills`: they are workspace-scoped (skills, custom,
      // MCP-prompt and workflow slash commands all live at the workspace/config
      // level, not the session), so they stay valid after the session is
      // cleared. Clearing starts a fresh deferred session that is not created
      // until the first prompt (#6066); preserving these keeps skill-backed
      // slash commands like /review autocompleting in that window — the same
      // guarantee #6153 added for the initial deferred connect. The next
      // session's available_commands_update refreshes them once it lands.
      next.models = getWorkspaceModelsAfterSessionClear(current);
    } else {
      delete next.commands;
      delete next.skills;
      delete next.models;
      delete next.currentModel;
      delete next.currentMode;
      delete next.planExecutionMode;
      delete next.contextWindow;
      delete next.providers;
      delete next.newSessionPolicy;
      delete next.gitBranch;
      delete next.gitStatus;
    }
  }
  return {
    ...next,
    status: 'connected',
    loadingTranscript: undefined,
    catchingUp: undefined,
    error: undefined,
    errorStatus: undefined,
    transcriptTooLarge: undefined,
    missingSession: false,
  };
}
