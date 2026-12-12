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
    async (): Promise<ManagedAgentSessionTranscript> => ({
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
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function render(
  provider: ManagedAgentProvider,
  sessionId = 's1',
  capabilities:
    | ManagedAgentSessionSummary['capabilities']
    | undefined = SESSION_CAPABILITIES,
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    await flush();
    expect(getTranscript.mock.calls.length).toBeGreaterThan(before);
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
    const { root, container } = mounted.pop()!;
    act(() => root.unmount());
    container.remove();
    expect(signal?.aborted).toBe(true);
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
});
