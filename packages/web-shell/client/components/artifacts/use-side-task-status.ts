/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  resolveSidebarSessionStatus,
  type SidebarSessionStatusKind,
} from '../sidebar/SessionStatusIcon';
import type { ArtifactPanelTab, SideTaskListItem } from './ArtifactPanel';

export const sideTaskStatusLabels = {
  approval: 'sidebar.waitingForApproval',
  question: 'sidebar.userInputNeeded',
  running: 'sidebar.running',
  background: 'background.running',
  retrying: 'sessionsOverview.status.retrying',
  error: 'sessionsOverview.status.error',
  unread: 'sidebar.completedUnread',
} as const;

type SideTab = Extract<ArtifactPanelTab, { kind: 'side_task' }>;

export function useSideTaskStatus(
  client: DaemonClient,
  cwd: string | undefined,
  parent: string | undefined,
  enabled: boolean,
  active: ArtifactPanelTab | undefined,
) {
  const { t } = useI18n();
  const store =
    enabled && cwd && parent ? getSessionCatalogStore(client) : undefined;
  const [snapshot, setSnapshot] =
    useState<Map<string, SidebarSessionStatusKind>>();
  const [panel, setPanel] = useState<{
    id: string;
    kind: SidebarSessionStatusKind | null;
    at: number;
  }>();
  const cancelled = useRef(new Map<string, number>());
  const [, setCancelledVersion] = useState(0);
  useLayoutEffect(() => {
    cancelled.current.clear();
    if (!store || !cwd) {
      setSnapshot(undefined);
      return;
    }
    let previous: ReturnType<typeof store.getWorkspaceLiveSessions>;
    let kinds = new Map<string, SidebarSessionStatusKind>();
    const activeWork = new Set<string>();
    const update = () => {
      const live = store.getWorkspaceLiveSessions(cwd);
      const started = store.getLiveSessionRequestStartedAt(cwd);
      if (live !== previous) {
        const next = new Map<string, SidebarSessionStatusKind>();
        if (!live) cancelled.current.clear();
        for (const id of activeWork) {
          if (!live?.has(id)) activeWork.delete(id);
        }
        live?.forEach((row, id) => {
          const last = previous?.get(id);
          const kind = resolveSidebarSessionStatus(row, false);
          if (kind) {
            const cancelledAt = cancelled.current.get(id);
            if (
              cancelledAt === undefined ||
              (started !== undefined && started > cancelledAt)
            ) {
              cancelled.current.delete(id);
            }
            next.set(id, kind);
            if (kind === 'error') activeWork.delete(id);
            else if (row.hasActivePrompt) activeWork.add(id);
          } else if (
            row.activeWorkState === 'idle' &&
            row.hasActivePrompt === false &&
            row.hasTurnError === false &&
            !row.backgroundTurn &&
            (activeWork.has(id) ||
              (kinds.get(id) === 'unread' && last?.updatedAt === row.updatedAt))
          ) {
            next.set(id, 'unread');
            activeWork.delete(id);
          }
        });
        previous = live;
        const changed =
          next.size !== kinds.size ||
          [...next].some(([id, kind]) => kinds.get(id) !== kind);
        kinds = next;
        if (changed) setSnapshot(next);
      }
      // An in-flight poll can land after a newer panel event. Only a request
      // started later can retire that override, even for identical responses.
      setPanel((current) => {
        if (!current || started === undefined || started <= current.at)
          return current;
        const row = live?.get(current.id);
        if (!row) return current;
        const liveKind = resolveSidebarSessionStatus(row, false);
        if (current.kind === 'unread' || current.kind === null) {
          return liveKind ? undefined : current;
        }
        if (current.kind === 'error') {
          if (liveKind) return undefined;
          return row.activeWorkState === 'idle' && row.hasTurnError === false
            ? undefined
            : current;
        }
        return current;
      });
    };
    setSnapshot(undefined);
    update();
    return store.subscribeLiveSessionObservations(cwd, update);
  }, [store, cwd]);

  const activeId =
    active?.kind === 'side_task' &&
    active.parentSessionId === parent &&
    (active.workspaceCwd ?? cwd) === cwd
      ? active.sessionId
      : undefined;
  const onStatus = useCallback(
    (kind: SidebarSessionStatusKind | null | undefined) => {
      const at = performance.now();
      if (activeId) {
        if (kind === null) cancelled.current.set(activeId, at);
        else if (kind !== undefined) cancelled.current.delete(activeId);
      }
      setPanel(
        activeId && kind !== undefined ? { id: activeId, kind, at } : undefined,
      );
    },
    [activeId],
  );
  const onCancelled = useCallback(() => {
    if (!activeId) return;
    cancelled.current.set(activeId, performance.now());
    setCancelledVersion((version) => version + 1);
  }, [activeId]);

  function status(task: SideTaskListItem | SideTab) {
    if (
      !parent ||
      !cwd ||
      !task.sessionId ||
      (task.workspaceCwd ?? cwd) !== cwd ||
      ('parentSessionId' in task && task.parentSessionId !== parent)
    )
      return;
    let snapshotKind = snapshot?.get(task.sessionId);
    if (snapshotKind === 'unread' && cancelled.current.has(task.sessionId)) {
      snapshotKind = undefined;
    }
    const kind =
      panel &&
      panel.id === task.sessionId &&
      activeId === panel.id &&
      !(
        (panel.kind === 'unread' || panel.kind === null) &&
        snapshotKind === 'background'
      )
        ? panel.kind
        : snapshotKind;
    if (kind) return { kind, label: t(sideTaskStatusLabels[kind]) };
  }
  return {
    status,
    onStatus: activeId ? onStatus : undefined,
    onCancelled: activeId ? onCancelled : undefined,
  };
}
