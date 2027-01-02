import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isTerminalTaskStatus } from '../../tasks-core/task-status';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedTask,
  ManagedTaskEvent,
  ManagedTaskPage,
} from './managed-agent-provider';

export function isManagedTaskTerminal(task: ManagedTask): boolean {
  return isTerminalTaskStatus(task.state);
}

function withoutDelivery(task: ManagedTask): ManagedTask {
  return task.deliverySha ? { ...task, deliverySha: undefined } : task;
}

function retainTerminalTask(
  previous: ManagedTask | undefined,
  task: ManagedTask,
): ManagedTask {
  return previous &&
    isManagedTaskTerminal(previous) &&
    !isManagedTaskTerminal(task)
    ? withoutDelivery(previous)
    : task;
}

function isTransientReadError(error: unknown): boolean {
  if (error && typeof error === 'object' && 'status' in error) {
    const { status } = error;
    return (
      status === 408 ||
      status === 429 ||
      (typeof status === 'number' && status >= 500 && status < 600)
    );
  }
  return (
    error instanceof TypeError ||
    (error instanceof DOMException &&
      (error.name === 'NetworkError' || error.name === 'TimeoutError'))
  );
}

const emptyDetail = {
  task: undefined,
  events: [] as ManagedTaskEvent[],
  eventCursor: undefined,
  moreEvents: false,
  historyGap: false,
};

