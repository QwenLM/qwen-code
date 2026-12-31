/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useLayoutEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  DaemonClient,
  DaemonSessionLiveState,
} from '@qwen-code/sdk/daemon';
import type { useTranslator } from '../i18n';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';
import type {
  ArtifactPanelTab,
  SideTaskListItem,
} from '../components/artifacts/ArtifactPanel';
import { sideTaskStatusLabels } from '../components/artifacts/use-side-task-status';
import { resolveSidebarSessionStatus } from '../components/sidebar/SessionStatusIcon';
import { truncateText } from '../components/messages/toolFormatting';
import {
  TOAST_AUTO_DISMISS_MS,
  MAX_TOASTS,
  type WebShellToast,
} from '../components/ToastHost';

type SideTaskAlertKind = 'approval' | 'question' | 'error' | 'unread';

function transition(
  last: DaemonSessionLiveState,
  row: DaemonSessionLiveState,
): SideTaskAlertKind | undefined {
  const kind = resolveSidebarSessionStatus(row, false);
  if (kind === 'approval' || kind === 'question') {
    return kind !== resolveSidebarSessionStatus(last, false) ? kind : undefined;
  }
  if (
    !last.hasActivePrompt ||
    last.backgroundTurn ||
    row.backgroundTurn ||
    row.hasActivePrompt !== false
  )
    return;
  if (kind === 'error') return kind;
  if (!kind && row.activeWorkState === 'idle' && row.hasTurnError === false)
    return 'unread';
  return;
}

function sideTaskAlertMessage(
  t: ReturnType<typeof useTranslator>,
  kind: SideTaskAlertKind,
  title: string,
) {
  return `${t('sideTask.title')} · ${t(sideTaskStatusLabels[kind])} · ${truncateText(title, 80)}`;
}

export function useSideTaskAlerts({
  t,
  client,
  cwd,
  parent,
  tasks,
  tabs,
  activeTabId,
  open,
  setToasts,
}: {
  client: DaemonClient;
  cwd?: string;
  parent?: string;
  tasks: readonly SideTaskListItem[];
  tabs: readonly ArtifactPanelTab[];
  activeTabId: string | null;
  open: (task: SideTaskListItem) => void;
  setToasts: Dispatch<SetStateAction<WebShellToast[]>>;
  t: ReturnType<typeof useTranslator>;
}) {
  const selected = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  const focused =
    selected?.kind === 'side_task' ? selected.sessionId : undefined;
  const previous = useRef(new Map<string, DaemonSessionLiveState>());
  const alertKinds = useRef(new Map<string, SideTaskAlertKind>());
  const since = useRef(0);
  const latestTasks = useRef(tasks);
  latestTasks.current = tasks;
  useLayoutEffect(() => {
    since.current = performance.now();
    const rows = previous.current;
    const kinds = alertKinds.current;
    return () => {
      rows.clear();
      kinds.clear();
      setToasts((items) =>
        items.some((item) => item.id.startsWith('side-task:'))
          ? items.filter((item) => !item.id.startsWith('side-task:'))
          : items,
      );
    };
  }, [client, cwd, parent, setToasts]);

  useLayoutEffect(() => {
    if (!parent || !cwd) return;
    const store = getSessionCatalogStore(client);
    const rows = previous.current;
    const eligible = new Map(
      tasks
        .filter(
          (task) =>
            task.sessionId !== focused && (task.workspaceCwd ?? cwd) === cwd,
        )
        .map((task) => [task.sessionId, task]),
    );
    function clear(id: string) {
      rows.delete(id);
      alertKinds.current.delete(id);
      setToasts((items) =>
        items.some((item) => item.id === `side-task:${id}`)
          ? items.filter((item) => item.id !== `side-task:${id}`)
          : items,
      );
    }
    for (const id of rows.keys()) if (!eligible.has(id)) clear(id);
    setToasts((items) => {
      let changed = false;
      const updated = items.map((item) => {
        if (!item.id.startsWith('side-task:')) return item;
        const id = item.id.slice('side-task:'.length);
        const task = eligible.get(id);
        const kind = alertKinds.current.get(id);
        if (!task || !kind) return item;
        const message = sideTaskAlertMessage(t, kind, task.title);
        if (message === item.message) return item;
        changed = true;
        return { ...item, message };
      });
      return changed ? updated : items;
    });
    if (!eligible.size) return;
    // A request already in flight may still describe the focused task.
    const subscribedAt = performance.now();
    return store.subscribeLiveSessionObservations(cwd, () => {
      const live = store.getWorkspaceLiveSessions(cwd);
      const started = store.getLiveSessionRequestStartedAt(cwd);
      if (!live || started === undefined) {
        for (const id of rows.keys()) clear(id);
        since.current = performance.now();
        return;
      }
      if (started <= since.current) return;
      since.current = started;
      for (const [id, task] of eligible) {
        const last = rows.get(id);
        const row = live.get(id);
        if (last === row || (!last && started <= subscribedAt)) continue;
        if (!row) {
          clear(id);
          continue;
        }
        if (
          last &&
          resolveSidebarSessionStatus(last, false) !==
            resolveSidebarSessionStatus(row, false)
        )
          clear(id);
        rows.set(id, row);
        const kind = last && transition(last, row);
        if (!kind) continue;
        alertKinds.current.set(id, kind);
        const toast: WebShellToast = {
          id: `side-task:${id}`,
          tone: kind === 'error' ? 'error' : 'info',
          message: sideTaskAlertMessage(t, kind, task.title),
          dismissAt: Date.now() + TOAST_AUTO_DISMISS_MS,
          onOpen: () => {
            const current = latestTasks.current.find(
              (item) => item.sessionId === id,
            );
            if (current) open(current);
          },
        };
        setToasts((items) => [...items, toast].slice(-MAX_TOASTS));
      }
    });
  }, [client, cwd, parent, tasks, focused, open, setToasts, t]);
}
