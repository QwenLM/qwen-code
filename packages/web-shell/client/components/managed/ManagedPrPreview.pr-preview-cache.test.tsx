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
import { ManagedGitHubPrsDialogs } from './ManagedGitHubPrsDialogs';
import { ManagedPrPreview } from './ManagedPrPreview';
import { useManagedGitHubPrs } from './use-managed-github-prs';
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

const cachedBody = {
  kind: 'preview',
  version: 1,
  previewId: 'preview-hit',
  remainingMs: 55_000,
  observedAt: 1_709_999_995_000,
  fromCache: true,
  cachedAt: 1_709_999_999_000,
  hasMore: false,
  rows: [row],
};

function previewElement(api: PreviewApi, summaryCacheEnabled?: boolean) {
  return (
    <I18nProvider language="en">
      <ManagedPrPreview
        api={api}
        workspaceId="ws-1"
        cwdRelative="."
        clientId="client-1"
        summaryCacheEnabled={summaryCacheEnabled}
        onClose={vi.fn()}
        onOpenFull={vi.fn()}
      />
    </I18nProvider>
  );
}

function renderPreview(api: PreviewApi, summaryCacheEnabled?: boolean) {
  return render(previewElement(api, summaryCacheEnabled));
}

const ageText = () =>
  document.querySelector('[data-preview-observed="cached"]')?.textContent;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ManagedPrPreview cached metadata visibility and clock-safe age', () => {
  it('renders cachedAt as visible text alongside the observed line with a clean badge', async () => {
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue(cachedBody);
    renderPreview({ list, checks: vi.fn() }, true);

    await screen.findByText('#42 Cached preview row');
    const badge = document.querySelector('[data-preview-cache="hit"]');
    expect(badge?.getAttribute('role')).toBe('note');
    expect(badge?.textContent).toBe('Cached summary');
    expect(badge?.getAttribute('title')).toBeNull();
    expect(badge?.getAttribute('aria-label')).toBeNull();

    const cachedAtNode = document.querySelector(
      '[data-preview-cached-at="true"]',
    );
    const observedNode = document.querySelector(
      '[data-preview-observed="cached"]',
    );
    expect(cachedAtNode).not.toBeNull();
    expect(cachedAtNode?.textContent).toBe(
      `Cached at ${new Date(cachedBody.cachedAt).toLocaleTimeString()}`,
    );
    expect(cachedAtNode?.querySelector('time')?.getAttribute('dateTime')).toBe(
      new Date(cachedBody.cachedAt).toISOString(),
    );
    expect(cachedAtNode?.parentElement).toBe(observedNode?.parentElement);
    expect(observedNode?.textContent).toContain('Cache window age 5s');
  });

  it.each([-300_000, 300_000])(
    'advances cached age from 5s to 10s over 5s without focus/visibility events under browser clock skew %ims',
    async (skewMs) => {
      vi.useFakeTimers();
      const serverNow = 1_710_000_000_000;
      vi.setSystemTime(serverNow + skewMs);
      const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
        ...cachedBody,
        remainingMs: 55_000,
        observedAt: serverNow - 5_000,
        cachedAt: serverNow - 1_000,
      });
      renderPreview({ list, checks: vi.fn() }, true);

      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByText('#42 Cached preview row')).toBeTruthy();
      expect(ageText()).toContain('Cache window age 5s');
      expect(ageText()).toContain('Observed at');
      expect(
        document
          .querySelector('[data-preview-observed="cached"] time')
          ?.getAttribute('dateTime'),
      ).toBe(new Date(serverNow - 5_000).toISOString());

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(ageText()).toContain('Cache window age 10s');

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(ageText()).toContain('Cache window age 15s');
    },
  );

  it('pauses the age interval while hidden and resumes with elapsed age on visibility return', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_710_000_000_000);
    let hidden = false;
    vi.spyOn(Document.prototype, 'hidden', 'get').mockImplementation(
      () => hidden,
    );
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
      ...cachedBody,
      remainingMs: 55_000,
    });
    renderPreview({ list, checks: vi.fn() }, true);

    await act(async () => {
      await Promise.resolve();
    });
    expect(ageText()).toContain('Cache window age 5s');

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(ageText()).toContain('Cache window age 6s');

    hidden = true;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(
      document.querySelector('[data-preview-observed="cached"]'),
    ).toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(ageText()).toContain('Cache window age 9s');
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(ageText()).toContain('Cache window age 10s');
  });

  it('clears age interval and expiry timer on capability loss and on unmount', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_710_000_000_000);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const timeoutCalls: Array<{
      handle: ReturnType<typeof setTimeout>;
      ms: number | undefined;
    }> = [];
    const clearedHandles: unknown[] = [];
    try {
      globalThis.setTimeout = ((
        cb: TimerHandler,
        ms?: number,
        ...args: unknown[]
      ) => {
        const h = origSetTimeout(cb, ms, ...args);
        timeoutCalls.push({ handle: h, ms });
        return h;
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((h?: Parameters<typeof clearTimeout>[0]) => {
        clearedHandles.push(h);
        return origClearTimeout(h);
      }) as typeof clearTimeout;

      const legacyBody: Preview = {
        kind: 'preview',
        version: 1,
        previewId: 'preview-legacy',
        remainingMs: 45_000,
        observedAt: cachedBody.observedAt,
        hasMore: false,
        rows: [row],
      };
      const list = vi
        .fn<PreviewApi['list']>()
        .mockResolvedValueOnce(cachedBody)
        .mockResolvedValue(legacyBody);
      const api = { list, checks: vi.fn() };
      const view = renderPreview(api, true);

      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByText('#42 Cached preview row')).toBeTruthy();
      const ageIntervalCalls = () =>
        setIntervalSpy.mock.calls.filter(([, ms]) => ms === 1_000).length;
      expect(ageIntervalCalls()).toBe(1);
      const intervalHandle = setIntervalSpy.mock.results.at(-1)?.value;

      const expiryHandleBeforeLoss = timeoutCalls
        .filter((c) => (c.ms ?? 0) >= 20_000)
        .at(-1)?.handle;
      expect(expiryHandleBeforeLoss).toBeDefined();
      view.rerender(previewElement(api, false));
      expect(screen.getByRole('alert').textContent).toBe(
        'CI temporarily unavailable',
      );
      expect(ageIntervalCalls()).toBe(1);
      expect(clearIntervalSpy).toHaveBeenCalledWith(intervalHandle);
      expect(clearedHandles).toContain(expiryHandleBeforeLoss);

      view.unmount();

      const timeoutCountBeforeSecond = timeoutCalls.length;
      const secondList = vi
        .fn<PreviewApi['list']>()
        .mockResolvedValue(cachedBody);
      const secondView = renderPreview(
        { list: secondList, checks: vi.fn() },
        true,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByText('#42 Cached preview row')).toBeTruthy();
      expect(ageIntervalCalls()).toBe(2);
      const secondIntervalHandle = setIntervalSpy.mock.results.at(-1)?.value;
      const secondExpiryHandle = timeoutCalls
        .slice(timeoutCountBeforeSecond)
        .filter((c) => (c.ms ?? 0) >= 20_000)
        .at(-1)?.handle;
      expect(secondExpiryHandle).toBeDefined();
      secondView.unmount();
      expect(clearIntervalSpy).toHaveBeenCalledWith(secondIntervalHandle);
      expect(clearedHandles).toContain(secondExpiryHandle);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('stops cache negotiation after capability loss and rejects leaked metadata on unnegotiated refresh', async () => {
    const legacyBody: Preview = {
      kind: 'preview',
      version: 1,
      previewId: 'preview-legacy',
      remainingMs: 45_000,
      observedAt: 1_710_000_000_000,
      hasMore: false,
      rows: [row],
    };
    const list = vi
      .fn<PreviewApi['list']>()
      .mockResolvedValueOnce(cachedBody)
      .mockResolvedValueOnce({ ...cachedBody })
      .mockResolvedValueOnce(legacyBody);
    const api = { list, checks: vi.fn() };
    const view = renderPreview(api, true);

    await screen.findByText('#42 Cached preview row');
    view.rerender(previewElement(api, false));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'CI temporarily unavailable',
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect('summaryCacheMode' in list.mock.calls[1][0]).toBe(false);
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'CI temporarily unavailable',
      ),
    );
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('#42 Cached preview row');
    expect(list).toHaveBeenCalledTimes(3);
    expect('summaryCacheMode' in list.mock.calls[2][0]).toBe(false);
  });

  it.each([
    { fromCache: false, summaryCacheEnabled: true },
    { fromCache: true, summaryCacheEnabled: true },
    { summaryCacheEnabled: false },
  ])(
    'accepts observedAt 0 in component render ($summaryCacheEnabled / $fromCache)',
    async ({ fromCache, summaryCacheEnabled }) => {
      const body: Preview = {
        kind: 'preview',
        version: 1,
        previewId: 'p-zero',
        remainingMs: 55_000,
        observedAt: 0,
        hasMore: false,
        rows: [row],
        ...(fromCache !== undefined
          ? {
              fromCache,
              ...(fromCache ? { cachedAt: 1_710_000_000_000 } : {}),
            }
          : {}),
      };
      const list = vi.fn<PreviewApi['list']>().mockResolvedValue(body);
      renderPreview({ list, checks: vi.fn() }, summaryCacheEnabled);

      await screen.findByText('#42 Cached preview row');
      expect(document.querySelector('time')?.getAttribute('dateTime')).toBe(
        '1970-01-01T00:00:00.000Z',
      );
      if (fromCache) expect(ageText()).toContain('Cache window age 5s');
    },
  );

  it.each([
    {
      label: 'observedAt negative',
      enabled: true,
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p-guard',
        remainingMs: 55_000,
        observedAt: -1,
        fromCache: false,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'fromCache non-boolean',
      enabled: true,
      body: { ...cachedBody, fromCache: 'true' },
    },
    {
      label: 'cachedAt negative',
      enabled: true,
      body: { ...cachedBody, cachedAt: -1 },
    },
    {
      label: 'cachedAt non-integer',
      enabled: true,
      body: { ...cachedBody, cachedAt: 1.25 },
    },
    {
      label: 'cachedAt null',
      enabled: true,
      body: { ...cachedBody, cachedAt: null },
    },
  ])('rejects component guard fault ($label)', async ({ body, enabled }) => {
    const list = vi
      .fn<PreviewApi['list']>()
      .mockResolvedValue(body as unknown as Preview);
    renderPreview({ list, checks: vi.fn() }, enabled);

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'CI temporarily unavailable',
      ),
    );
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
  });

  it('rejects unnegotiated leaked cachedAt alone in component validRows', async () => {
    const body = {
      kind: 'preview',
      version: 1,
      previewId: 'p-leak',
      remainingMs: 55_000,
      observedAt: 1_710_000_000_000,
      cachedAt: 1_710_000_000_500,
      hasMore: false,
      rows: [row],
    };
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue(body);
    renderPreview({ list, checks: vi.fn() }, false);

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'CI temporarily unavailable',
      ),
    );
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
  });
});

