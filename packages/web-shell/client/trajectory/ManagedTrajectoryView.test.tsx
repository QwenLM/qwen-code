// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { ManagedTrajectoryView } from './ManagedTrajectoryView';
import type { ManagedTrajectoryNavigation } from './use-managed-trajectory-navigation';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
  ManagedAgentSessionTranscript,
} from '../components/managed/managed-agent-provider';
import type { components } from '../components/managed/generated/managed-agent-api';

type Schemas = components['schemas'];
type ToolsPage = Schemas['ManagedActivityToolsPage'];
type Invocation = Schemas['ManagedActivityInvocation'];

// The store boundary is the oracle for two mechanisms the rendered panel
// cannot isolate: the downstream projection also drops foreign frames, and
// the replayed history frames carry no lifecycle metadata, so neither the
// per-frame guard nor the bootstrap replay changes what is rendered.
const { liveStores } = vi.hoisted(() => ({
  liveStores: [] as Array<{
    begins: Array<{ events: readonly unknown[]; lastEventId?: number }>;
    ingested: unknown[];
  }>,
}));

vi.mock('./trajectory-live-store', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./trajectory-live-store')>();
  return {
    ...actual,
    createTrajectoryLiveStore: () => {
      const store = actual.createTrajectoryLiveStore();
      const record: (typeof liveStores)[number] = { begins: [], ingested: [] };
      liveStores.push(record);
      return {
        ...store,
        begin: (owner, input) => {
          record.begins.push({
            events: input.events,
            lastEventId: input.lastEventId,
          });
          store.begin(owner, input);
        },
        ingest: (owner, event, epoch) => {
          record.ingested.push(event);
          store.ingest(owner, event, epoch);
        },
      } satisfies typeof store;
    },
  };
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// The panel's virtualizer reads layout boxes jsdom reports as zero; without
// stubs it mounts no rows and table assertions would pass vacuously.
const VIEWPORT_HEIGHT = 900;
const BOX_PROPS = ['offsetHeight', 'offsetWidth'] as const;
const originalBoxes = new Map<string, PropertyDescriptor | undefined>();
const scrollTops = new WeakMap<HTMLElement, number>();
let originalScrollTop: PropertyDescriptor | undefined;
let originalScrollHeight: PropertyDescriptor | undefined;

beforeAll(() => {
  originalScrollTop = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollTop',
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      scrollTops.set(this, value);
    },
  });
  originalScrollHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollHeight',
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: () => 4000,
  });
  for (const prop of BOX_PROPS) {
    originalBoxes.set(
      prop,
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
    );
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get: () => (prop === 'offsetHeight' ? VIEWPORT_HEIGHT : 600),
    });
  }
});

afterAll(() => {
  for (const [prop, descriptor] of [
    ['scrollTop', originalScrollTop],
    ['scrollHeight', originalScrollHeight],
    ...originalBoxes,
  ] as Array<[string, PropertyDescriptor | undefined]>) {
    if (descriptor) {
      Object.defineProperty(HTMLElement.prototype, prop, descriptor);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
        prop
      ];
    }
  }
});

const SESSION_CAPABILITIES: ManagedAgentSessionSummary['capabilities'] = {
  canSend: false,
  canCancel: false,
  tasks: false,
  actions: false,
  artifacts: false,
  diagnostics: true,
  workspaceTurns: false,
};

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data?: Record<string, unknown>,
  at = id * 1000,
  sessionId = 's1',
): ManagedAgentSessionEvent {
  return { id, at, type, sessionId, turnId: 'turn-1', data };
}

function measuredInvocation(callId: string, toolName: string): Invocation {
  return {
    invocationId: `inv-${callId}`,
    assistantMessageId: 'msg-1',
    ordinal: 0,
    toolName,
    functionCallId: callId,
    providerCallId: null,
    executionCallId: `exec-${callId}`,
    taskId: null,
    toolKind: 'builtin',
    serverId: null,
    admission: 'allowed',
    execution: 'success',
    delivery: 'complete',
    capture: 'complete',
    file: null,
    skill: null,
    requestSequence: '5',
    requestedAt: 1000,
    measurements: {
      sourceSequence: '9',
      availability: 'available',
      executionDurationMs: '3000',
      file: null,
    },
  };
}

function toolsPage(items: Invocation[]): ToolsPage {
  return {
    schemaVersion: 1,
    sessionId: 's1',
    scope: 'self',
    readRevision: '7',
    coverageStartSequence: '1',
    coveredThroughSequence: '100',
    startedAt: 500,
    availability: 'available',
    coverageReasons: [],
    kind: 'tools',
    items,
    hasMore: false,
    nextCursor: null,
  };
}

interface StreamControl {
  push(event: ManagedAgentSessionEvent): void;
  close(): void;
  established(): void;
  options: {
    clientId: string;
    signal?: AbortSignal;
    lastEventId?: number;
    onEstablished?: () => void;
  };
  iterable: AsyncIterable<ManagedAgentSessionEvent>;
}

function makeStream(options: StreamControl['options']): StreamControl {
  const queue: ManagedAgentSessionEvent[] = [];
  let notify: (() => void) | undefined;
  let closed = false;
  const wake = () => {
    const resolve = notify;
    notify = undefined;
    resolve?.();
  };
  options.signal?.addEventListener('abort', () => {
    closed = true;
    wake();
  });
  return {
    push(item) {
      queue.push(item);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    established() {
      options.onEstablished?.();
    },
    options,
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                notify = resolve;
              });
            }
            if (queue.length > 0)
              return { value: queue.shift()!, done: false as const };
            return { value: undefined, done: true as const };
          },
        };
      },
    },
  };
}

