/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { StrictMode } from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TeamAccount, TeamLogin, type TeamUser } from './TeamLogin';

const user: TeamUser = {
  actorId: 'a1',
  username: 'alice',
  role: 'ADMIN',
  enabled: true,
};
const password = ' test pass! ';
const token = 'test-session';
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

function fill(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

it.each([undefined, 'bootstrap'])(
  'sets up with a manual or supplied token (%s)',
  async (bootstrapToken) => {
    const onLogin = vi.fn();
    fetchMock
      .mockResolvedValueOnce(Response.json({ needsSetup: true }))
      .mockResolvedValueOnce(Response.json({ user, token }));
    render(
      <I18nProvider language="zh-CN">
        <TeamLogin bootstrapToken={bootstrapToken} onLogin={onLogin} />
      </I18nProvider>,
    );
    await screen.findByRole('heading', { name: '设置管理员密码' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/team/auth/status',
      expect.objectContaining({ method: 'GET', headers: {} }),
    );
    if (bootstrapToken)
      expect(screen.queryByLabelText('初始化令牌')).toBeNull();
    else fill('初始化令牌', 'bootstrap');
    fill(/新密码/, password);
    click('设置并登录');
    await waitFor(() => expect(onLogin).toHaveBeenCalledWith(user, token));
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/team/auth/setup',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer bootstrap',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ password }),
      }),
    );
  },
);

const unicodePassword = 'a'.repeat(48) + '🦊'.repeat(42);

it.each([true, false])(
  'submits all 90 code points (132 UTF-16 units) for setup=%s',
  async (needsSetup) => {
    const onLogin = vi.fn();
    fetchMock
      .mockResolvedValueOnce(Response.json({ needsSetup }))
      .mockResolvedValueOnce(Response.json({ user, token }));
    render(
      <I18nProvider language="en">
        <TeamLogin bootstrapToken="bootstrap" onLogin={onLogin} />
      </I18nProvider>,
    );
    const input = await screen.findByLabelText<HTMLInputElement>(
      needsSetup ? /^New password/ : 'Password',
    );
    expect(input.hasAttribute('maxlength')).toBe(false);
    if (!needsSetup) fill('Username', user.username);
    const submit = needsSetup ? 'Set password and sign in' : 'Sign in';
    for (const value of [
      '🦊'.repeat(11),
      'a'.repeat(129),
      'a'.repeat(11) + '\ud800',
    ]) {
      fireEvent.change(input, { target: { value } });
      click(submit);
      await screen.findByRole('alert');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    fireEvent.change(input, { target: { value: unicodePassword } });
    click(submit);
    await waitFor(() => expect(onLogin).toHaveBeenCalledWith(user, token));
    expect(fetchMock).toHaveBeenLastCalledWith(
      needsSetup ? '/team/auth/setup' : '/team/auth/login',
      expect.objectContaining({
        body: JSON.stringify({
          ...(!needsSetup && { username: user.username }),
          password: unicodePassword,
        }),
      }),
    );
  },
);

it('retries status and never sends the bootstrap token on login', async () => {
  const onLogin = vi.fn();
  fetchMock
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ needsSetup: false }))
    .mockResolvedValueOnce(
      Response.json({ error: 'invalid_credentials' }, { status: 401 }),
    )
    .mockResolvedValueOnce(Response.json({ user, token }));
  render(
    <I18nProvider language="en">
      <TeamLogin bootstrapToken="bootstrap" onLogin={onLogin} />
    </I18nProvider>,
  );
  await screen.findByRole('alert');
  click('Retry');
  await screen.findByLabelText('Username');
  fill('Username', user.username);
  fill('Password', password);
  click('Sign in');
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Sign-in failed. Check your username and password.',
  );
  expect(onLogin).not.toHaveBeenCalled();
  click('Sign in');
  await waitFor(() => expect(onLogin).toHaveBeenCalledWith(user, token));
  expect(fetchMock).toHaveBeenLastCalledWith(
    '/team/auth/login',
    expect.objectContaining({
      method: 'POST',
      mode: 'same-origin',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user.username, password }),
    }),
  );
});

