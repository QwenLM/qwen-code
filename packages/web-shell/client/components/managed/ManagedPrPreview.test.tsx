// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedPrPreview } from './ManagedPrPreview';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

const row = {
  number: 42,
  headSha: 'a'.repeat(40),
  title: 'Fix loading',
  author: null,
  url: 'https://github.com/team/repo/pull/42',
  updatedAt: 1000,
  isDraft: false,
  ci: { state: 'unconfirmed' },
};
const common = { version: 1, previewId: 'preview', remainingMs: 60000 };
const page = {
  ...common,
  kind: 'preview',
  hasMore: false,
  observedAt: 2000,
  rows: [row],
};
const checks = {
  ...common,
  kind: 'previewChecks',
  number: 42,
  headSha: row.headSha,
  observedAt: 3000,
  ci: { state: 'confirmed', value: 'passing' },
};
function mount(response: unknown = page) {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () =>
      response instanceof Response ? response : Response.json(await response),
    );
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://host.example',
    fetch,
    productScope: 'local',
    enableWorkspaceBinding: true,
  });
  const api = provider.githubPrs!.preview!;
  const full = vi.fn();
  const host = (workspaceId: string) => (
    <I18nProvider language="en">
      <ManagedPrPreview
        workspaceId={workspaceId}
        clientId="client"
        cwdRelative="."
        api={api}
        onClose={vi.fn()}
        onOpenFull={full}
      />
    </I18nProvider>
  );
  const view = render(host('ws'));
  return { fetch, full, switchWorkspace: () => view.rerender(host('ws2')) };
}
function visibility(hidden: boolean) {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  fireEvent(document, new Event('visibilitychange'));
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it.each(['button', 'link'])(
  'restores the same PR %s after hiding',
  async (role) => {
    const { fetch } = mount({
      ...page,
      rows: [
        { ...row, number: 1, url: 'https://github.com/team/repo/pull/1' },
        row,
      ],
    });
    const original = await screen.findByRole(role, { name: /#42/ });
    original.focus();
    visibility(true);
    expect(original.isConnected).toBe(false);
    expect(screen.queryByRole('link')).toBeNull();
    await act(async () => visibility(false));
    expect(
      document.activeElement === screen.getByRole(role, { name: /#42/ }),
    ).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  },
);
it('restores the filter after hiding the preview', async () => {
  mount();
  const filter = await screen.findByRole('button', { pressed: false });
  filter.focus();
  visibility(true);
  await act(async () => visibility(false));
  expect(
    document.activeElement === screen.getByRole('button', { pressed: false }),
  ).toBe(true);
});
it('returns to refresh when the original deadline passes while hidden', async () => {
  vi.useFakeTimers();
  mount();
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  screen.getByText('Load CI').focus();
  visibility(true);
  vi.setSystemTime(Date.now() + 50000);
  visibility(false);
  expect(screen.getByRole('alert').textContent).toMatch(/expired/);
  expect(screen.queryByRole('link')).toBeNull();
  expect(document.activeElement === screen.getByText('Refresh')).toBe(true);
});
it('falls back to refresh if the row is cleared while hidden', async () => {
  const { fetch } = mount();
  const button = await screen.findByText('Load CI');
  fetch.mockResolvedValueOnce(Response.json({ ...checks, previewId: 'other' }));
  button.focus();
  fireEvent.click(button);
  await act(async () => visibility(true));
  expect(screen.queryByRole('alert')).toBeNull();
  visibility(false);
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
  expect(document.activeElement === screen.getByText('Refresh')).toBe(true);
});
it('leaves focus on a different control selected while hidden', async () => {
  mount();
  (await screen.findByRole('link')).focus();
  visibility(true);
  const full = screen.getByText('Open full list');
  full.focus();
  visibility(false);
  expect(document.activeElement).toBe(full);
});
it('loads only the selected head on demand, keeping the focused control and using private routes', async () => {
  const { fetch, full } = mount();
  const button = await screen.findByRole('button', { name: 'Load CI #42' });
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(Response.json(checks));
  button.focus();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(
    await screen.findByRole('button', { name: 'Checks passing #42' }),
  ).toBe(button);
  expect(document.activeElement === button).toBe(true);
  const scope = {
    version: 1,
    workspaceId: 'ws',
    clientId: 'client',
    cwdRelative: '.',
  };
  expect(
    fetch.mock.calls.map(([url, init]) => [
      new URL(String(url)).pathname,
      JSON.parse(String(init?.body)),
    ]),
  ).toEqual([
    ['/api/agent/web-shell/v1/workspaces/github/prs/preview', scope],
    [
      '/api/agent/web-shell/v1/workspaces/github/prs/preview-checks',
      { ...scope, previewId: 'preview', number: 42, headSha: row.headSha },
    ],
  ]);
  fireEvent.click(screen.getByText('Open full list'));
  expect(full).toHaveBeenCalledOnce();
});
it('keeps the row only on an explicit bound retry response', async () => {
  const { fetch } = mount();
  fetch.mockResolvedValueOnce(
    Response.json({
      ...common,
      kind: 'previewUnavailable',
      reason: 'incomplete',
      number: 42,
      headSha: row.headSha,
    }),
  );
  fireEvent.click(await screen.findByText('Load CI'));
  fetch.mockResolvedValueOnce(Response.json({ ...checks, previewId: 'other' }));
  expect(await screen.findByText('CI temporarily unavailable')).toBeTruthy();
  fireEvent.click(screen.getByText('Retry CI'));
  await screen.findByRole('alert');
  expect(screen.queryByRole('link')).toBeNull();
});
it('explains eligibility after a rejected preview without fetching the full list', async () => {
  const { fetch, full } = mount(new Response(null, { status: 409 }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toMatch(
    /local workspace.*public github\.com.*workspace token.*check credentials/i,
  );
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('Open full list'));
  expect(full).toHaveBeenCalledOnce();
});
it('does not reapply a late check from another workspace', async () => {
  const { fetch, switchWorkspace } = mount();
  const button = await screen.findByText('Load CI');
  let finish!: (r: Response) => void;
  fetch.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  fireEvent.click(button);
  fetch.mockResolvedValueOnce(
    Response.json({ ...page, previewId: 'second', rows: [] }),
  );
  switchWorkspace();
  await screen.findByText('No matching PRs');
  await act(async () => finish(Response.json(checks)));
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});
it.each([
  { ...page, rows: null },
  { ...page, rows: [row, row] },
  { ...page, rows: [{ ...row, url: 'https://other.example/o/r/pull/42' }] },
  { ...page, rows: [{ ...row, ci: checks.ci }] },
])('rejects malformed summaries without a full-list fallback', async (body) => {
  const { fetch } = mount(body);
  await screen.findByRole('alert');
  expect(screen.queryByRole('link')).toBeNull();
  expect(fetch).toHaveBeenCalledOnce();
});
it('rejects a non-string verdict even if it coerces to a valid key', async () => {
  const { fetch } = mount();
  fetch.mockResolvedValueOnce(
    Response.json({ ...checks, ci: { ...checks.ci, value: ['passing'] } }),
  );
  fireEvent.click(await screen.findByText('Load CI'));
  await screen.findByRole('alert');
  expect(screen.queryByRole('link')).toBeNull();
});

it('bounds a hanging summary at 30 s even if abort is ignored', async () => {
  vi.useFakeTimers();
  let finish!: (r: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { fetch } = mount(pending.then((r) => r.json()));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  const signal = fetch.mock.calls.at(-1)?.[1]?.signal;
  await act(async () => vi.advanceTimersByTimeAsync(29999));
  expect(signal?.aborted).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(signal?.aborted).toBe(true);
  const alert = screen.getByRole('alert');
  expect(screen.queryByRole('link')).toBeNull();
  await act(async () => finish(Response.json(page)));
  expect(screen.getByRole('alert')).toBe(alert);
  expect(screen.queryByRole('link')).toBeNull();
});

it('scopes a 30 s detail operation timeout to its row and keeps rows', async () => {
  vi.useFakeTimers();
  let finish!: (r: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { fetch } = mount(page);
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  fetch.mockReturnValueOnce(pending);
  fireEvent.click(screen.getByText('Load CI'));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  const signal = fetch.mock.calls.at(-1)?.[1]?.signal;
  await act(async () => vi.advanceTimersByTimeAsync(29999));
  expect(signal?.aborted).toBe(false);
  expect(screen.getByRole('link')).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('link')).toBeTruthy();
  expect(screen.getByText('CI temporarily unavailable')).toBeTruthy();
  await act(async () => finish(Response.json(checks)));
  expect(screen.getByText('Retry CI')).toBeTruthy();
  fetch.mockResolvedValueOnce(Response.json(checks));
  fireEvent.click(screen.getByText('Retry CI'));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(
    screen.getByRole('button', { name: 'Checks passing #42' }),
  ).toBeTruthy();
});

it('clears the view when a detail read reaches the 60 s window deadline', async () => {
  vi.useFakeTimers();
  const { fetch } = mount(page);
  await act(async () => vi.advanceTimersByTimeAsync(50000));
  fetch.mockReturnValueOnce(new Promise<Response>(() => {}));
  fireEvent.click(screen.getByText('Load CI'));
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getByRole('alert').textContent).toMatch(/expired/);
});

it('keeps other rows and confirmed CI on a row checks transport failure', async () => {
  const second = {
    ...row,
    number: 43,
    url: 'https://github.com/team/repo/pull/43',
  };
  const { fetch } = mount({ ...page, rows: [row, second] });
  fetch.mockResolvedValueOnce(Response.json({ ...checks, number: 43 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Load CI #43' }));
  expect(
    await screen.findByRole('button', { name: 'Checks passing #43' }),
  ).toBeTruthy();

  fetch.mockRejectedValueOnce(new Error('network blip'));
  fireEvent.click(screen.getByRole('button', { name: 'Load CI #42' }));
  expect(await screen.findByText('CI temporarily unavailable')).toBeTruthy();
  expect(
    screen.getByRole('button', { name: 'Checks passing #43' }),
  ).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();

  fetch.mockResolvedValueOnce(Response.json(checks));
  fireEvent.click(screen.getByText('Retry CI'));
  expect(
    await screen.findByRole('button', { name: 'Checks passing #42' }),
  ).toBeTruthy();
  expect(
    screen.getByRole('button', { name: 'Checks passing #43' }),
  ).toBeTruthy();
});

it.each(['focus', 'response'])(
  'checks a throttled detail deadline on %s',
  async (event) => {
    vi.useFakeTimers();
    const { fetch } = mount();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    let finish!: (r: Response) => void;
    fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByText('Load CI'));
    vi.setSystemTime(Date.now() + 31000);
    if (event === 'focus') fireEvent.focus(window);
    else await act(async () => finish(Response.json(checks)));
    expect(screen.queryByRole('link')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Retry CI')).toBeTruthy();
  },
);

it('does not extend the preview deadline when checks arrive', async () => {
  vi.useFakeTimers();
  const { fetch } = mount();
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  fetch.mockResolvedValueOnce(Response.json(checks));
  fireEvent.click(screen.getByText('Load CI'));
  await act(async () => vi.advanceTimersByTimeAsync(58999));
  expect(screen.getByText('Checks passing')).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getByRole('alert').textContent).toMatch(/expired/);
});
