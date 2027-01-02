// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonContextMessageIndexEntry,
  DaemonSessionActions,
  DaemonSessionContextUsageMessagesStatus,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { ContextUsagePanel } from './ContextUsagePanel';
import {
  ContextMessagesPanel,
  ContextMessagesTabPanel,
} from './ContextMessagesPanel';

vi.mock('../../utils/clipboard', () => ({ writeClipboardText: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Array<() => void> = [];
afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
});

function render(node: React.ReactNode) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<I18nProvider language="en">{node}</I18nProvider>));
  mounted.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return {
    container,
    rerender: (next: React.ReactNode) =>
      act(() => root.render(<I18nProvider language="en">{next}</I18nProvider>)),
  };
}

const entries: DaemonContextMessageIndexEntry[] = [
  {
    index: 0,
    role: 'user',
    kind: 'user',
    estimatedTokens: 10,
    messagesBilledTokens: 10,
    previewText: 'hello <img src=x>',
    partCount: 2,
    parts: [
      {
        partIndex: 0,
        kind: 'text',
        label: 'Text',
        estimatedTokens: 6,
        previewText: 'hello',
      },
      {
        partIndex: 1,
        kind: 'media',
        label: 'Media (image/png)',
        estimatedTokens: 4,
        previewText: '[media: image/png, ~4 tokens (estimated)]',
        mimeType: 'image/png',
      },
    ],
    hasMedia: true,
  },
  {
    index: 1,
    role: 'user',
    kind: 'tool_response',
    estimatedTokens: 30,
    messagesBilledTokens: 0,
    previewText: 'skill body',
    partCount: 1,
    parts: [
      {
        partIndex: 0,
        kind: 'function_response',
        label: 'Skill',
        estimatedTokens: 30,
        billedCategory: 'skills',
        previewText: 'skill body',
      },
    ],
    hasMedia: false,
  },
];

function status(
  overrides: Partial<DaemonSessionContextUsageMessagesStatus> = {},
): DaemonSessionContextUsageMessagesStatus {
  return {
    v: 1,
    sessionId: 'sess',
    workspaceCwd: '/ws',
    snapshotRevision: 'v1:2:2:40:1',
    totalEntries: 2,
    filteredEntries: 2,
    offset: 0,
    limit: 50,
    hasMore: false,
    totalEstimatedTokens: 40,
    compressedPrefixCount: 1,
    entries,
    ...overrides,
  };
}

const item = {
  v: 1 as const,
  sessionId: 'sess',
  workspaceCwd: '/ws',
  item: {
    category: 'messages' as const,
    itemKey: '0',
    title: 'Message #0 · user',
    format: 'markdown' as const,
    content: '<img src=x>hello',
    estimatedTokens: 10,
    byteLength: 17,
    totalBytes: 17,
    truncated: false,
    note: 'Includes 0 tokens; safe.',
  },
};

function buttonByText(container: HTMLElement, text: string) {
  return Array.from(container.querySelectorAll('button')).find((button) =>
    button.textContent?.includes(text),
  );
}

