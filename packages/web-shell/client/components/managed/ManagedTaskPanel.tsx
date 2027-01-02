import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement } from '../../utils/dom';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { TaskStatusBadge } from '../../tasks-core/TaskStatusBadge';
import { TaskDetailField } from '../../tasks-core/TaskDetailField';
import { isTerminalTaskStatus } from '../../tasks-core/task-status';
import { ManagedArtifactContent } from './ManagedToolResultPanel';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedArtifact,
  ManagedToolResultReader,
} from './managed-tool-result-types';
import { destinationKey, useDelegationTargets } from './use-delegation-targets';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedTask,
} from './managed-agent-provider';
import { ManagedWorkerEnvironment } from './ManagedWorkerEnvironment';
import type { useManagedTasks } from './use-managed-tasks';
import type {
  ManagedTaskCancelState,
  useManagedTaskCancel,
} from './use-managed-task-cancel';

export function taskCancelMessage(state: ManagedTaskCancelState): string {
  return `managed.tasks.cancel.${state.status}`;
}

function taskErrorKey(code?: string): string {
  switch (code) {
    case 'task_forbidden':
    case 'actor_required':
    case 'actor_scope_mismatch':
      return 'managed.tasks.forbidden';
    case 'session_operation_active':
      return 'managed.tasks.operationBusy';
    case 'session_not_active':
      return 'managed.tasks.sessionInactive';
    case 'task_action_unavailable':
    case 'task_already_settled':
      return 'managed.tasks.actionUnavailable';
    case 'workspace_unavailable':
      return 'managed.tasks.workspaceUnavailable';
    case 'task_not_found':
    case 'session_not_found':
      return 'managed.tasks.notFound';
    case 'storage_unavailable':
      return 'managed.tasks.storage';
    default:
      return 'managed.tasks.readFailed';
  }
}

// Typed by the generated union, so a label for a kind the contract does
// not name fails the type check; a newer server's kind still reads as other.
const TASK_KINDS = new Set<ManagedTask['kind']>([
  'child_agent',
  'workflow',
  'background_shell',
  'monitor',
  'automation_run',
  'channel_delivery',
  'session_delegation',
]);

function taskKindKey(kind: ManagedTask['kind']): string {
  return `managed.tasks.kind.${TASK_KINDS.has(kind) ? kind : 'other'}`;
}

function targetFields(task: ManagedTask) {
  return [
    ['managed.tasks.targetWorkspace', task.targetWorkspaceId],
    ['managed.tasks.targetSession', task.targetSessionId],
    ['managed.tasks.targetTurn', task.targetTurnId],
  ] as const;
}

function compactId(id: string, text = id) {
  const short =
    text.length > 11 ? `${text.slice(0, 5)}…${text.slice(-4)}` : text;
  return (
    <bdi dir="ltr" className="inline-block" title={id}>
      <span aria-hidden={short !== id}>{short}</span>
      {short !== id && <span className="sr-only">{id}</span>}
    </bdi>
  );
}