const ACTIVITY_PAGE = toolsPage([measuredInvocation('call-1', 'read_file')]);

function stubProvider(
  events: ManagedAgentSessionEvent[] = [],
  activity: Invocation[] = [measuredInvocation('call-1', 'read_file')],
) {
  const streams: StreamControl[] = [];
  const getTranscript = vi.fn(
    async (
      _sessionId: string,
      _options?: { limit?: number },
    ): Promise<ManagedAgentSessionTranscript> => ({
      events,
      lastEventId: events.at(-1)?.id ?? 0,
      history: 'items',
    }),
  );
  const listActivity = vi.fn(async () => toolsPage(activity));
  const subscribeEvents = vi.fn(
    (_sessionId: string, options: StreamControl['options']) => {
      const control = makeStream(options);
      streams.push(control);
      return control.iterable;
    },
  );
  const provider = {
    storageKey: 'tenant-a',
    getTranscript,
    subscribeEvents,
    diagnostics: { listActivity },
  } as unknown as ManagedAgentProvider;
  return { provider, getTranscript, listActivity, subscribeEvents, streams };
}

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  liveStores.length = 0;
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function render(
  provider: ManagedAgentProvider,
  sessionId = 's1',
  capabilities:
    | ManagedAgentSessionSummary['capabilities']
    | undefined = SESSION_CAPABILITIES,
  options?: {
    active?: boolean;
    navigation?: ManagedTrajectoryNavigation;
  },
): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ManagedTrajectoryView
          provider={provider}
          sessionId={sessionId}
          clientId="client-1"
          active={options?.active ?? true}
          navigation={options?.navigation}
          session={capabilities ? { capabilities } : undefined}
        />
      </I18nProvider>,
    );
  });
  return container;
}

const flush = () => act(async () => {});

const HISTORY_EVENTS = [
  event(1, 'accepted', {
    itemId: 'u1',
    prompt: [{ type: 'text', text: 'read note.txt' }],
  }),
  event(
    2,
    'tool_requested',
    {
      itemId: 'i1',
      toolCallId: 'call-1',
      toolName: 'read_file',
      title: 'Read note.txt',
    },
    2000,
  ),
  event(
    3,
    'tool_completed',
    { itemId: 'i1', toolCallId: 'call-1', toolName: 'read_file' },
    5000,
  ),
];

