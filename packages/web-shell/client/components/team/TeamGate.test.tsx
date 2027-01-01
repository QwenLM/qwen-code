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
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TeamGate } from './TeamGate';
import type { WebShellLanguage } from '../../i18n';
import { useBrowserAppearance } from '../../themes/useBrowserAppearance';
import { MODE_KEY } from '../../themes/browser-theme';
import {
  getDaemonAuthHeaders,
  getDaemonToken,
  setMemoryDaemonToken,
} from '../../config/daemon';

vi.mock('./TeamLogin', () => ({
  TeamLogin: ({
    bootstrapToken,
    onLogin,
  }: {
    bootstrapToken?: string;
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
      <span data-testid="bootstrap-token">{bootstrapToken ?? 'none'}</span>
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

vi.mock('./TeamWorkspaces', () => ({
  TeamWorkspaces: ({ admin, token }: { admin: boolean; token: string }) => (
    <div>
      {admin ? 'Manage' : 'Discover'}:{token}
    </div>
  ),
}));

vi.mock('./TeamMembers', () => ({
  TeamMembers: () => (
    <div>
      members
      <input aria-label="member draft" />
    </div>
  ),
}));

vi.mock('./TeamModels', () => ({
  TeamModels: ({ token }: { token: string }) => <div>models:{token}</div>,
}));

vi.mock('./TeamUsage', () => ({
  TeamUsage: ({ admin, token }: { admin: boolean; token: string }) => (
    <div>
      usage:{admin ? 'admin' : 'member'}:{token}
    </div>
  ),
}));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setMemoryDaemonToken(undefined);
});

afterEach(() => {
  cleanup();
  setMemoryDaemonToken(undefined);
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function renderGate(language: WebShellLanguage = 'en') {
  const children = vi.fn((token: string) => <div>workspace:{token}</div>);
  render(<TeamGate language={language}>{children}</TeamGate>);
  return children;
}

it('shows assigned workspaces but not the administrator shell or directory to members', () => {
  const children = renderGate();
  fireEvent.click(screen.getByRole('button', { name: 'Member' }));
  expect(screen.getByText('Discover:member-token')).toBeTruthy();
  expect(screen.getByText('usage:member:member-token')).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.queryByText('members')).toBeNull();
  expect(screen.queryByText('models:member-token')).toBeNull();
  expect(children).not.toHaveBeenCalled();
  expect(getDaemonToken()).toBe('member-token');
  expect(getDaemonAuthHeaders()).toEqual({
    Authorization: 'Bearer member-token',
  });
  expect(sessionStorage.length).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
  expect(screen.getByTestId('bootstrap-token')).toBeTruthy();
  expect(getDaemonToken()).toBeUndefined();
});

it('lets an administrator switch between workspaces and account management without remounting either pane', () => {
  const children = renderGate();
  fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
  expect(children).not.toHaveBeenCalled();
  expect(screen.queryByText('workspace:admin-token')).toBeNull();
  expect(screen.getByText('Manage:admin-token')).toBeTruthy();
  expect(screen.getByText('models:admin-token')).toBeTruthy();
  expect(screen.getByText('usage:admin:admin-token')).toBeTruthy();
  const draft = screen.getByLabelText<HTMLInputElement>('member draft');
  fireEvent.change(draft, { target: { value: 'draft_user' } });
  fireEvent.click(screen.getByRole('button', { name: 'Workspaces' }));
  expect(screen.getByText('workspace:admin-token')).toBeTruthy();
  expect(getDaemonToken()).toBe('admin-token');
  expect(draft.closest('[hidden]')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Team & account' }));
  const workspace = screen.getByText('workspace:admin-token');
  expect(workspace.closest('[hidden]')).toBeTruthy();
  expect(screen.getByText('members')).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('member draft')).toBe(draft);
  expect(draft.value).toBe('draft_user');
  expect(children).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Workspaces' }));
  expect(workspace.closest('[hidden]')).toBeNull();
  expect(children).toHaveBeenCalledTimes(1);
});

it('passes the setup-only bootstrap token to the login form', () => {
  render(
    <TeamGate language="en" bootstrapToken="setup-only">
      {() => null}
    </TeamGate>,
  );
  expect(screen.getByTestId('bootstrap-token').textContent).toBe('setup-only');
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
  expect(getDaemonToken()).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledWith(
    '/team/auth/me',
    expect.objectContaining({
      headers: { Authorization: 'Bearer admin-token' },
    }),
  );
});

it.each([403, 500])(
  'keeps the session when the re-check returns transient HTTP %s',
  async (status) => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(null, { status }),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderGate();
    fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Workspaces' }));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(screen.getByText('workspace:admin-token')).toBeTruthy();
    expect(getDaemonToken()).toBe('admin-token');
    expect(fetchMock).toHaveBeenCalledOnce();
  },
);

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

it.each([
  ['zh-TW', '團隊與帳號', '工作區'],
  ['ja', 'チームとアカウント', 'ワークスペース'],
  ['ru', 'Команда и аккаунт', 'Рабочие области'],
  ['ar', 'الفريق والحساب', 'مساحات العمل'],
] as const)(
  'localizes gate navigation for %s',
  (language, accountLabel, workspaceLabel) => {
    render(<TeamGate language={language}>{() => null}</TeamGate>);
    fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
    expect(screen.getByRole('button', { name: accountLabel })).toBeTruthy();
    expect(screen.getByRole('button', { name: workspaceLabel })).toBeTruthy();
  },
);

function AppearanceSwitch() {
  const { chooseMode, choosePreset } = useBrowserAppearance();
  return (
    <>
      <button type="button" onClick={() => chooseMode('light')}>
        Switch light
      </button>
      <button
        type="button"
        onClick={() => choosePreset('light', 'classic-light')}
      >
        Classic light
      </button>
    </>
  );
}

it('updates the gate preset when the workspace changes appearance in the same window', async () => {
  localStorage.setItem(MODE_KEY, 'dark');
  render(<TeamGate language="en">{() => <AppearanceSwitch />}</TeamGate>);
  fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
  fireEvent.click(screen.getByRole('button', { name: 'Workspaces' }));
  const root = document.querySelector('[data-web-shell-gate]');
  expect(root?.getAttribute('data-web-shell-preset')).toBe('qwen-dark');
  fireEvent.click(screen.getByRole('button', { name: 'Switch light' }));
  await waitFor(() => {
    expect(root?.getAttribute('data-web-shell-preset')).toBe('graphite-light');
  });
});

it('updates the gate preset when the workspace changes a preset in the same window', async () => {
  render(<TeamGate language="en">{() => <AppearanceSwitch />}</TeamGate>);
  fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
  fireEvent.click(screen.getByRole('button', { name: 'Workspaces' }));
  const root = document.querySelector('[data-web-shell-gate]');
  expect(root?.getAttribute('data-web-shell-preset')).toBe('graphite-light');
  fireEvent.click(screen.getByRole('button', { name: 'Classic light' }));
  await waitFor(() => {
    expect(root?.getAttribute('data-web-shell-preset')).toBe('classic-light');
  });
});

it('resynchronizes the gate preset on a cross-tab mode change', async () => {
  render(<TeamGate language="en">{() => null}</TeamGate>);
  const root = document.querySelector('[data-web-shell-gate]');
  expect(root?.getAttribute('data-web-shell-preset')).toBe('graphite-light');
  localStorage.setItem(MODE_KEY, 'dark');
  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', { key: MODE_KEY, newValue: 'dark' }),
    );
  });
  await waitFor(() => {
    expect(root?.getAttribute('data-web-shell-preset')).toBe('qwen-dark');
  });
});
