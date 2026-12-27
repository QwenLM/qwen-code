/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonAutofixPrWatch,
  DaemonAutofixPrWatchList,
  DaemonScheduledTask,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { autofixPrWatchesKey } from '../../hooks/useAutofixPrWatches';
import {
  isRecoverableAutofixWatchHealth,
  normalizePrUrlKey,
  resolveConfirmedNativeWatchOwnerCwd,
  watchOfTask,
  watchPhase,
  watchPrUrlKey,
} from '../../utils/autofixPrWatches';
import { peekSessionCatalogSummary } from '../../session-catalog/session-catalog-store';
import { isCloneTasksFailed, isCloneTasksPending } from './use-pr-watch-tasks';

export const watchGroups = ['attention', 'fixing', 'normal', 'ended'] as const;
export type WatchGroup = (typeof watchGroups)[number];

export interface Row {
  group: WatchGroup;
  title?: string;
  activity?: DaemonSessionPrInfo['activity'];
  key: string;
  /** Displayed workspace label in multi-workspace views. */
  workspaceCwd?: string;
  /** Target workspace cwd for starting/resuming this watch in a new session. */
  listedWorkspaceCwd?: string;
  watch: DaemonAutofixPrWatch;
  /** The session of this Web Shell that owns the watch: the one its
   * scheduled task is bound to. */
  owner: string | null;
  /** The workspace of that task, which may not be the one the watch is
   * listed under. */
  ownerCwd?: string;
  /** Native ownership authorizes recovery only, not the cron controls. */
  nativeResumeCwd?: string;
  /** True when scheduled tasks for this clone failed to load and ownership
   * could not be confirmed. */
  ownerUnknown?: boolean;
  /** True before the first scheduled-task read for this clone settles, so
   * ownership is still unconfirmed. */
  ownerPending?: boolean;
}

export function watchGroup(watch: DaemonAutofixPrWatch): WatchGroup {
  if (watch.stopped || watch.ended || watch.health === 'completed')
    return 'ended';
  if (watch.health === 'fixing') return 'fixing';
  if (watch.health === 'watching' || watch.health === 'initializing')
    return 'normal';
  if (watch.health) return 'attention';
  if (watch.needsHuman.length) return 'attention';
  const phase = watchPhase(watch);
  if (phase === 'fixing') return 'fixing';
  return phase === 'watching' ? 'normal' : 'attention';
}

export function buildPrWatchRows({
  client,
  defaultWorkspaceCwd,
  workspaceIds,
  operable,
  lists,
  tasks,
  failedTaskKeys,
  pendingTaskKeys,
}: {
  client: DaemonClient | null | undefined;
  defaultWorkspaceCwd?: string;
  workspaceIds: ReadonlyArray<string | undefined>;
  operable: ReadonlyArray<DaemonWorkspaceCapability>;
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>;
  tasks: ReadonlyMap<string, DaemonScheduledTask[]>;
  failedTaskKeys: ReadonlySet<string>;
  pendingTaskKeys: ReadonlySet<string>;
}): Row[] {
  // A watch's task may be in any workspace of its clone: two checkouts of
  // one clone can both be registered. The session it is bound to tells,
  // and the task's workspace is where that session is restored.
  const allTasks = workspaceIds.flatMap((id, index) =>
    (tasks.get(autofixPrWatchesKey(id)) ?? [])
      .filter((task) => task.enabled !== false)
      .map((task) => ({
        task,
        key: autofixPrWatchesKey(id),
        cwd: operable[index]?.cwd ?? defaultWorkspaceCwd,
      })),
  );
  const seen = new Set<string>();
  const out: Row[] = [];
  workspaceIds.forEach((id, index) => {
    const key = autofixPrWatchesKey(id);
    const list = lists.get(key);
    if (!list) return;
    for (const watch of list.watches) {
      // Listed once per clone.
      const prKey = watchPrUrlKey(watch);
      const identity = `${list.root ?? key}\n${prKey ?? `${watch.repo}#${watch.pr}`}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const owners = allTasks.filter(({ task, key: taskKey }) => {
        if (taskKey !== key) {
          const taskList = lists.get(taskKey);
          // A sibling whose listing failed or skipped Git enumeration has no
          // root to compare; its task bound to this watch's session still
          // proves ownership, while a known different clone is excluded.
          const rootUnknown =
            list.root === undefined || taskList?.root === undefined;
          const sameClone =
            list.root !== undefined && taskList?.root === list.root;
          if (!rootUnknown && !sameClone) return false;
        }
        const match = watchOfTask(task.prompt, [watch]);
        return (
          match !== null && !match.stale && task.sessionId === watch.session
        );
      });
      const owning = owners.length === 1 ? owners[0] : undefined;
      const nativeOwnerCwd =
        owners.length === 0
          ? resolveConfirmedNativeWatchOwnerCwd(
              watch,
              list.root,
              lists,
              operable,
              autofixPrWatchesKey,
            )
          : undefined;
      const nativeResumeCwd =
        nativeOwnerCwd && isRecoverableAutofixWatchHealth(watch.health)
          ? nativeOwnerCwd
          : undefined;
      const listedWorkspaceCwd = operable[index]?.cwd ?? defaultWorkspaceCwd;
      const owner =
        owning?.task.sessionId ?? (nativeOwnerCwd ? watch.session : null);
      const ownerUnknown =
        owner === null &&
        isCloneTasksFailed(key, list.root, workspaceIds, lists, failedTaskKeys);
      const ownerPending =
        owner === null &&
        !ownerUnknown &&
        isCloneTasksPending(
          key,
          list.root,
          workspaceIds,
          lists,
          pendingTaskKeys,
        );
      const ownerCwd = owning?.cwd ?? nativeOwnerCwd;
      const workspaceCwd = ownerCwd ?? listedWorkspaceCwd;
      const cached =
        client && workspaceCwd
          ? peekSessionCatalogSummary(client, watch.session, workspaceCwd)
          : undefined;
      const session =
        cached?.workspaceCwd === workspaceCwd ? cached : undefined;
      out.push({
        key: identity,
        group: watchGroup(watch),
        title: session?.displayName,
        activity: prKey
          ? session?.prs?.find((pr) => normalizePrUrlKey(pr.url) === prKey)
              ?.activity
          : undefined,
        workspaceCwd,
        ...(listedWorkspaceCwd ? { listedWorkspaceCwd } : {}),
        watch,
        nativeResumeCwd,
        owner,
        ...(ownerCwd ? { ownerCwd } : {}),
        ...(ownerUnknown ? { ownerUnknown: true } : {}),
        ...(ownerPending ? { ownerPending: true } : {}),
      });
    }
  });
  return out;
}
