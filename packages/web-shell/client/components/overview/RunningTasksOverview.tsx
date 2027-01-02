/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useSharedNow } from '../../hooks/useSharedNow';
import {
  cancelComposerTask,
  formatComposerTaskDuration,
} from '../composer/composerTaskHelpers';
import { Button } from '../ui/button';
import {
  loadRunningTasks,
  readOwner,
  readTasks,
  type RunningRow,
  type TaskClient,
} from './running-tasks';

interface Props {
  client: TaskClient;
  workspaces?: readonly DaemonWorkspaceCapability[];
  maxBatchWorkspaces?: number;
  excluded: ReadonlySet<string>;
  search: string;
  type: string;
  setType: (type: string) => void;
  refreshVersion: number;
  canStop: (row: RunningRow) => boolean;
  onOpen: (row: RunningRow) => void;
}

export function RunningTasksOverview({
  client,
  workspaces,
  maxBatchWorkspaces,
  excluded,
  search,
  type,
  setType,
  refreshVersion,
  canStop,
  onOpen,
}: Props) {
  const { t } = useI18n();
  const now = useSharedNow(true);
  const [result, setResult] =
    useState<Awaited<ReturnType<typeof loadRunningTasks>>>();
  const [revision, setRevision] = useState(0);
  const [confirm, setConfirm] = useState<RunningRow>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const prefix = useId();
  const filter = useRef<HTMLSelectElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<RunningRow | undefined>(undefined);
  const restoreFocus = useRef(false);
  const [loading, setLoading] = useState(true);
  const current = useRef<AbortController | null>(null);
  function arm(next: RunningRow) {
    confirmRef.current = next;
    setConfirm(next);
  }
  function clearConfirm() {
    confirmRef.current = undefined;
    setConfirm(undefined);
  }
  function dismiss() {
    clearConfirm();
    trigger.current?.focus();
  }
  const allowed = useRef(canStop);
  useLayoutEffect(() => {
    allowed.current = canStop;
  });
  useEffect(() => {
    confirmRef.current = undefined;
    setConfirm(undefined);
  }, [search, excluded]);
  useEffect(() => {
    setError('');
  }, [refreshVersion]);
  useLayoutEffect(() => {
    const request = new AbortController();
    current.current = request;
    setLoading(true);
    const hadConfirm = confirmRef.current !== undefined;
    confirmRef.current = undefined;
    setConfirm(undefined);
    restoreFocus.current = hadConfirm;
    if (hadConfirm) trigger.current?.focus();
    void loadRunningTasks(
      client,
      workspaces ?? [],
      request.signal,
      maxBatchWorkspaces,
    ).then((value) => {
      if (request.signal.aborted) return;
      setResult(value);
      setLoading(false);
    });
    return () => request.abort();
  }, [client, workspaces, maxBatchWorkspaces, refreshVersion, revision]);
  useEffect(() => {
    if (loading || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (
      !trigger.current?.isConnected &&
      (document.activeElement === document.body ||
        document.activeElement === null)
    ) {
      filter.current?.focus();
    }
  }, [loading, result]);
  async function act(row: RunningRow, stop: boolean) {
    const request = current.current;
    if (!request || busy || loading) return;
    let sent = false;
    if (stop) filter.current?.focus();
    setBusy(true);
    clearConfirm();
    setError('');
    try {
      const { task, sessionId } = row;
      await readOwner(client, row);
      request.signal.throwIfAborted();
      if (!stop) {
        onOpen(row);
        return;
      }
      if (!('startTime' in task)) return;
      const { tasks } = await readTasks(client, sessionId);
      const fresh = tasks.filter(
        (item) => item.id === task.id && item.kind === task.kind,
      );
      if (
        request.signal.aborted ||
        !allowed.current(row) ||
        fresh.length !== 1 ||
        fresh[0]?.startTime !== task.startTime
      ) {
        setError(t('runningTasks.changed'));
        return;
      }
      await cancelComposerTask(
        {
          cancelTask: (id, kind) => {
            sent = true;
            return client.sessionTaskCancel(sessionId, id, kind);
          },
        },
        task,
      );
    } catch (error) {
      if (!stop && request.signal.aborted) return;
      const code = error instanceof Error && 'code' in error && error.code;
      if (!stop) setError(t('runningTasks.openFailed'));
      else if (!sent) setError(t('runningTasks.changed'));
      else if (code === 'not_running' || code === 'not_found')
        setError(t('tasks.alreadyStopped'));
      else setError(t('tasks.cancelFailed'));
    } finally {
      setBusy(false);
      if (stop && (sent || !request.signal.aborted)) setRevision((v) => v + 1);
    }
  }
  const kinds = {
    agent: t('common.agent'),
    shell: t('tasks.kind.shell'),
    monitor: t('tasks.kind.monitor'),
    workflow: t('tasks.kind.workflow'),
    scheduled: t('runningTasks.scheduled'),
  };
  const query = search.trim().toLowerCase();
  const rows = result?.rows.filter(
    ({ task, name, workspaceCwd, sessionId }) =>
      !excluded.has(workspaceCwd) &&
      (!type || type === task.kind) &&
      [
        name,
        workspaceCwd,
        sessionId,
        task.id,
        'label' in task ? task.label : '',
      ].some((text) => text.toLowerCase().includes(query)),
  );
  const missing = result?.missing.filter((cwd) => !excluded.has(cwd)) ?? [];
  return (
    <section
      className="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && confirm) {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <select
          className="min-h-11 max-w-full rounded-md border bg-background px-2 text-foreground sm:min-h-10"
          ref={filter}
          aria-label={t('runningTasks.type')}
          value={type}
          onChange={(e) => {
            setType(e.target.value);
            clearConfirm();
          }}
        >
          <option value="">{t('runningTasks.types')}</option>
          {Object.entries(kinds).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <span className="min-w-0 flex-1 basis-64 text-muted-foreground">
          {t('runningTasks.scope')}
        </span>
      </div>
      {error && <div role="alert">{error}</div>}
      {!workspaces ? (
        <div role="status">{t('runningTasks.unsupported')}</div>
      ) : !result || loading ? (
        <div role="status">{t('common.loading')}</div>
      ) : missing.length ? (
        <div role="alert">
          {t('runningTasks.partial')} {missing.join(', ')}
        </div>
      ) : !rows?.length ? (
        <div role="status">
          {t(result.rows.length ? 'common.noResults' : 'tasks.empty')}
        </div>
      ) : null}
      {rows?.map((row, index) => {
        const description = `${prefix}-${index}`;
        const { task, name, sessionId, workspaceCwd } = row;
        const duration =
          'label' in task
            ? (formatComposerTaskDuration(task, now) ?? '—')
            : '—';
        return (
          <div
            key={JSON.stringify([workspaceCwd, sessionId, task.kind, task.id])}
            className="flex flex-wrap items-center gap-2 border-b py-2"
            data-running-task={task.kind}
          >
            <div id={description} className="min-w-0 flex-1 basis-64">
              <div className="font-medium">
                {kinds[task.kind]} · {t(`tasks.${task.status}`)} ·{' '}
                <span data-running-duration="" className="tabular-nums">
                  {duration}
                </span>
              </div>
              <div>
                {'label' in task && task.label ? `${task.label} · ` : ''}
                {task.id}
              </div>
              <div className="text-muted-foreground">
                {workspaceCwd} · {name}
                {name !== sessionId && ` · ${sessionId}`}
              </div>
            </div>
            <Button
              variant="outline"
              className="min-h-11 aria-disabled:opacity-50 sm:min-h-8"
              aria-describedby={description}
              aria-disabled={loading || busy}
              onClick={() => void act(row, false)}
            >
              {t('sources.openSession')}
            </Button>
            {'startTime' in task &&
              Number.isFinite(task.startTime) &&
              canStop(row) && (
                <>
                  <Button
                    variant="ghost"
                    className="min-h-11 aria-disabled:opacity-50 sm:min-h-8"
                    aria-describedby={description}
                    aria-disabled={loading || busy}
                    onClick={(event) => {
                      if (loading || busy) return;
                      if (confirm === row) {
                        void act(row, true);
                        return;
                      }
                      trigger.current = event.currentTarget;
                      arm(row);
                    }}
                  >
                    {t(
                      confirm === row
                        ? 'tasks.action.confirmStop'
                        : 'tasks.action.stop',
                    )}
                  </Button>
                  {confirm === row && (
                    <Button
                      variant="ghost"
                      className="min-h-11 sm:min-h-8"
                      aria-describedby={description}
                      autoFocus
                      onClick={dismiss}
                    >
                      {t('common.cancel')}
                    </Button>
                  )}
                </>
              )}
          </div>
        );
      })}
    </section>
  );
}
