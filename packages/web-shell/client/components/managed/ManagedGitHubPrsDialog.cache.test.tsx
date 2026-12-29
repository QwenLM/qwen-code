// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  GitHubPrsContent,
  type GitHubPrsAdapter,
} from '../dialogs/GitHubPrsDialogContent';
import { ManagedGitHubPrsDialog } from './ManagedGitHubPrsDialog';
import { ManagedPrListTimeout } from './managed-pr-list-timeout';

const list = vi.fn();
const files = vi.fn();
const api = {
  listWorkspacePrs: list,
  listWorkspacePrFiles: files,
  getCredentialStatus: vi.fn(),
  setCredential: vi.fn(),
  bindSessionPr: vi.fn(),
  unbindSessionPr: vi.fn(),
  refreshSessionPrs: vi.fn(),
};
const fresh = {
  v: 1,
  available: true,
  workspaceCwd: 'w',
  truncated: false,
  limit: 30,
  fetchedAt: Date.now(),
  cacheState: 'fresh',
  entryId: 'a',
  remainingMs: 600000,
  pullRequests: [
    {
      number: 2,
      title: 'Previous result',
      url: 'https://github.com/a/b/pull/2',
      state: 'open',
      headRefName: 'branch',
      author: 'user',
      updatedAt: 1,
      reviewDecision: null,
      checks: 'passing',
    },
  ],
};
const stale = { ...fresh, cacheState: 'stale' };
let root: Root;
let container: HTMLDivElement;
const button = (id: string) =>
  container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const click = async (id: string) => act(async () => button(id)!.click());
const search = async (value: string) => {
  const input = container.querySelector<HTMLInputElement>(
    '[data-testid="github-prs-search"]',
  )!;
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
};
const render = async (cwdRelative = '.', cache = true) =>
  act(async () =>
    root.render(
      <I18nProvider initialLanguage="en">
        <WebShellPortalRootContext.Provider value={container}>
          <ManagedGitHubPrsDialog
            githubPrs={api}
            githubPrListCache={cache}
            workspaceId="w"
            workspaceLabel="Repo"
            clientId="c"
            cwdRelative={cwdRelative}
            sessions={[]}
            onClose={vi.fn()}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
beforeEach(() => {
  vi.useFakeTimers();
  api.getCredentialStatus.mockResolvedValue({
    configured: true,
    source: 'workspace',
  });
  api.setCredential.mockResolvedValue({ configured: false, source: 'none' });
  list.mockReset();
  files.mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([true, false])(
  'keeps pending search across state changes (cache=%s)',
  async (cache) => {
    list.mockResolvedValue(fresh);
    await render('.', cache);
    await search('Previous');
    await click('github-prs-state-closed');
    await act(async () => vi.advanceTimersByTimeAsync(400));
    const query = list.mock.lastCall![1];
    expect(query).toMatchObject({ state: 'closed', search: 'Previous' });
    expect(query).not.toHaveProperty('cacheMode');
  },
);

it('cancels pending search when switching directories', async () => {
  list.mockResolvedValue(fresh);
  await render();
  await search('Previous');
  await render('other');
  await act(async () => vi.advanceTimersByTimeAsync(400));
  expect(list).toHaveBeenCalledTimes(2);
  expect(list.mock.lastCall![1]).not.toHaveProperty('search');
});

it('keeps search focused without showing old rows while returning to the default query', async () => {
  const pending = Promise.withResolvers<unknown>();
  list
    .mockResolvedValueOnce(fresh)
    .mockResolvedValueOnce(fresh)
    .mockReturnValueOnce(pending.promise);
  await render();
  const input = await search('Previous');
  await act(async () => vi.advanceTimersByTimeAsync(400));
  expect(list.mock.calls[1]![1].search).toBe('Previous');
  expect(button('pr-row-2')).not.toBeNull();
  await search('');
  expect(list.mock.calls[2]![1].cacheMode).toBe('prefer');
  expect(button('pr-row-2')).toBeNull();
  expect(input.isConnected).toBe(true);
  expect(document.activeElement).toBe(input);
  await act(async () => pending.resolve(fresh));
  expect(document.activeElement).toBe(input);
});

it.each([true, false])(
  'keeps locally matched detail open across search debounce (cache=%s)',
  async (cache) => {
    list.mockResolvedValue(fresh);
    files.mockResolvedValue({ available: false });
    await render('.', cache);
    await search('Previous');
    await click('pr-row-2');
    expect(button('pr-detail-back')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(button('pr-detail-back')).not.toBeNull();
    expect(list).toHaveBeenCalledTimes(cache ? 1 : 2);
    await click('pr-detail-back');
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1]![1].search).toBe('Previous');
    expect(list.mock.calls[1]![1]).not.toHaveProperty('cacheMode');
    expect(button('pr-row-2')).not.toBeNull();
  },
);

it.each([
  'replacement',
  'live',
  'expired response',
  'unavailable',
  'short lifetime',
  'expires at debounce',
])('handles paused search when SWR closes detail: %s', async (outcome) => {
  const refresh = Promise.withResolvers<unknown>();
  list
    .mockResolvedValueOnce(stale)
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValue(fresh);
  files.mockResolvedValue({ available: false });
  await render();
  expect(list.mock.calls[1]![1].cacheMode).toBe('revalidate');
  await search('Previous');
  await click('pr-row-2');
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(button('pr-detail-back')).not.toBeNull();
  const response =
    outcome === 'live'
      ? {
          ...fresh,
          cacheState: 'live',
          entryId: undefined,
          remainingMs: undefined,
        }
      : {
          ...fresh,
          entryId: 'b',
          available: outcome !== 'unavailable',
          remainingMs:
            new Map([
              ['expired response', 450],
              ['short lifetime', 600],
              ['expires at debounce', 900],
            ]).get(outcome) ?? fresh.remainingMs,
        };
  await act(async () => refresh.resolve(response));
  expect(button('pr-detail-back')).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(399));
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(401));
  if (outcome === 'replacement' || outcome === 'live') {
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls[2]![1].search).toBe('Previous');
    expect(list.mock.calls[2]![1]).not.toHaveProperty('cacheMode');
  } else {
    expect(list).toHaveBeenCalledTimes(2);
    expect(button('pr-row-2')).toBeNull();
  }
});