describe('ContextMessagesPanel', () => {
  it('loads the window, renders entries and expands/copies without HTML injection', async () => {
    const readMessages = vi.fn().mockResolvedValue(status());
    const readItem = vi
      .fn()
      .mockImplementation(
        async (opts: {
          category: 'messages';
          itemKey: string;
          part?: string;
        }) =>
          opts.part
            ? {
                ...item,
                item: {
                  ...item.item,
                  part: opts.part,
                  content: `part-${opts.part}`,
                },
              }
            : item,
      );
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={readMessages}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    expect(readMessages).toHaveBeenCalledWith({
      offset: 0,
      limit: 50,
      sort: 'order',
      filter: 'all',
    });
    expect(container.textContent).toContain('Messages in context');
    expect(container.textContent).toContain('Entries: 2 / 2');
    expect(container.textContent).toContain('Compressed prefix: 1');
    expect(container.textContent).toContain('billed under Skills');
    expect(container.querySelector('img')).toBeNull();

    await act(async () => buttonByText(container, '#0')!.click());
    expect(readItem).toHaveBeenCalledWith({
      category: 'messages',
      itemKey: '0',
      snapshotRevision: 'v1:2:2:40:1',
    });
    expect(container.querySelector('pre')?.textContent).toBe(
      '<img src=x>hello',
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('Includes 0 tokens; safe.');

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label^="Copy"]')!
        .click(),
    );
    expect(writeClipboardText).toHaveBeenCalledWith('<img src=x>hello');

    await act(async () => buttonByText(container, '1: Media')!.click());
    expect(readItem).toHaveBeenLastCalledWith({
      category: 'messages',
      itemKey: '0',
      part: '1',
      snapshotRevision: 'v1:2:2:40:1',
    });
    expect(container.querySelector('pre')?.textContent).toBe('part-1');
    await act(async () => buttonByText(container, 'All parts')!.click());
    expect(readItem).toHaveBeenLastCalledWith({
      category: 'messages',
      itemKey: '0',
      snapshotRevision: 'v1:2:2:40:1',
    });
    expect(container.querySelector('pre')?.textContent).toBe(
      '<img src=x>hello',
    );
  });

  it('keeps keyboard focus on the chosen part during reads and retries', async () => {
    let resolvePart!: () => void;
    const pending = new Promise<void>((resolve) => {
      resolvePart = resolve;
    });
    const readItem = vi
      .fn()
      .mockResolvedValueOnce(item)
      .mockImplementationOnce(async () => {
        await pending;
        return { ...item, item: { ...item.item, part: '1', content: 'media' } };
      })
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(item);
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={vi.fn().mockResolvedValue(status())}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    await act(async () => buttonByText(container, '#0')!.click());
    const part = buttonByText(container, '1: Media')!;
    part.focus();
    await act(async () => part.click());
    expect(document.activeElement).toBe(part);
    expect(container.querySelector('pre')).toBeNull();
    await act(async () => resolvePart());
    expect(document.activeElement).toBe(part);
    expect(container.querySelector('pre')?.textContent).toBe('media');
    const all = buttonByText(container, 'All parts')!;
    all.focus();
    await act(async () => all.click());
    expect(container.textContent).toContain('Message unavailable');
    expect(document.activeElement).toBe(all);
    await act(async () => all.click());
    expect(document.activeElement).toBe(all);
    expect(container.querySelector('pre')?.textContent).toBe(item.item.content);
  });

  it('reloads on filter, sort and refresh changes', async () => {
    const readMessages = vi.fn().mockResolvedValue(status());
    const readItem = vi.fn();
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={readMessages}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    await act(async () => buttonByText(container, 'Tools')!.click());
    expect(readMessages).toHaveBeenLastCalledWith({
      offset: 0,
      limit: 50,
      sort: 'order',
      filter: 'tool',
    });
    await act(async () => buttonByText(container, 'Largest first')!.click());
    expect(readMessages).toHaveBeenLastCalledWith({
      offset: 0,
      limit: 50,
      sort: 'tokens_desc',
      filter: 'tool',
    });
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Refresh')!
        .click(),
    );
    expect(readMessages).toHaveBeenCalledTimes(4);
  });

  it('paginates with load more and refuses a stale revision or mismatched session', async () => {
    const readMessages = vi
      .fn()
      .mockResolvedValueOnce(
        status({ entries: [entries[0]!], filteredEntries: 2, hasMore: true }),
      )
      .mockResolvedValueOnce(
        status({
          offset: 1,
          entries: [entries[1]!],
          hasMore: false,
        }),
      );
    const readItem = vi.fn();
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={readMessages}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    expect(container.textContent).toContain('#0');
    expect(container.textContent).not.toContain('#1');
    await act(async () => buttonByText(container, 'Load more')!.click());
    expect(readMessages).toHaveBeenLastCalledWith({
      offset: 1,
      limit: 50,
      sort: 'order',
      filter: 'all',
    });
    expect(container.textContent).toContain('#1');

    readMessages.mockReset();
    readMessages
      .mockResolvedValueOnce(
        status({ entries: [entries[0]!], filteredEntries: 2, hasMore: true }),
      )
      .mockResolvedValueOnce(
        status({ snapshotRevision: 'v2', entries: [entries[1]!] }),
      )
      .mockResolvedValueOnce(
        status({ entries: [entries[0]!], filteredEntries: 1, hasMore: false }),
      );
    const staleReadItem = vi.fn().mockResolvedValue(item);
    const stale = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={readMessages}
        readItem={staleReadItem}
      />,
    );
    await act(async () => {});
    await act(async () => buttonByText(stale.container, '#0')!.click());
    expect(stale.container.querySelector('pre')?.textContent).toBe(
      '<img src=x>hello',
    );
    const staleLoadMore = buttonByText(
      stale.container,
      'Load more',
    ) as HTMLButtonElement;
    staleLoadMore.focus();
    await act(async () => staleLoadMore.click());
    expect(stale.container.textContent).toContain('Context changed');
    expect(stale.container.textContent).not.toContain('#1');
    expect(stale.container.querySelector('pre')).toBeNull();
    expect(buttonByText(stale.container, 'Load more')).toBeUndefined();
    expect(staleLoadMore.isConnected).toBe(true);
    expect(staleLoadMore.textContent).toBe('Refresh');
    expect(document.activeElement).toBe(staleLoadMore);
    expect(buttonByText(stale.container, '#0')?.disabled).toBe(true);
    await act(async () => staleLoadMore.click());
    expect(readMessages).toHaveBeenLastCalledWith({
      offset: 0,
      limit: 50,
      sort: 'order',
      filter: 'all',
    });
    expect(stale.container.textContent).not.toContain('Context changed');
    expect(buttonByText(stale.container, '#0')?.disabled).toBe(false);

    const networkFail = vi
      .fn()
      .mockResolvedValueOnce(
        status({ entries: [entries[0]!], filteredEntries: 2, hasMore: true }),
      )
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(
        status({ offset: 1, entries: [entries[1]!], hasMore: false }),
      );
    const failedPage = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={networkFail}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    await act(async () =>
      buttonByText(failedPage.container, 'Load more')!.click(),
    );
    expect(failedPage.container.textContent).toContain(
      'Failed to load more messages.',
    );
    expect(failedPage.container.textContent).not.toContain('Context changed');
    expect(buttonByText(failedPage.container, 'Load more')).toBeUndefined();
    await act(async () => buttonByText(failedPage.container, 'Retry')!.click());
    expect(networkFail).toHaveBeenLastCalledWith({
      offset: 1,
      limit: 50,
      sort: 'order',
      filter: 'all',
    });
    expect(failedPage.container.textContent).toContain('#0');
    expect(failedPage.container.textContent).toContain('#1');

    const dupes = vi
      .fn()
      .mockResolvedValueOnce(
        status({ entries: [entries[0]!], filteredEntries: 2, hasMore: true }),
      )
      .mockResolvedValueOnce(
        status({
          offset: 1,
          entries: [entries[0]!, entries[1]!],
          hasMore: false,
        }),
      );
    const deduped = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={dupes}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    await act(async () =>
      buttonByText(deduped.container, 'Load more')!.click(),
    );
    expect(deduped.container.querySelectorAll('li')).toHaveLength(2);

    const foreign = vi
      .fn()
      .mockResolvedValueOnce(status({ sessionId: 'other' }));
    const rejected = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={foreign}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    expect(rejected.container.textContent).toContain('Message unavailable');
    expect(rejected.container.textContent).not.toContain('#0');
  });

  it('retries a failed page at the current offset without discarding previously loaded pages', async () => {
    const makePage = (start: number, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        ...entries[0]!,
        index: start + idx,
        previewText: `row-${start + idx}`,
      }));
    const readMessages = vi
      .fn()
      .mockResolvedValueOnce(
        status({
          offset: 0,
          filteredEntries: 150,
          totalEntries: 150,
          hasMore: true,
          entries: makePage(0, 50),
        }),
      )
      .mockResolvedValueOnce(
        status({
          offset: 50,
          filteredEntries: 150,
          totalEntries: 150,
          hasMore: true,
          entries: makePage(50, 50),
        }),
      )
      .mockRejectedValueOnce(new Error('transient timeout'))
      .mockResolvedValueOnce(
        status({
          offset: 100,
          filteredEntries: 150,
          totalEntries: 150,
          hasMore: false,
          entries: makePage(100, 50),
        }),
      );
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={readMessages}
        readItem={vi.fn()}
      />,
    );
    await act(async () => {});
    expect(container.querySelectorAll('li')).toHaveLength(50);

    await act(async () => buttonByText(container, 'Load more')!.click());
    expect(container.querySelectorAll('li')).toHaveLength(100);

    const loadMore = buttonByText(container, 'Load more') as HTMLButtonElement;
    loadMore.focus();
    await act(async () => loadMore.click());
    expect(container.querySelectorAll('li')).toHaveLength(100);
    expect(container.textContent).toContain('Failed to load more messages.');
    expect(buttonByText(container, 'Load more')).toBeUndefined();
    const retry = buttonByText(container, 'Retry') as HTMLButtonElement;
    expect(retry).toBe(loadMore);
    expect(document.activeElement).toBe(retry);

    await act(async () => retry.click());
    expect(readMessages.mock.calls.map(([opts]) => opts?.offset)).toEqual([
      0, 50, 100, 100,
    ]);
    expect(container.querySelectorAll('li')).toHaveLength(150);
  });

  it('preserves loaded rows when Load more returns a foreign session window', async () => {
    const readMessages = vi
      .fn()
      .mockResolvedValueOnce(
        status({ entries: [entries[0]!], filteredEntries: 2, hasMore: true }),
      )
      .mockResolvedValueOnce(status({ sessionId: 'other' }))
      .mockResolvedValueOnce(
        status({ offset: 1, entries: [entries[1]!], hasMore: false }),
      );
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={readMessages}
        readItem={vi.fn()}
      />,
    );
    await act(async () => {});
    await act(async () => buttonByText(container, 'Load more')!.click());
    expect(container.textContent).toContain('Failed to load more messages.');
    expect(container.textContent).toContain('#0');
    expect(container.textContent).not.toContain('#1');
    await act(async () => buttonByText(container, 'Retry')!.click());
    expect(container.textContent).toContain('#1');
  });

  it('recovers the Load more control when a filter change supersedes an in-flight page load', async () => {
    let resolvePage: (
      value: DaemonSessionContextUsageMessagesStatus,
    ) => void = () => {};
    const page = new Promise<DaemonSessionContextUsageMessagesStatus>(
      (resolve) => {
        resolvePage = resolve;
      },
    );
    const firstPage = status({
      entries: [entries[0]!],
      filteredEntries: 2,
      hasMore: true,
    });
    const readMessages = vi
      .fn()
      .mockResolvedValueOnce(firstPage)
      .mockReturnValueOnce(page)
      .mockResolvedValue(firstPage);
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={readMessages}
        readItem={vi.fn()}
      />,
    );
    await act(async () => {});
    await act(async () => buttonByText(container, 'Load more')!.click());
    const inFlight = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Loading...',
    ) as HTMLButtonElement;
    expect(inFlight.getAttribute('aria-disabled')).toBe('true');
    inFlight.click();
    expect(readMessages).toHaveBeenCalledTimes(2);

    await act(async () => buttonByText(container, 'Tools')!.click());
    expect(readMessages).toHaveBeenLastCalledWith({
      offset: 0,
      limit: 50,
      sort: 'order',
      filter: 'tool',
    });
    await act(async () => {
      resolvePage(status({ offset: 1, entries: [entries[1]!] }));
    });
    const loadMore = buttonByText(container, 'Load more') as
      | HTMLButtonElement
      | undefined;
    expect(loadMore).toBeDefined();
    expect(loadMore!.disabled).toBe(false);
  });

  it('keeps Load more disabled while a first-page reload is in flight', async () => {
    let resolveReload: (
      value: DaemonSessionContextUsageMessagesStatus,
    ) => void = () => {};
    const reload = new Promise<DaemonSessionContextUsageMessagesStatus>(
      (resolve) => {
        resolveReload = resolve;
      },
    );
    const firstPage = status({
      entries: [entries[0]!],
      filteredEntries: 2,
      hasMore: true,
    });
    const readMessages = vi
      .fn()
      .mockResolvedValueOnce(firstPage)
      .mockReturnValueOnce(reload);
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={readMessages}
        readItem={vi.fn()}
      />,
    );
    await act(async () => {});
    await act(async () => buttonByText(container, 'Tools')!.click());
    const loadMore = buttonByText(container, 'Load more') as HTMLButtonElement;
    expect(loadMore).toBeDefined();
    expect(loadMore.disabled).toBe(true);
    await act(async () => resolveReload(firstPage));
    const recovered = buttonByText(container, 'Load more') as HTMLButtonElement;
    expect(recovered.disabled).toBe(false);
  });

  it('shows unavailable states for missing capabilities, failed reads and foreign item responses', async () => {
    const missing = render(<ContextMessagesPanel sessionId="sess" />);
    expect(missing.container.textContent).toContain('Message unavailable');

    const readMessages = vi
      .fn()
      .mockRejectedValue(new Error('private failure'));
    const failed = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={readMessages}
        readItem={vi.fn()}
      />,
    );
    await act(async () => {});
    expect(failed.container.textContent).toContain('Message unavailable');
    expect(failed.container.textContent).not.toContain('private failure');

    const readItem = vi.fn().mockResolvedValue({
      ...item,
      sessionId: 'foreign',
    });
    const itemView = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={vi.fn().mockResolvedValue(status())}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    await act(async () => buttonByText(itemView.container, '#0')!.click());
    expect(itemView.container.textContent).toContain('Message unavailable');
    expect(itemView.container.querySelector('pre')).toBeNull();
  });

  it('renders elided message detail truncation as a lower bound', async () => {
    const readItem = vi.fn().mockResolvedValue({
      ...item,
      item: {
        ...item.item,
        truncated: true,
        truncation: 'elided' as const,
        byteLength: 90049,
        totalBytes: undefined,
      },
    });
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={vi.fn().mockResolvedValue(status())}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    await act(async () => buttonByText(container, '#0')!.click());
    const text = container.textContent ?? '';
    expect(text).toContain('≥ 90049');
  });

  it('renders byte-clamped message detail truncation with the total byte count', async () => {
    const readItem = vi.fn().mockResolvedValue({
      ...item,
      item: {
        ...item.item,
        truncated: true,
        truncation: 'bytes' as const,
        byteLength: 90049,
        totalBytes: 90050,
      },
    });
    const { container } = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={vi.fn().mockResolvedValue(status())}
        readItem={readItem}
      />,
    );
    await act(async () => {});
    await act(async () => buttonByText(container, '#0')!.click());
    expect(container.textContent ?? '').toContain('90049 / 90050');
  });

  it('does not fetch when readItem is missing and preserves state across reader closure re-renders', async () => {
    const partialRead = vi.fn().mockResolvedValue(status());
    const partial = render(
      <ContextMessagesPanel sessionId="sess" readMessages={partialRead} />,
    );
    await act(async () => {});
    expect(partialRead).not.toHaveBeenCalled();
    expect(partial.container.textContent).toContain('Message unavailable');

    const firstReader = vi
      .fn()
      .mockResolvedValue(
        status({ entries: [entries[0]!], filteredEntries: 2, hasMore: true }),
      );
    const secondReader = vi
      .fn()
      .mockResolvedValue(
        status({ offset: 1, entries: [entries[1]!], hasMore: false }),
      );
    const itemReader = vi.fn().mockResolvedValue(item);
    const view = render(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={firstReader}
        readItem={itemReader}
      />,
    );
    await act(async () => {});
    expect(firstReader).toHaveBeenCalledTimes(1);
    await act(async () => buttonByText(view.container, '#0')!.click());
    expect(view.container.querySelector('pre')?.textContent).toBe(
      '<img src=x>hello',
    );

    // Re-rendering with fresh reader references for the same session must not
    // discard loaded pages or expanded details.
    view.rerender(
      <ContextMessagesPanel
        sessionId="sess"
        readMessages={secondReader}
        readItem={vi.fn().mockResolvedValue(item)}
      />,
    );
    await act(async () => {});
    expect(secondReader).not.toHaveBeenCalled();
    expect(view.container.querySelector('pre')?.textContent).toBe(
      '<img src=x>hello',
    );
    await act(async () => buttonByText(view.container, 'Load more')!.click());
    expect(secondReader).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain('#1');

    // Switching sessionId on a reused instance immediately hides prior
    // session stats, entries, expanded detail, and Load more while loading.
    const pendingNext = new Promise<DaemonSessionContextUsageMessagesStatus>(
      () => {},
    );
    view.rerender(
      <ContextMessagesPanel
        sessionId="sess-next"
        readMessages={vi.fn().mockReturnValue(pendingNext)}
        readItem={itemReader}
      />,
    );
    expect(view.container.textContent).not.toContain('Entries: 2 / 2');
    expect(view.container.textContent).not.toContain('#0');
    expect(view.container.querySelector('pre')).toBeNull();
    expect(buttonByText(view.container, 'Load more')).toBeUndefined();

    // Runtime capability revocation clears tab readers and ignores in-flight responses.
    let resolveInFlight!: (
      value: DaemonSessionContextUsageMessagesStatus,
    ) => void;
    const revocableRead = vi.fn(
      () =>
        new Promise<DaemonSessionContextUsageMessagesStatus>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    const tab = {
      id: 'context-messages:sess',
      kind: 'context_messages' as const,
      title: 'Messages',
      sessionId: 'sess',
      readMessages: revocableRead,
      readItem: itemReader,
    };
    const revocable = render(<ContextMessagesTabPanel tab={tab} />);
    await act(async () => {});
    expect(revocableRead).toHaveBeenCalledTimes(1);
    revocable.rerender(
      <ContextMessagesTabPanel
        tab={{ ...tab, readMessages: undefined, readItem: undefined }}
      />,
    );
    await act(async () => {
      resolveInFlight(status());
    });
    expect(revocable.container.textContent).toContain('Message unavailable');
    expect(revocable.container.textContent).not.toContain('#0');
  });
});

