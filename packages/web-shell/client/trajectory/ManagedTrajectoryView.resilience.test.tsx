// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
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
      get: () => (prop === 'offsetHeight' ? 900 : 600),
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
  iterable: AsyncIterable<ManagedAgentSessionEvent>;
}

function makeStream(options: {
  signal?: AbortSignal;
  onEstablished?: () => void;
}): StreamControl {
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

function stubProvider(events: ManagedAgentSessionEvent[]) {
  const streams: StreamControl[] = [];
  const getTranscript = vi.fn(
    async (): Promise<ManagedAgentSessionTranscript> => ({
      events,
      lastEventId: events.at(-1)?.id ?? 0,
      history: 'items',
    }),
  );
  const listActivity = vi.fn(async () =>
    toolsPage([
      measuredInvocation('call-1', 'read_file'),
      measuredInvocation('call-9', 'glob'),
    ]),
  );
  const subscribeEvents = vi.fn(
    (
      _sessionId: string,
      options: { signal?: AbortSignal; onEstablished?: () => void },
    ) => {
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

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function renderView(
  provider: ManagedAgentProvider,
  capabilities: ManagedAgentSessionSummary['capabilities'] = SESSION_CAPABILITIES,
): Promise<{ root: Root; container: HTMLElement }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const entry = { root, container };
  mounted.push(entry);
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ManagedTrajectoryView
          provider={provider}
          sessionId="s1"
          clientId="client-1"
          session={{ capabilities }}
        />
      </I18nProvider>,
    );
  });
  return entry;
}

const flush = () => act(async () => {});

it('resets the reconnect ladder after an error-free stream end', async () => {
  vi.useFakeTimers();
  // Pin high jitter so failures=1 deterministically waits 5,970 ms while
  // failures=0 always waits exactly BASE_RETRY_DELAY_MS (3,000 ms).
  vi.spyOn(Math, 'random').mockReturnValue(0.99);
  const { provider, subscribeEvents, streams } = stubProvider(HISTORY_EVENTS);
  // Fail the first subscription (only the live feed calls subscribeEvents, so
  // the window loader cannot consume this failure); retry #1 advances failures
  // to 1 before the stream succeeds.
  subscribeEvents.mockImplementationOnce(() => {
    throw new Error('stream down');
  });
  await renderView(provider);
  await flush();
  expect(subscribeEvents).toHaveBeenCalledTimes(1);
  expect(streams).toHaveLength(0);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  await flush();
  expect(subscribeEvents).toHaveBeenCalledTimes(2);
  expect(streams).toHaveLength(1);

  await act(async () => {
    streams[0]!.established();
    streams[0]!.close();
  });
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_999);
  });
  await flush();
  expect(subscribeEvents).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  await flush();
  expect(subscribeEvents).toHaveBeenCalledTimes(3);
});

it('a late capability summary does not tear down the live feed', async () => {
  const { provider, subscribeEvents, streams } = stubProvider(HISTORY_EVENTS);
  const { root, container } = await renderView(provider, SESSION_CAPABILITIES);
  await flush();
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
  expect(container.textContent).toContain('glob');
  const calls = subscribeEvents.mock.calls.length;
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ManagedTrajectoryView
          provider={provider}
          sessionId="s1"
          clientId="client-1"
          session={{
            capabilities: { ...SESSION_CAPABILITIES, diagnostics: false },
          }}
        />
      </I18nProvider>,
    );
  });
  await flush();
  expect(subscribeEvents.mock.calls.length).toBe(calls);
  expect(container.textContent).toContain('glob');
});

it('skips the settlement activity read for completed tools when timing is undeclared, and reads when declared', async () => {
  // Undeclared arm: push tool_started + tool_completed before completed so
  // settleTurn genuinely reaches the timing capability check (non-empty calls).
  const undeclared = stubProvider(HISTORY_EVENTS);
  await renderView(undeclared.provider, {
    ...SESSION_CAPABILITIES,
    diagnostics: false,
  });
  await flush();
  await act(async () => {
    undeclared.streams[0]!.established();
    undeclared.streams[0]!.push(
      event(
        4,
        'tool_started',
        { toolCallId: 'call-9', toolName: 'glob' },
        6000,
      ),
    );
    undeclared.streams[0]!.push(
      event(
        5,
        'tool_completed',
        { toolCallId: 'call-9', toolName: 'glob' },
        7500,
      ),
    );
    undeclared.streams[0]!.push(event(6, 'completed', {}, 7600));
  });
  await flush();
  expect(undeclared.listActivity).not.toHaveBeenCalled();

  // Positive control: the exact same live sequence reads activity when declared.
  const declared = stubProvider(HISTORY_EVENTS);
  await renderView(declared.provider, SESSION_CAPABILITIES);
  await flush();
  const baselineCalls = declared.listActivity.mock.calls.length;
  await act(async () => {
    declared.streams[0]!.established();
    declared.streams[0]!.push(
      event(
        4,
        'tool_started',
        { toolCallId: 'call-9', toolName: 'glob' },
        6000,
      ),
    );
    declared.streams[0]!.push(
      event(
        5,
        'tool_completed',
        { toolCallId: 'call-9', toolName: 'glob' },
        7500,
      ),
    );
    declared.streams[0]!.push(event(6, 'completed', {}, 7600));
  });
  await flush();
  expect(declared.listActivity.mock.calls.length).toBeGreaterThan(
    baselineCalls,
  );

  // Dynamic late-flip arm: diagnostics drops to false after mount without feed
  // teardown; settlement consults the live capability ref and skips the read.
  const flipped = stubProvider(HISTORY_EVENTS);
  const { root } = await renderView(flipped.provider, SESSION_CAPABILITIES);
  await flush();
  const beforeFlip = flipped.listActivity.mock.calls.length;
  await act(async () => {
    flipped.streams[0]!.established();
    flipped.streams[0]!.push(
      event(
        4,
        'tool_started',
        { toolCallId: 'call-9', toolName: 'glob' },
        6000,
      ),
    );
  });
  await flush();
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ManagedTrajectoryView
          provider={flipped.provider}
          sessionId="s1"
          clientId="client-1"
          session={{
            capabilities: { ...SESSION_CAPABILITIES, diagnostics: false },
          }}
        />
      </I18nProvider>,
    );
  });
  await flush();
  await act(async () => {
    flipped.streams[0]!.push(
      event(
        5,
        'tool_completed',
        { toolCallId: 'call-9', toolName: 'glob' },
        7500,
      ),
    );
    flipped.streams[0]!.push(event(6, 'completed', {}, 7600));
  });
  await flush();
  expect(flipped.listActivity.mock.calls.length).toBe(beforeFlip);
});
