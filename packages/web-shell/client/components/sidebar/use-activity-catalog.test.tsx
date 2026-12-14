// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonEvent } from '@qwen-code/sdk/daemon';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type {
  SessionCatalogSnapshot,
  SessionCatalogQuery,
} from '../../session-catalog/session-catalog-store';
import {
  activityBatch,
  activityKey,
  activityPreview,
  useActivityCatalog,
} from './use-activity-catalog';
import { ActivityPreviewTooLargeError } from './activity-preview';
import { useClosedActivityAttention } from './use-closed-activity-attention';

const fixtures = vi.hoisted(() => ({
  snapshots: [] as SessionCatalogSnapshot[],
  queries: [] as readonly SessionCatalogQuery[],
  lastOptions: undefined as
    | {
        enabled?: boolean;
        autoLoad?: boolean;
        pollIntervalMs?: number;
        pollQueries?: (query: SessionCatalogQuery, index: number) => boolean;
      }
    | undefined,
  pollIntervals: [] as Array<number | undefined>,
  byCursor: undefined as Map<string, SessionCatalogSnapshot> | undefined,
  patch: vi.fn(),
  invalidate: vi.fn(),
  reload: vi.fn().mockResolvedValue(undefined),
  stage: vi.fn().mockResolvedValue({ workspaceCwd: '/work', pages: [] }),
  commit: vi.fn(() => true),
  getSnapshot: vi.fn(() => ({ loading: false, stale: false })),
}));
vi.mock('./use-closed-activity-attention', () => ({
  useClosedActivityAttention: vi.fn(() => []),
}));
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogQueries: (
    _client: unknown,
    queries: readonly SessionCatalogQuery[],
    options?: {
      enabled?: boolean;
      autoLoad?: boolean;
      pollIntervalMs?: number;
      pollQueries?: (query: SessionCatalogQuery, index: number) => boolean;
    },
  ) => {
    fixtures.queries = queries;
    fixtures.lastOptions = options;
    fixtures.pollIntervals = queries.map((query, index) =>
      options?.pollQueries?.(query, index) === false
        ? undefined
        : options?.pollIntervalMs,
    );
    return fixtures.byCursor
      ? queries.map(
          (query) => fixtures.byCursor!.get(query.options.cursor ?? '')!,
        )
      : fixtures.snapshots;
  },
}));
vi.mock('../../session-catalog/session-catalog-store', () => ({
  getSessionCatalogQueryKey: (query: { workspaceCwd: string }) =>
    `key:${query.workspaceCwd}`,
  getSessionCatalogStore: () => ({
    patchSession: fixtures.patch,
    invalidateWorkspace: fixtures.invalidate,
    loadOnce: fixtures.reload,
    refresh: fixtures.reload,
    stageWorkspaceRefresh: fixtures.stage,
    commitWorkspaceRefresh: fixtures.commit,
    getSnapshot: fixtures.getSnapshot,
  }),
}));

function event(sessionUpdate: string, text: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: { update: { sessionUpdate, content: { type: 'text', text } } },
  };
}

describe('activity reads', () => {
  it('extracts assistant text without exposing analysis, tool JSON or user input', () => {
    expect(
      activityPreview([
        event('agent_message_chunk', 'Old reply'),
        event('user_message_chunk', 'Secret user prompt'),
        event('agent_thought_chunk', 'Private analysis'),
        event('tool_call', '{"raw":"tool"}'),
        event('agent_message_chunk', 'Final '),
        event('agent_message_chunk', 'reply'),
      ]),
    ).toBe('Final reply');
    expect([
      ...activityPreview([event('agent_message_chunk', '😀'.repeat(700))])!,
    ]).toHaveLength(600);
    expect(
      activityPreview([event('agent_thought_chunk', 'thinking')]),
    ).toBeUndefined();
  });

  it('bounds bulk work and continues after individual failures', async () => {
    let active = 0;
    let peak = 0;
    const results = await activityBatch(
      Array.from({ length: 19 }, (_, i) => i),
      async (value) => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (value === 3) throw new Error('unavailable');
        return value;
      },
    );
    expect(peak).toBe(8);
    expect(results).toHaveLength(19);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(18);
  });
});

