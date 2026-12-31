/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useLayoutEffect, useRef, useState } from 'react';
import { requireWorkspaceSession } from '../daemon/session/session-adapter.js';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
} from '../daemon/session/types.js';
import type { WebShellLanguage } from '../i18n-language.js';

type Target = NonNullable<DaemonConnectionState['retainedWorktree']>;

export const retainedWorktreeHint: Record<WebShellLanguage, string> = {
  en: 'This worktree was reclaimed. Restore its snapshot to continue.',
  'zh-CN': '工作树已回收，恢复快照后可继续会话。',
  'zh-TW': '工作樹已回收，復原快照後可繼續會話。',
  ja: '作業ツリーは削除されました。スナップショットを復元すると再開できます。',
  ru: 'Рабочее дерево удалено. Восстановите снимок, чтобы продолжить.',
  ar: 'أُزيلت شجرة العمل. استعد اللقطة للمتابعة.',
};

export function useRetainedWorktree(
  connection: DaemonConnectionState,
  actions: Pick<DaemonSessionActions, 'restoreWorktreeSession' | 'loadSession'>,
  isCurrent: () => boolean,
  onFailure: (error: unknown) => void,
  summary?: DaemonSessionSummary,
) {
  const retained = connection.retainedWorktree;
  const target =
    retained &&
    connection.status === 'error' &&
    connection.sessionId === retained.sessionId &&
    connection.workspaceCwd === retained.workspaceCwd &&
    connection.sessionContext?.kind === 'workspace' &&
    connection.sessionContext.cwd === retained.workspaceCwd
      ? retained
      : undefined;
  const current = useRef<Target | undefined>(undefined);
  useLayoutEffect(() => {
    current.current = target;
    return () => {
      current.current = undefined;
    };
  }, [target]);
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  if (!target) return undefined;
  const { sessionId, workspaceCwd } = target;
  const key = JSON.stringify([workspaceCwd, sessionId]);
  const unavailable =
    summary?.sessionId === sessionId &&
    summary.workspaceCwd === workspaceCwd &&
    summary.worktree?.canRestore === false;
  const canRestore =
    !unavailable &&
    connection.capabilities?.features.includes('session_worktree_restore_v1');
  const active = () => current.current === target && isCurrent();
  async function restore() {
    if (!canRestore || !active() || pending.current.has(key)) return;
    pending.current.add(key);
    setBusy(new Set(pending.current));
    try {
      const restoredSession = await actions.restoreWorktreeSession(sessionId, {
        workspaceCwd,
      });
      if (!active()) {
        await restoredSession.detach().catch(() => {});
        return;
      }
      requireWorkspaceSession(restoredSession, workspaceCwd, sessionId);
      await actions.loadSession(sessionId, {
        workspaceCwd,
        sessionContext: { kind: 'workspace', cwd: workspaceCwd },
        restoredSession,
      });
    } catch (error) {
      if (active()) onFailure(error);
    } finally {
      pending.current.delete(key);
      setBusy(new Set(pending.current));
    }
  }
  return { restore, canRestore, busy: busy.has(key) };
}
