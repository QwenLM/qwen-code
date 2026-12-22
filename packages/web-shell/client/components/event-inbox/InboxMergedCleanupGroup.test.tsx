// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  deriveSessionCards,
  getSessionIdentity,
  type SessionCard,
} from '../overview/overview-model';
import { partitionMergedCleanupItems } from './event-inbox-merged-group';
import {
  InboxMergedCleanupGroup,
  useMergedCleanupBatchArchive,
  type UseMergedCleanupBatchArchiveOptions,
} from './InboxMergedCleanupGroup';
import type { EventInboxItem, EventInboxKind } from './event-inbox-types';

const mocks = vi.hoisted(() => ({
  connection: {
    status: 'connected',
    sessionId: 'other-session',
    workspaceCwd: '/repo',
    clientId: 'client-1',
  } as Record<string, unknown>,
  client: {} as Record<string, unknown>,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.connection,
  useWorkspace: () => ({ client: mocks.client }),
}));

function makeItem(
  id: string,
  kind: EventInboxKind,
  card?: SessionCard,
): EventInboxItem {
  return {
    id,
    entityKey: `ws:/repo\0${id}`,
    kind,
    severity: kind === 'pr_merged_cleanup' ? 'p2' : 'p1',
    inInbox: true,
    ackable: true,
    fingerprint: `fp:${id}`,
    occurredAt: 1_700_000_000_000,
    isLiveEdge: false,
    occurrences: 1,
    ...(card ? { card } : {}),
  };
}

function makeMergedSession(
  sessionId: string,
  merged = true,
): DaemonSessionSummary {
  return {
    sessionId,
    displayName: sessionId,
    workspaceCwd: '/repo',
    updatedAt: '2026-12-14T10:00:00.000Z',
    hasActivePrompt: false,
    prs: merged
      ? [
          {
            number: 1,
            url: 'https://github.com/acme/repo/pull/1',
            state: 'merged',
          },
        ]
      : [],
  };
}

function ArchiveHarness({
  options,
  items,
}: {
  options: UseMergedCleanupBatchArchiveOptions;
  items: readonly EventInboxItem[];
}) {
  const archive = useMergedCleanupBatchArchive(options);
  return (
    <>
      <button
        type="button"
        data-testid="request-batch"
        onClick={() => archive.requestBatch(items)}
      >
        request
      </button>
      {archive.dialog}
    </>
  );
}

function archiveOptions(
  cards: SessionCard[],
  overrides: Partial<UseMergedCleanupBatchArchiveOptions> = {},
): UseMergedCleanupBatchArchiveOptions {
  return {
    busy: false,
    cards,
    primaryCwd: '/repo',
    canArchiveCard: () => true,
    onSingleArchive: vi.fn(),
    setError: vi.fn(),
    refresh: vi.fn(),
    closeTarget: vi.fn(),
    ...overrides,
  };
}