describe('ManagedGitHubPrsDialogs preview cache wiring', () => {
  it.each([
    { previewCache: true },
    { previewCache: false },
    { previewCache: undefined },
  ])(
    'passes githubPrPreviewCache=$previewCache into ManagedPrPreview and negotiates summaryCacheMode',
    async ({ previewCache }) => {
      const list = vi.fn<PreviewApi['list']>().mockImplementation((request) => {
        const { cachedAt: _cachedAt, ...withoutCachedAt } = cachedBody;
        return Promise.resolve(
          request.summaryCacheMode !== undefined
            ? {
                ...withoutCachedAt,
                remainingMs: 50_000,
                fromCache: false,
              }
            : {
                kind: 'preview',
                version: 1,
                previewId: 'preview-legacy',
                remainingMs: 50_000,
                observedAt: 1_710_000_000_000,
                hasMore: false,
                rows: [row],
              },
        );
      });
      const provider = {
        storageKey: 'managed:dialog-preview-cache',
        githubPrs: {
          preview: { list, checks: vi.fn() },
        },
      } as unknown as ManagedAgentProvider;

      function Host() {
        const controller = useManagedGitHubPrs({
          provider,
          interactive: true,
          clientId: 'client-1',
          t: (key) => key,
          setSessions: vi.fn(),
          setListRevision: vi.fn(),
        });
        return (
          <I18nProvider language="en">
            <button
              onClick={(event) =>
                controller.openWorkspace?.(
                  'ws-1',
                  'Alpha',
                  '.',
                  event.currentTarget,
                  undefined,
                  previewCache,
                )
              }
            >
              Open preview
            </button>
            <ManagedGitHubPrsDialogs controller={controller} sessions={[]} />
          </I18nProvider>
        );
      }

      render(<Host />);
      fireEvent.click(screen.getByRole('button', { name: 'Open preview' }));
      await screen.findByText('#42 Cached preview row');
      expect(list).toHaveBeenCalledTimes(1);
      if (previewCache) {
        expect(list.mock.calls[0][0].summaryCacheMode).toBe('prefer');
        fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
        expect(list.mock.calls[1][0].summaryCacheMode).toBe('refresh');
      } else {
        expect('summaryCacheMode' in list.mock.calls[0][0]).toBe(false);
      }
    },
  );
  it.each([
    { listCache: true },
    { listCache: false },
    { listCache: undefined },
  ])(
    'passes githubPrListCache=$listCache into full list request after Open full list',
    async ({ listCache }) => {
      const listWorkspacePrs = vi
        .fn()
        .mockImplementation(
          (_workspaceId: string, query?: Record<string, unknown>) => {
            const negotiated = query?.cacheMode === 'prefer';
            return Promise.resolve({
              v: 1,
              available: true,
              workspaceCwd: 'ws-1',
              truncated: false,
              limit: 30,
              fetchedAt: Date.now(),
              cacheState: negotiated ? 'fresh' : 'live',
              ...(negotiated
                ? { entryId: 'entry-1', remainingMs: 30_000 }
                : {}),
              pullRequests: [],
              hasMore: false,
            });
          },
        );
      const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
        kind: 'preview',
        version: 1,
        previewId: 'preview-legacy',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        hasMore: false,
        rows: [row],
      });
      const provider = {
        storageKey: 'managed:dialog-full-list-cache',
        githubPrs: {
          preview: { list, checks: vi.fn() },
          listWorkspacePrs,
          listWorkspacePrFiles: vi.fn(),
          getCredentialStatus: vi.fn().mockReturnValue(new Promise(() => {})),
          setCredential: vi.fn(),
          bindSessionPr: vi.fn(),
          unbindSessionPr: vi.fn(),
          refreshSessionPrs: vi.fn(),
        },
      } as unknown as ManagedAgentProvider;

      function Host() {
        const controller = useManagedGitHubPrs({
          provider,
          interactive: true,
          clientId: 'client-1',
          t: (key) => key,
          setSessions: vi.fn(),
          setListRevision: vi.fn(),
        });
        return (
          <I18nProvider language="en">
            <button
              onClick={(event) =>
                controller.openWorkspace?.(
                  'ws-1',
                  'Alpha',
                  '.',
                  event.currentTarget,
                  listCache,
                  false,
                )
              }
            >
              Open preview
            </button>
            <ManagedGitHubPrsDialogs controller={controller} sessions={[]} />
          </I18nProvider>
        );
      }

      render(<Host />);
      fireEvent.click(screen.getByRole('button', { name: 'Open preview' }));
      await screen.findByText('#42 Cached preview row');
      fireEvent.click(screen.getByRole('button', { name: 'Open full list' }));
      await screen.findByText('No open pull requests');
      expect(screen.queryByText('Failed to load pull requests')).toBeNull();
      const req = listWorkspacePrs.mock.calls[0][1] as Record<string, unknown>;
      if (listCache === true) {
        expect(req).toMatchObject({ cacheMode: 'prefer' });
      } else {
        expect('cacheMode' in req).toBe(false);
      }
    },
  );
});

describe('ManagedPrPreview interval lifecycle on non-cached data', () => {
  it.each([
    { label: 'negotiated fromCache false', negotiated: true, fromCache: false },
    { label: 'legacy unnegotiated', negotiated: false, fromCache: undefined },
  ])(
    'starts no 1s age interval for $label preview while still scheduling expiry timeout',
    async ({ negotiated, fromCache }) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_710_000_000_000);
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      try {
        const { cachedAt: _omitC, fromCache: _omitF, ...baseBody } = cachedBody;
        void _omitC;
        void _omitF;
        const body = {
          ...baseBody,
          remainingMs: 45_000,
          ...(negotiated ? { fromCache: Boolean(fromCache) } : {}),
        } as Preview;
        const api = {
          list: vi.fn<PreviewApi['list']>().mockResolvedValue(body),
          checks: vi.fn(),
        };
        const view = renderPreview(api, negotiated);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText('#42 Cached preview row')).toBeTruthy();
        const ageIntervalCalls = setIntervalSpy.mock.calls.filter(
          ([, ms]) => ms === 1_000,
        );
        expect(ageIntervalCalls).toHaveLength(0);
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        view.unmount();
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    },
  );
});