export function useManagedTasks(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  open: boolean,
  workspaceId?: string,
) {
  const owner = useMemo(
    () => ({ provider, clientId, sessionId, workspaceId }),
    [provider, clientId, sessionId, workspaceId],
  );
  const [state, setState] = useState<{
    owner: typeof owner;
    cursors: string[];
    page: ManagedTaskPage;
    selectedId?: string;
    restoring?: boolean;
    task?: ManagedTask;
    events: ManagedTaskEvent[];
    eventCursor?: string;
    moreEvents: boolean;
    historyGap: boolean;
    loading: boolean;
    error?: unknown;
  }>({
    owner,
    cursors: [],
    page: { data: [], hasMore: false },
    ...emptyDetail,
    loading: false,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const [revision, setRevision] = useState(0);
  const [visible, setVisible] = useState(() => !document.hidden);
  const generation = useRef(0);
  const ownsState = state.owner === owner;
  const cursor = ownsState ? state.cursors.at(-1) : undefined;

  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  useEffect(() => {
    setState({
      owner,
      cursors: [],
      page: { data: [], hasMore: false },
      ...emptyDetail,
      loading: false,
    });
  }, [owner]);

  useEffect(() => {
    const api = provider.tasks;
    if (!open || !visible || !sessionId || !api) return;
    const abort = new AbortController();
    const id = ++generation.current;
    let timer: ReturnType<typeof setTimeout>;
    const current = () => !abort.signal.aborted && generation.current === id;
    const update = (patch: Partial<typeof state>) => {
      if (current())
        setState((value) =>
          value.owner === owner ? { ...value, ...patch } : value,
        );
    };
    const transientFailure = (error: unknown) => {
      if (current())
        setState((value) =>
          value.owner === owner
            ? {
                ...value,
                error,
                task: value.task && withoutDelivery(value.task),
              }
            : value,
        );
    };
    // The next poll can run before React commits a revocation or event checkpoint.
    const initial = stateRef.current;
    let selection = initial.owner === owner ? initial.selectedId : undefined;
    let restoring = initial.owner === owner && initial.restoring;
    let after = initial.eventCursor;
    let moreEvents = initial.moreEvents;
    async function poll(showLoading = false) {
      if (showLoading) update({ loading: true });
      const request = { clientId, signal: abort.signal };
      try {
        let page: ManagedTaskPage | undefined;
        try {
          page = await api!.list(sessionId!, { ...request, cursor, limit: 50 });
          if (
            !Array.isArray(page?.data) ||
            page.data.some((row) => row?.sessionId !== sessionId)
          )
            throw new Error('Task page identity mismatch');
        } catch (error) {
          if (!selection || restoring || !isTransientReadError(error))
            throw error;
          const cached = stateRef.current;
          const known =
            cached.task ??
            cached.page.data.find((row) => row.taskId === selection);
          if (
            cached.owner !== owner ||
            known?.taskId !== selection ||
            known.sessionId !== sessionId
          )
            throw error;
          transientFailure(error);
        }
        if (page && restoring && current()) {
          // A saved ID is only a hint until the source page confirms it.
          if (!page.data.some((row) => row.taskId === selection))
            selection = undefined;
          restoring = false;
          update({ selectedId: selection, restoring: false });
        }
        const selectedId = selection;
        if (page && current()) {
          const rows = page.data.map(withoutDelivery);
          const settled = rows.find(
            (row) => row.taskId === selectedId && isManagedTaskTerminal(row),
          );
          setState((value) =>
            value.owner === owner
              ? {
                  ...value,
                  task:
                    settled &&
                    value.task?.deliverySha &&
                    settled.taskId === value.task.taskId &&
                    settled.state === value.task.state &&
                    settled.targetWorkspaceId ===
                      value.task.targetWorkspaceId &&
                    settled.targetSessionId === value.task.targetSessionId &&
                    settled.targetTurnId === value.task.targetTurnId
                      ? value.task
                      : (settled ?? value.task),
                  page: {
                    ...page,
                    data: rows.map((task) =>
                      retainTerminalTask(
                        value.task?.taskId === task.taskId
                          ? value.task
                          : value.page.data.find(
                              (row) => row.taskId === task.taskId,
                            ),
                        task,
                      ),
                    ),
                  },
                }
              : value,
          );
        }
        if (selectedId && current()) {
          const task = await api!.get(sessionId!, selectedId, request);
          if (task.sessionId !== sessionId || task.taskId !== selectedId)
            throw new Error('Task identity mismatch');
          if (current())
            setState((value) =>
              value.owner === owner && value.selectedId === selectedId
                ? {
                    ...value,
                    task: retainTerminalTask(
                      value.task ??
                        value.page.data.find(
                          (row) => row.taskId === task.taskId,
                        ),
                      task,
                    ),
                    page: {
                      ...value.page,
                      data: value.page.data.map((row) =>
                        row.taskId === task.taskId
                          ? retainTerminalTask(row, withoutDelivery(task))
                          : row,
                      ),
                    },
                  }
                : value,
            );
          if (!moreEvents && current()) {
            try {
              const page = await api!.listEvents(sessionId!, selectedId, {
                ...request,
                after,
                limit: 50,
              });
              if (
                page.data.some(
                  (event) =>
                    event.sessionId !== sessionId ||
                    event.taskId !== selectedId,
                )
              )
                throw new Error('Task event identity mismatch');
              after = page.nextCursor;
              moreEvents = page.hasMore;
              if (current())
                setState((value) => {
                  if (value.owner !== owner || value.selectedId !== selectedId)
                    return value;
                  const events = [
                    ...new Map(
                      [...value.events, ...page.data].map((event) => [
                        event.cursor,
                        event,
                      ]),
                    ).values(),
                  ];
                  return {
                    ...value,
                    events,
                    eventCursor: page.nextCursor,
                    moreEvents: page.hasMore,
                  };
                });
            } catch (error) {
              if (
                error instanceof JavaManagedAgentHttpError &&
                error.status === 409 &&
                error.code === 'cursor_expired'
              ) {
                after = undefined;
                update({
                  events: [],
                  eventCursor: undefined,
                  moreEvents: false,
                  historyGap: true,
                });
              } else throw error;
            }
          }
        }
        if (page) update({ error: undefined });
      } catch (error) {
        if (isTransientReadError(error)) transientFailure(error);
        else {
          selection = undefined;
          restoring = false;
          update({
            error,
            page: { data: [], hasMore: false },
            selectedId: undefined,
            restoring: false,
            ...emptyDetail,
          });
        }
      } finally {
        update({ loading: false });
        if (current()) timer = setTimeout(() => void poll(), 3_000);
      }
    }
    void poll(true);
    return () => {
      abort.abort();
      clearTimeout(timer);
      setState((value) =>
        value.owner === owner && value.task?.deliverySha
          ? { ...value, task: withoutDelivery(value.task) }
          : value,
      );
    };
  }, [owner, provider, clientId, sessionId, open, visible, cursor, revision]);

  const select = useCallback((taskId?: string, restoreCursors?: string[]) => {
    ++generation.current;
    setRevision((value) => value + 1);
    setState((value) => ({
      ...value,
      cursors: restoreCursors ?? value.cursors,
      restoring: !!restoreCursors,
      selectedId: taskId,
      loading: true,
      ...emptyDetail,
      error: undefined,
    }));
  }, []);

  return {
    ...(ownsState && { cursors: state.cursors }),
    page: ownsState ? state.page : { data: [], hasMore: false },
    task: ownsState ? state.task : undefined,
    selectedId: ownsState ? state.selectedId : undefined,
    events: ownsState ? state.events : [],
    moreEvents: ownsState && state.moreEvents,
    historyGap: ownsState && state.historyGap,
    loading: ownsState && state.loading,
    error: ownsState ? state.error : undefined,
    hasPrevious: ownsState && state.cursors.length > 0,
    refresh: () => {
      ++generation.current;
      setRevision((value) => value + 1);
    },
    apply: (task: ManagedTask) => {
      setState((value) =>
        value.owner !== owner || task.sessionId !== sessionId
          ? value
          : {
              ...value,
              task:
                value.selectedId === task.taskId
                  ? retainTerminalTask(value.task, task)
                  : value.task,
              page: {
                ...value.page,
                data: value.page.data.map((row) =>
                  row.taskId === task.taskId
                    ? retainTerminalTask(row, withoutDelivery(task))
                    : row,
                ),
              },
            },
      );
    },
    select,
    next: () => {
      ++generation.current;
      setRevision((value) => value + 1);
      setState((value) =>
        value.page.hasMore && value.page.nextCursor
          ? {
              ...value,
              cursors: [...value.cursors, value.page.nextCursor],
              page: { data: [], hasMore: false },
              loading: true,
              error: undefined,
            }
          : value,
      );
    },
    previous: () => {
      ++generation.current;
      setRevision((value) => value + 1);
      setState((value) =>
        value.cursors.length > 0
          ? {
              ...value,
              cursors: value.cursors.slice(0, -1),
              page: { data: [], hasMore: false },
              loading: true,
              error: undefined,
            }
          : value,
      );
    },
    loadMoreEvents: () => {
      ++generation.current;
      setState((value) => ({ ...value, moreEvents: false }));
      setRevision((value) => value + 1);
    },
  };
}
