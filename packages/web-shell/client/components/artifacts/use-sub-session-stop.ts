/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';

export interface SubSessionStopProps {
  subSessionTasks?: readonly DaemonSessionSubSessionTaskStatus[];
  onCancelSubSession?: (
    task: DaemonSessionSubSessionTaskStatus,
  ) => Promise<void> | void;
  cancellingSubSessionIds?: ReadonlySet<string>;
}

interface SubSessionTab {
  kind: string;
  sessionId?: unknown;
  remote?: unknown;
}

function localSessionId(tab: SubSessionTab | undefined): string | undefined {
  if (tab?.kind !== 'session' || tab.remote) return undefined;
  return typeof tab.sessionId === 'string' ? tab.sessionId : undefined;
}

export function useSubSessionStop({
  activeTab,
  tasks,
  onCancelSubSession,
  cancellingSubSessionIds,
}: {
  activeTab: SubSessionTab | undefined;
  tasks: readonly DaemonSessionSubSessionTaskStatus[];
  onCancelSubSession?: (
    task: DaemonSessionSubSessionTaskStatus,
  ) => Promise<void> | void;
  cancellingSubSessionIds?: ReadonlySet<string>;
}) {
  const activeSessionId = localSessionId(activeTab);
  const activeTask =
    activeSessionId !== undefined && onCancelSubSession
      ? tasks.find(
          (task) =>
            task.sessionId === activeSessionId &&
            !task.daemonLink &&
            task.status === 'running',
        )
      : undefined;
  const stopDisabled =
    activeTask !== undefined &&
    (cancellingSubSessionIds?.has(activeTask.sessionId) ?? false);
  const cancelActiveSubSession = () => {
    if (!activeTask || !onCancelSubSession || stopDisabled) {
      return;
    }
    return onCancelSubSession(activeTask);
  };
  return {
    showStop: activeTask !== undefined,
    stopDisabled,
    cancelActiveSubSession,
  };
}
