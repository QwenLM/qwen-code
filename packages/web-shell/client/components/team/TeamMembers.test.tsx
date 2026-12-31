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
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { TeamMembers } from './TeamMembers';

const admin = { actorId: 'a', username: 'admin', role: 'ADMIN', enabled: true };
const member = {
  actorId: 'b',
  username: 'bob_2-x',
  role: 'MEMBER',
  enabled: true,
};
const secret = 'test-password';
const request = vi.fn<typeof fetch>();
const unauthorized = vi.fn();

function panel(token = 'test', language: WebShellLanguage = 'en') {
  return (
    <I18nProvider language={language}>
      <TeamMembers token={token} onUnauthorized={unauthorized} />
    </I18nProvider>
  );
}

function button(name: string) {
  return screen.getByRole('button', { name });
}

function enter(label: RegExp, value: string) {
  const input = screen.getByLabelText<HTMLInputElement>(label);
  fireEvent.change(input, { target: { value } });
  return input;
}

async function mount() {
  vi.stubGlobal('fetch', request);
  request.mockResolvedValueOnce(Response.json({ users: [admin, member] }));
  const view = render(panel());
  await screen.findByText(member.username);
  return view;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('lists users, protects the administrator and creates a member with valid credentials', async () => {
  await mount();
  expect(screen.getByRole('list')).toBeTruthy();
  const usernameField = screen.getByLabelText('Username');
  const nameHint = document.getElementById(
    usernameField.getAttribute('aria-describedby')!,
  );
  expect(nameHint?.textContent).toContain('1–32 characters');
  expect(request).toHaveBeenCalledWith(
    '/team/users',
    expect.objectContaining({
      method: 'GET',
      headers: { Authorization: 'Bearer test' },
    }),
  );
  expect(screen.queryByRole('button', { name: /admin/i })).toBeNull();
  for (const invalid of ['Bob', '1bob', 'b.ob', 'a'.repeat(33)]) {
    expect(enter(/^Username/, invalid).checkValidity()).toBe(false);
  }
  const username = enter(/^Username/, 'c-3_d');
  expect(username.checkValidity()).toBe(true);
  for (const invalid of ['x'.repeat(11), 'x'.repeat(129)]) {
    enter(/^New password/, invalid);
    fireEvent.click(button('Create member'));
    expect(request).toHaveBeenCalledTimes(1);
  }
  const password = enter(/^New password/, secret);
  request.mockResolvedValueOnce(
    Response.json(
      { user: { ...member, actorId: 'c', username: username.value } },
      { status: 201 },
    ),
  );
  fireEvent.click(button('Create member'));
  await screen.findByText('c-3_d');
  expect(request).toHaveBeenLastCalledWith(
    '/team/users',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ username: 'c-3_d', password: secret }),
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
      },
    }),
  );
  expect(password.value).toBe('');
});

it('focuses the reset field and clears the password on cancel and on 204', async () => {
  await mount();
  const trigger = button('Reset password: bob_2-x');
  fireEvent.click(trigger);
  expect(enter(/^New password/, secret)).toBe(document.activeElement);
  fireEvent.click(button('Cancel'));
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  expect(screen.queryByDisplayValue(secret)).toBeNull();
  enter(/^New password/, secret);
  request.mockResolvedValueOnce(new Response(null, { status: 204 }));
  fireEvent.click(button('Reset password'));
  await screen.findByText('Password reset for bob_2-x.');
  expect(screen.queryByDisplayValue(secret)).toBeNull();
  expect(request).toHaveBeenLastCalledWith(
    '/team/users/b/reset-password',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ password: secret }),
    }),
  );
});

it('associates reset mode with the selected member and password hint', async () => {
  await mount();
  fireEvent.click(button('Reset password: bob_2-x'));
  const input = screen.getByLabelText('New password');
  const described = input
    .getAttribute('aria-describedby')!
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
  expect(described).toContain('Reset password: bob_2-x');
  expect(described).toContain('12–128 characters');
});

it('marks the offending password field and clears the error on edit', async () => {
  await mount();
  enter(/^Username/, 'alice');
  const password = enter(/^New password/, 'x'.repeat(11));
  fireEvent.click(button('Create member'));
  await screen.findByRole('alert');
  expect(password.getAttribute('aria-invalid')).toBe('true');
  fireEvent.change(password, { target: { value: secret } });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(password.getAttribute('aria-invalid')).toBeNull();
});

