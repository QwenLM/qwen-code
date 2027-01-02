/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TeamUsage } from './TeamUsage';

const month = new Date().toISOString().slice(0, 7);
const row = {
  actorId: 'a',
  modelId: 'local',
  workspaceId: 'ws',
  tokens: 0,
  unknown: 2,
  requests: 2,
};
const usage = { month, rows: [row], budgets: [{ actorId: 'a', tokens: 10 }] };
const users = [
  { actorId: 'a', username: 'Alice', enabled: true, role: 'MEMBER' },
];
const request = vi.fn<typeof fetch>();
const unauthorized = vi.fn();

function panel(admin = false, token = 'test', language: 'en' | 'zh-CN' = 'en') {
  return (
    <I18nProvider language={language}>
      <TeamUsage token={token} admin={admin} onUnauthorized={unauthorized} />
    </I18nProvider>
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('follows the current UTC month across a chat refresh', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
  vi.stubGlobal(
    'fetch',
    request
      .mockResolvedValueOnce(Response.json({ ...usage, month: '2026-12' }))
      .mockResolvedValueOnce(
        Response.json({ ...usage, month: '2027-01', rows: [] }),
      ),
  );
  render(panel());
  await screen.findByText('Model: local · Workspace: ws');
  vi.setSystemTime(new Date('2027-01-01T00:00:01Z'));
  fireEvent(window, new Event('qwen-team-usage'));
  await screen.findByText('No requests for the selected month.');
  expect(request.mock.calls.at(-1)?.[0]).toBe('/team/usage?month=2027-01');
});

it('requests only personal UTC usage and distinguishes unknown from zero', async () => {
  vi.stubGlobal('fetch', request.mockResolvedValueOnce(Response.json(usage)));
  render(panel());
  await screen.findByText('Model: local · Workspace: ws');
  expect(screen.getAllByText('Known tokens: —')).toHaveLength(2);
  expect(screen.getAllByText('Unknown usage: 2')).toHaveLength(2);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty('mode');
  expect(request).toHaveBeenCalledWith(
    `/team/usage?month=${month}`,
    expect.objectContaining({
      headers: { Authorization: 'Bearer test' },
      redirect: 'error',
      cache: 'no-store',
    }),
  );
});

it.each([
  { month, budgets: [] },
  { month, rows: [], budgets: {} },
  { month, rows: {}, budgets: [] },
])(
  'treats malformed usage responses as load failures (%#)',
  async (payload) => {
    vi.stubGlobal(
      'fetch',
      request.mockResolvedValueOnce(Response.json(payload)),
    );
    render(panel());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Could not load usage. Refresh to retry.');
    expect(
      screen.queryByText('No requests for the selected month.'),
    ).toBeNull();
  },
);

it('reports unauthorized budget saves and keeps the draft', async () => {
  vi.stubGlobal(
    'fetch',
    request.mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') return new Response(null, { status: 401 });
      return Response.json(url === '/team/users' ? { users } : usage);
    }),
  );
  render(panel(true));
  const input = await screen.findByLabelText(/Monthly tokens/);
  fireEvent.change(input, { target: { value: '42' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(unauthorized).toHaveBeenCalledTimes(1));
  expect(input).toHaveProperty('value', '42');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('reports failed budget saves without clearing the draft', async () => {
  vi.stubGlobal(
    'fetch',
    request.mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') return new Response(null, { status: 500 });
      return Response.json(url === '/team/users' ? { users } : usage);
    }),
  );
  render(panel(true));
  const input = await screen.findByLabelText(/Monthly tokens/);
  fireEvent.change(input, { target: { value: '42' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('Could not update budget. Try again.');
  expect(input).toHaveProperty('value', '42');
});

it('shows known zero tokens alongside unknown replies', async () => {
  vi.stubGlobal(
    'fetch',
    request.mockResolvedValueOnce(
      Response.json({ ...usage, rows: [{ ...row, unknown: 1 }] }),
    ),
  );
  render(panel());
  await screen.findByText('Model: local · Workspace: ws');
  expect(screen.getAllByText('Known tokens: 0')).toHaveLength(2);
  expect(screen.getAllByText('Unknown usage: 1')).toHaveLength(2);
});

it('sums known counts across models and members and warns at both limits', async () => {
  vi.stubGlobal(
    'fetch',
    request
      .mockResolvedValueOnce(
        Response.json({
          month,
          rows: [
            row,
            { ...row, modelId: 'other', tokens: 10, unknown: 0 },
            { ...row, actorId: 'b', tokens: 5, unknown: 0 },
          ],
          budgets: [...usage.budgets, { actorId: null, tokens: 14 }],
        }),
      )
      .mockResolvedValueOnce(Response.json({ users })),
  );
  render(panel(true));
  await screen.findByRole('heading', { name: 'Alice' });
  expect(screen.getByRole('status').textContent).toContain('Known tokens: 15');
  expect(screen.getAllByText(/Limit reached/)).toHaveLength(2);
  expect(screen.getByRole('heading', { name: 'b' })).toBeTruthy();
});

it('sets recurring team and member budgets and removes a member budget', async () => {
  vi.stubGlobal(
    'fetch',
    request.mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') return new Response(null, { status: 204 });
      return Response.json(url === '/team/users' ? { users } : usage);
    }),
  );
  render(panel(true));
  const input = await screen.findByLabelText(/Monthly tokens/);
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
  for (const value of ['0', '-1', '1.2', '1e5', '9007199254740992']) {
    fireEvent.change(input, { target: { value } });
    expect(save.disabled).toBe(true);
  }
  for (const actorId of [null, 'a']) {
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: actorId ?? '' },
    });
    fireEvent.change(input, { target: { value: '17' } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        '/team/usage/budget',
        expect.objectContaining({
          method: 'PUT',
          redirect: 'error',
          cache: 'no-store',
          body: JSON.stringify({ actorId, tokens: 17 }),
        }),
      ),
    );
    await waitFor(() => expect(input).toHaveProperty('value', ''));
  }
  fireEvent.click(screen.getByRole('button', { name: 'Remove budget' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      '/team/usage/budget',
      expect.objectContaining({
        method: 'PUT',
        redirect: 'error',
        body: JSON.stringify({ actorId: 'a', tokens: null }),
      }),
    ),
  );
  for (const [, init] of request.mock.calls) {
    expect(init).not.toHaveProperty('mode');
  }
  await waitFor(() =>
    expect(
      request.mock.calls.filter(
        ([url]) => url === `/team/usage?month=${month}`,
      ),
    ).toHaveLength(4),
  );
});

