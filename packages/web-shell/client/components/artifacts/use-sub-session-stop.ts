import { useState } from 'react';
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';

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
  client,
  onError,
  cancelFailedMessage,
}: {
  activeTab: SubSessionTab | undefined;
  tasks: readonly DaemonSessionSubSessionTaskStatus[];
  client: {
    cancel: (
      sessionId: string,
      clientId?: string,
      options?: { cancelReason?: 'interrupted' | 'user' },
    ) => Promise<unknown>;
  };
  onError?: (error: unknown, fallback: string) => void;
  cancelFailedMessage: string;
}) {
  const [cancelingIds, setCancelingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const activeSessionId = localSessionId(activeTab);
  const showStop =
    activeSessionId !== undefined &&
    tasks.some(
      (task) =>
        task.sessionId === activeSessionId &&
        !task.daemonLink &&
        task.status === 'running',
    );
  const cancelActiveSubSession = async () => {
    if (
      activeSessionId === undefined ||
      !showStop ||
      cancelingIds.has(activeSessionId)
    ) {
      return;
    }
    const sessionId = activeSessionId;
    setCancelingIds((current) => new Set(current).add(sessionId));
    try {
      await client.cancel(sessionId, undefined, { cancelReason: 'user' });
    } catch (error) {
      onError?.(error, cancelFailedMessage);
    } finally {
      setCancelingIds((current) => {
        if (!current.has(sessionId)) return current;
        const next = new Set(current);
        next.delete(sessionId);
        return next;
      });
    }
  };
  return {
    showStop,
    stopDisabled:
      activeSessionId !== undefined && cancelingIds.has(activeSessionId),
    cancelActiveSubSession,
  };
}
