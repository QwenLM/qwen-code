/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import type { ReactNode } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TeamGate } from './TeamGate';

vi.mock('./TeamLogin', () => ({
  TeamLogin: ({
    onLogin,
  }: {
    onLogin: (
      user: {
        actorId: string;
        username: string;
        role: 'ADMIN' | 'MEMBER';
        enabled: boolean;
      },
      token: string,
    ) => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() =>
          onLogin(
            {
              actorId: 'm',
              username: 'alice',
              role: 'MEMBER',
              enabled: true,
            },
            'member-token',
          )
        }
      >
        Member
      </button>
      <button
        type="button"
        onClick={() =>
          onLogin(
            {
              actorId: 'a',
              username: 'admin',
              role: 'ADMIN',
              enabled: true,
            },
            'admin-token',
          )
        }
      >
        Admin
      </button>
    </div>
  ),
  TeamAccount: ({
    user,
    onLogout,
    children,
  }: {
    user: { username: string };
    onLogout: () => void;
    children?: ReactNode;
  }) => (
    <section>
      <span>{user.username}</span>
      <button type="button" onClick={onLogout}>
        Logout
      </button>
      {children}
    </section>
  ),
}));

vi.mock('./TeamMembers', () => ({
  TeamMembers: () => <div>members</div>,
}));

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function renderGate(language: 'en' | 'ar' = 'en') {
  const children = vi.fn((token: string) => <div>workspace:{token}</div>);
  render(<TeamGate language={language}>{children}</TeamGate>);
  return children;
}

it('never mounts workspaces or the member directory for a member session', () => {
  const children = renderGate();
  fireEvent.click(screen.getByRole('button', { name: 'Member' }));
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.queryByText('members')).toBeNull();
  expect(children).not.toHaveBeenCalled();
});

it('lets an administrator switch between workspaces and account management', () => {
  renderGate();
  fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
  fireEvent.click(screen.getByRole('button', { name: 'Workspaces' }));
  expect(screen.getByText('workspace:admin-token')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Team & account' }));
  expect(screen.queryByText('workspace:admin-token')).toBeNull();
  expect(screen.getByText('members')).toBeTruthy();
});

it('returns to sign-in when the session is revoked on focus', async () => {
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 401 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  renderGate();
  fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
  fireEvent.click(screen.getByRole('button', { name: 'Workspaces' }));
  expect(screen.getByText('workspace:admin-token')).toBeTruthy();
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
  });
  expect(screen.queryByText('workspace:admin-token')).toBeNull();
  expect(screen.getByRole('button', { name: 'Admin' })).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledWith(
    '/team/auth/me',
    expect.objectContaining({
      headers: { Authorization: 'Bearer admin-token' },
    }),
  );
});

it('returns to sign-in when the session expires between polls', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 401 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  renderGate();
  fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
  fireEvent.click(screen.getByRole('button', { name: 'Workspaces' }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30000);
  });
  expect(screen.queryByText('workspace:admin-token')).toBeNull();
  expect(screen.getByRole('button', { name: 'Admin' })).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('applies RTL, care mode and appearance attributes on the gate root', () => {
  localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
  renderGate('ar');
  const root = document.querySelector('[data-web-shell-gate]');
  expect(root?.getAttribute('lang')).toBe('ar');
  expect(root?.getAttribute('dir')).toBe('rtl');
  expect(root?.getAttribute('data-web-shell-care-mode')).toBe('true');
  expect(root?.getAttribute('data-web-shell-preset')).toBeTruthy();
  expect(root?.getAttribute('style')).toBeTruthy();
});