describe('activity controller', () => {
  let root: Root;
  let container: HTMLDivElement;
  let controller: ReturnType<typeof useActivityCatalog>;
  const stamp = '2026-10-31T03:00:00.000Z';
  const organizationWrite = vi.fn();
  const archived = vi.fn();
  const onArchivedCurrent = vi.fn();
  let currentKey: string | undefined;
  let open = true;
  let liveStateEnabled = true;
  const client = {
    workspaceByCwd: vi.fn(() => ({
      updateSessionOrganization: organizationWrite,
      archiveSessionsData: archived,
      unarchiveSessionsData: vi.fn(),
      getSessionTranscriptPage: vi.fn().mockResolvedValue({ events: [] }),
    })),
  } as unknown as DaemonClient;
  function Harness({ sortBy }: { sortBy?: 'createdAt' }) {
    controller = useActivityCatalog({
      client,
      workspaceCwds: ['/work'],
      enabled: true,
      open,
      liveStateEnabled,
      sortBy,
      currentKey,
      onArchivedCurrent,
    });
    return null;
  }
  const render = async (sortBy?: 'createdAt') => {
    await act(async () => {
      root.render(<Harness sortBy={sortBy} />);
    });
  };
  beforeEach(() => {
    vi.clearAllMocks();
    fixtures.reload.mockResolvedValue(undefined);
    fixtures.stage.mockResolvedValue({ workspaceCwd: '/work', pages: [] });
    fixtures.commit.mockReturnValue(true);
    fixtures.getSnapshot.mockReturnValue({ loading: false, stale: false });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    fixtures.snapshots = [
      {
        loading: false,
        stale: false,
        page: {
          sessions: [
            { sessionId: 'one', workspaceCwd: '/work', updatedAt: stamp },
          ],
        },
      },
    ];
    currentKey = activityKey('/work', 'one');
    open = true;
    liveStateEnabled = true;
    fixtures.byCursor = undefined;
    fixtures.pollIntervals = [];
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });
  it('does not write read state when hydrating or previewing the current conversation', async () => {
    await render();
    await controller.loadPreview(controller.entries[0]!);
    expect(organizationWrite).not.toHaveBeenCalled();
    expect(fixtures.patch).not.toHaveBeenCalled();
    expect(controller.entries[0]).toEqual({
      key: activityKey('/work', 'one'),
      session: { sessionId: 'one', workspaceCwd: '/work', updatedAt: stamp },
    });
  });

  it('classifies a capped transcript preview as non-retryable', async () => {
    const page = vi.fn();
    const settle = (promise: Promise<string | undefined>) =>
      promise.catch((error: unknown) => error);
    const preview = () =>
      settle(controller.loadPreview(controller.entries[0]!));
    // clearAllMocks() keeps implementations and restoreAllMocks() only undoes
    // spyOn spies, so restore the describe-scoped mock before leaving.
    const workspaceByCwd = client.workspaceByCwd;
    client.workspaceByCwd = vi.fn(() => ({
      updateSessionOrganization: organizationWrite,
      archiveSessionsData: archived,
      unarchiveSessionsData: vi.fn(),
      getSessionTranscriptPage: page,
    })) as unknown as typeof client.workspaceByCwd;
    try {
      await render();
      page.mockRejectedValueOnce(
        new DaemonHttpError(413, { code: 'transcript_too_large' }, 'too large'),
      );
      expect(await preview()).toBeInstanceOf(ActivityPreviewTooLargeError);
      const offline = new DaemonHttpError(503, {}, 'offline');
      page.mockRejectedValueOnce(offline);
      // Pin the identity: a swallowed failure that resolves undefined must not
      // pass the old not-instance assertion and silently lose the retry path.
      expect(await preview()).toBe(offline);
    } finally {
      client.workspaceByCwd = workspaceByCwd;
    }
  });

  it('replaces obsolete cursor chains and releases extra pages on close', async () => {
    fixtures.byCursor = new Map([
      [
        '',
        {
          loading: false,
          stale: false,
          page: { sessions: [], nextCursor: 'a' },
        },
      ],
      ['a', { loading: false, stale: false, page: { sessions: [] } }],
      ['b', { loading: false, stale: false, page: { sessions: [] } }],
    ]);
    await render('createdAt');
    expect(fixtures.queries.map((query) => query.options.cursor)).toEqual([
      undefined,
      'a',
    ]);
    expect(fixtures.queries.map((query) => query.options.sortBy)).toEqual([
      'createdAt',
      'createdAt',
    ]);
    fixtures.byCursor.set('', {
      loading: false,
      stale: false,
      page: { sessions: [], nextCursor: 'b' },
    });
    await render('createdAt');
    expect(fixtures.queries.map((query) => query.options.cursor)).toEqual([
      undefined,
      'b',
    ]);
    open = false;
    await render();
    expect(fixtures.queries).toHaveLength(0);
  });

  it('subscribes zero catalog queries while closed and loads on demand when opened', async () => {
    const client = { workspaceByCwd: vi.fn() } as unknown as DaemonClient;
    let open = false;
    function Probe() {
      useActivityCatalog({
        client,
        workspaceCwds: ['/w1', '/w2'],
        enabled: true,
        open,
        liveStateEnabled: true,
        sortBy: 'recencyAt',
        onArchivedCurrent: vi.fn(),
      });
      return null;
    }

    const render = async () => {
      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
      });
    };

    await render();
    expect(fixtures.queries).toHaveLength(0);
    expect(fixtures.lastOptions).toEqual(
      expect.objectContaining({ enabled: false, autoLoad: false }),
    );

    open = true;
    await render();
    expect(fixtures.queries).toHaveLength(2);
    expect(fixtures.lastOptions).toEqual(
      expect.objectContaining({ enabled: true, autoLoad: true }),
    );
  });
  it('forwards activity enable and open flags to closed attention', async () => {
    let activityEnabled = false;
    const attention = vi.mocked(useClosedActivityAttention);
    attention.mockClear();
    const client = { workspaceByCwd: vi.fn() } as unknown as DaemonClient;
    function Probe() {
      useActivityCatalog({
        client,
        workspaceCwds: ['/work'],
        enabled: activityEnabled,
        open: false,
        liveStateEnabled: true,
        sortBy: 'recencyAt',
        onArchivedCurrent: vi.fn(),
      });
      return null;
    }
    const render = async () => {
      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
      });
    };
    await render();
    expect(attention).toHaveBeenCalled();
    expect(
      attention.mock.calls.every(([input]) => input.activityEnabled === false),
    ).toBe(true);
    activityEnabled = true;
    await render();
    expect(attention.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({
        activityEnabled: true,
        activityOpen: false,
        liveStateEnabled: true,
        sortBy: 'recencyAt',
      }),
    );
  });

  it('polls root queries without polling healthy historical pages', async () => {
    liveStateEnabled = false;
    fixtures.byCursor = new Map([
      [
        '',
        {
          loading: false,
          stale: false,
          page: { sessions: [], nextCursor: 'a' },
        },
      ],
      ['a', { loading: false, stale: false, page: { sessions: [] } }],
    ]);
    await render();
    expect(fixtures.pollIntervals).toEqual([30_000, undefined]);
  });

  it('REG-1: opening Activity reconciles its roots immediately instead of only arming a refresh request', async () => {
    open = false;
    await render();
    expect(fixtures.stage).not.toHaveBeenCalled();

    open = true;
    await render();
    // Arming a live-state refresh is not enough: the entry was evicted while
    // closed, so a workspace whose catalog fails would never be read and the
    // panel would sit on "Checking conversations…" with no failure notice.
    expect(fixtures.stage).toHaveBeenCalledWith('/work', {
      onlyKeys: ['key:/work'],
    });
    expect(fixtures.commit).toHaveBeenCalled();
  });

  it('REG-1: a root the compatibility subscription already read is not re-read on open', async () => {
    fixtures.getSnapshot.mockReturnValue({
      loading: false,
      stale: false,
      page: { sessions: [] },
    });
    open = false;
    await render();
    open = true;
    await render();
    expect(fixtures.stage).not.toHaveBeenCalled();
  });

  it('REG-1: a dependency change while Activity is already open does not re-stage', async () => {
    liveStateEnabled = false;
    open = true;
    await render();
    liveStateEnabled = true;
    await render();
    expect(fixtures.stage).not.toHaveBeenCalled();
    liveStateEnabled = true;
  });

  it('REG-1: an errored root is not re-staged on open either', async () => {
    fixtures.getSnapshot.mockReturnValue({
      loading: false,
      stale: false,
      error: new Error('fixture unavailable'),
    });
    open = false;
    await render();
    open = true;
    await render();
    expect(fixtures.stage).not.toHaveBeenCalled();
  });

  it('REG-1: a rejecting stage on open does not escape as an unhandled rejection', async () => {
    fixtures.stage.mockRejectedValueOnce(new Error('daemon down'));
    open = false;
    await render();
    open = true;
    await render();
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(fixtures.stage).toHaveBeenCalled();
  });

  it('REG-1: a legacy daemon does not stage on open, which would re-read the compatibility root twice', async () => {
    liveStateEnabled = false;
    open = false;
    await render();
    open = true;
    await render();
    expect(fixtures.stage).not.toHaveBeenCalled();
    liveStateEnabled = true;
  });

  it.each(['error', 'truncated', 'liveMergeFailed'] as const)(
    'retries a failed extra cursor page immediately: %s',
    async (failure) => {
      const failedPage: SessionCatalogSnapshot =
        failure === 'error'
          ? {
              loading: false,
              stale: true,
              error: new Error('offline'),
            }
          : {
              loading: false,
              stale: true,
              page: {
                sessions: [],
                ...(failure === 'truncated'
                  ? { truncated: true }
                  : { liveMergeFailed: true }),
              },
            };
      fixtures.byCursor = new Map([
        [
          '',
          {
            loading: false,
            stale: false,
            page: { sessions: [], nextCursor: 'a' },
          },
        ],
        [
          'a',
          {
            loading: false,
            stale: false,
            page: { sessions: [], nextCursor: 'b' },
          },
        ],
        ['b', failedPage],
      ]);
      await render();
      const failedQuery = fixtures.queries.find(
        (query) => query.options.cursor === 'b',
      );
      expect(failedQuery).toBeDefined();
      await act(async () => controller.retry());
      expect(fixtures.reload).toHaveBeenCalledTimes(2);
      expect(fixtures.reload).toHaveBeenCalledWith(failedQuery, {
        interactive: true,
      });
    },
  );

  it('retries unavailable catalogs without writing session organization', async () => {
    fixtures.snapshots[0] = {
      ...fixtures.snapshots[0]!,
      error: new Error('offline'),
    };
    await render();
    expect(controller.unavailable).toBe(true);
    await act(async () => controller.retry());
    expect(fixtures.reload).toHaveBeenCalledWith(fixtures.queries[0], {
      interactive: true,
    });
    expect(organizationWrite).not.toHaveBeenCalled();
  });
  it('does not navigate away from a different conversation when an archive finishes late', async () => {
    let complete!: (value: {
      archived: string[];
      alreadyArchived: string[];
      errors: never[];
      notFound: never[];
    }) => void;
    archived.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    await render();
    let operation!: ReturnType<typeof controller.archive>;
    await act(async () => {
      operation = controller.archive(controller.entries);
    });
    currentKey = activityKey('/work', 'different');
    await render();
    await act(async () => {
      complete({
        archived: ['one'],
        alreadyArchived: [],
        errors: [],
        notFound: [],
      });
      await operation;
    });
    expect(onArchivedCurrent).not.toHaveBeenCalled();
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/work');
  });
  it('leaves the archived conversation after the daemon clears its attachment before replying', async () => {
    let complete!: (value: {
      archived: string[];
      alreadyArchived: string[];
      errors: never[];
      notFound: never[];
    }) => void;
    archived.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    await render();
    let operation!: ReturnType<typeof controller.archive>;
    await act(async () => {
      operation = controller.archive(controller.entries);
    });
    currentKey = undefined;
    await render();
    await act(async () => {
      complete({
        archived: ['one'],
        alreadyArchived: [],
        errors: [],
        notFound: [],
      });
      await operation;
    });
    expect(onArchivedCurrent).toHaveBeenCalledOnce();
  });
});
