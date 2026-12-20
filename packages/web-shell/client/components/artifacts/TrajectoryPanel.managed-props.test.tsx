// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context';
import type {
  TrajectoryPageLoader,
  TrajectoryPageResult,
} from '../../trajectory/useTrajectoryWindow';
import { TrajectoryPanel } from './TrajectoryPanel';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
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

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.clearAllMocks();
});

function page(events: readonly DaemonEvent[]): TrajectoryPageResult {
  return { events, hasMore: false };
}

function userText(text: string, recordId: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text },
      _meta: {
        qwenTranscript: {
          sourceRecordIds: [recordId],
          segmentId: `${recordId}:0`,
        },
        'qwen.session.recordId': recordId,
      },
    },
  } as unknown as DaemonEvent;
}

function toolCall(
  callId: string,
  toolName: string,
  title: string,
  recordId: string,
): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'tool_call',
      toolCallId: callId,
      title,
      status: 'completed',
      rawInput: { path: 'note.txt' },
      _meta: {
        qwenTranscript: { sourceRecordIds: [recordId] },
        'qwen.session.recordId': recordId,
        qwenToolName: toolName,
      },
    },
  } as unknown as DaemonEvent;
}

function mount(): { root: Root; container: HTMLElement } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const entry = { root, container };
  mounted.push(entry);
  return entry;
}

const flush = () => act(async () => {});

it('refreshRevision re-reads the window when idle', async () => {
  const loadPage = vi.fn(async () => page([userText('same-record', 'rec-1')]));
  const { root } = mount();
  const view = (revision: number) => (
    <I18nProvider language="en">
      <TrajectoryLiveContext.Provider value={null}>
        <TrajectoryPanel loadPage={loadPage} refreshRevision={revision} />
      </TrajectoryLiveContext.Provider>
    </I18nProvider>
  );
  await act(async () => {
    root.render(view(0));
  });
  await flush();
  expect(loadPage).toHaveBeenCalledTimes(1);

  await act(async () => {
    root.render(view(1));
  });
  await flush();
  expect(loadPage).toHaveBeenCalledTimes(2);
});

it('refreshRevision defers while a load is in flight and fires once after settle', async () => {
  let resolveFirst!: (value: TrajectoryPageResult) => void;
  const firstRead = new Promise<TrajectoryPageResult>((resolve) => {
    resolveFirst = resolve;
  });
  const loadPage = vi
    .fn<TrajectoryPageLoader>()
    .mockReturnValueOnce(firstRead)
    .mockResolvedValue(page([userText('settled-record', 'rec-2')]));

  const { root } = mount();
  const view = (revision: number) => (
    <I18nProvider language="en">
      <TrajectoryLiveContext.Provider value={null}>
        <TrajectoryPanel loadPage={loadPage} refreshRevision={revision} />
      </TrajectoryLiveContext.Provider>
    </I18nProvider>
  );

  await act(async () => {
    root.render(view(0));
  });
  await flush();
  expect(loadPage).toHaveBeenCalledTimes(1);

  // Bump while the initial read is still in flight: no overlapping read starts.
  await act(async () => {
    root.render(view(1));
  });
  await flush();
  expect(loadPage).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveFirst(page([userText('initial-record', 'rec-1')]));
  });
  await flush();
  await flush();
  expect(loadPage).toHaveBeenCalledTimes(2);
});

it('switching loadPage from non-live to live does not trigger a spurious second reload', async () => {
  const loaderA = vi.fn(async () => page([userText('session-a', 'rec-a')]));
  const loaderB = vi.fn(async () => page([userText('session-b', 'rec-b')]));
  const { root } = mount();

  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <TrajectoryLiveContext.Provider value={null}>
          <TrajectoryPanel loadPage={loaderA} refreshRevision={undefined} />
        </TrajectoryLiveContext.Provider>
      </I18nProvider>,
    );
  });
  await flush();
  expect(loaderA).toHaveBeenCalledTimes(1);

  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <TrajectoryLiveContext.Provider value={null}>
          <TrajectoryPanel loadPage={loaderB} refreshRevision={0} />
        </TrajectoryLiveContext.Provider>
      </I18nProvider>,
    );
  });
  await flush();
  await flush();
  expect(loaderB).toHaveBeenCalledTimes(1);
});