it('asks before discarding create fields when switching to reset mode', async () => {
  const confirm = vi.fn().mockReturnValue(false);
  vi.stubGlobal('confirm', confirm);
  await mount();
  const username = enter(/^Username/, 'draft_user');
  const password = enter(/^New password/, secret);
  fireEvent.click(button('Reset password: bob_2-x'));
  expect(confirm).toHaveBeenCalledOnce();
  expect(username.value).toBe('draft_user');
  expect(password.value).toBe(secret);
  confirm.mockReturnValue(true);
  fireEvent.click(button('Reset password: bob_2-x'));
  expect(screen.queryByLabelText('Username')).toBeNull();
  expect(screen.getByText('Reset password: bob_2-x')).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('New password').value).toBe(
    '',
  );
});

it.each([false, true])(
  'preserves a 132-unit Unicode password for reset=%s',
  async (reset) => {
    await mount();
    if (reset) fireEvent.click(button('Reset password: bob_2-x'));
    else enter(/^Username/, 'alice');
    const submit = button(reset ? 'Reset password' : 'Create member');
    for (const value of ['🦊'.repeat(11), 'a'.repeat(129)]) {
      const input = enter(/^New password/, value);
      expect(input.hasAttribute('maxlength')).toBe(false);
      fireEvent.click(submit);
      expect(request).toHaveBeenCalledTimes(1);
    }
    const password = 'a'.repeat(48) + '🦊'.repeat(42);
    enter(/^New password/, password);
    request.mockResolvedValueOnce(
      reset
        ? new Response(null, { status: 204 })
        : Response.json({
            user: { ...member, actorId: 'c', username: 'alice' },
          }),
    );
    fireEvent.click(submit);
    await screen.findByText(
      reset ? 'Password reset for bob_2-x.' : 'Created alice.',
    );
    expect(request).toHaveBeenLastCalledWith(
      reset ? '/team/users/b/reset-password' : '/team/users',
      expect.objectContaining({
        body: JSON.stringify(
          reset ? { password } : { username: 'alice', password },
        ),
      }),
    );
  },
);

it('reports a full team directory distinctly from a username conflict', async () => {
  await mount();
  enter(/^Username/, 'carol');
  enter(/^New password/, secret);
  request.mockResolvedValueOnce(
    Response.json({ error: 'state_full' }, { status: 507 }),
  );
  fireEvent.click(button('Create member'));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Member limit reached');
  expect(alert.textContent).not.toContain('User conflict');
});

it('only changes enabled state on success and reports expired authorization', async () => {
  await mount();
  const disable = button('Disable: bob_2-x');
  request.mockResolvedValueOnce(
    Response.json({ error: 'private_error' }, { status: 403 }),
  );
  fireEvent.click(disable);
  expect((await screen.findByRole('alert')).textContent).not.toContain(
    'private_error',
  );
  for (const enabled of [false, true]) {
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    fireEvent.click(disable);
    await screen.findByRole('button', {
      name: enabled ? 'Disable: bob_2-x' : 'Enable: bob_2-x',
    });
    expect(request).toHaveBeenLastCalledWith(
      '/team/users/b',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ enabled }),
      }),
    );
  }
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  fireEvent.click(disable);
  await waitFor(() => expect(unauthorized).toHaveBeenCalledTimes(1));
});

it.each([
  ['zh-TW', '團隊成員', '重新整理', '重設密碼'],
  ['ar', 'أعضاء الفريق', 'تحديث', 'إعادة تعيين كلمة المرور'],
] as const)(
  'localizes member management for %s',
  async (language, heading, refresh, reset) => {
    vi.stubGlobal('fetch', request);
    request.mockResolvedValueOnce(Response.json({ users: [admin, member] }));
    render(panel('test', language));
    expect(await screen.findByRole('heading', { name: heading })).toBeTruthy();
    expect(button(refresh)).toBeTruthy();
    expect(button(`${reset}: bob_2-x`)).toBeTruthy();
  },
);

it('discards old credentials on token change and retries in Chinese', async () => {
  const view = await mount();
  enter(/^New password/, secret);
  request.mockImplementationOnce(() => new Promise(() => {}));
  fireEvent.click(button('Refresh'));
  const signal = request.mock.calls[1][1]?.signal;
  request.mockRejectedValueOnce(new Error());
  view.rerender(panel('next', 'zh-CN'));
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByDisplayValue(secret)).toBeNull();
  expect(screen.queryByText(member.username)).toBeNull();
  await screen.findByRole('alert');
  request.mockResolvedValueOnce(Response.json({ users: [] }));
  fireEvent.click(button('刷新'));
  await screen.findByText('暂无成员');
  expect(request.mock.calls.at(-1)?.[1]?.headers).toEqual({
    Authorization: 'Bearer next',
  });
  expect(request.mock.calls.at(-1)?.[1]).not.toHaveProperty('mode');
});
