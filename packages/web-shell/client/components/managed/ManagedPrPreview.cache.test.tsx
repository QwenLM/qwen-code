// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedPrPreview } from './ManagedPrPreview';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { components } from './generated/managed-agent-api';

type Preview = components['schemas']['WebShellPrPreview'];
type PreviewApi = NonNullable<
  NonNullable<ManagedAgentProvider['githubPrs']>['preview']
>;

const row: components['schemas']['WebShellPrPreviewRow'] = {
  number: 42,
  headSha: 'a'.repeat(40),
  title: 'Cached preview row',
  author: 'alice',
  url: 'https://github.com/o/r/pull/42',
  isDraft: false,
  updatedAt: 1_710_000_000_000,
  ci: { state: 'unconfirmed' },
};

const checks: components['schemas']['WebShellPrPreviewChecks'] = {
  kind: 'previewChecks',
  version: 1,
  previewId: 'preview-hit',
  remainingMs: 15_000,
  observedAt: 1_710_000_050_000,
  number: 42,
  headSha: row.headSha,
  ci: { state: 'confirmed', value: 'passing' },
};

function renderPreview(
  api: PreviewApi,
  props: {
    workspaceId?: string;
    cwdRelative?: string;
    clientId?: string;
    summaryCacheEnabled?: boolean;
  } = {},
) {
  return render(
    <I18nProvider>
      <ManagedPrPreview
        api={api}
        workspaceId={props.workspaceId ?? 'ws-1'}
        cwdRelative={props.cwdRelative ?? '.'}
        clientId={props.clientId ?? 'client-1'}
        summaryCacheEnabled={props.summaryCacheEnabled}
        onClose={vi.fn()}
        onOpenFull={vi.fn()}
      />
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ManagedPrPreview summary cache (PR 2D)', () => {
  it('negotiates prefer on open, displays cached observation time, uses refresh on click, and omits summaryCacheMode on checks', async () => {
    const now = 1_710_000_060_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    let resolveRefresh!: (value: Preview) => void;
    const list = vi
      .fn<PreviewApi['list']>()
      .mockResolvedValueOnce({
        kind: 'preview',
        version: 1,
        previewId: 'preview-hit',
        remainingMs: 20_000,
        observedAt: now - 40_000,
        fromCache: true,
        cachedAt: now - 39_000,
        hasMore: false,
        rows: [row],
      })
      .mockImplementationOnce(
        () =>
          new Promise<Preview>((resolve) => {
            resolveRefresh = resolve;
          }),
      );
    const checksApi = vi.fn<PreviewApi['checks']>().mockResolvedValue(checks);

    renderPreview({ list, checks: checksApi }, { summaryCacheEnabled: true });

    await screen.findByText('#42 Cached preview row');
    expect(list).toHaveBeenNthCalledWith(
      1,
      {
        version: 1,
        workspaceId: 'ws-1',
        cwdRelative: '.',
        clientId: 'client-1',
        summaryCacheMode: 'prefer',
      },
      expect.any(AbortSignal),
    );

    const badge = document.querySelector('[data-preview-cache="hit"]');
    expect(badge?.getAttribute('role')).toBe('note');
    expect(badge?.textContent).toBe('Cached summary');
    expect(badge?.getAttribute('title')).toBeNull();
    expect(badge?.getAttribute('aria-label')).toBeNull();
    const cachedAtNode = document.querySelector(
      '[data-preview-cached-at="true"]',
    );
    expect(cachedAtNode?.textContent).toBe(
      `Cached at ${new Date(now - 39_000).toLocaleTimeString()}`,
    );
    expect(cachedAtNode?.querySelector('time')?.getAttribute('dateTime')).toBe(
      new Date(now - 39_000).toISOString(),
    );
    const observed = document.querySelector('[data-preview-observed="cached"]');
    expect(observed?.textContent).toContain('Cache window age 40s');

    fireEvent.click(screen.getByRole('button', { name: 'Load CI #42' }));
    await screen.findByRole('button', { name: 'Checks passing #42' });
    expect(checksApi).toHaveBeenCalledWith(
      {
        version: 1,
        workspaceId: 'ws-1',
        cwdRelative: '.',
        clientId: 'client-1',
        previewId: 'preview-hit',
        number: 42,
        headSha: row.headSha,
      },
      expect.any(AbortSignal),
    );
    expect('summaryCacheMode' in checksApi.mock.calls[0][0]).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
    expect(list).toHaveBeenNthCalledWith(
      2,
      {
        version: 1,
        workspaceId: 'ws-1',
        cwdRelative: '.',
        clientId: 'client-1',
        summaryCacheMode: 'refresh',
      },
      expect.any(AbortSignal),
    );

    await act(async () => {
      resolveRefresh({
        kind: 'preview',
        version: 1,
        previewId: 'preview-fresh',
        remainingMs: 58_000,
        observedAt: now,
        fromCache: false,
        hasMore: false,
        rows: [row],
      });
    });

    await screen.findByText('#42 Cached preview row');
    expect(document.querySelector('[data-preview-cache="hit"]')).toBeNull();
  });

  it('omits summaryCacheMode when capability is off and rejects leaked cache metadata', async () => {
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
      kind: 'preview',
      version: 1,
      previewId: 'preview-legacy',
      remainingMs: 55_000,
      observedAt: 1_710_000_000_000,
      fromCache: false,
      hasMore: false,
      rows: [row],
    });

    renderPreview({ list, checks: vi.fn() }, { summaryCacheEnabled: false });

    await screen.findByRole('alert');
    expect(list).toHaveBeenCalledWith(
      {
        version: 1,
        workspaceId: 'ws-1',
        cwdRelative: '.',
        clientId: 'client-1',
      },
      expect.any(AbortSignal),
    );
    expect('summaryCacheMode' in list.mock.calls[0][0]).toBe(false);
  });

  it.each([
    {
      label: 'missing fromCache',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p1',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'fromCache true without cachedAt',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p2',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: true,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'fromCache true with non-positive cachedAt',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p3',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: true,
        cachedAt: 0,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'fromCache false with unexpected cachedAt',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p4',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: false,
        cachedAt: 1_710_000_001_000,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'out-of-range observedAt above max ECMAScript Date',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p5',
        remainingMs: 50_000,
        observedAt: 8_640_000_000_000_001,
        fromCache: false,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'out-of-range cachedAt above max ECMAScript Date',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p6',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: true,
        cachedAt: 8_640_000_000_000_001,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'null entry inside rows array',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p7',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: false,
        hasMore: false,
        rows: [null],
      },
    },
    {
      label: 'null ci object inside row',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p8',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: false,
        hasMore: false,
        rows: [{ ...row, ci: null }],
      },
    },
    {
      label: 'whitespace-only previewId',
      body: {
        kind: 'preview',
        version: 1,
        previewId: '   ',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: false,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'null summary payload',
      body: null,
    },
  ])('rejects malformed negotiated summary ($label)', async ({ body }) => {
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue(body as Preview);
    renderPreview({ list, checks: vi.fn() }, { summaryCacheEnabled: true });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('CI temporarily unavailable');
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
  });

  it('clears preview on mid-session capability loss without auto-replay and falls back on explicit refresh', async () => {
    const list = vi
      .fn<PreviewApi['list']>()
      .mockResolvedValueOnce({
        kind: 'preview',
        version: 1,
        previewId: 'p-hit',
        remainingMs: 45_000,
        observedAt: 1_710_000_000_000,
        fromCache: true,
        cachedAt: 1_710_000_001_000,
        hasMore: false,
        rows: [row],
      })
      .mockResolvedValueOnce({
        kind: 'preview',
        version: 1,
        previewId: 'p-legacy',
        remainingMs: 55_000,
        observedAt: 1_710_000_010_000,
        hasMore: false,
        rows: [row],
      });
    const api: PreviewApi = { list, checks: vi.fn() };
    const { rerender } = renderPreview(api, { summaryCacheEnabled: true });

    await screen.findByText('#42 Cached preview row');
    expect(list).toHaveBeenCalledTimes(1);

    rerender(
      <I18nProvider>
        <ManagedPrPreview
          api={api}
          workspaceId="ws-1"
          cwdRelative="."
          clientId="client-1"
          summaryCacheEnabled={false}
          onClose={vi.fn()}
          onOpenFull={vi.fn()}
        />
      </I18nProvider>,
    );

    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toBe(
      'CI temporarily unavailable',
    );
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('#42 Cached preview row');
    expect(list).toHaveBeenCalledTimes(2);
    expect('summaryCacheMode' in list.mock.calls[1][0]).toBe(false);
    expect(list.mock.calls[1][0]).toEqual({
      version: 1,
      workspaceId: 'ws-1',
      cwdRelative: '.',
      clientId: 'client-1',
    });
  });

  it('expires cached summary strictly at remainingMs and advances cached age without focus events', async () => {
    vi.useFakeTimers();
    const startWall = 1_710_000_050_000;
    vi.setSystemTime(startWall);
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
      kind: 'preview',
      version: 1,
      previewId: 'p-short',
      remainingMs: 20_000,
      observedAt: startWall - 40_000,
      fromCache: true,
      cachedAt: startWall - 39_000,
      hasMore: false,
      rows: [row],
    });

    renderPreview({ list, checks: vi.fn() }, { summaryCacheEnabled: true });

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('#42 Cached preview row')).toBeTruthy();
    expect(
      document.querySelector('[data-preview-observed="cached"]')?.textContent,
    ).toContain('Cache window age 40s');

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(
      document.querySelector('[data-preview-observed="cached"]')?.textContent,
    ).toContain('Cache window age 45s');

    await act(async () => {
      vi.advanceTimersByTime(20_000 - 5_000 - 1);
    });
    expect(screen.getByText('#42 Cached preview row')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(
      'Preview expired. Refresh to try again.',
    );
  });

  it('resets manual refresh back to prefer when switching workspaces', async () => {
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
      kind: 'preview',
      version: 1,
      previewId: 'p1',
      remainingMs: 50_000,
      observedAt: 1_710_000_000_000,
      fromCache: false,
      hasMore: false,
      rows: [row],
    });
    const api: PreviewApi = { list, checks: vi.fn() };
    const { rerender } = renderPreview(api, {
      workspaceId: 'ws-1',
      summaryCacheEnabled: true,
    });

    await screen.findByText('#42 Cached preview row');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(list.mock.calls[1][0].summaryCacheMode).toBe('refresh');

    rerender(
      <I18nProvider>
        <ManagedPrPreview
          api={api}
          workspaceId="ws-2"
          cwdRelative="."
          clientId="client-1"
          summaryCacheEnabled={true}
          onClose={vi.fn()}
          onOpenFull={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(list.mock.calls[2][0]).toMatchObject({
      workspaceId: 'ws-2',
      summaryCacheMode: 'prefer',
    });

    rerender(
      <I18nProvider>
        <ManagedPrPreview
          api={api}
          workspaceId="ws-1"
          cwdRelative="."
          clientId="client-1"
          summaryCacheEnabled={true}
          onClose={vi.fn()}
          onOpenFull={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(4));
    expect(list.mock.calls[3][0]).toMatchObject({
      workspaceId: 'ws-1',
      summaryCacheMode: 'prefer',
    });
  });

  it('clears preview when previewChecks returns out-of-range observedAt', async () => {
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
      kind: 'preview',
      version: 1,
      previewId: 'preview-hit',
      remainingMs: 30_000,
      observedAt: 1_710_000_000_000,
      fromCache: true,
      cachedAt: 1_710_000_001_000,
      hasMore: false,
      rows: [row],
    });
    const checksApi = vi.fn<PreviewApi['checks']>().mockResolvedValue({
      ...checks,
      observedAt: 8_640_000_000_000_001,
    });

    renderPreview({ list, checks: checksApi }, { summaryCacheEnabled: true });

    await screen.findByText('#42 Cached preview row');
    fireEvent.click(screen.getByRole('button', { name: 'Load CI #42' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('CI temporarily unavailable');
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
  });
});