it('cancels resumed search if access is revoked after returning from detail', async () => {
  const refresh = Promise.withResolvers<unknown>();
  list
    .mockResolvedValueOnce(stale)
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValue(fresh);
  files.mockResolvedValue({ available: false });
  await render();
  await search('Previous');
  await click('pr-row-2');
  await click('pr-detail-back');
  await act(async () => refresh.reject(new Error('Access denied')));
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(list).toHaveBeenCalledTimes(2);
  expect(button('github-prs-retry')).not.toBeNull();
});

it.each(['expiry', 'revocation'])(
  'still clears detail on %s while search is paused during manual refresh',
  async (reason) => {
    const refresh = Promise.withResolvers<unknown>();
    list
      .mockResolvedValueOnce({ ...fresh, remainingMs: 1000 })
      .mockReturnValueOnce(refresh.promise);
    files.mockReturnValue(new Promise(() => {}));
    await render();
    await search('Previous');
    await click('github-prs-refresh');
    expect(list.mock.calls[1]![1]).toMatchObject({
      cacheMode: 'prefer',
      refresh: true,
      ifEntryId: 'a',
    });
    await click('pr-row-2');
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(button('pr-detail-back')).not.toBeNull();
    if (reason === 'expiry') {
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(list.mock.calls[1]![1].signal.aborted).toBe(true);
      await act(async () => refresh.resolve(fresh));
    } else {
      await act(async () => refresh.reject(new Error('Access denied')));
    }
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(list).toHaveBeenCalledTimes(2);
    expect(files.mock.calls[0]![2].signal.aborted).toBe(true);
    expect(button('pr-detail-back')).toBeNull();
    expect(button('pr-row-2')).toBeNull();
    expect(button('github-prs-retry')).not.toBeNull();
  },
);

it('renders filter chips without counts while initial cached list is loading', async () => {
  list.mockReturnValue(new Promise(() => {}));
  await render('.', true);
  for (const id of [
    'github-prs-filter-all',
    'github-prs-filter-attention',
    'github-prs-filter-ready_to_merge',
    'github-prs-filter-draft',
  ]) {
    const chip = button(id);
    expect(chip).not.toBeNull();
    expect(chip!.disabled).toBe(false);
    expect(chip!.textContent ?? '').not.toMatch(/\d/);
  }
});