describe('ContextUsagePanel messages inspection entry', () => {
  const usage = (overrides: Partial<DaemonSessionContextUsageStatus> = {}) =>
    ({
      v: 1,
      sessionId: 'sess',
      workspaceCwd: '/ws',
      formattedText: '',
      usage: {
        modelName: 'model',
        totalTokens: 60,
        contextWindowSize: 100,
        breakdown: {
          systemPrompt: 10,
          builtinTools: 10,
          mcpTools: 5,
          memoryFiles: 5,
          skills: 10,
          messages: 20,
        },
        builtinTools: [],
        mcpTools: [],
        memoryFiles: [],
        skills: [],
        showDetails: true,
      },
      ...overrides,
    }) as DaemonSessionContextUsageStatus;

  it('opens the messages inspector only when readers are available and not for a foreign session', async () => {
    const open = vi.fn();
    const getContextUsage = vi.fn().mockResolvedValue(usage());
    const actions = {
      getContextUsage,
      getContextUsageItem: vi.fn(),
      getContextUsageMessages: vi.fn(),
    } as unknown as DaemonSessionActions;
    const first = render(
      <ContextUsagePanel
        sessionActions={actions}
        sessionId="sess"
        onOpenContextMessages={open}
      />,
    );
    await act(async () => {});
    const inspect = buttonByText(first.container, 'Inspect');
    expect(inspect).toBeDefined();
    act(() => inspect!.click());
    expect(open).toHaveBeenCalledOnce();

    const foreignActions = {
      ...actions,
      getContextUsage: vi
        .fn()
        .mockResolvedValue(usage({ sessionId: 'foreign' })),
    } as unknown as DaemonSessionActions;
    const foreign = render(
      <ContextUsagePanel
        sessionActions={foreignActions}
        sessionId="sess"
        onOpenContextMessages={open}
      />,
    );
    await act(async () => {});
    expect(buttonByText(foreign.container, 'Inspect')).toBeUndefined();

    const noReaders = render(
      <ContextUsagePanel
        sessionActions={{ getContextUsage } as unknown as DaemonSessionActions}
        sessionId="sess"
        onOpenContextMessages={open}
      />,
    );
    await act(async () => {});
    expect(buttonByText(noReaders.container, 'Inspect')).toBeUndefined();
  });
});
