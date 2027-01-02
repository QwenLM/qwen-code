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
import { TeamModels } from './TeamModels';

const request = vi.fn<typeof fetch>();
const unauthorized = vi.fn();
const models = [
  { id: 'legacy', model: 'Default', legacy: true, actorIds: [] },
  { id: 'a', model: 'Fast', legacy: false, actorIds: ['m'] },
  { id: 'b', model: 'Large', legacy: false, actorIds: [] },
];
const users = [
  { actorId: 'm', username: 'Alice', role: 'MEMBER', enabled: true },
  { actorId: 'root', username: 'Root', role: 'ADMIN', enabled: true },
];
function open(catalog = models, language: 'en' | 'zh-CN' = 'en') {
  vi.stubGlobal('fetch', request);
  request
    .mockResolvedValueOnce(Response.json({ models: catalog }))
    .mockResolvedValueOnce(Response.json({ users }));
  render(
    <I18nProvider language={language}>
      <TeamModels token="test" onUnauthorized={unauthorized} />
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('replaces and clears only member catalog grants without including the fixed model', async () => {
  open();
  await screen.findByText(/Default .*Available to everyone/);
  expect(screen.queryByText('Root')).toBeNull();
  expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  const fast = screen.getByLabelText<HTMLInputElement>('Fast (a)');
  const large = screen.getByLabelText<HTMLInputElement>('Large (b)');
  expect(fast.checked).toBe(true);
  expect(large.checked).toBe(false);
  fireEvent.click(fast);
  const save = screen.getByRole('button', { name: 'Save: Alice' });
  for (const { modelIds, expectedModelIds } of [
    { modelIds: ['b'], expectedModelIds: ['a'] },
    { modelIds: [], expectedModelIds: ['b'] },
  ]) {
    fireEvent.click(screen.getByLabelText('Large (b)'));
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    fireEvent.click(save);
    await screen.findByText('Model access saved for Alice.');
    expect(request).toHaveBeenLastCalledWith(
      '/team/models',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ actorId: 'm', modelIds, expectedModelIds }),
      }),
    );
  }
  expect(
    request.mock.calls.map(([path, init]) => [path, init?.method]),
  ).toEqual([
    ['/team/models', 'GET'],
    ['/team/users', 'GET'],
    ['/team/models', 'PUT'],
    ['/team/models', 'PUT'],
  ]);
  for (const [, init] of request.mock.calls) {
    expect(init).not.toHaveProperty('mode');
    expect(init).toMatchObject({
      redirect: 'error',
      cache: 'no-store',
      headers: { Authorization: 'Bearer test' },
    });
  }
});

it('reloads a stale member grant on conflict before the administrator retries', async () => {
  open();
  fireEvent.click(await screen.findByLabelText('Large (b)'));
  const save = screen.getByRole('button', { name: 'Save: Alice' });
  request
    .mockResolvedValueOnce(
      Response.json({ error: 'conflict' }, { status: 409 }),
    )
    .mockResolvedValueOnce(
      Response.json({
        models: models.map((model) => ({ ...model, actorIds: [] })),
      }),
    );
  fireEvent.click(save);
  expect((await screen.findByRole('alert')).textContent).toContain(
    'Review the updated grants',
  );
  expect(screen.getByLabelText<HTMLInputElement>('Fast (a)').checked).toBe(
    false,
  );
  expect(screen.getByLabelText<HTMLInputElement>('Large (b)').checked).toBe(
    false,
  );
  fireEvent.click(screen.getByLabelText('Large (b)'));
  request.mockResolvedValueOnce(new Response(null, { status: 204 }));
  fireEvent.click(save);
  await screen.findByText('Model access saved for Alice.');
  expect(JSON.parse(String(request.mock.lastCall?.[1]?.body))).toEqual({
    actorId: 'm',
    expectedModelIds: [],
    modelIds: ['b'],
  });
  fireEvent.click(screen.getByLabelText('Large (b)'));
  expect(screen.queryByText('Model access saved for Alice.')).toBeNull();
});

it('explains an empty catalog in Chinese', async () => {
  open([], 'zh-CN');
  await screen.findByText(/请设置 QWEN_TEAM_CHAT_MODELS/);
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('reloads saved grants over unsaved edits when refreshed', async () => {
  open();
  const large = await screen.findByLabelText<HTMLInputElement>('Large (b)');
  fireEvent.click(large);
  expect(large.checked).toBe(true);
  request
    .mockResolvedValueOnce(Response.json({ models }))
    .mockResolvedValueOnce(Response.json({ users }));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() =>
    expect(screen.getByLabelText<HTMLInputElement>('Large (b)').checked).toBe(
      false,
    ),
  );
});

it('keeps edits on failure and reports an expired token on retry', async () => {
  open();
  const large = await screen.findByLabelText<HTMLInputElement>('Large (b)');
  fireEvent.click(large);
  const save = screen.getByText('Save');
  request.mockResolvedValueOnce(new Response('private', { status: 500 }));
  fireEvent.click(save);
  await screen.findByRole('alert');
  expect(screen.queryByText(/private/)).toBeNull();
  expect(large.checked).toBe(true);
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  fireEvent.click(save);
  await waitFor(() => expect(unauthorized).toHaveBeenCalledOnce());
});