it('keeps open detail without pending search on SWR replacement and advances entry', async () => {
  files.mockResolvedValue({ available: false });
  const next = Promise.withResolvers<unknown>();
  list
    .mockResolvedValueOnce(stale)
    .mockReturnValueOnce(next.promise)
    .mockResolvedValue(fresh);
  await render();
  await click('pr-row-2');
  const back = button('pr-detail-back')!;
  expect(back).not.toBeNull();
  await act(async () => {
    back.focus();
  });
  await act(async () => {
    next.resolve({ ...fresh, entryId: 'b', cacheState: 'fresh' });
  });
  expect(button('pr-detail-back')).not.toBeNull();
  expect(document.activeElement).toBe(back);
  expect(list).toHaveBeenCalledTimes(2);
  await click('pr-detail-back');
  await click('github-prs-refresh');
  expect(list).toHaveBeenCalledTimes(3);
  expect(list.mock.calls[2]![1]).toMatchObject({ ifEntryId: 'b' });
});

it('closes open detail and restores focus inside the dialog when SWR drops the open PR', async () => {
  files.mockResolvedValue({ available: false });
  const next = Promise.withResolvers<unknown>();
  list
    .mockResolvedValueOnce(stale)
    .mockReturnValueOnce(next.promise)
    .mockResolvedValue(fresh);
  await render();
  await click('pr-row-2');
  const back = button('pr-detail-back')!;
  expect(back).not.toBeNull();
  await act(async () => {
    back.focus();
  });
  expect(document.activeElement).toBe(back);
  await act(async () => {
    next.resolve({
      ...fresh,
      entryId: 'b',
      cacheState: 'fresh',
      pullRequests: [
        {
          ...fresh.pullRequests[0],
          number: 9,
          title: 'Replacement PR',
          url: 'https://github.com/a/b/pull/9',
        },
      ],
    });
  });
  expect(button('pr-detail-back')).toBeNull();
  expect(button('pr-row-9')).not.toBeNull();
  expect(document.activeElement).toBe(button('github-prs-refresh'));
  expect(document.activeElement).not.toBe(document.body);
  expect(container.contains(document.activeElement)).toBe(true);
  await click('github-prs-refresh');
  expect(list).toHaveBeenCalledTimes(3);
  expect(list.mock.calls[2]![1]).toMatchObject({ ifEntryId: 'b' });
});

it('does not pull focus to refresh when SWR drops the open PR while focus is outside content', async () => {
  files.mockResolvedValue({ available: false });
  const next = Promise.withResolvers<unknown>();
  list.mockResolvedValueOnce(stale).mockReturnValueOnce(next.promise);
  await render();
  await click('pr-row-2');
  expect(button('pr-detail-back')).not.toBeNull();
  await act(async () => {
    (document.activeElement as HTMLElement | null)?.blur?.();
  });
  expect(document.activeElement).toBe(document.body);
  await act(async () => {
    next.resolve({
      ...fresh,
      entryId: 'b',
      cacheState: 'fresh',
      pullRequests: [],
    });
  });
  expect(button('pr-detail-back')).toBeNull();
  expect(document.activeElement).not.toBe(button('github-prs-refresh'));
});

it('restores focus to refresh when SWR drops a focused list row', async () => {
  const next = Promise.withResolvers<unknown>();
  list.mockResolvedValueOnce(stale).mockReturnValueOnce(next.promise);
  await render();
  const row2 = button('pr-row-2')!;
  expect(row2).not.toBeNull();
  await act(async () => {
    row2.focus();
  });
  expect(document.activeElement).toBe(row2);
  await act(async () => {
    next.resolve({
      ...fresh,
      entryId: 'b',
      cacheState: 'fresh',
      pullRequests: [
        {
          ...fresh.pullRequests[0],
          number: 9,
          title: 'Replacement PR',
          url: 'https://github.com/a/b/pull/9',
        },
      ],
    });
  });
  expect(button('pr-row-2')).toBeNull();
  expect(button('pr-row-9')).not.toBeNull();
  expect(document.activeElement).toBe(button('github-prs-refresh'));
});

it('keeps focus on a surviving list row across SWR replacement', async () => {
  const next = Promise.withResolvers<unknown>();
  list.mockResolvedValueOnce(stale).mockReturnValueOnce(next.promise);
  await render();
  const row2 = button('pr-row-2')!;
  expect(row2).not.toBeNull();
  await act(async () => {
    row2.focus();
  });
  expect(document.activeElement).toBe(row2);
  await act(async () => {
    next.resolve({ ...fresh, entryId: 'b', cacheState: 'fresh' });
  });
  expect(document.activeElement).toBe(button('pr-row-2'));
});