describe('InboxMergedCleanupGroup', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders nothing when there are no merged cleanup items', () => {
    const partition = partitionMergedCleanupItems([
      makeItem('p1', 'pr_attention'),
    ]);
    const { container } = render(
      <I18nProvider language="en">
        <InboxMergedCleanupGroup
          partition={partition}
          onAckAll={vi.fn()}
          renderItem={(item) => <div key={item.id}>{item.id}</div>}
        />
      </I18nProvider>,
    );
    expect(container.firstChild).toBeNull();
  });

  it('defaults to collapsed alongside primary items and expands/collapses on toggle', () => {
    const onAckAll = vi.fn();
    const onBatchArchive = vi.fn();
    const m1 = makeItem('m1', 'pr_merged_cleanup');
    const m2 = makeItem('m2', 'pr_merged_cleanup');
    const partition = partitionMergedCleanupItems([
      makeItem('p1', 'pr_ready_to_merge'),
      m1,
      m2,
    ]);

    render(
      <I18nProvider language="en">
        <InboxMergedCleanupGroup
          partition={partition}
          canArchiveItem={(item) => item.id === 'm1'}
          onAckAll={onAckAll}
          onBatchArchive={onBatchArchive}
          renderItem={(item) => (
            <div key={item.id} data-testid={`merged-row-${item.id}`}>
              {item.id}
            </div>
          )}
        />
      </I18nProvider>,
    );

    const group = screen.getByTestId('event-inbox-merged-group');
    expect(group.getAttribute('data-expanded')).toBe('false');
    expect(screen.queryByTestId('event-inbox-merged-group-items')).toBeNull();
    expect(group.textContent).toContain('(2)');

    fireEvent.click(screen.getByTestId('event-inbox-merged-group-toggle'));
    expect(group.getAttribute('data-expanded')).toBe('true');
    expect(screen.getByTestId('merged-row-m1')).toBeTruthy();
    expect(screen.getByTestId('merged-row-m2')).toBeTruthy();

    fireEvent.click(screen.getByTestId('event-inbox-merged-group-ack'));
    expect(onAckAll).toHaveBeenCalledWith([m1, m2]);

    const archiveBtn = screen.getByTestId('event-inbox-merged-group-archive');
    expect(archiveBtn.textContent).toContain('(1)');
    fireEvent.click(archiveBtn);
    expect(onBatchArchive).toHaveBeenCalledWith([m1]);

    fireEvent.click(screen.getByTestId('event-inbox-merged-group-toggle'));
    expect(group.getAttribute('data-expanded')).toBe('false');
    expect(screen.queryByTestId('merged-row-m1')).toBeNull();
  });

  it('auto-expands when only merged cleanup items exist and resets expansion when primary items clear', () => {
    const m1 = makeItem('m1', 'pr_merged_cleanup');
    const mixed = partitionMergedCleanupItems([
      makeItem('p1', 'pr_attention'),
      m1,
    ]);
    const mergedOnly = partitionMergedCleanupItems([m1]);

    const { rerender } = render(
      <I18nProvider language="zh-CN">
        <InboxMergedCleanupGroup
          partition={mixed}
          onAckAll={vi.fn()}
          renderItem={(item) => (
            <div key={item.id} data-testid={`row-${item.id}`}>
              {item.id}
            </div>
          )}
        />
      </I18nProvider>,
    );

    expect(
      screen
        .getByTestId('event-inbox-merged-group')
        .getAttribute('data-expanded'),
    ).toBe('false');
    expect(screen.queryByTestId('event-inbox-merged-group-archive')).toBeNull();

    const toggle = screen.getByTestId('event-inbox-merged-group-toggle');
    fireEvent.click(toggle);
    expect(
      screen
        .getByTestId('event-inbox-merged-group')
        .getAttribute('data-expanded'),
    ).toBe('true');
    fireEvent.click(toggle);
    expect(
      screen
        .getByTestId('event-inbox-merged-group')
        .getAttribute('data-expanded'),
    ).toBe('false');

    rerender(
      <I18nProvider language="zh-CN">
        <InboxMergedCleanupGroup
          partition={mergedOnly}
          onAckAll={vi.fn()}
          renderItem={(item) => (
            <div key={item.id} data-testid={`row-${item.id}`}>
              {item.id}
            </div>
          )}
        />
      </I18nProvider>,
    );

    expect(
      screen
        .getByTestId('event-inbox-merged-group')
        .getAttribute('data-expanded'),
    ).toBe('true');
    expect(screen.getByTestId('row-m1')).toBeTruthy();
  });

  it('routes a single-item batch request straight to onSingleArchive', () => {
    const cards = deriveSessionCards([makeMergedSession('sess-a')], undefined);
    const item = makeItem('a', 'pr_merged_cleanup', cards[0]);
    const options = archiveOptions(cards);
    render(
      <I18nProvider language="en">
        <ArchiveHarness options={options} items={[item]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('request-batch'));
    expect(options.onSingleArchive).toHaveBeenCalledWith(item);
    expect(screen.queryByTestId('event-inbox-confirm')).toBeNull();
  });

  it('dedups items to one archivable card and routes to onSingleArchive', () => {
    const cards = deriveSessionCards(
      [makeMergedSession('sess-a'), makeMergedSession('sess-b')],
      undefined,
    );
    const itemA = makeItem('a', 'pr_merged_cleanup', cards[0]);
    const itemA2 = makeItem('a2', 'pr_merged_cleanup', cards[0]);
    const itemB = makeItem('b', 'pr_merged_cleanup', cards[1]);
    const onSingleArchive = vi.fn();
    const options = archiveOptions(cards, {
      canArchiveCard: (card) => card.sessionId === 'sess-a',
      onSingleArchive,
    });
    render(
      <I18nProvider language="en">
        <ArchiveHarness options={options} items={[itemA, itemA2, itemB]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('request-batch'));
    expect(onSingleArchive).toHaveBeenCalledTimes(1);
    expect(onSingleArchive).toHaveBeenCalledWith(itemA);
    expect(screen.queryByTestId('event-inbox-confirm')).toBeNull();
  });

  it('re-resolves merged cleanup eligibility before archiving and surfaces a retry plan', async () => {
    const archiveSessionsData = vi.fn(async (ids: string[]) => ({
      archived: ids,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    }));
    mocks.client = { archiveSessionsData };
    const cards = deriveSessionCards(
      [makeMergedSession('sess-a'), makeMergedSession('sess-b')],
      undefined,
    );
    const itemA = makeItem('a', 'pr_merged_cleanup', cards[0]);
    const itemB = makeItem('b', 'pr_merged_cleanup', cards[1]);
    const options = archiveOptions(cards);
    const { rerender } = render(
      <I18nProvider language="en">
        <ArchiveHarness options={options} items={[itemA, itemB]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('request-batch'));
    expect(screen.getByTestId('event-inbox-confirm')).toBeTruthy();

    const nextCards = deriveSessionCards(
      [makeMergedSession('sess-a'), makeMergedSession('sess-b', false)],
      undefined,
    );
    rerender(
      <I18nProvider language="en">
        <ArchiveHarness
          options={{ ...options, cards: nextCards }}
          items={[itemA, itemB]}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('event-inbox-confirm'));
    await waitFor(() => {
      expect(archiveSessionsData).toHaveBeenCalledWith(['sess-a'], {
        requireIdle: true,
      });
      expect(screen.getByTestId('event-inbox-retry')).toBeTruthy();
    });
    expect(screen.queryByTestId('event-inbox-confirm')).toBeNull();
    expect(options.closeTarget).toHaveBeenCalledWith(
      new Set([getSessionIdentity(cards[0]!)]),
    );
    expect(options.refresh).toHaveBeenCalledWith('/repo');
  });
});