export function ManagedTaskPanel({
  wide,
  workerEnvironment,
  tasksAvailable = true,
  tasks,
  cancel,
  canCancel,
  reader,
  clientId,
  sessionId,
  onClose,
  restoreFocus,
  waitingSessions,
  onOpenChild,
  onOpenTarget,
  targetProvider,
  catalogRevision,
}: {
  wide: boolean;
  targetProvider?: Pick<ManagedAgentProvider, 'listSessions'>;
  catalogRevision?: number;
  workerEnvironment?: ManagedAgentSessionSummary['workerEnvironment'];
  tasksAvailable?: boolean;
  tasks: ReturnType<typeof useManagedTasks>;
  cancel: ReturnType<typeof useManagedTaskCancel>;
  canCancel: boolean;
  reader?: ManagedToolResultReader;
  clientId: string;
  sessionId: string;
  onClose: () => void;
  restoreFocus: () => void;
  waitingSessions?: ReadonlySet<string>;
  onOpenChild?: (sessionId: string) => void;
  /** Leaves this Session for the one a Workspace delegation runs in. */
  onOpenTarget?: (sessionId: string, workspaceId: string) => void;
}) {
  const { t, language } = useI18n();
  const heading = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scroll = useRef(0);
  const [confirm, setConfirm] = useState<string>();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const [artifactId, setArtifactId] = useState<string>();
  useEffect(() => {
    setConfirm(undefined);
    setArtifactId(undefined);
  }, [tasks.selectedId]);
  useLayoutEffect(() => {
    if (!tasks.selectedId && listRef.current)
      listRef.current.scrollTop = scroll.current;
    bodyRef.current?.focus();
  }, [tasks.selectedId]);
  useLayoutEffect(() => {
    if (confirm) confirmRef.current?.focus();
    else bodyRef.current?.focus();
  }, [confirm]);
  const time = (value?: number) =>
    value === undefined
      ? t('managed.tasks.notStarted')
      : new Date(value).toLocaleString(language);
  const task = tasks.task;
  const groups = new Map<string, ManagedTask[]>();
  const destinations = new Set<string>();
  for (const row of tasks.page.data) {
    const target = destinationKey(row);
    if (target) destinations.add(target);
    const key = target ?? `task:${row.taskId}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const selectedTarget = task && destinationKey(task);
  if (selectedTarget) destinations.add(selectedTarget);
  const [visible, setVisible] = useState(() => !document.hidden);
  const pendingTargetFocus = useRef<string | null>(null);
  useEffect(() => {
    const changed = () => {
      const body = bodyRef.current;
      if (document.hidden && body) {
        const active = getShadowAwareActiveElement(body);
        const key = active?.getAttribute('data-delegation-target');
        if (key && body.contains(active)) {
          // Keep focus inside the panel while revalidation removes the button.
          pendingTargetFocus.current = key;
          body.focus({ preventScroll: true });
        }
      }
      setVisible(!document.hidden);
    };
    document.addEventListener('visibilitychange', changed);
    return () => {
      document.removeEventListener('visibilitychange', changed);
      pendingTargetFocus.current = null;
    };
  }, [clientId, sessionId, targetProvider, tasks.selectedId]);
  const targets = useDelegationTargets(
    visible && tasksAvailable && tasks.error === undefined
      ? targetProvider
      : undefined,
    clientId,
    sessionId,
    catalogRevision,
    destinations,
  );
  useLayoutEffect(() => {
    if (!visible || targets.loading) return;
    const key = pendingTargetFocus.current;
    pendingTargetFocus.current = null;
    const body = bodyRef.current;
    if (!key || !body || getShadowAwareActiveElement(body) !== body) return;
    const buttons = body.querySelectorAll<HTMLButtonElement>(
      '[data-delegation-target]',
    );
    Array.from(buttons)
      .find((button) => button.dataset.delegationTarget === key)
      ?.focus({ preventScroll: true });
  }, [visible, targets.loading]);
  const targetContext = (row: ManagedTask) => {
    const key = destinationKey(row);
    if (!key) return null;
    const summary = targets.find(row);
    if (!summary)
      return (
        <p className="text-xs text-muted-foreground">
          {t(targets.loading ? 'managed.loading' : 'managed.tasks.noSummary')}
        </p>
      );
    const tree = summary.worktree;
    const ready =
      tree?.state === 'ready' &&
      tree.sessionId === row.targetSessionId &&
      tree.workspaceId === row.targetWorkspaceId;
    const cwd = ready
      ? tree.cwdRelative || summary.workspace?.cwdRelative
      : summary.workspace?.cwdRelative;
    return (
      <div className="space-y-1 break-all text-xs">
        {cwd && (
          <p>
            {t('managed.tasks.directory')}: <bdi dir="ltr">{cwd}</bdi>
          </p>
        )}
        {ready && tree.branch && (
          <p>
            {t('managed.tasks.branch')}: <bdi dir="ltr">{tree.branch}</bdi>
          </p>
        )}
        {onOpenTarget && (
          <Button
            data-delegation-target={key}
            variant="outline"
            size="sm"
            className="h-auto max-w-full whitespace-normal"
            onClick={() =>
              onOpenTarget(row.targetSessionId!, row.targetWorkspaceId!)
            }
          >
            {t('managed.tasks.viewTarget')}
          </Button>
        )}
      </div>
    );
  };
  const close = () => {
    onClose();
    if (wide) restoreFocus();
  };
  const status = (taskId: string) => {
    const state = cancel.states[taskId];
    if (!state) return null;
    return (
      <div className="space-y-1" data-task-cancel-status={taskId}>
        <p role="status">{t(taskCancelMessage(state))}</p>
        {state.code && (
          <p className="text-muted-foreground">{t(taskErrorKey(state.code))}</p>
        )}
        {cancel.pendingTaskIds.includes(taskId) && !state.busy && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void cancel.resume(taskId)}
          >
            {t('managed.tasks.continue')}
          </Button>
        )}
      </div>
    );
  };
  const cancelControl = (task: ManagedTask) => {
    const state = cancel.states[task.taskId];
    if (cancel.pendingTaskIds.includes(task.taskId)) return status(task.taskId);
    return (
      <div className="space-y-2">
        {status(task.taskId)}
        {canCancel &&
          task.actionCapabilities.includes('cancel') &&
          !task.stopRequested &&
          (confirm === task.taskId ? (
            <div className="space-y-2">
              <p>{t('managed.tasks.confirmDescription')}</p>
              <div className="flex gap-2">
                <Button
                  ref={confirmRef}
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    setConfirm(undefined);
                    void cancel.submit(task);
                  }}
                >
                  {t('managed.tasks.confirmCancel')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirm(undefined)}
                >
                  {t('managed.tasks.keepRunning')}
                </Button>
              </div>
            </div>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={state?.busy}
              onClick={() => setConfirm(task.taskId)}
            >
              {t('managed.tasks.requestCancel')}
            </Button>
          ))}
      </div>
    );
  };

  const childStatus = (task: ManagedTask) => (
    <>
      {task.childSessionId && waitingSessions?.has(task.childSessionId) && (
        <Badge variant="outline">{t('managed.tasks.awaitingApproval')}</Badge>
      )}
      {task.stopRequested && !isTerminalTaskStatus(task.state) && (
        <p role="status">{t('managed.tasks.cancel.stopping')}</p>
      )}
      {task.approvalMode && (
        <p>
          {t('managed.tasks.approvalMode')}: {task.approvalMode}
        </p>
      )}
    </>
  );

  const title = t(
    workerEnvironment || !tasksAvailable
      ? 'environment.title'
      : 'managed.tasks.title',
  );
  const facts = workerEnvironment && (
    <ManagedWorkerEnvironment environment={workerEnvironment} />
  );
  const body = !tasksAvailable ? (
    <div
      ref={bodyRef}
      tabIndex={-1}
      className="flex min-h-0 flex-col gap-3 outline-none"
    >
      <Button className="self-start" variant="ghost" size="sm" onClick={close}>
        {t('common.close')}
      </Button>
      <div className="min-h-0 overflow-y-auto">
        {facts ?? <p role="status">{t('environment.unavailable')}</p>}
      </div>
    </div>
  ) : (
    <div
      ref={bodyRef}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col gap-3 outline-none"
    >
      <div className="flex shrink-0 flex-wrap gap-2">
        {tasks.selectedId && (
          <Button variant="ghost" size="sm" onClick={() => tasks.select()}>
            {t('managed.tasks.back')}
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            targets.refresh();
            tasks.refresh();
          }}
          disabled={tasks.loading}
        >
          {t('managed.refresh')}
        </Button>
        <Button variant="ghost" size="sm" onClick={close}>
          {t('managed.tasks.close')}
        </Button>
      </div>
      {tasks.error !== undefined && (
        <p role="alert" className="text-destructive">
          {t(
            taskErrorKey(
              tasks.error instanceof JavaManagedAgentHttpError
                ? tasks.error.code
                : undefined,
            ),
          )}
        </p>
      )}
      {tasks.page.activeChildCount !== undefined && (
        <p role="status">
          {t('managed.tasks.activeChildren', {
            count: tasks.page.activeChildCount,
          })}
        </p>
      )}
      {tasks.loading && <p role="status">{t('managed.loading')}</p>}
      {!tasks.selectedId ? (
        <div
          ref={listRef}
          className="min-h-0 flex-1 space-y-3 overflow-y-auto"
          onScroll={(event) => {
            scroll.current = event.currentTarget.scrollTop;
          }}
        >
          {facts}
          {facts && <h3 className="font-medium">{t('managed.tasks.title')}</h3>}
          {[...groups].map(([key, rows]) => {
            const first = rows[0];
            const grouped = !!destinationKey(first);
            return (
              <div key={key} className="space-y-2 rounded-md border p-3">
                {grouped && (
                  <>
                    <h3 className="break-all font-medium">
                      {t('managed.tasks.targetSession')}:{' '}
                      <bdi dir="ltr">{first.targetSessionId}</bdi>
                    </h3>
                    <p className="break-all text-xs">
                      {t('managed.tasks.targetWorkspace')}:{' '}
                      <bdi dir="ltr">{first.targetWorkspaceId}</bdi>
                    </p>
                    {targetContext(first)}
                  </>
                )}
                {rows.map((task) => (
                  <div
                    key={task.taskId}
                    className={
                      grouped ? 'space-y-1 border-s-2 ps-2' : 'space-y-2'
                    }
                  >
                    <Button
                      variant="ghost"
                      className="h-auto w-full justify-start whitespace-normal text-start"
                      onClick={() => tasks.select(task.taskId)}
                    >
                      {task.kind === 'session_delegation' ? (
                        <span className="min-w-0 space-y-1 break-words">
                          <span className="block">
                            {t(taskKindKey(task.kind))} ·{' '}
                            {compactId(
                              task.taskId,
                              task.taskId.replace(/^task_/, ''),
                            )}
                          </span>
                          {targetFields(task).map(([key, id]) =>
                            id ? (
                              <span
                                key={key}
                                className={
                                  grouped && key !== 'managed.tasks.targetTurn'
                                    ? 'sr-only'
                                    : 'block text-xs font-normal'
                                }
                              >
                                <span className="text-muted-foreground">
                                  {t(key)}:{' '}
                                </span>
                                {compactId(id)}
                              </span>
                            ) : null,
                          )}
                        </span>
                      ) : (
                        <>
                          {t(taskKindKey(task.kind))} ·{' '}
                          {task.taskId.replace(/^task_/, '').slice(0, 8)}
                        </>
                      )}
                    </Button>
                    <TaskStatusBadge
                      status={task.state}
                      label={t(`managed.tasks.state.${task.state}`)}
                    />
                    {childStatus(task)}
                    <p className="text-muted-foreground">
                      {time(task.createdAt)}
                    </p>
                    {task.kind === 'session_delegation' && (
                      <p className="text-xs text-muted-foreground">
                        {t('managed.tasks.deliveryUnknown')}
                      </p>
                    )}
                    {cancelControl(task)}
                  </div>
                ))}
              </div>
            );
          })}
          {!tasks.loading &&
            tasks.error === undefined &&
            !tasks.page.data.length && (
              <p className="text-muted-foreground">
                {t(
                  tasks.page.hasMore || tasks.hasPrevious
                    ? 'managed.tasks.emptyPage'
                    : 'managed.tasks.empty',
                )}
              </p>
            )}
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!tasks.hasPrevious || tasks.loading}
              onClick={tasks.previous}
            >
              {t('managed.tasks.previous')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!tasks.page.hasMore || tasks.loading}
              onClick={tasks.next}
            >
              {t('managed.tasks.next')}
            </Button>
          </div>
          {cancel.pendingTaskIds
            .filter((id) => !tasks.page.data.some((task) => task.taskId === id))
            .map((id) => (
              <div key={id} className="rounded-md border p-3">
                <p className="break-all">{id}</p>
                {status(id)}
              </div>
            ))}
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          {!task && !tasks.loading && tasks.error === undefined && (
            <p role="status">{t('managed.loading')}</p>
          )}
          {task && (
            <>
              <p className="font-medium">{t(taskKindKey(task.kind))}</p>
              <p className="break-all">{task.taskId}</p>
              <TaskStatusBadge
                status={task.state}
                label={t(`managed.tasks.state.${task.state}`)}
              />
              {childStatus(task)}
              {task.childSessionId && onOpenChild && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenChild(task.childSessionId!)}
                >
                  {t('managed.tasks.viewChild')}
                </Button>
              )}
              {targetFields(task).map(([key, id]) =>
                id ? (
                  <TaskDetailField
                    key={key}
                    label={t(key)}
                    value={id}
                    machine
                  />
                ) : null,
              )}
              {targetContext(task)}
              {task.kind === 'session_delegation' && (
                <p className="text-xs text-muted-foreground">
                  {t('managed.tasks.deliveryUnknown')}
                </p>
              )}
              <div className="space-y-1">
                <TaskDetailField
                  label={t('managed.tasks.created')}
                  value={time(task.createdAt)}
                />
                <TaskDetailField
                  label={t('managed.tasks.started')}
                  value={time(task.startedAt)}
                />
                <TaskDetailField
                  label={t('managed.tasks.settled')}
                  value={
                    task.settledAt
                      ? time(task.settledAt)
                      : t('managed.tasks.unsettled')
                  }
                />
                {task.startedAt !== undefined && (
                  <TaskDetailField
                    label={t('managed.tasks.elapsed')}
                    value={t('managed.tasks.seconds', {
                      seconds: Math.max(
                        0,
                        Math.floor(
                          ((task.settledAt ?? Date.now()) - task.startedAt) /
                            1000,
                        ),
                      ),
                    })}
                  />
                )}
                {task.runtimeState && (
                  <TaskDetailField
                    label={t('managed.runtime')}
                    value={t(`managed.tasks.runtime.${task.runtimeState}`)}
                  />
                )}
              </div>
              {cancelControl(task)}
            </>
          )}
          <h3 className="font-medium">{t('managed.tasks.events')}</h3>
          {tasks.historyGap && (
            <p role="status">{t('managed.tasks.historyGap')}</p>
          )}
          <ol className="space-y-2">
            {tasks.events.flatMap((event) => {
              if (
                event.type !== 'state_changed' &&
                event.type !== 'output' &&
                event.type !== 'artifact'
              )
                return [];
              return (
                <li key={event.cursor} className="rounded-md border p-2">
                  <p className="text-muted-foreground">
                    {time(event.createdAt)}
                  </p>
                  {event.type === 'state_changed' && event.state && (
                    <p>{t(`managed.tasks.state.${event.state}`)}</p>
                  )}
                  {event.type === 'state_changed' && event.runtimeState && (
                    <p>
                      {t('managed.runtime')}:{' '}
                      {t(`managed.tasks.runtime.${event.runtimeState}`)}
                    </p>
                  )}
                  {event.type === 'output' && (
                    <pre className="whitespace-pre-wrap break-words">
                      {sanitizeControlChars(event.text ?? '')}
                    </pre>
                  )}
                  {event.truncated && (
                    <p>{t('managed.result.previewTruncated')}</p>
                  )}
                  {event.type === 'artifact' && (
                    <p className="break-all">{event.artifactId}</p>
                  )}
                </li>
              );
            })}
          </ol>
          {!tasks.events.length &&
            !tasks.loading &&
            tasks.error === undefined && <p>{t('managed.tasks.noEvents')}</p>}
          {tasks.moreEvents && (
            <Button
              variant="outline"
              size="sm"
              disabled={tasks.loading}
              onClick={tasks.loadMoreEvents}
            >
              {t('managed.more')}
            </Button>
          )}
          <h3 className="font-medium">{t('managed.result.outputs')}</h3>
          {task && !task.artifactRefs.length && (
            <p>{t('managed.tasks.noArtifacts')}</p>
          )}
          {task?.artifactRefs.map((id) => (
            <Button
              key={id}
              variant="outline"
              size="sm"
              className="max-w-full"
              disabled={!reader}
              onClick={() => setArtifactId(id)}
            >
              <span className="truncate">{id}</span>
            </Button>
          ))}
          {artifactId && reader && (
            <TaskArtifact
              key={`${sessionId}:${artifactId}`}
              sessionId={sessionId}
              artifactId={artifactId}
              reader={reader}
              clientId={clientId}
            />
          )}
        </div>
      )}
    </div>
  );

  if (wide)
    return (
      <aside
        className="flex w-[360px] min-h-0 flex-col gap-3 rounded-md border p-3"
        aria-labelledby={heading}
        data-managed-task-panel="side"
      >
        <h2 id={heading} className="font-medium">
          {title}
        </h2>
        {body}
      </aside>
    );
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <DialogContent
        className="flex h-[90vh] flex-col sm:max-w-lg"
        showCloseButton={false}
        {...(!tasksAvailable && { 'aria-describedby': undefined })}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {tasksAvailable && (
            <DialogDescription>
              {t('managed.tasks.description')}
            </DialogDescription>
          )}
        </DialogHeader>
        <div
          className="flex min-h-0 flex-1 flex-col"
          data-managed-task-panel="dialog"
        >
          {body}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function TaskArtifact({
  sessionId,
  artifactId,
  reader,
  clientId,
}: {
  sessionId: string;
  artifactId: string;
  reader: ManagedToolResultReader;
  clientId: string;
}) {
  const { t } = useI18n();
  const [artifact, setArtifact] = useState<ManagedArtifact>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void reader
      .getArtifact(sessionId, artifactId, { clientId, signal: abort.signal })
      .then((response) => {
        if (abort.signal.aborted) return;
        if (
          response.artifact.session_id !== sessionId ||
          response.artifact.id !== artifactId
        )
          throw new Error('Task artifact identity mismatch');
        setArtifact(response.artifact);
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true);
      });
    return () => abort.abort();
  }, [sessionId, artifactId, reader, clientId]);
  if (error) return <p role="alert">{t('managed.tasks.readFailed')}</p>;
  return artifact ? (
    <ManagedArtifactContent
      artifact={artifact}
      reader={reader}
      clientId={clientId}
    />
  ) : (
    <p role="status">{t('managed.loading')}</p>
  );
}
