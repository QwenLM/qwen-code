// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePrimaryPinnedCatalog } from './use-primary-pinned-catalog';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const fixtures = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  page: { sessions: [], nextCursor: undefined },
}));
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options: Record<string, unknown>) => {
    fixtures.calls.push(options);
    return { sessions: [], data: fixtures.page };
  },
}));
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  fixtures.calls.length = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
function Probe({
  error,
  sessionCatalogRequestsEnabled = true,
  nextCursor,
  truncated,
  groupByParent,
  sortBy,
}: {
  error: boolean;
  sessionCatalogRequestsEnabled?: boolean;
  nextCursor?: string;
  truncated?: boolean;
  groupByParent?: boolean;
  sortBy?: 'recencyAt';
}) {
  usePrimaryPinnedCatalog({
    loadPinnedSessions: true,
    includePrimaryWorkspaceSessions: true,
    sessionCatalogRequestsEnabled,
    liveStateEnabled: true,
    nextCursor,
    truncated,
    error,
    sourceType: 'default',
    groupByParent,
    sortBy,
  });
  return null;
}
describe('usePrimaryPinnedCatalog wiring', () => {
  it('arms the pinned fetch only for the failing and attempted-loading arms', async () => {
    await act(async () => {
      root.render(<Probe error={false} />);
      await Promise.resolve();
    });
    expect(fixtures.calls.at(-1)).toEqual(
      expect.objectContaining({ enabled: false, autoLoad: false }),
    );
    await act(async () => {
      root.render(<Probe error={true} />);
      await Promise.resolve();
    });
    expect(fixtures.calls.at(-1)).toEqual(
      expect.objectContaining({
        enabled: true,
        autoLoad: true,
        view: 'organized',
        group: 'pinned',
        archiveState: 'active',
        sourceType: 'default',
      }),
    );
  });
  it.each([{ nextCursor: 'next-page' }, { truncated: true }])(
    'arms a truncated active page via %o',
    async (input) => {
      await act(async () => {
        root.render(<Probe error={false} {...input} />);
        await Promise.resolve();
      });
      expect(fixtures.calls.at(-1)).toEqual(
        expect.objectContaining({ enabled: true, autoLoad: true }),
      );
    },
  );
  it('enables the fallback without fetching while catalog requests are disabled', async () => {
    await act(async () => {
      root.render(
        <Probe error={false} truncated sessionCatalogRequestsEnabled={false} />,
      );
      await Promise.resolve();
    });
    expect(fixtures.calls.at(-1)).toEqual(
      expect.objectContaining({ enabled: true, autoLoad: false }),
    );
  });
  it('forwards groupByParent and sortBy into the pinned query', async () => {
    await act(async () => {
      root.render(
        <Probe error={false} truncated groupByParent sortBy="recencyAt" />,
      );
      await Promise.resolve();
    });
    expect(fixtures.calls.at(-1)).toEqual(
      expect.objectContaining({
        enabled: true,
        autoLoad: true,
        groupByParent: true,
        sortBy: 'recencyAt',
        group: 'pinned',
      }),
    );
  });
});
