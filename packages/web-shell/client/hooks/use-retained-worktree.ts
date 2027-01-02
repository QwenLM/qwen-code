/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonSessionClient,
  DaemonSessionSummary,
  WorktreeRestoreProgress,
} from '@qwen-code/sdk/daemon';
import {
  isRetryableWorktreeRestoreFailure,
  WorktreeSnapshotUnavailableError,
  worktreeRestoreFailureKey,
} from '../daemon/session/worktree-restore-error.js';
import {
  canSendAfterRestore,
  matchesRestoredCheckout,
  resumeEditorSubmit,
} from './hibernate-send.js';
import type { UseComposerCoreOptions } from './useComposerCore.js';
import { requireWorkspaceSession } from '../daemon/session/session-adapter.js';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
} from '../daemon/session/types.js';
import type { WebShellLanguage } from '../i18n-language.js';

type Target = NonNullable<DaemonConnectionState['retainedWorktree']>;

export type RetainedWorktreeFailureStage = 'restore' | 'open' | 'send';
export type RetainedWorktreeFailureKind =
  | 'retryable'
  | 'snapshot-missing'
  | 'open'
  | 'permanent';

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
  onFailure: (error: unknown, stage: RetainedWorktreeFailureStage) => void,
  client?: Pick<DaemonClient, 'listWorkspaceSessionsPage'>,
  submit: UseComposerCoreOptions['onSubmit'] = () => false,
  writeBlocked = true,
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
  type Attempt = {
    target: Target;
    visit: () => boolean;
    sample?: WorktreeRestoreProgress;
  };
  const pending = useRef(new Map<string, Attempt>());
  const [busy, setBusy] = useState<ReadonlyMap<string, Attempt>>(new Map());
  const attempted = useRef<Target | undefined>(undefined);
  const failure = useRef<
    | {
        target: Target;
        kind: RetainedWorktreeFailureKind;
        messageKey?: string;
        visitCurrent?: () => boolean;
      }
    | undefined
  >(undefined);
  const owner = useRef(0);
  const handoff = useRef<
    | {
        session: DaemonSessionClient;
        current: () => boolean;
        resume: (submit: UseComposerCoreOptions['onSubmit']) => void;
      }
    | undefined
  >(undefined);
  const { sessionId, workspaceCwd, sessionContext } = connection;
  useLayoutEffect(
    () => () => {
      owner.current++;
      handoff.current = undefined;
    },
    [sessionId, workspaceCwd, sessionContext?.kind, client],
  );
  // loadSession resolves after scheduling the connected render, not after commit.
  useLayoutEffect(() => {
    const next = handoff.current;
    if (!next) return;
    const { session } = next;
    if (
      next.current() &&
      sessionId === session.sessionId &&
      workspaceCwd === session.workspaceCwd &&
      sessionContext?.kind === 'workspace' &&
      sessionContext.cwd === workspaceCwd
    ) {
      if (connection.status === 'connecting') return;
      if (
        connection.status === 'connected' &&
        connection.clientId === session.clientId
      ) {
        if (writeBlocked) return;
        handoff.current = undefined;
        next.resume(submit);
        return;
      }
    }
    handoff.current = undefined;
  });
  if (
    failure.current?.kind === 'open' &&
    (!failure.current.visitCurrent?.() ||
      (connection.status === 'connected' && connection.sessionId !== undefined))
  ) {
    failure.current = undefined;
  }
  const openFailure =
    !target && failure.current?.kind === 'open' ? failure.current : undefined;
  const returning =
    connection.status === 'connecting' &&
    sessionContext?.kind === 'workspace' &&
    sessionContext.cwd === workspaceCwd &&
    sessionId
      ? busy.get(JSON.stringify([workspaceCwd, sessionId]))
      : undefined;
  const restoreTarget = target;
  const activeTarget =
    restoreTarget ?? openFailure?.target ?? returning?.target;
  const activeKey = activeTarget
    ? JSON.stringify([activeTarget.workspaceCwd, activeTarget.sessionId])
    : undefined;
  const activeAttempt = activeKey ? busy.get(activeKey) : undefined;
  const genericKey =
    activeTarget &&
    activeAttempt &&
    !(activeAttempt.target === activeTarget && activeAttempt.visit())
      ? activeKey
      : undefined;
  const [readyGeneric, setReadyGeneric] = useState<string>();
  useEffect(() => {
    if (!genericKey) {
      setReadyGeneric(undefined);
      return;
    }
    const timer = setTimeout(() => setReadyGeneric(genericKey), 800);
    return () => clearTimeout(timer);
  }, [genericKey]);
  if (!activeTarget) return undefined;
  const { sessionId: targetSessionId, workspaceCwd: targetWorkspaceCwd } =
    activeTarget;
  const key = activeKey!;
  const unavailable =
    summary !== undefined &&
    summary.sessionId === targetSessionId &&
    summary.workspaceCwd === targetWorkspaceCwd &&
    summary.worktree?.canRestore === false;
  const canRestore =
    Boolean(restoreTarget) &&
    !unavailable &&
    connection.capabilities?.features.includes('session_worktree_restore_v1');
  const active = () =>
    restoreTarget !== undefined &&
    current.current === restoreTarget &&
    isCurrent();
  type Args = Parameters<UseComposerCoreOptions['onSubmit']>;
  const restore = async (args?: Args) => {
    if (!restoreTarget || !canRestore || !active() || pending.current.has(key))
      return;
    if (args && attempted.current === restoreTarget) return;
    const generation = owner.current;
    const sameVisit = () => owner.current === generation && isCurrent();
    const publish = (sample?: WorktreeRestoreProgress) => {
      pending.current.set(key, {
        target: restoreTarget,
        visit: sameVisit,
        sample,
      });
      setBusy(new Map(pending.current));
    };
    publish();
    let latest: WorktreeRestoreProgress = { stage: 'preparing' };
    const onProgress = (sample: WorktreeRestoreProgress) => {
      const attempt = pending.current.get(key);
      if (attempt?.visit !== sameVisit || !active() || !sameVisit()) return;
      latest = sample;
      if (attempt.sample) publish(sample);
    };
    const delay = setTimeout(() => publish(latest), 800);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let failureStage: RetainedWorktreeFailureStage = 'restore';
    let snapshot: DaemonSessionSummary | undefined;
    try {
      if (args) {
        if (!client) return;
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const page = await client.listWorkspaceSessionsPage(
            targetWorkspaceCwd,
            { cursor },
          );
          if (!active() || !sameVisit() || !args[4]?.isCurrentDraft?.()) return;
          snapshot = page.sessions.find(
            (s) =>
              s.sessionId === targetSessionId &&
              s.workspaceCwd === targetWorkspaceCwd,
          );
          if (snapshot) break;
          cursor = page.nextCursor;
          if (!cursor || seen.has(cursor)) break;
          seen.add(cursor);
        } while (cursor);
        if (
          !snapshot ||
          snapshot.isArchived ||
          !canSendAfterRestore(snapshot, { allowUnknownEligibility: true })
        )
          throw new WorktreeSnapshotUnavailableError();
      }
      attempted.current = restoreTarget;
      const restoredSession = await actions.restoreWorktreeSession(
        targetSessionId,
        {
          workspaceCwd: targetWorkspaceCwd,
          onProgress,
          released,
        },
      );
      if (!active() || !sameVisit()) {
        await restoredSession.detach().catch(() => {});
        return;
      }
      requireWorkspaceSession(
        restoredSession,
        targetWorkspaceCwd,
        targetSessionId,
      );
      if (snapshot && !matchesRestoredCheckout(snapshot, restoredSession)) {
        await restoredSession.detach().catch(() => {});
        throw new Error('Unexpected restored worktree');
      }
      failureStage = 'open';
      await actions.loadSession(targetSessionId, {
        workspaceCwd: targetWorkspaceCwd,
        sessionContext: { kind: 'workspace', cwd: targetWorkspaceCwd },
        restoredSession,
      });
      if (failure.current?.target === restoreTarget)
        failure.current = undefined;
      if (args && sameVisit()) {
        handoff.current = {
          session: restoredSession,
          current: sameVisit,
          resume: (send) =>
            resumeEditorSubmit(args, send, (error) => onFailure(error, 'send')),
        };
      }
    } catch (error) {
      if (!sameVisit()) return;
      // A rejected lookup for an edited draft is still a cancellation.
      if (args && !snapshot && (!active() || !args[4]?.isCurrentDraft?.()))
        return;
      attempted.current = restoreTarget;
      const kind: RetainedWorktreeFailureKind =
        failureStage === 'open'
          ? 'open'
          : error instanceof WorktreeSnapshotUnavailableError
            ? 'snapshot-missing'
            : isRetryableWorktreeRestoreFailure(error)
              ? 'retryable'
              : 'permanent';
      failure.current = {
        target: restoreTarget,
        kind,
        messageKey:
          kind === 'permanent' ? worktreeRestoreFailureKey(error) : undefined,
        visitCurrent: kind === 'open' ? isCurrent : undefined,
      };
      onFailure(error, failureStage);
    } finally {
      release();
      clearTimeout(delay);
      pending.current.delete(key);
      setBusy(new Map(pending.current));
    }
  };
  const send: UseComposerCoreOptions['onSubmit'] = (...args) => {
    if (restoreTarget && args[3] && args[4]?.isCurrentDraft?.())
      void restore(args);
    return false;
  };
  const progress: WorktreeRestoreProgress | undefined =
    activeAttempt?.sample &&
    activeAttempt.target === activeTarget &&
    activeAttempt.visit()
      ? activeAttempt.sample
      : genericKey && readyGeneric === genericKey
        ? { stage: 'preparing' }
        : undefined;
  return {
    restore: () => restore(),
    send,
    canRestore,
    busy: Boolean(activeAttempt),
    progress,
    manualOnly: attempted.current === activeTarget,
    failureKind:
      failure.current?.target === activeTarget
        ? failure.current.kind
        : undefined,
    failureMessageKey:
      failure.current?.target === activeTarget
        ? failure.current.messageKey
        : undefined,
  };
}