it('preserves partial month text while editing before committing a complete month', async () => {
  vi.stubGlobal(
    'fetch',
    request.mockImplementation(async (url) =>
      Response.json(
        url === '/team/usage?month=2020-05'
          ? { month: '2020-05', rows: [], budgets: [] }
          : usage,
      ),
    ),
  );
  render(panel());
  await screen.findByText('Model: local · Workspace: ws');
  const input = screen.getByLabelText('Month (UTC)');
  for (const value of ['2', '20', '202', '2020', '2020-', '2020-0']) {
    fireEvent.change(input, { target: { value } });
    expect(input).toHaveProperty('value', value);
  }
  fireEvent.change(input, { target: { value: '2020-05' } });
  expect(input).toHaveProperty('value', '2020-05');
  fireEvent.blur(input);
  await screen.findByText('No requests for the selected month.');
  expect(request.mock.calls.at(-1)?.[0]).toBe('/team/usage?month=2020-05');
});

it('reverts an invalid month draft on blur without requesting another month', async () => {
  vi.stubGlobal('fetch', request.mockResolvedValue(Response.json(usage)));
  render(panel());
  await screen.findByText('Model: local · Workspace: ws');
  const input = screen.getByLabelText('Month (UTC)');
  fireEvent.change(input, { target: { value: '2020-13' } });
  expect(input).toHaveProperty('value', '2020-13');
  fireEvent.blur(input);
  expect(input).toHaveProperty('value', month);
  expect(request).toHaveBeenCalledTimes(1);
});

it('commits a complete month draft on Enter with one request', async () => {
  vi.stubGlobal(
    'fetch',
    request.mockImplementation(async (url) =>
      Response.json(
        url === '/team/usage?month=2020-05'
          ? { month: '2020-05', rows: [], budgets: [] }
          : usage,
      ),
    ),
  );
  render(panel());
  await screen.findByText('Model: local · Workspace: ws');
  const input = screen.getByLabelText('Month (UTC)');
  fireEvent.change(input, { target: { value: '2020-05' } });
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
  await screen.findByText('No requests for the selected month.');
  expect(
    request.mock.calls.filter(([url]) => url === '/team/usage?month=2020-05'),
  ).toHaveLength(1);
});

it('refreshes the selected month manually and on events, ignoring stale responses', async () => {
  let resolvePending!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    resolvePending = resolve;
  });
  const selected = '2020-03';
  vi.stubGlobal(
    'fetch',
    request
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(
        Response.json({ month: selected, rows: [], budgets: [] }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...usage, month: selected })),
  );
  const view = render(panel(false, 'test', 'zh-CN'));
  const monthInput = screen.getByLabelText('月份 (UTC)');
  fireEvent.change(monthInput, { target: { value: selected } });
  fireEvent.blur(monthInput);
  await screen.findByText('所选月份暂无请求。');
  resolvePending(new Response(null, { status: 401 }));
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await screen.findByText(/加载失败/);
  fireEvent(window, new Event('qwen-team-usage'));
  await screen.findByText(/模型：local/);
  expect(unauthorized).not.toHaveBeenCalled();
  view.unmount();
  window.dispatchEvent(new Event('qwen-team-usage'));
  expect(request.mock.calls.slice(1).map(([url]) => url)).toEqual(
    Array(3).fill(`/team/usage?month=${selected}`),
  );
});

it('clears previous identity data and reports active unauthorized responses', async () => {
  let loads = 0;
  vi.stubGlobal(
    'fetch',
    request.mockImplementation(async (url) => {
      if (url === '/team/users') return Response.json({ users });
      loads++;
      return loads === 1
        ? Response.json(usage)
        : new Response(null, { status: 401 });
    }),
  );
  const view = render(panel(true));
  await screen.findByRole('heading', { name: 'Alice' });
  view.rerender(panel(true, 'next'));
  expect(screen.queryByText('Alice')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Team usage' })).toBeTruthy();
  await waitFor(() => expect(unauthorized).toHaveBeenCalledTimes(1));
});
