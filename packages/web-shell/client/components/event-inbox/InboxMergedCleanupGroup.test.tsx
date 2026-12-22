// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { partitionMergedCleanupItems } from './event-inbox-merged-group';
import { InboxMergedCleanupGroup } from './InboxMergedCleanupGroup';
import type { EventInboxItem, EventInboxKind } from './event-inbox-types';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({ status: 'connected' }),
  useWorkspace: () => ({ client: {} }),
}));

function makeItem(id: string, kind: EventInboxKind): EventInboxItem {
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
});
