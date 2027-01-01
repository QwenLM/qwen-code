import { useEffect, useMemo, useRef, useState } from 'react';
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

function retainTerminalTask(
  previous: ManagedTask | undefined,
  task: ManagedTask,
): ManagedTask {
  return previous &&
    isManagedTaskTerminal(previous) &&
    !isManagedTaskTerminal(task)
    ? previous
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
    cursors: Array<string | undefined>;
    page: ManagedTaskPage;
    selectedId?: string;
    task?: ManagedTask;
    events: ManagedTaskEvent[];
    eventCursor?: string;
    moreEvents: boolean;
    historyGap: boolean;
    loading: boolean;
    error?: unknown;
  }>({
    owner,
    cursors: [undefined],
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
      cursors: [undefined],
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
    // The next poll can run before React commits a revocation or event checkpoint.
    const initial = stateRef.current;
    let selection = initial.owner === owner ? initial.selectedId : undefined;
    let after = initial.eventCursor;
    let moreEvents = initial.moreEvents;
    async function poll(showLoading = false) {
      if (showLoading) update({ loading: true });
      const selectedId = selection;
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
          if (!selectedId || !isTransientReadError(error)) throw error;
          const cached = stateRef.current;
          const known =
            cached.task ??
            cached.page.data.find((row) => row.taskId === selectedId);
          if (
            cached.owner !== owner ||
            known?.taskId !== selectedId ||
            known.sessionId !== sessionId
          )
            throw error;
          update({ error });
        }
        if (page && current()) {
          const settled = page.data.find(
            (row) => row.taskId === selectedId && isManagedTaskTerminal(row),
          );
          setState((value) =>
            value.owner === owner
              ? {
                  ...value,
                  task: settled ?? value.task,
                  page: {
                    ...page,
                    data: page.data.map((task) =>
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
                          ? retainTerminalTask(row, task)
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
        if (isTransientReadError(error)) update({ error });
        else {
          selection = undefined;
          update({
            error,
            page: { data: [], hasMore: false },
            selectedId: undefined,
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
    };
  }, [owner, provider, clientId, sessionId, open, visible, cursor, revision]);

  return {
    page: ownsState ? state.page : { data: [], hasMore: false },
    task: ownsState ? state.task : undefined,
    selectedId: ownsState ? state.selectedId : undefined,
    events: ownsState ? state.events : [],
    moreEvents: ownsState && state.moreEvents,
    historyGap: ownsState && state.historyGap,
    loading: ownsState && state.loading,
    error: ownsState ? state.error : undefined,
    hasPrevious: ownsState && state.cursors.length > 1,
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
                    ? retainTerminalTask(row, task)
                    : row,
                ),
              },
            },
      );
    },
    select: (taskId?: string) => {
      ++generation.current;
      setRevision((value) => value + 1);
      setState((value) => ({
        ...value,
        selectedId: taskId,
        loading: true,
        ...emptyDetail,
        error: undefined,
      }));
    },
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
        value.cursors.length > 1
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