it('does not pull focus to refresh when SWR drops a list row while focus is outside content', async () => {
  const next = Promise.withResolvers<unknown>();
  list.mockResolvedValueOnce(stale).mockReturnValueOnce(next.promise);
  await render();
  expect(button('pr-row-2')).not.toBeNull();
  await act(async () => {
    (document.activeElement as HTMLElement | null)?.blur?.();
  });
  expect(document.activeElement).toBe(document.body);
  await act(async () => {
    next.resolve({
      ...fresh,
      entryId: 'b',
      cacheState: 'fresh',
      pullRequests: [],
    });
  });
  expect(button('pr-row-2')).toBeNull();
  expect(document.activeElement).not.toBe(button('github-prs-refresh'));
});

it('does not latch stale restoreFocus when scope resets during an empty initial load', async () => {
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  const third = Promise.withResolvers<unknown>();
  list
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(third.promise);
  await render();
  const closedChip = button('github-prs-state-closed')!;
  expect(closedChip).not.toBeNull();
  await act(async () => {
    closedChip.focus();
    closedChip.click();
  });
  const openChip = button('github-prs-state-open')!;
  await act(async () => {
    openChip.focus();
    openChip.click();
  });
  expect(document.activeElement).toBe(openChip);
  await act(async () => {
    openChip.blur();
  });
  expect(document.activeElement).toBe(document.body);
  await act(async () => {
    third.resolve(fresh);
  });
  expect(button('pr-row-2')).not.toBeNull();
  expect(document.activeElement).not.toBe(button('github-prs-refresh'));
});

it('restores focus inside a shadow-DOM portal root when SWR drops the open PR', async () => {
  files.mockResolvedValue({ available: false });
  const next = Promise.withResolvers<unknown>();
  list.mockResolvedValueOnce(stale).mockReturnValueOnce(next.promise);
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const portal = document.createElement('div');
  const mount = document.createElement('div');
  shadow.append(portal, mount);
  document.body.append(host);
  const shadowReactRoot = createRoot(mount);
  try {
    await act(async () =>
      shadowReactRoot.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={api}
              githubPrListCache
              workspaceId="w"
              workspaceLabel="Repo"
              clientId="c"
              sessions={[]}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    const row2 = shadow.querySelector<HTMLButtonElement>(
      '[data-testid="pr-row-2"]',
    )!;
    await act(async () => row2.click());
    const back = shadow.querySelector<HTMLButtonElement>(
      '[data-testid="pr-detail-back"]',
    )!;
    await act(async () => back.focus());
    expect(shadow.activeElement).toBe(back);
    expect(document.activeElement).toBe(host);
    await act(async () => {
      next.resolve({
        ...fresh,
        entryId: 'b',
        cacheState: 'fresh',
        pullRequests: [],
      });
    });
    const refresh = shadow.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-refresh"]',
    )!;
    expect(shadow.querySelector('[data-testid="pr-detail-back"]')).toBeNull();
    expect(shadow.activeElement).toBe(refresh);
  } finally {
    await act(async () => shadowReactRoot.unmount());
    host.remove();
  }
});

it('prefers only default queries and never loops on a stale replacement', async () => {
  list
    .mockResolvedValueOnce(stale)
    .mockResolvedValueOnce({ ...stale, entryId: 'b' })
    .mockResolvedValueOnce(fresh);
  await render();
  expect(list).toHaveBeenCalledTimes(2);
  expect(list.mock.calls[0]![1]).toMatchObject({
    state: 'open',
    limit: 30,
    cacheMode: 'prefer',
  });
  expect(list.mock.calls[1]![1]).toMatchObject({
    cacheMode: 'revalidate',
    ifEntryId: 'a',
  });
  await click('github-prs-filter-mine');
  expect(list.mock.calls[2]![1]).toEqual({
    author: '@me',
    state: 'open',
    limit: 30,
    signal: expect.any(AbortSignal),
  });
});