describe('ManagedTrajectoryView', () => {
  it('renders the daemon trajectory panel from the Managed data layer', async () => {
    const { provider, getTranscript, listActivity } =
      stubProvider(HISTORY_EVENTS);
    const container = await render(provider);
    await flush();
    // Bootstrap read + the window hook's own latest read.
    expect(getTranscript.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(getTranscript).toHaveBeenCalledWith('s1', {
      clientId: 'client-1',
      limit: 100,
    });
    expect(listActivity).toHaveBeenCalled();
    const panel = container.querySelector('[data-testid="trajectory-panel"]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('read note.txt');
    expect(panel!.textContent).toContain('Read note.txt');
    // Executor-measured tool duration from the activity projection.
    expect(panel!.textContent).toContain('3.0s');
  });

  it('shows a live tool execution once the stream is established', async () => {
    const { provider, streams } = stubProvider(HISTORY_EVENTS);
    const container = await render(provider);
    await flush();
    expect(streams).toHaveLength(1);
    expect(streams[0]!.options.lastEventId).toBe(3);
    await act(async () => {
      streams[0]!.established();
      streams[0]!.push(
        event(
          4,
          'tool_started',
          { toolCallId: 'call-2', toolName: 'glob' },
          6000,
        ),
      );
    });
    await flush();
    const executions = container.querySelector(
      '[data-testid="trajectory-executions"]',
    );
    expect(executions).not.toBeNull();
    expect(executions!.textContent).toContain('glob');
  });

  it('refreshes the window when a turn settles', async () => {
    const { provider, getTranscript, streams } = stubProvider(HISTORY_EVENTS, [
      measuredInvocation('call-1', 'read_file'),
      measuredInvocation('call-2', 'glob'),
    ]);
    const container = await render(provider);
    await flush();
    const before = getTranscript.mock.calls.length;
    await act(async () => {
      streams[0]!.established();
      streams[0]!.push(
        event(
          4,
          'tool_started',
          { toolCallId: 'call-2', toolName: 'glob' },
          6000,
        ),
      );
      streams[0]!.push(
        event(
          5,
          'tool_completed',
          { toolCallId: 'call-2', toolName: 'glob' },
          9000,
        ),
      );
      streams[0]!.push(event(6, 'completed', undefined, 9500));
    });
    await flush();
    await flush();
    expect(getTranscript.mock.calls.length).toBeGreaterThan(before);
    const executions = container.querySelector(
      '[data-testid="trajectory-executions"]',
    );
    expect(executions!.textContent).toContain('glob');
  });

  it('refreshes the window to show a completed user shell command', async () => {
    let events = [...HISTORY_EVENTS];
    const { provider, getTranscript, streams } = stubProvider(events);
    getTranscript.mockImplementation(async () => ({
      events,
      lastEventId: events.at(-1)?.id ?? 0,
      history: 'items',
    }));
    const container = await render(provider);
    await flush();
    const before = getTranscript.mock.calls.length;
    const shell = event(
      4,
      'user_shell',
      {
        itemId: 'cmd-1',
        id: 'cmd-1',
        command: 'make test',
        output: 'failed',
        exitCode: 7,
        timedOut: false,
        aborted: false,
        truncated: false,
      },
      6000,
    );
    await act(async () => {
      events = [...events, shell];
      streams[0]!.established();
      streams[0]!.push(shell);
    });
    await flush();
    await flush();
    expect(getTranscript.mock.calls.length).toBeGreaterThan(before);
    expect(container.textContent).toContain('make test · exit 7');
  });

  it('refreshes the window to show a completed context compaction', async () => {
    let events = [...HISTORY_EVENTS];
    const { provider, getTranscript, streams } = stubProvider(events);
    getTranscript.mockImplementation(async () => ({
      events,
      lastEventId: events.at(-1)?.id ?? 0,
      history: 'items',
    }));
    const container = await render(provider);
    await flush();
    const before = getTranscript.mock.calls.length;
    const compaction = event(
      4,
      'context_compacted',
      {
        itemId: 'context_compaction_42',
        compactionRevision: 42,
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 80,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        },
      },
      6000,
    );
    await act(async () => {
      events = [...events, compaction];
      streams[0]!.established();
      streams[0]!.push(compaction);
    });
    await flush();
    await flush();
    expect(getTranscript.mock.calls.length).toBeGreaterThan(before);
    expect(container.textContent).toContain('Context compressed (200 -> ~80).');
  });

  it('retries until the compaction projection covers the live event', async () => {
    vi.useFakeTimers();
    const events = [...HISTORY_EVENTS];
    let pushed = false;
    let probesAfterPush = 0;
    let pageReadsAfterCoverage = 0;
    const { provider, getTranscript, streams } = stubProvider(events);
    const compaction = event(
      4,
      'context_compacted',
      {
        itemId: 'context_compaction_42',
        compactionRevision: 42,
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 80,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        },
      },
      6000,
    );
    const fresh = {
      events: [...events, compaction],
      lastEventId: 4,
      history: 'items' as const,
    };
    const stale = { events, lastEventId: 3, history: 'items' as const };
    getTranscript.mockImplementation(async (_sessionId, options) => {
      if (!pushed) return stale;
      if (options?.limit === 1) {
        probesAfterPush += 1;
        return probesAfterPush < 2 ? stale : fresh;
      }
      if (probesAfterPush < 2) return stale;
      pageReadsAfterCoverage += 1;
      return fresh;
    });
    const container = await render(provider);
    await flush();
    await act(async () => {
      pushed = true;
      streams[0]!.established();
      streams[0]!.push(compaction);
    });
    await flush();
    expect(probesAfterPush).toBe(1);
    expect(pageReadsAfterCoverage).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await flush();
    await flush();
    expect(probesAfterPush).toBe(2);
    expect(pageReadsAfterCoverage).toBe(1);
    expect(container.textContent).toContain('Context compressed (200 -> ~80).');
  });

  it('coalesces overlapping projection waits into a single refresh', async () => {
    vi.useFakeTimers();
    const events = [...HISTORY_EVENTS];
    let pushed = false;
    let probesAfterPush = 0;
    let pageLoadsAfterPush = 0;
    const { provider, getTranscript, streams } = stubProvider(events);
    const first = event(
      4,
      'context_compacted',
      {
        itemId: 'context_compaction_42',
        compactionRevision: 42,
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 80,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        },
      },
      6000,
    );
    const second = event(
      5,
      'context_compacted',
      {
        itemId: 'context_compaction_43',
        compactionRevision: 43,
        contextCompression: {
          phase: 'done',
          originalTokenCount: 400,
          newTokenCount: 90,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        },
      },
      7000,
    );
    const stale = { events, lastEventId: 3, history: 'items' as const };
    const fresh = {
      events: [...events, first, second],
      lastEventId: 5,
      history: 'items' as const,
    };
    getTranscript.mockImplementation(async (_sessionId, options) => {
      if (!pushed) return stale;
      if (options?.limit === 1) {
        probesAfterPush += 1;
        return probesAfterPush < 2 ? stale : fresh;
      }
      if (probesAfterPush < 2) return stale;
      pageLoadsAfterPush += 1;
      return fresh;
    });
    const container = await render(provider);
    await flush();
    await act(async () => {
      pushed = true;
      streams[0]!.established();
      streams[0]!.push(first);
    });
    await flush();
    await flush();
    expect(probesAfterPush).toBe(1);
    expect(pageLoadsAfterPush).toBe(0);
    await act(async () => {
      streams[0]!.push(second);
    });
    await flush();
    await flush();
    expect(probesAfterPush).toBe(1);
    expect(pageLoadsAfterPush).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await flush();
    await flush();
    expect(probesAfterPush).toBe(2);
    expect(pageLoadsAfterPush).toBe(1);
    expect(container.textContent).toContain('Context compressed (200 -> ~80).');
    expect(container.textContent).toContain('Context compressed (400 -> ~90).');
  });

  it('stops retrying when the projection probe rejects', async () => {
    vi.useFakeTimers();
    const events = [...HISTORY_EVENTS];
    let pushed = false;
    let probesAfterPush = 0;
    let pageLoadsAfterPush = 0;
    const { provider, getTranscript, streams } = stubProvider(events);
    const compaction = event(
      4,
      'context_compacted',
      {
        itemId: 'context_compaction_42',
        compactionRevision: 42,
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 80,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        },
      },
      6000,
    );
    const stale = { events, lastEventId: 3, history: 'items' as const };
    getTranscript.mockImplementation(async (_sessionId, options) => {
      if (!pushed) return stale;
      if (options?.limit === 1) {
        probesAfterPush += 1;
        throw new Error('projection probe rejected');
      }
      pageLoadsAfterPush += 1;
      return stale;
    });
    await render(provider);
    await flush();
    await act(async () => {
      pushed = true;
      streams[0]!.established();
      streams[0]!.push(compaction);
    });
    await flush();
    await flush();
    expect(probesAfterPush).toBe(1);
    expect(pageLoadsAfterPush).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await flush();
    expect(probesAfterPush).toBe(1);
    expect(pageLoadsAfterPush).toBe(1);
  });

  it.each([false, true])(
    'retries a sequence raised while the final probe is in flight (reject=%s)',
    async (rejectFinalProbe) => {
      vi.useFakeTimers();
      const events = [...HISTORY_EVENTS];
      let pushed = false;
      let probesAfterPush = 0;
      let pageLoadsAfterPush = 0;
      let releaseFinalProbe: (() => void) | undefined;
      const { provider, getTranscript, streams } = stubProvider(events);
      const compaction = (
        id: number,
        revision: number,
        from: number,
        to: number,
      ) =>
        event(
          id,
          'context_compacted',
          {
            itemId: `context_compaction_${revision}`,
            compactionRevision: revision,
            contextCompression: {
              phase: 'done',
              originalTokenCount: from,
              newTokenCount: to,
              originalTokenCountIsEstimated: false,
              newTokenCountIsEstimated: true,
            },
          },
          id * 1000,
        );
      const first = compaction(4, 42, 200, 80);
      const second = compaction(5, 43, 400, 90);
      const stale = { events, lastEventId: 3, history: 'items' as const };
      const fresh = {
        events: [...events, first, second],
        lastEventId: 5,
        history: 'items' as const,
      };
      getTranscript.mockImplementation(async (_sessionId, options) => {
        if (!pushed) return stale;
        if (options?.limit === 1) {
          probesAfterPush += 1;
          if (probesAfterPush === 15) {
            return new Promise<typeof stale>((resolve, reject) => {
              releaseFinalProbe = () => {
                if (rejectFinalProbe) {
                  reject(new Error('projection probe failed'));
                } else {
                  resolve(stale);
                }
              };
            });
          }
          return probesAfterPush > 15 ? fresh : stale;
        }
        pageLoadsAfterPush += 1;
        return probesAfterPush > 15 ? fresh : stale;
      });
      const container = await render(provider);
      await flush();
      await act(async () => {
        pushed = true;
        streams[0]!.established();
        streams[0]!.push(first);
      });
      await flush();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200 * 14);
      });
      await flush();
      expect(probesAfterPush).toBe(15);
      await act(async () => {
        streams[0]!.push(second);
        releaseFinalProbe!();
      });
      await flush();
      await flush();
      expect(probesAfterPush).toBe(16);
      expect(pageLoadsAfterPush).toBeGreaterThanOrEqual(1);
      expect(container.textContent).toContain(
        'Context compressed (200 -> ~80).',
      );
      expect(container.textContent).toContain(
        'Context compressed (400 -> ~90).',
      );
    },
  );

  it('retries a sequence raised during the wait before the final probe', async () => {
    vi.useFakeTimers();
    const events = [...HISTORY_EVENTS];
    let pushed = false;
    let probesAfterPush = 0;
    let pageLoadsAfterPush = 0;
    const { provider, getTranscript, streams } = stubProvider(events);
    const compaction = (
      id: number,
      revision: number,
      from: number,
      to: number,
    ) =>
      event(
        id,
        'context_compacted',
        {
          itemId: `context_compaction_${revision}`,
          compactionRevision: revision,
          contextCompression: {
            phase: 'done',
            originalTokenCount: from,
            newTokenCount: to,
            originalTokenCountIsEstimated: false,
            newTokenCountIsEstimated: true,
          },
        },
        id * 1000,
      );
    const first = compaction(4, 42, 200, 80);
    const second = compaction(5, 43, 400, 90);
    const stale = { events, lastEventId: 3, history: 'items' as const };
    const fresh = {
      events: [...events, first, second],
      lastEventId: 5,
      history: 'items' as const,
    };
    getTranscript.mockImplementation(async (_sessionId, options) => {
      if (!pushed) return stale;
      if (options?.limit === 1) {
        probesAfterPush += 1;
        return probesAfterPush > 15 ? fresh : stale;
      }
      pageLoadsAfterPush += 1;
      return probesAfterPush > 15 ? fresh : stale;
    });
    const container = await render(provider);
    await flush();
    await act(async () => {
      pushed = true;
      streams[0]!.established();
      streams[0]!.push(first);
    });
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200 * 13);
    });
    await flush();
    expect(probesAfterPush).toBe(14);
    await act(async () => {
      streams[0]!.push(second);
    });
    await flush();
    expect(probesAfterPush).toBe(14);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await flush();
    await flush();
    expect(probesAfterPush).toBe(16);
    expect(pageLoadsAfterPush).toBeGreaterThanOrEqual(1);
    expect(container.textContent).toContain('Context compressed (200 -> ~80).');
    expect(container.textContent).toContain('Context compressed (400 -> ~90).');
  });

  it('refreshes covered rows while projection targets keep advancing', async () => {
    vi.useFakeTimers();
    const events = [...HISTORY_EVENTS];
    let pushed = false;
    let probesAfterPush = 0;
    let pageLoadsAfterPush = 0;
    const { provider, getTranscript, streams } = stubProvider(events);
    const compactions: ManagedAgentSessionEvent[] = [];
    let nextId = 4;
    const compaction = (id: number) =>
      event(
        id,
        'context_compacted',
        {
          itemId: `context_compaction_${id}`,
          compactionRevision: id,
          contextCompression: {
            phase: 'done',
            originalTokenCount: 200 + id * 10,
            newTokenCount: 80 + id * 10,
            originalTokenCountIsEstimated: false,
            newTokenCountIsEstimated: true,
          },
        },
        id * 1000,
      );
    const covered = () => Math.max(3, (compactions.at(-1)?.id ?? 3) - 1);
    const stale = { events, lastEventId: 3, history: 'items' as const };
    getTranscript.mockImplementation(async (_sessionId, options) => {
      if (!pushed) return stale;
      if (options?.limit === 1) {
        probesAfterPush += 1;
        return {
          events: [],
          lastEventId: covered(),
          history: 'items' as const,
        };
      }
      pageLoadsAfterPush += 1;
      return {
        events: [
          ...events,
          ...compactions.filter((item) => item.id <= covered()),
        ],
        lastEventId: covered(),
        history: 'items' as const,
      };
    });
    const container = await render(provider);
    await flush();
    const pushNext = async () => {
      const compactionEvent = compaction(nextId++);
      compactions.push(compactionEvent);
      await act(async () => {
        if (compactions.length === 1) streams[0]!.established();
        streams[0]!.push(compactionEvent);
      });
      await flush();
    };
    await act(async () => {
      pushed = true;
    });
    await pushNext();
    expect(probesAfterPush).toBe(1);
    for (let second = 0; second < 11; second++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      await flush();
      await pushNext();
    }
    expect(probesAfterPush).toBeGreaterThan(15);
    expect(pageLoadsAfterPush).toBeGreaterThanOrEqual(1);
    expect(container.textContent).toContain(
      'Context compressed (240 -> ~120).',
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    await flush();
    await flush();
    expect(container.textContent).toContain(
      'Context compressed (340 -> ~220).',
    );
  });

  it('cancels a pending projection retry on unmount', async () => {
    vi.useFakeTimers();
    const events = [...HISTORY_EVENTS];
    let pushed = false;
    let probesAfterPush = 0;
    const { provider, getTranscript, streams } = stubProvider(events);
    const compaction = event(
      4,
      'context_compacted',
      {
        itemId: 'context_compaction_42',
        compactionRevision: 42,
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 80,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        },
      },
      6000,
    );
    const stale = { events, lastEventId: 3, history: 'items' as const };
    getTranscript.mockImplementation(async (_sessionId, options) => {
      if (!pushed) return stale;
      if (options?.limit === 1) {
        probesAfterPush += 1;
        return stale;
      }
      return stale;
    });
    await render(provider);
    await flush();
    await act(async () => {
      pushed = true;
      streams[0]!.established();
      streams[0]!.push(compaction);
    });
    await flush();
    expect(probesAfterPush).toBe(1);
    const { root, container } = mounted.pop()!;
    act(() => root.unmount());
    container.remove();
    const callsAtUnmount = getTranscript.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await flush();
    expect(getTranscript.mock.calls.length).toBe(callsAtUnmount);
    expect(probesAfterPush).toBe(1);
  });

  it('refreshes once when the bounded projection retry is exhausted', async () => {
    vi.useFakeTimers();
    const events = [...HISTORY_EVENTS];
    let pushed = false;
    let probesAfterPush = 0;
    let pageLoadsAfterPush = 0;
    const { provider, getTranscript, streams } = stubProvider(events);
    const compaction = event(
      4,
      'context_compacted',
      {
        itemId: 'context_compaction_42',
        compactionRevision: 42,
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 80,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        },
      },
      6000,
    );
    const stale = { events, lastEventId: 3, history: 'items' as const };
    const fresh = {
      events: [...events, compaction],
      lastEventId: 4,
      history: 'items' as const,
    };
    getTranscript.mockImplementation(async (_sessionId, options) => {
      if (!pushed) return stale;
      if (options?.limit === 1) {
        probesAfterPush += 1;
        return stale;
      }
      pageLoadsAfterPush += 1;
      return probesAfterPush >= 15 ? fresh : stale;
    });
    const container = await render(provider);
    await flush();
    await act(async () => {
      pushed = true;
      streams[0]!.established();
      streams[0]!.push(compaction);
    });
    await flush();
    expect(probesAfterPush).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200 * 15);
    });
    await flush();
    await flush();
    expect(probesAfterPush).toBe(15);
    expect(pageLoadsAfterPush).toBe(1);
    expect(container.textContent).toContain('Context compressed (200 -> ~80).');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(probesAfterPush).toBe(15);
  });

  it('drops frames for another session', async () => {
    const { provider, streams } = stubProvider(HISTORY_EVENTS);
    const container = await render(provider);
    await flush();
    await act(async () => {
      streams[0]!.established();
      streams[0]!.push(
        event(
          4,
          'tool_started',
          { toolCallId: 'call-2', toolName: 'glob' },
          6000,
          'other-session',
        ),
      );
    });
    await flush();
    const executions = container.querySelector(
      '[data-testid="trajectory-executions"]',
    );
    expect(executions?.textContent ?? '').not.toContain('glob');
    // The executions projection filters foreign sessions too, so the rendered
    // assertion alone survives deleting the view's guard. Pin the guard where
    // it acts: the frame must never reach the store.
    expect(
      liveStores
        .at(-1)!
        .ingested.some((frame) =>
          JSON.stringify(frame).includes('other-session'),
        ),
    ).toBe(false);
  });

  it('reloads history and re-bootstraps after stream_gap', async () => {
    vi.useFakeTimers();
    const { provider, getTranscript, streams } = stubProvider(HISTORY_EVENTS);
    const container = await render(provider);
    await flush();
    const before = getTranscript.mock.calls.length;
    await act(async () => {
      streams[0]!.established();
      streams[0]!.push(event(4, 'stream_gap', undefined, 6000));
    });
    await flush();
    // The resync refresh lands at once; the retry timer is not its cause.
    expect(getTranscript.mock.calls.length).toBeGreaterThan(before);
    const afterGap = getTranscript.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    await flush();
    expect(getTranscript.mock.calls.length).toBeGreaterThanOrEqual(afterGap);
    expect(streams.length).toBeGreaterThanOrEqual(2);
    expect(
      container.querySelector('[data-testid="trajectory-panel"]'),
    ).not.toBeNull();
  });

  it('aborts the subscription on unmount', async () => {
    const { provider, streams } = stubProvider([]);
    await render(provider);
    await flush();
    const signal = streams[0]!.options.signal;
    expect(signal?.aborted).toBe(false);
    await act(async () => {
      streams[0]!.established();
      streams[0]!.push(
        event(
          4,
          'tool_started',
          { toolCallId: 'call-9', toolName: 'glob' },
          6000,
        ),
      );
    });
    await flush();
    const { root, container } = mounted.pop()!;
    expect(container.textContent).toContain('glob');
    act(() => root.unmount());
    container.remove();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      streams[0]!.push(
        event(
          5,
          'tool_started',
          { toolCallId: 'call-10', toolName: 'leak' },
          7000,
        ),
      );
    });
    await flush();
    expect(container.textContent).not.toContain('leak');
  });

  it('does not read activity when diagnostics are unavailable', async () => {
    const { provider, listActivity } = stubProvider(HISTORY_EVENTS);
    await render(provider, 's1', {
      ...SESSION_CAPABILITIES,
      diagnostics: false,
    });
    await flush();
    expect(listActivity).not.toHaveBeenCalled();
  });

  it('falls back to the provider diagnostics surface without a summary', async () => {
    const { provider, listActivity } = stubProvider(HISTORY_EVENTS);
    const container = await render(provider, 's1', undefined);
    await flush();
    expect(listActivity).toHaveBeenCalled();
    const fallbackReads = listActivity.mock.calls.length;
    const declaredOff = await render(provider, 's2', {
      ...SESSION_CAPABILITIES,
      diagnostics: false,
    });
    await flush();
    expect(listActivity.mock.calls.length).toBe(fallbackReads);
    expect(declaredOff.textContent).not.toContain('3.0s');
    expect(
      container.querySelector('[data-testid="trajectory-panel"]')?.textContent,
    ).toContain('3.0s');
  });

  it('re-subscribes with backoff after the stream ends', async () => {
    vi.useFakeTimers();
    const { provider, subscribeEvents, streams } = stubProvider([]);
    await render(provider);
    await flush();
    expect(subscribeEvents).toHaveBeenCalledTimes(1);
    await act(async () => {
      streams[0]!.close();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(subscribeEvents.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('session switch aborts the old feed and never ingests its late frames', async () => {
    const streamsBySession = new Map<string, StreamControl[]>();
    const getTranscript = vi.fn(async (sessionId: string) => ({
      events: sessionId === 's1' ? HISTORY_EVENTS : [],
      lastEventId: sessionId === 's1' ? 3 : 0,
      history: 'items' as const,
    }));
    const subscribeEvents = vi.fn(
      (sessionId: string, options: StreamControl['options']) => {
        const control = makeStream(options);
        const list = streamsBySession.get(sessionId) ?? [];
        list.push(control);
        streamsBySession.set(sessionId, list);
        return control.iterable;
      },
    );
    const provider = {
      storageKey: 'tenant-a',
      getTranscript,
      subscribeEvents,
      diagnostics: { listActivity: vi.fn(async () => ACTIVITY_PAGE) },
    } as unknown as ManagedAgentProvider;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const view = (sessionId: string) => (
      <I18nProvider language="en">
        <ManagedTrajectoryView
          provider={provider}
          sessionId={sessionId}
          clientId="client-1"
          session={{ capabilities: SESSION_CAPABILITIES }}
        />
      </I18nProvider>
    );
    await act(async () => {
      root.render(view('s1'));
    });
    await flush();
    const s1Stream = streamsBySession.get('s1')![0]!;
    await act(async () => {
      s1Stream.established();
      s1Stream.push(
        event(
          4,
          'tool_started',
          { toolCallId: 'call-9', toolName: 'glob' },
          6000,
        ),
      );
    });
    await flush();
    expect(container.textContent).toContain('glob');
    await act(async () => {
      root.render(view('s2'));
    });
    await flush();
    expect(getTranscript).toHaveBeenCalledWith('s2', expect.anything());
    expect(s1Stream.options.signal?.aborted).toBe(true);
    // Late frames from the abandoned session must not enter the new snapshot.
    await act(async () => {
      s1Stream.push(
        event(
          5,
          'tool_started',
          { toolCallId: 'call-10', toolName: 'leak' },
          7000,
        ),
      );
    });
    await flush();
    expect(container.textContent).not.toContain('leak');
  });

  it('late capabilities toggle stops timing reads but keeps history', async () => {
    const { provider, listActivity } = stubProvider(HISTORY_EVENTS);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const view = (diagnostics: boolean) => (
      <I18nProvider language="en">
        <ManagedTrajectoryView
          provider={provider}
          sessionId="s1"
          clientId="client-1"
          session={{
            capabilities: { ...SESSION_CAPABILITIES, diagnostics },
          }}
        />
      </I18nProvider>
    );
    await act(async () => {
      root.render(view(true));
    });
    await flush();
    const withTiming = listActivity.mock.calls.length;
    expect(withTiming).toBeGreaterThan(0);
    await act(async () => {
      root.render(view(false));
    });
    await flush();
    expect(listActivity.mock.calls.length).toBe(withTiming);
    expect(container.textContent).toContain('read note.txt');
    expect(container.textContent).not.toContain('3.0s');
  });

  it('surfaces a read failure and retries the bootstrap with backoff', async () => {
    vi.useFakeTimers();
    const getTranscript = vi.fn(async () => {
      throw Object.assign(new Error('projection changed'), {
        code: 'message_projection_changed',
      });
    });
    const provider = {
      storageKey: 'tenant-a',
      getTranscript,
      subscribeEvents: vi.fn(() => makeStream({}).iterable),
      diagnostics: { listActivity: vi.fn(async () => ACTIVITY_PAGE) },
    } as unknown as ManagedAgentProvider;
    const container = await render(provider);
    await flush();
    // S2 maps 409 message_projection_changed onto the window expired path:
    // the panel offers return-to-latest instead of a raw error.
    expect(container.textContent).toContain(
      'This history snapshot is unavailable',
    );
    const before = getTranscript.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    await flush();
    expect(getTranscript.mock.calls.length).toBeGreaterThan(before);
  });

  it('renders the honest empty state for an empty transcript', async () => {
    const { provider } = stubProvider([]);
    const container = await render(provider);
    await flush();
    expect(container.textContent).toContain('No records in this session yet.');
  });

  it('replays the bootstrap page into the live store', async () => {
    const { provider } = stubProvider(HISTORY_EVENTS);
    await render(provider);
    await flush();
    const begin = liveStores.at(-1)!.begins[0]!;
    expect(begin.lastEventId).toBe(3);
    // Replayed history frames carry no lifecycle metadata, so an empty replay
    // renders identically; assert on what the store was actually handed.
    const replay = JSON.stringify(begin.events);
    expect(replay).toContain('read note.txt');
    expect(replay).toContain('call-1');
  });

  it('renders nothing without a transcript surface', async () => {
    const subscribeEvents = vi.fn(() => makeStream({}).iterable);
    const provider = {
      storageKey: 'tenant-a',
      subscribeEvents,
      diagnostics: { listActivity: vi.fn(async () => ACTIVITY_PAGE) },
    } as unknown as ManagedAgentProvider;
    const container = await render(provider);
    await flush();
    expect(
      container.querySelector('[data-testid="trajectory-panel"]'),
    ).toBeNull();
    expect(subscribeEvents).not.toHaveBeenCalled();
  });

  it('reads history once and never subscribes without a live surface', async () => {
    const getTranscript = vi.fn(async () => ({
      events: HISTORY_EVENTS,
      lastEventId: 3,
      history: 'items' as const,
    }));
    const provider = {
      storageKey: 'tenant-a',
      getTranscript,
      diagnostics: { listActivity: vi.fn(async () => ACTIVITY_PAGE) },
    } as unknown as ManagedAgentProvider;
    const container = await render(provider);
    await flush();
    // Only the window hook reads; the bootstrap read belongs to the live path.
    expect(getTranscript).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="trajectory-panel"]')?.textContent,
    ).toContain('read note.txt');
  });

  it('lands a settle that arrives while the window is still loading', async () => {
    const transcript = {
      events: HISTORY_EVENTS,
      lastEventId: 3,
      history: 'items' as const,
    };
    let releaseFirst: (() => void) | undefined;
    const getTranscript = vi.fn(() => {
      if (getTranscript.mock.calls.length === 1) {
        return new Promise<typeof transcript>((resolve) => {
          releaseFirst = () => resolve(transcript);
        });
      }
      return Promise.resolve(transcript);
    });
    const streams: StreamControl[] = [];
    const subscribeEvents = vi.fn(
      (_sessionId: string, options: StreamControl['options']) => {
        const control = makeStream(options);
        streams.push(control);
        return control.iterable;
      },
    );
    const provider = {
      storageKey: 'tenant-a',
      getTranscript,
      subscribeEvents,
      diagnostics: { listActivity: vi.fn(async () => ACTIVITY_PAGE) },
    } as unknown as ManagedAgentProvider;
    const container = await render(provider);
    await flush();
    // The window's first read is held in flight; the bootstrap read resolved,
    // so the feed is up while the panel still reports loading.
    expect(streams).toHaveLength(1);
    const before = getTranscript.mock.calls.length;
    await act(async () => {
      streams[0]!.established();
      streams[0]!.push(
        event(
          4,
          'tool_started',
          { toolCallId: 'call-2', toolName: 'glob' },
          6000,
        ),
      );
      streams[0]!.push(
        event(
          5,
          'tool_completed',
          { toolCallId: 'call-2', toolName: 'glob' },
          9000,
        ),
      );
      streams[0]!.push(event(6, 'completed', undefined, 9500));
    });
    await flush();
    expect(getTranscript.mock.calls.length).toBe(before);
    await act(async () => {
      releaseFirst!();
    });
    await flush();
    await flush();
    // The held read started before the settlement, so it need not carry it:
    // exactly one make-up read lands once the window is idle.
    expect(getTranscript.mock.calls.length).toBe(before + 1);
    expect(
      container.querySelector('[data-testid="trajectory-panel"]'),
    ).not.toBeNull();
  });

  it('ignores a settlement that resolves after the session switched', async () => {
    const streamsBySession = new Map<string, StreamControl[]>();
    const getTranscript = vi.fn(async (sessionId: string) => ({
      events: sessionId === 's1' ? HISTORY_EVENTS : [],
      lastEventId: sessionId === 's1' ? 3 : 0,
      history: 'items' as const,
    }));
    let holdActivity = false;
    let releaseActivity: (() => void) | undefined;
    const listActivity = vi.fn(async () => {
      if (holdActivity) {
        holdActivity = false;
        return new Promise<ToolsPage>((resolve) => {
          releaseActivity = () => resolve(ACTIVITY_PAGE);
        });
      }
      return ACTIVITY_PAGE;
    });
    const subscribeEvents = vi.fn(
      (sessionId: string, options: StreamControl['options']) => {
        const control = makeStream(options);
        const list = streamsBySession.get(sessionId) ?? [];
        list.push(control);
        streamsBySession.set(sessionId, list);
        return control.iterable;
      },
    );
    const provider = {
      storageKey: 'tenant-a',
      getTranscript,
      subscribeEvents,
      diagnostics: { listActivity },
    } as unknown as ManagedAgentProvider;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const view = (sessionId: string) => (
      <I18nProvider language="en">
        <ManagedTrajectoryView
          provider={provider}
          sessionId={sessionId}
          clientId="client-1"
          session={{ capabilities: SESSION_CAPABILITIES }}
        />
      </I18nProvider>
    );
    await act(async () => {
      root.render(view('s1'));
    });
    await flush();
    const s1Stream = streamsBySession.get('s1')![0]!;
    await act(async () => {
      s1Stream.established();
      s1Stream.push(
        event(
          4,
          'tool_started',
          { toolCallId: 'call-2', toolName: 'glob' },
          6000,
        ),
      );
      s1Stream.push(
        event(
          5,
          'tool_completed',
          { toolCallId: 'call-2', toolName: 'glob' },
          9000,
        ),
      );
    });
    await flush();
    holdActivity = true;
    await act(async () => {
      s1Stream.push(event(6, 'completed', undefined, 9500));
    });
    await flush();
    await act(async () => {
      root.render(view('s2'));
    });
    await flush();
    await flush();
    const before = getTranscript.mock.calls.length;
    await act(async () => {
      releaseActivity!();
    });
    await flush();
    await flush();
    // s2 is idle by now, so a late bump from s1 would re-read its window.
    expect(getTranscript.mock.calls.length).toBe(before);
  });

  it('renders repeated tool call ids as separate rows per persisted item', async () => {
    const { provider } = stubProvider(
      [
        event(1, 'accepted', {
          itemId: 'item_t1_input',
          prompt: [{ type: 'text', text: 'first prompt' }],
        }),
        event(
          2,
          'tool_requested',
          {
            itemId: 'item_t1_tool_1',
            toolCallId: 'call_shared',
            toolName: 'read_file',
            title: 'Read README.md',
            status: 'pending',
          },
          2000,
        ),
        event(
          3,
          'tool_completed',
          {
            itemId: 'item_t1_tool_1',
            toolCallId: 'call_shared',
            toolName: 'read_file',
            title: 'Read README.md',
            status: 'completed',
          },
          3000,
        ),
        event(
          4,
          'accepted',
          {
            itemId: 'item_t2_input',
            prompt: [{ type: 'text', text: 'second prompt' }],
          },
          4000,
        ),
        event(
          5,
          'tool_requested',
          {
            itemId: 'item_t2_tool_1',
            toolCallId: 'call_shared',
            toolName: 'grep_search',
            title: 'Search CHANGELOG.md',
            status: 'pending',
          },
          5000,
        ),
        event(
          6,
          'tool_completed',
          {
            itemId: 'item_t2_tool_1',
            toolCallId: 'call_shared',
            toolName: 'grep_search',
            title: 'Search CHANGELOG.md',
            status: 'completed',
          },
          6000,
        ),
      ],
      [],
    );
    const container = await render(provider);
    await flush();
    const panel = container.querySelector('[data-testid="trajectory-panel"]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('first prompt');
    expect(panel!.textContent).toContain('second prompt');
    expect(panel!.textContent).toContain('Read README.md');
    expect(panel!.textContent).toContain('Search CHANGELOG.md');
  });

  it('does not apply a navigation target while the keep-alive view is inactive', async () => {
    const consume = vi.fn();
    const { provider } = stubProvider(HISTORY_EVENTS);
    const container = await render(provider, 's1', SESSION_CAPABILITIES, {
      active: false,
      navigation: {
        sessionId: 's1',
        target: { callId: 'call-1', records: ['i1'] },
        consume,
        locate: () => true,
      },
    });
    await flush();
    const panel = container.querySelector('[data-testid="trajectory-panel"]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('Read note.txt');
    expect(consume).not.toHaveBeenCalled();
    expect(panel!.querySelectorAll('[aria-selected="true"]').length).toBe(0);
    expect(container.textContent).not.toContain(
      'No unique match in the loaded history of the current session.',
    );
  });
});
