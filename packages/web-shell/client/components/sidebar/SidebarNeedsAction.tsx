/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionLiveState,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { isWebShellSessionSource } from '../../constants/sessions';
import type { SessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { getSessionIdentity } from '../overview/overview-model';
import type { SessionActionCatalogEntry } from './use-session-action-catalog';
import { hasSessionOngoingWork } from './working-fold';

export function loadedActionEntries(
  store: SessionCatalogStore,
  workspaces: readonly { cwd: string }[],
  liveStateCwds: readonly string[],
  sessions: readonly DaemonSessionSummary[] = [],
  standalone: readonly DaemonSessionSummary[] = [],
): SessionActionCatalogEntry[] {
  const allowed = new Set(workspaces.map(({ cwd }) => cwd));
  const covered = new Set(liveStateCwds);
  const known = new Map<string, SessionActionCatalogEntry>();
  for (const cwd of allowed) {
    for (const session of store.peekWorkspaceSessions(cwd)) {
      if (session.workspaceCwd !== cwd) continue;
      known.set(getSessionIdentity(session), {
        session,
        workspaceCwd: cwd,
        stale: !covered.has(cwd),
      });
    }
  }
  for (const session of sessions) {
    if (
      allowed.has(session.workspaceCwd) &&
      session.sourceType !== 'standalone'
    )
      known.set(getSessionIdentity(session), {
        session,
        workspaceCwd: session.workspaceCwd,
      });
  }
  for (const session of standalone) {
    if (session.sourceType === 'standalone')
      known.set(`\0${session.sessionId}`, { session });
  }
  return [...known.values()].filter(
    ({ session, workspaceCwd }) =>
      session.sessionId &&
      !session.isArchived &&
      (!workspaceCwd || isWebShellSessionSource(session.sourceType)) &&
      !store.isSessionDeleted(session.sessionId, workspaceCwd) &&
      !store.isSessionArchived(session.sessionId, workspaceCwd),
  );
}

export function actionSession(
  { session, workspaceCwd, stale }: SessionActionCatalogEntry,
  store: SessionCatalogStore,
  turnStates: WeakMap<DaemonSessionSummary, DaemonSessionLiveState | undefined>,
  attentionReady: boolean,
): DaemonSessionSummary {
  const snapshot = workspaceCwd
    ? store.getWorkspaceLiveSessions(workspaceCwd)
    : undefined;
  const live = snapshot?.get(session.sessionId);
  const observed = snapshot || turnStates.has(session);
  const unavailable =
    workspaceCwd &&
    (store.getLiveStateError(workspaceCwd) ||
      (!live &&
        (observed ||
          stale ||
          store.isWorkspaceLiveStateEnabled(workspaceCwd))));
  // Missing live rows and failed feeds invalidate waits and retry hints, not
  // persisted continuation evidence. Compare activity before advancing the
  // Inbox error fingerprint below.
  const status = unavailable ? undefined : (live ?? session);
  const ready = attentionReady && !status?.retryStatus;
  const isWaitingForPermission =
    ready && Boolean(status?.isWaitingForPermission);
  const isWaitingForUserQuestion =
    ready && Boolean(status?.isWaitingForUserQuestion);
  const previousTime =
    Date.parse(session.updatedAt ?? session.createdAt ?? '') || 0;
  let needsContinuation = ready ? session.needsContinuation : undefined;
  if (
    needsContinuation &&
    ((workspaceCwd && !isWebShellSessionSource(session.sourceType)) ||
      (status && hasSessionOngoingWork(session)) ||
      (status &&
        live &&
        (hasSessionOngoingWork({ ...session, ...live }) ||
          Date.parse(live.updatedAt ?? '') > previousTime)))
  )
    needsContinuation = undefined;
  const turn =
    live?.hasTurnError !== undefined ? live : turnStates.get(session);
  const activity = live?.updatedAt ?? turn?.updatedAt;
  const updatedAt =
    activity && Date.parse(activity) > previousTime
      ? activity
      : session.updatedAt;
  const hasActivePrompt = observed
    ? (live?.hasActivePrompt ?? false)
    : session.hasActivePrompt;
  const activeWorkState = observed
    ? live?.activeWorkState
    : session.activeWorkState;
  const hasTurnError = turn?.hasTurnError ?? session.hasTurnError;
  if (
    workspaceCwd &&
    Boolean(session.isWaitingForPermission) === isWaitingForPermission &&
    Boolean(session.isWaitingForUserQuestion) === isWaitingForUserQuestion &&
    session.needsContinuation === needsContinuation &&
    session.hasActivePrompt === hasActivePrompt &&
    session.activeWorkState === activeWorkState &&
    session.hasTurnError === hasTurnError &&
    session.updatedAt === updatedAt
  )
    return session;
  return {
    ...session,
    workspaceCwd: workspaceCwd ?? '',
    isWaitingForPermission,
    isWaitingForUserQuestion,
    needsContinuation,
    hasActivePrompt,
    activeWorkState,
    hasTurnError,
    updatedAt,
  };
}
