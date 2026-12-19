// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { I18nProvider } from '../i18n';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
  ManagedAgentSessionTranscript,
  ManagedToolDetails,
} from '../components/managed/managed-agent-provider';
import { ManagedTrajectoryView } from './ManagedTrajectoryView';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const BOX_PROPS = [
  ['scrollHeight', 4000],
  ['offsetHeight', 900],
  ['clientHeight', 900],
  ['offsetWidth', 1200],
  ['clientWidth', 1200],
] as const;
const originalDescs = new Map<string, PropertyDescriptor | undefined>();
let originalResizeObserver: typeof ResizeObserver | undefined;
let originalScrollIntoView: typeof Element.prototype.scrollIntoView | undefined;

beforeAll(() => {
  for (const [prop, value] of BOX_PROPS) {
    originalDescs.set(
      prop,
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
    );
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get: () => value,
    });
  }
  originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn();
});

afterAll(() => {
  for (const [prop, desc] of originalDescs) {
    if (desc) {
      Object.defineProperty(HTMLElement.prototype, prop, desc);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
        prop
      ];
    }
  }
  if (originalResizeObserver)
    globalThis.ResizeObserver = originalResizeObserver;
  if (originalScrollIntoView) {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('1001'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data?: Record<string, unknown>,
  turnId = 'turn-1',
): ManagedAgentSessionEvent {
  return { id, at: id * 1000, type, sessionId: 's1', turnId, data };
}

function makeSummary(): ManagedAgentSessionSummary {
  return {
    sessionId: 's1',
    title: 'Managed details session',
    phase: 'idle',
    updatedAt: 5000,
    capabilities: {
      canSend: true,
      canCancel: true,
      tasks: false,
      actions: false,
      artifacts: false,
      diagnostics: false,
    },
  };
}

function makeProvider(
  events: ManagedAgentSessionEvent[],
  toolDetails?: ManagedAgentProvider['toolDetails'],
): ManagedAgentProvider {
  const page: ManagedAgentSessionTranscript = {
    events,
    lastEventId: events.at(-1)?.id ?? 0,
    hasMore: false,
    olderCursor: null,
  };
  return {
    storageKey: 'java:traj-tool-details',
    listSessions: vi.fn(async () => ({
      sessions: [makeSummary()],
      hasMore: false,
    })),
    getSession: vi.fn(async () => makeSummary()),
    getTranscript: vi.fn(async () => page),
    submitPrompt: vi.fn(),
    ...(toolDetails ? { toolDetails } : {}),
  };
}

const HISTORY_EVENTS = [
  event(1, 'accepted', {
    itemId: 'item_u1',
    prompt: [{ type: 'text', text: 'Inspect README.md' }],
  }),
  event(2, 'tool_requested', {
    itemId: 'ns:item_tool_1',
    toolCallId: 'call-read-1',
    toolName: 'read_file',
    title: 'Read README.md',
  }),
  event(3, 'tool_completed', {
    itemId: 'ns:item_tool_1',
    toolCallId: 'call-read-1',
    toolName: 'read_file',
    title: 'Read README.md',
  }),
  event(4, 'tool_requested', {
    itemId: 'item_tool_2',
    toolCallId: 'call-err-2',
    toolName: 'read_file',
    title: 'Read missing.md',
  }),
  event(5, 'tool_completed', {
    itemId: 'item_tool_2',
    toolCallId: 'call-err-2',
    toolName: 'read_file',
    title: 'Read missing.md',
    status: 'failed',
  }),
];

async function openToolRow(el: HTMLElement, matchText: string) {
  const row = Array.from(
    el.querySelectorAll<HTMLElement>('[data-testid="trajectory-row-tool"]'),
  ).find((node) => node.textContent?.includes(matchText));
  expect(row).toBeDefined();
  act(() => {
    row!.click();
  });
  await flush(4);
}

describe('ManagedTrajectoryView on-demand tool details', () => {
  it('loads tool inputs, outputs, and errors on demand via provider.toolDetails without truncating colons and caches repeated views', async () => {
    const get = vi.fn(
      async (
        _sessionId: string,
        itemId: string,
      ): Promise<ManagedToolDetails> =>
        itemId === 'ns:item_tool_1'
          ? {
              input: { file_path: 'README.md' },
              inputStatus: 'available',
              output: '# Managed Trajectory Docs',
              error: null,
              truncated: false,
              resultStatus: 'available',
              mediaOmitted: false,
              shellResult: null,
            }
          : {
              input: { file_path: 'missing.md' },
              inputStatus: 'available',
              output: null,
              error: 'ENOENT: missing.md',
              truncated: false,
              resultStatus: 'available',
              mediaOmitted: false,
              shellResult: null,
            },
    );
    const provider = makeProvider(HISTORY_EVENTS, { get });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ManagedTrajectoryView
            provider={provider}
            sessionId="s1"
            clientId="client-9"
          />
        </I18nProvider>,
      );
    });
    await flush(10);

    // No eager tool-details requests before opening a tool row.
    expect(get).not.toHaveBeenCalled();

    await openToolRow(container, 'Read README.md');
    await flush(8);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('s1', 'ns:item_tool_1', {
      clientId: 'client-9',
      signal: expect.any(AbortSignal),
    });
    const detail = container.querySelector('[data-testid="trajectory-detail"]');
    expect(detail?.textContent).toContain('"file_path": "README.md"');
    expect(detail?.textContent).toContain('# Managed Trajectory Docs');

    // Back to list and open the failed tool row.
    const back = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to list"]',
    );
    if (back) {
      act(() => back.click());
      await flush(4);
    }
    await openToolRow(container, 'Read missing.md');
    await flush(8);
    expect(get).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="trajectory-detail"]')?.textContent,
    ).toContain('ENOENT: missing.md');

    // Re-open the first tool row: served from WeakMap cache with zero new requests.
    const back2 = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to list"]',
    );
    if (back2) {
      act(() => back2.click());
      await flush(4);
    }
    await openToolRow(container, 'Read README.md');
    await flush(6);
    expect(get).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="trajectory-detail"]')?.textContent,
    ).toContain('# Managed Trajectory Docs');
  });

  it('aborts in-flight tool detail fetches when the keep-alive tab becomes inactive and retries when reactivated', async () => {
    const signals: AbortSignal[] = [];
    let resolveSecond!: (value: ManagedToolDetails) => void;
    const get = vi.fn(
      (
        _sessionId: string,
        _itemId: string,
        opts?: { signal?: AbortSignal },
      ) => {
        if (opts?.signal) signals.push(opts.signal);
        if (signals.length === 1) {
          return new Promise<ManagedToolDetails>(() => {});
        }
        return new Promise<ManagedToolDetails>((resolve) => {
          resolveSecond = resolve;
        });
      },
    );
    const provider = makeProvider(HISTORY_EVENTS, { get });
    // Each window read returns a fresh page object, as the real provider does.
    provider.getTranscript = vi.fn(async () => ({
      events: [...HISTORY_EVENTS],
      lastEventId: HISTORY_EVENTS.at(-1)!.id,
      hasMore: false,
      olderCursor: null,
    }));
    provider.subscribeEvents = vi.fn(async function* (
      _sessionId: string,
      options: { signal: AbortSignal },
    ) {
      if (options.signal.aborted) return;
      await new Promise<void>((resolve) => {
        options.signal.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [] as ManagedAgentSessionEvent[];
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderView = (active: boolean) => {
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <ManagedTrajectoryView
              provider={provider}
              sessionId="s1"
              clientId="client-9"
              active={active}
            />
          </I18nProvider>,
        );
      });
    };

    renderView(true);
    await flush(10);
    await openToolRow(container, 'Read README.md');
    await flush(4);
    expect(get).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Hide keep-alive tab: in-flight fetch must abort.
    renderView(false);
    await flush(4);
    expect(signals[0]?.aborted).toBe(true);

    // Reactivate tab: fetch retries cleanly and populates the detail view.
    renderView(true);
    await flush(8);
    expect(get).toHaveBeenCalledTimes(2);
    resolveSecond({
      input: { file_path: 'README.md' },
      inputStatus: 'available',
      output: 'Recovered after reactivation',
      error: null,
      truncated: false,
      resultStatus: 'available',
      mediaOmitted: false,
      shellResult: null,
    });
    await flush(8);
    expect(
      container.querySelector('[data-testid="trajectory-detail"]')?.textContent,
    ).toContain('Recovered after reactivation');
  });

  it('keeps Not recorded cleanly when provider.toolDetails is absent', async () => {
    const provider = makeProvider(HISTORY_EVENTS);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ManagedTrajectoryView
            provider={provider}
            sessionId="s1"
            clientId="client-9"
          />
        </I18nProvider>,
      );
    });
    await flush(10);

    const row = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-testid="trajectory-row-tool"]',
      ),
    ).find((node) => node.textContent?.includes('Read README.md'));
    expect(row).toBeDefined();
    act(() => {
      row!.click();
    });
    expect(
      container.querySelector('[data-testid="trajectory-detail"]')?.textContent,
    ).not.toContain('Loading…');
    await flush(6);
    const detail = container.querySelector('[data-testid="trajectory-detail"]');
    expect(detail?.textContent).toContain('Not recorded');
  });
});
