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
import { I18nProvider, type WebShellLanguage } from '../../i18n';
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
  window.sessionStorage.removeItem('qwen-team-setup-token');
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
    const input = screen.getByLabelText('新密码');
    expect(
      document.getElementById(input.getAttribute('aria-describedby')!),
    ).not.toBeNull();
    fill('新密码', password);
    fill('确认密码', password);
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
      needsSetup ? 'New password' : 'Password',
    );
    expect(input.hasAttribute('maxlength')).toBe(false);
    if (!needsSetup) fill('Username', user.username);
    else {
      const describedBy = input.getAttribute('aria-describedby');
      expect(document.getElementById(describedBy!)?.textContent).toBe(
        '12–128 characters',
      );
    }
    const submit = needsSetup ? 'Set password and sign in' : 'Sign in';
    for (const value of [
      '🦊'.repeat(11),
      'a'.repeat(129),
      'a'.repeat(11) + '\ud800',
    ]) {
      fireEvent.change(input, { target: { value } });
      if (needsSetup) {
        fireEvent.change(screen.getByLabelText('Confirm password'), {
          target: { value },
        });
      }
      click(submit);
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe('Password must be 12–128 characters.');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    fireEvent.change(input, { target: { value: unicodePassword } });
    if (needsSetup) {
      fireEvent.change(screen.getByLabelText('Confirm password'), {
        target: { value: unicodePassword },
      });
    }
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

it('requires matching confirmation before setup and exposes the hint by description', async () => {
  const onLogin = vi.fn();
  fetchMock.mockResolvedValueOnce(Response.json({ needsSetup: true }));
  render(
    <I18nProvider language="en">
      <TeamLogin bootstrapToken="bootstrap" onLogin={onLogin} />
    </I18nProvider>,
  );
  await screen.findByRole('heading', { name: 'Set administrator password' });
  const input = screen.getByLabelText('New password');
  const hint = input.getAttribute('aria-describedby');
  expect(document.getElementById(hint!)?.textContent).toBe('12–128 characters');
  expect(screen.getByLabelText('Confirm password')).toBeTruthy();
  fill('New password', 'password-12345');
  fill('Confirm password', 'different-12345');
  click('Set password and sign in');
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Passwords do not match.',
  );
  expect(
    screen.getByLabelText('Confirm password').getAttribute('aria-invalid'),
  ).toBe('true');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(onLogin).not.toHaveBeenCalled();
  fill('Confirm password', 'password-12345');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(
    screen.getByLabelText('Confirm password').getAttribute('aria-invalid'),
  ).toBeNull();
});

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
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user.username, password }),
    }),
  );
  expect(fetchMock.mock.calls.at(-1)?.[1]).not.toHaveProperty('mode');
});

it.each([
  [
    429,
    { error: 'rate_limited' },
    'Too many attempts. Wait a minute and try again.',
  ],
  [
    403,
    { error: 'forbidden' },
    'Request blocked by the origin check. Open the sign-in page from its local address.',
  ],
] as const)(
  'shows a distinct login failure for HTTP %s',
  async (status, payload, message) => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ needsSetup: false }))
      .mockResolvedValueOnce(Response.json(payload, { status }));
    render(
      <I18nProvider language="en">
        <TeamLogin onLogin={vi.fn()} />
      </I18nProvider>,
    );
    await screen.findByRole('heading', { name: 'Team sign in' });
    fill('Username', user.username);
    fill('Password', password);
    click('Sign in');
    expect((await screen.findByRole('alert')).textContent).toBe(message);
  },
);

it('shows setup completion distinctly from a generic setup failure', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ needsSetup: true }))
    .mockResolvedValueOnce(
      Response.json({ error: 'conflict' }, { status: 409 }),
    );
  render(
    <I18nProvider language="en">
      <TeamLogin bootstrapToken="bootstrap" onLogin={vi.fn()} />
    </I18nProvider>,
  );
  await screen.findByRole('heading', { name: 'Set administrator password' });
  fill('New password', password);
  fill('Confirm password', password);
  click('Set password and sign in');
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Setup is already complete. Sign in instead.',
  );
  expect(screen.getByRole('heading', { name: 'Team sign in' })).toBeTruthy();
  expect(screen.getByLabelText('Username')).toBeTruthy();
  expect(screen.queryByLabelText('New password')).toBeNull();
});