it('manual refresh supersedes automatic work and drops stale versions after live fallback', async () => {
  const auto = Promise.withResolvers<unknown>();
  list
    .mockResolvedValueOnce(stale)
    .mockReturnValueOnce(auto.promise)
    .mockResolvedValueOnce({
      ...fresh,
      cacheState: 'live',
      entryId: undefined,
      remainingMs: undefined,
      pullRequests: [],
    })
    .mockRejectedValueOnce(new ManagedPrListTimeout('a', 1000, 100));
  await render();
  await click('github-prs-refresh');
  expect(list.mock.calls[1]![1].signal.aborted).toBe(true);
  expect(list.mock.calls[2]![1]).toMatchObject({
    cacheMode: 'prefer',
    refresh: true,
    ifEntryId: 'a',
  });
  await act(async () => auto.resolve(fresh));
  expect(button('pr-row-2')).toBeNull();
  await click('github-prs-refresh');
  expect(list.mock.calls[3]![1]).not.toHaveProperty('ifEntryId');
  expect(button('github-prs-retry')).not.toBeNull();
});

it('does not extend a matching entry on timeout and expires details and pending files', async () => {
  const detail = Promise.withResolvers<unknown>();
  files.mockReturnValue(detail.promise);
  list
    .mockResolvedValueOnce(fresh)
    .mockRejectedValueOnce(new ManagedPrListTimeout('a', 600000, 30000));
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(59000));
  await click('github-prs-refresh');
  expect(container.textContent).toContain('Refresh timed out');
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(list).toHaveBeenCalledTimes(2);
  await click('pr-row-2');
  await act(async () => vi.advanceTimersByTimeAsync(539000));
  expect(container.textContent).toContain('#2');
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(files.mock.calls[0]![2].signal.aborted).toBe(true);
  expect(container.textContent).not.toContain('#2');
  expect(container.textContent).toContain('list has expired');
  expect(document.activeElement).toBe(button('github-prs-retry'));
  await act(async () =>
    detail.resolve({ available: true, files: [{ path: 'late.ts' }] }),
  );
  expect(container.textContent).not.toContain('late.ts');
});

it.each([
  new ManagedPrListTimeout('wrong', 10000, 1),
  { retainEntryId: 'a', remainingMs: 10000 },
  new Error('offline'),
])(
  'clears the view without trusted matching permission: %s',
  async (failure) => {
    list.mockResolvedValueOnce(fresh).mockRejectedValueOnce(failure);
    await render();
    await click('github-prs-refresh');
    expect(button('pr-row-2')).toBeNull();
    expect(button('github-prs-retry')).not.toBeNull();
  },
);

it('subtracts elapsed time and checks expiry on resume without retrying during cooldown', async () => {
  const request = Promise.withResolvers<unknown>();
  list.mockReturnValueOnce(request.promise);
  await render();
  vi.setSystemTime(Date.now() + 900);
  await act(async () =>
    request.resolve({ ...stale, remainingMs: 1000, retryAfterMs: 50 }),
  );
  expect(button('pr-row-2')).not.toBeNull();
  vi.setSystemTime(Date.now() + 100);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(button('pr-row-2')).toBeNull();
  expect(list).toHaveBeenCalledOnce();
});

it('revalidates once on visibility and rejects permission for the previous version at the same timestamp', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  list
    .mockResolvedValueOnce(stale)
    .mockResolvedValueOnce({ ...fresh, entryId: 'b' })
    .mockRejectedValueOnce(new ManagedPrListTimeout('a', 1000, 100));
  await render();
  expect(list).toHaveBeenCalledOnce();
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  expect(list).toHaveBeenCalledTimes(2);
  await click('github-prs-refresh');
  expect(list.mock.calls[2]![1].ifEntryId).toBe('b');
  expect(button('pr-row-2')).toBeNull();
  expect(button('github-prs-retry')).not.toBeNull();
});

it('defers hidden SWR and never overrides a manual request on resume', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const manual = Promise.withResolvers<unknown>();
  list.mockResolvedValueOnce(stale).mockReturnValueOnce(manual.promise);
  await render();
  expect(list).toHaveBeenCalledOnce();
  await click('github-prs-refresh');
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () =>
    manual.reject(new ManagedPrListTimeout('a', 1000, 100)),
  );
  expect(container.textContent).toContain('Refresh timed out');
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(button('pr-row-2')).toBeNull();
});