it('shows the account and management entry and signs out with the session token', async () => {
  const onLogout = vi.fn();
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  render(
    <StrictMode>
      <I18nProvider language="en">
        <TeamAccount user={user} token={token} onLogout={onLogout}>
          <button>Manage</button>
        </TeamAccount>
      </I18nProvider>
    </StrictMode>,
  );
  screen.getByText('alice · Administrator');
  screen.getByRole('button', { name: 'Manage' });
  click('Sign out');
  await waitFor(() => expect(onLogout).toHaveBeenCalledTimes(1));
  expect(fetchMock).toHaveBeenCalledWith(
    '/team/auth/logout',
    expect.objectContaining({
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
});

it.each(['logout', 'password'] as const)(
  'clears the local session when %s receives 401',
  async (action) => {
    const onLogout = vi.fn();
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: 'invalid_credentials' }, { status: 401 }),
    );
    render(
      <I18nProvider language="en">
        <TeamAccount user={user} token={token} onLogout={onLogout} />
      </I18nProvider>,
    );
    if (action === 'logout') {
      click('Sign out');
    } else {
      click('Change password');
      fill('Current password', password);
      fill(/^New password/, 'b'.repeat(12));
      click('Save and sign out');
    }
    await waitFor(() => expect(onLogout).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

it('shows an alert instead of signing out when the current password is wrong', async () => {
  const onLogout = vi.fn();
  fetchMock.mockResolvedValueOnce(
    Response.json({ error: 'invalid_password' }, { status: 400 }),
  );
  render(
    <I18nProvider language="en">
      <TeamAccount user={user} token={token} onLogout={onLogout} />
    </I18nProvider>,
  );
  click('Change password');
  fill('Current password', password);
  fill(/^New password/, 'b'.repeat(12));
  click('Save and sign out');
  await screen.findByRole('alert');
  expect(onLogout).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('clears the local session when the logout request fails offline', async () => {
  const onLogout = vi.fn();
  fetchMock.mockRejectedValueOnce(new Error('offline'));
  render(
    <I18nProvider language="en">
      <TeamAccount user={user} token={token} onLogout={onLogout} />
    </I18nProvider>,
  );
  click('Sign out');
  await waitFor(() => expect(onLogout).toHaveBeenCalledOnce());
  expect(screen.queryByRole('alert')).toBeNull();
});

it('blocks duplicate sign-out and ignores completion after unmount', async () => {
  const onLogout = vi.fn();
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const { unmount } = render(
    <I18nProvider language="zh-CN">
      <TeamAccount
        user={{ ...user, role: 'MEMBER' }}
        token={token}
        onLogout={onLogout}
      />
    </I18nProvider>,
  );
  screen.getByText('alice · 成员');
  click('退出登录');
  click('退出登录');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  unmount();
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(onLogout).not.toHaveBeenCalled();
});

it('checks both password fields by code point without truncating either', async () => {
  const onLogout = vi.fn();
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  render(
    <I18nProvider language="en">
      <TeamAccount user={user} token={token} onLogout={onLogout} />
    </I18nProvider>,
  );
  click('Change password');
  const next = '🦊'.repeat(128);
  for (const label of ['Current password', /^New password/]) {
    expect(screen.getByLabelText(label).hasAttribute('maxlength')).toBe(false);
  }
  fill('Current password', '🦊'.repeat(11));
  fill(/New password/, password);
  click('Save and sign out');
  await screen.findByRole('alert');
  expect(fetchMock).not.toHaveBeenCalled();
  fill('Current password', unicodePassword);
  fill(/New password/, next);
  click('Save and sign out');
  await waitFor(() => expect(onLogout).toHaveBeenCalledOnce());
  expect(fetchMock).toHaveBeenCalledWith(
    '/team/auth/password',
    expect.objectContaining({
      body: JSON.stringify({
        currentPassword: unicodePassword,
        password: next,
      }),
    }),
  );
});

it('validates password length and signs out only after a successful password change', async () => {
  const onLogout = vi.fn();
  fetchMock
    .mockResolvedValueOnce(
      Response.json({ error: 'invalid_password' }, { status: 400 }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  render(
    <I18nProvider language="en">
      <TeamAccount user={user} token={token} onLogout={onLogout} />
    </I18nProvider>,
  );
  click('Change password');
  fill('Current password', password);
  for (const length of [11, 129]) {
    fill(/New password/, 'a'.repeat(length));
    click('Save and sign out');
    await screen.findByRole('alert');
    expect(fetchMock).not.toHaveBeenCalled();
  }
  const next = 'b'.repeat(128);
  fill(/New password/, next);
  click('Save and sign out');
  await screen.findByRole('alert');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(onLogout).not.toHaveBeenCalled();
  click('Save and sign out');
  await waitFor(() => expect(onLogout).toHaveBeenCalledTimes(1));
  expect(fetchMock).toHaveBeenLastCalledWith(
    '/team/auth/password',
    expect.objectContaining({
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ currentPassword: password, password: next }),
    }),
  );
});