it.each([
  ['zh-TW', '設定管理員密碼', '確認密碼', '設定並登入'],
  ['ja', '管理者パスワードを設定', 'パスワードの確認', '設定してサインイン'],
  [
    'ru',
    'Задать пароль администратора',
    'Подтвердите пароль',
    'Задать пароль и войти',
  ],
  [
    'ar',
    'تعيين كلمة مرور المدير',
    'تأكيد كلمة المرور',
    'تعيين كلمة المرور وتسجيل الدخول',
  ],
] as const)(
  'localizes the setup form for %s',
  async (language: WebShellLanguage, heading, confirm, submit) => {
    fetchMock.mockResolvedValueOnce(Response.json({ needsSetup: true }));
    render(
      <I18nProvider language={language}>
        <TeamLogin bootstrapToken="bootstrap" onLogin={vi.fn()} />
      </I18nProvider>,
    );
    await screen.findByRole('heading', { name: heading });
    expect(screen.getByLabelText(confirm)).toBeTruthy();
    expect(screen.getByRole('button', { name: submit })).toBeTruthy();
  },
);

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
      fill('New password', 'b'.repeat(12));
      fill('Confirm password', 'b'.repeat(12));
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
  fill('New password', 'b'.repeat(12));
  fill('Confirm password', 'b'.repeat(12));
  click('Save and sign out');
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Current password is incorrect.',
  );
  expect(onLogout).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  vi.stubGlobal('confirm', vi.fn().mockReturnValue(true));
  click('Change password');
  expect(screen.queryByRole('alert')).toBeNull();
  click('Change password');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('clears a persisted setup token once setup completes or is no longer needed', async () => {
  const key = 'qwen-team-setup-token';
  window.sessionStorage.setItem(key, 'setup-only');
  fetchMock.mockResolvedValueOnce(Response.json({ needsSetup: false }));
  render(
    <I18nProvider language="en">
      <TeamLogin bootstrapToken="setup-only" onLogin={vi.fn()} />
    </I18nProvider>,
  );
  await screen.findByRole('heading', { name: 'Team sign in' });
  expect(window.sessionStorage.getItem(key)).toBeNull();

  cleanup();
  fetchMock.mockReset();
  window.sessionStorage.setItem(key, 'setup-only');
  const onLogin = vi.fn();
  fetchMock
    .mockResolvedValueOnce(Response.json({ needsSetup: true }))
    .mockResolvedValueOnce(Response.json({ user, token }));
  render(
    <I18nProvider language="en">
      <TeamLogin bootstrapToken="setup-only" onLogin={onLogin} />
    </I18nProvider>,
  );
  await screen.findByRole('heading', { name: 'Set administrator password' });
  fill('New password', password);
  fill('Confirm password', password);
  click('Set password and sign in');
  await waitFor(() => expect(onLogin).toHaveBeenCalledWith(user, token));
  expect(window.sessionStorage.getItem(key)).toBeNull();
});

it('asks before discarding typed password fields when collapsing the form', () => {
  const confirm = vi.fn().mockReturnValue(false);
  vi.stubGlobal('confirm', confirm);
  render(
    <I18nProvider language="en">
      <TeamAccount user={user} token={token} onLogout={vi.fn()} />
    </I18nProvider>,
  );
  click('Change password');
  fill('New password', 'draft-password');
  click('Change password');
  expect(confirm).toHaveBeenCalledWith(
    'Closing the password form will discard the fields you entered. Continue?',
  );
  expect(screen.getByLabelText<HTMLInputElement>('New password').value).toBe(
    'draft-password',
  );
  confirm.mockReturnValue(true);
  click('Change password');
  expect(screen.queryByLabelText('New password')).toBeNull();
});

it('requires matching confirmation before changing the password', async () => {
  const onLogout = vi.fn();
  render(
    <I18nProvider language="en">
      <TeamAccount user={user} token={token} onLogout={onLogout} />
    </I18nProvider>,
  );
  click('Change password');
  fill('Current password', password);
  fill('New password', 'b'.repeat(12));
  fill('Confirm password', 'c'.repeat(12));
  click('Save and sign out');
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Passwords do not match.',
  );
  expect(
    screen.getByLabelText('Confirm password').getAttribute('aria-invalid'),
  ).toBe('true');
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onLogout).not.toHaveBeenCalled();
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

it('checks all password fields by code point without truncating either', async () => {
  const onLogout = vi.fn();
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  render(
    <I18nProvider language="en">
      <TeamAccount user={user} token={token} onLogout={onLogout} />
    </I18nProvider>,
  );
  click('Change password');
  const next = '🦊'.repeat(128);
  for (const label of [
    'Current password',
    'New password',
    'Confirm password',
  ]) {
    expect(screen.getByLabelText(label).hasAttribute('maxlength')).toBe(false);
  }
  fill('Current password', '🦊'.repeat(11));
  fill('New password', password);
  fill('Confirm password', password);
  click('Save and sign out');
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Password must be 12–128 characters.',
  );
  expect(
    screen.getByLabelText('Current password').getAttribute('aria-invalid'),
  ).toBe('true');
  expect(fetchMock).not.toHaveBeenCalled();
  fill('Current password', unicodePassword);
  fill('New password', next);
  fill('Confirm password', next);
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
    fill('New password', 'a'.repeat(length));
    fill('Confirm password', 'a'.repeat(length));
    click('Save and sign out');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Password must be 12–128 characters.',
    );
    expect(
      screen.getByLabelText('New password').getAttribute('aria-invalid'),
    ).toBe('true');
    expect(fetchMock).not.toHaveBeenCalled();
  }
  const next = 'b'.repeat(128);
  fill('New password', next);
  fill('Confirm password', next);
  click('Save and sign out');
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Current password is incorrect.',
  );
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