it('resets on directory and credential changes, ignoring late responses', async () => {
  const request = Promise.withResolvers<unknown>();
  list
    .mockResolvedValueOnce(stale)
    .mockReturnValueOnce(request.promise)
    .mockResolvedValueOnce({ ...fresh, pullRequests: [] })
    .mockRejectedValueOnce(new Error('offline'));
  await render();
  await render('other');
  expect(list.mock.calls[1]![1].signal.aborted).toBe(true);
  await act(async () => request.resolve(fresh));
  expect(button('pr-row-2')).toBeNull();
  await act(async () =>
    Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent === 'Clear token')!
      .click(),
  );
  expect(list.mock.calls[3]![1]).not.toHaveProperty('ifEntryId');
  expect(button('github-prs-retry')).not.toBeNull();
});

const renderContent = async (
  overrides: Partial<Parameters<typeof GitHubPrsContent>[0]> = {},
) => {
  const adapter: GitHubPrsAdapter = {
    githubPrListCache: true,
    supportsRefresh: true,
    readOnly: true,
    listPullRequests: list,
    listPullRequestFiles: files,
  };
  await act(async () =>
    root.render(
      <I18nProvider initialLanguage="en">
        <WebShellPortalRootContext.Provider value={container}>
          <GitHubPrsContent workspaceCwd="w" adapter={adapter} {...overrides} />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
};

it('restores focus inside the dialog when a scope reset unmounts a focused detail view', async () => {
  files.mockResolvedValue({ available: false });
  const next = Promise.withResolvers<unknown>();
  list.mockResolvedValueOnce(fresh).mockReturnValueOnce(next.promise);
  await renderContent();
  await click('pr-row-2');
  const back = button('pr-detail-back')!;
  expect(back).not.toBeNull();
  await act(async () => back.focus());
  expect(document.activeElement).toBe(back);

  await renderContent({ workspaceCwd: 'other' });
  expect(button('pr-detail-back')).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
  expect(container.contains(document.activeElement)).toBe(true);

  await act(async () => next.resolve(fresh));
  expect(button('pr-row-2')).not.toBeNull();
  expect(document.activeElement).not.toBe(document.body);
  expect(container.contains(document.activeElement)).toBe(true);
});

it('does not pull focus to refresh after SWR drops a deep-linked PR and the user moves focus outside', async () => {
  files.mockResolvedValue({ available: false });
  const swrDrop = Promise.withResolvers<unknown>();
  const firstReload = Promise.withResolvers<unknown>();
  const secondReload = Promise.withResolvers<unknown>();
  list
    .mockResolvedValueOnce(stale)
    .mockReturnValueOnce(swrDrop.promise)
    .mockReturnValueOnce(firstReload.promise)
    .mockReturnValueOnce(secondReload.promise);
  const target = {
    initialPrNumber: 2,
    initialPrUrl: 'https://github.com/a/b/pull/2',
  };
  await renderContent();
  const revalidation = list.mock.calls[1]![0];
  expect(revalidation).toMatchObject({
    cacheMode: 'revalidate',
    ifEntryId: 'a',
  });
  expect(revalidation).not.toHaveProperty('refresh');

  await renderContent(target);
  expect(button('pr-detail-back')).not.toBeNull();
  expect(files.mock.lastCall?.[1]).toBe('a/b');

  await act(async () => (document.activeElement as HTMLElement).blur());
  await act(async () =>
    swrDrop.resolve({ ...fresh, entryId: 'b', pullRequests: [] }),
  );
  expect(button('pr-detail-back')).toBeNull();
  expect(document.activeElement).toBe(document.body);

  await renderContent({ ...target, workspaceCwd: 'w2' });
  expect(document.activeElement).toBe(document.body);
  const searchInput = container.querySelector<HTMLInputElement>(
    '[data-testid="github-prs-search"]',
  )!;
  expect(searchInput).not.toBeNull();
  await act(async () => searchInput.focus());
  expect(document.activeElement).toBe(searchInput);

  await renderContent({ ...target, workspaceCwd: 'w3' });
  expect(document.activeElement).toBe(searchInput);
  await act(async () => (document.activeElement as HTMLElement).blur());
  expect(document.activeElement).toBe(document.body);
  await act(async () => secondReload.resolve(fresh));
  expect(button('pr-row-2')).not.toBeNull();
  expect(button('github-prs-refresh')).not.toBeNull();
  expect(document.activeElement).toBe(document.body);
});
