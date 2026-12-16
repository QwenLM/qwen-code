/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isCancellableCard,
  isLiveVoiceCard,
  type SessionCard,
} from '../overview/overview-model';

export type EventInboxSessionMutation = 'cancel' | 'release' | 'archive';

export interface EventInboxSessionGuardContext {
  card: SessionCard;
  isUntrustedWorkspace: boolean;
  isDuplicateSessionId: boolean;
  sessionArchiveEnabled: boolean;
}

export interface EventInboxSessionActionCapabilities {
  canStop: boolean;
  canRelease: boolean;
  canArchive: boolean;
}

export function evaluateEventInboxSessionActions({
  card,
  isUntrustedWorkspace,
  isDuplicateSessionId,
  sessionArchiveEnabled,
}: EventInboxSessionGuardContext): EventInboxSessionActionCapabilities {
  if (isLiveVoiceCard(card) || isUntrustedWorkspace) {
    return { canStop: false, canRelease: false, canArchive: false };
  }

  const canStop = !isDuplicateSessionId && isCancellableCard(card);
  const canRelease =
    !isDuplicateSessionId &&
    !card.isCurrent &&
    card.isLive &&
    !card.hasActivePrompt &&
    !card.hasRunningBackgroundTasks &&
    (card.status === 'idle' || card.status === 'error');
  const canArchive =
    sessionArchiveEnabled &&
    !card.hasActivePrompt &&
    !card.hasRunningBackgroundTasks &&
    (card.status === 'idle' || card.status === 'error');

  return { canStop, canRelease, canArchive };
}

export interface ExecuteEventInboxSessionMutationDeps {
  currentClientId?: string;
  cancelCurrentSession?: () => Promise<void>;
  cancelSession?: (sessionId: string, clientId?: string) => Promise<void>;
  releaseSession?: (sessionId: string) => Promise<void>;
  archiveSession?: (
    sessionId: string,
    workspaceCwd: string | undefined,
    isStandalone: boolean,
  ) => Promise<void>;
  onRefreshWorkspace?: (workspaceCwd: string) => void;
  onRefreshStandalone?: () => void;
}

export async function executeEventInboxSessionMutation(
  card: SessionCard,
  mutation: EventInboxSessionMutation,
  deps: ExecuteEventInboxSessionMutationDeps,
): Promise<void> {
  const isStandalone = card.sourceType === 'standalone';
  const ownerCwd = isStandalone ? undefined : card.workspaceCwd;

  if (mutation === 'cancel') {
    if (card.isCurrent && deps.cancelCurrentSession) {
      await deps.cancelCurrentSession();
    } else if (deps.cancelSession) {
      await deps.cancelSession(
        card.sessionId,
        card.isCurrent ? deps.currentClientId : undefined,
      );
    } else {
      throw new Error('Cancel action is unavailable');
    }
  } else if (mutation === 'release') {
    if (!deps.releaseSession) {
      throw new Error('Release action is unavailable');
    }
    await deps.releaseSession(card.sessionId);
  } else {
    if (!deps.archiveSession) {
      throw new Error('Archive action is unavailable');
    }
    await deps.archiveSession(card.sessionId, ownerCwd, isStandalone);
  }

  if (isStandalone) {
    deps.onRefreshStandalone?.();
  } else if (ownerCwd) {
    deps.onRefreshWorkspace?.(ownerCwd);
  }
}