it('renders summary, turn header, and detail steps as not recorded without request records', async () => {
  const events = [
    userText('Read note.txt', 'rec-1'),
    toolCall('call-1', 'read_file', 'Read note.txt', 'rec-2'),
  ];
  const loadPage = vi.fn(async () => page(events));

  const managed = mount();
  await act(async () => {
    managed.root.render(
      <I18nProvider language="en">
        <TrajectoryLiveContext.Provider value={null}>
          <TrajectoryPanel
            loadPage={loadPage}
            requestRecordsAvailable={false}
          />
        </TrajectoryLiveContext.Provider>
      </I18nProvider>,
    );
  });
  await flush();
  const managedTotals = managed.container.querySelector(
    '[data-testid="trajectory-totals"]',
  );
  expect(managedTotals?.textContent).toContain('—');
  expect(managedTotals?.textContent).not.toContain('0 requests');
  const managedHeader = managed.container.querySelector(
    '[class*="turnHeader"]',
  );
  expect(managedHeader?.textContent).toContain('—');
  expect(managedHeader?.textContent).not.toContain('0 requests');
  await act(async () => {
    (managedHeader as HTMLElement).click();
  });
  await flush();
  expect(managed.container.textContent).toContain('Steps—');
  expect(managed.container.textContent).not.toContain('Steps0');

  // Positive control: the daemon default keeps explicit zero request counts.
  const daemon = mount();
  await act(async () => {
    daemon.root.render(
      <I18nProvider language="en">
        <TrajectoryLiveContext.Provider value={null}>
          <TrajectoryPanel loadPage={loadPage} />
        </TrajectoryLiveContext.Provider>
      </I18nProvider>,
    );
  });
  await flush();
  const daemonTotals = daemon.container.querySelector(
    '[data-testid="trajectory-totals"]',
  );
  expect(daemonTotals?.textContent).toContain('0 requests');
  const daemonHeader = daemon.container.querySelector('[class*="turnHeader"]');
  expect(daemonHeader?.textContent).toContain('0 requests');
  await act(async () => {
    (daemonHeader as HTMLElement).click();
  });
  await flush();
  expect(daemon.container.textContent).toContain('Steps0');
});

it('renders Chinese turnSummaryNoRequests without a zero request count', async () => {
  const loadPage = vi.fn(async () =>
    page([
      userText('读取文件', 'rec-1'),
      toolCall('call-1', 'read_file', '读取 note.txt', 'rec-2'),
    ]),
  );
  const { root, container } = mount();
  await act(async () => {
    root.render(
      <I18nProvider language="zh-CN">
        <TrajectoryLiveContext.Provider value={null}>
          <TrajectoryPanel
            loadPage={loadPage}
            requestRecordsAvailable={false}
          />
        </TrajectoryLiveContext.Provider>
      </I18nProvider>,
    );
  });
  await flush();
  const header = container.querySelector('[class*="turnHeader"]');
  expect(header?.textContent).toContain('— · 1 次工具');
  expect(header?.textContent).not.toContain('0 次请求');
});

it('switches TurnHeaderRow to compact summary below 480px while preserving full title', async () => {
  const originalClientWidth = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'clientWidth',
  );
  let width = 390;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => width,
  });
  try {
    const loadPage = vi.fn(async () =>
      page([
        userText('检查日志', 'rec-1'),
        toolCall('call-1', 'read_file', '读取 note.txt', 'rec-2'),
      ]),
    );
    const { root, container } = mount();
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <TrajectoryLiveContext.Provider value={null}>
            <TrajectoryPanel
              loadPage={loadPage}
              requestRecordsAvailable={false}
            />
          </TrajectoryLiveContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();
    const summary = container.querySelector<HTMLElement>(
      '[class*="turnSummary"]',
    );
    expect(summary?.textContent).toBe('— · 1 工具 · —');
    expect(summary?.title).toBe('— · 1 次工具 · 主模型累计 —');

    width = 800;
    const wide = mount();
    await act(async () => {
      wide.root.render(
        <I18nProvider language="zh-CN">
          <TrajectoryLiveContext.Provider value={null}>
            <TrajectoryPanel
              loadPage={loadPage}
              requestRecordsAvailable={false}
            />
          </TrajectoryLiveContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();
    const wideSummary = wide.container.querySelector<HTMLElement>(
      '[class*="turnSummary"]',
    );
    expect(wideSummary?.textContent).toBe('— · 1 次工具 · 主模型累计 —');
  } finally {
    if (originalClientWidth) {
      Object.defineProperty(
        HTMLElement.prototype,
        'clientWidth',
        originalClientWidth,
      );
    } else {
      delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
    }
  }
});
