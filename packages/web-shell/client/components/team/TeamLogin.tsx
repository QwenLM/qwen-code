/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { readTeamPassword } from './team-password';
import styles from './TeamLogin.module.css';

export type TeamUser = {
  actorId: string;
  username: string;
  role: 'ADMIN' | 'MEMBER';
  enabled: boolean;
};

class TeamRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request(
  action: 'status' | 'login' | 'setup' | 'password' | 'logout',
  signal: AbortSignal,
  body?: Record<string, string>,
  token?: string,
) {
  const response = await fetch(`/team/auth/${action}`, {
    method:
      action === 'status' ? 'GET' : action === 'password' ? 'PUT' : 'POST',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal,
    headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const { error } = await response.json();
    throw new TeamRequestError(error, response.status);
  }
  return response;
}

function useAuthAction() {
  const zh = useI18n().language.startsWith('zh');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (pending.current) return;
    pending.current = new AbortController();
    setBusy(true);
    setFailed(false);
    try {
      await action(pending.current.signal);
    } catch {
      setFailed(true);
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }
  return { zh, busy, failed, run };
}

function PasswordField({ current = false }: { current?: boolean }) {
  const zh = useI18n().language.startsWith('zh');
  const hint = useId();
  return (
    <label>
      {current
        ? zh
          ? '当前密码'
          : 'Current password'
        : zh
          ? '新密码'
          : 'New password'}
      <Input
        name={current ? 'currentPassword' : 'password'}
        type="password"
        autoComplete={current ? 'current-password' : 'new-password'}
        required
        aria-describedby={current ? undefined : hint}
      />
      {!current && (
        <small id={hint}>{zh ? '12–128 个字符' : '12–128 characters'}</small>
      )}
    </label>
  );
}

export function TeamLogin({
  bootstrapToken,
  onLogin,
}: {
  bootstrapToken?: string;
  onLogin: (user: TeamUser, token: string) => void;
}) {
  const { zh, busy, failed, run } = useAuthAction();
  const [setup, setSetup] = useState<boolean>();
  const [retry, setRetry] = useState(0);
  const [statusFailed, setStatusFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setStatusFailed(false);
    void request('status', signal)
      .then((response) => response.json())
      .then(({ needsSetup }) => {
        if (typeof needsSetup !== 'boolean') throw new Error();
        if (!signal.aborted) setSetup(needsSetup);
      })
      .catch(() => {
        if (!signal.aborted) setStatusFailed(true);
      });
    return () => controller.abort();
  }, [retry]);

  if (setup === undefined) {
    return (
      <div className={styles.login}>
        {statusFailed ? (
          <>
            <p role="alert">
              {zh
                ? '无法获取团队登录状态。'
                : 'Could not load team sign-in status.'}
            </p>
            <Button onClick={() => setRetry(retry + 1)}>
              {zh ? '重试' : 'Retry'}
            </Button>
          </>
        ) : (
          <p role="status">
            {zh ? '正在检查登录状态…' : 'Checking sign-in status…'}
          </p>
        )}
      </div>
    );
  }

  const bootstrap = bootstrapToken?.trim();
  return (
    <form
      className={`${styles.login} ${styles.form}`}
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const password = readTeamPassword(event.currentTarget);
        const username = String(data.get('username') ?? '').trim();
        const key =
          bootstrap || String(data.get('bootstrapToken') ?? '').trim();
        void run(async (signal) => {
          if (!(setup ? key : username) || !password) throw new Error();
          const response = setup
            ? await request('setup', signal, { password }, key)
            : await request('login', signal, { username, password });
          const { user, token } = await response.json();
          if (!user?.actorId || !token) throw new Error();
          if (!signal.aborted) onLogin(user, token);
        });
      }}
    >
      <h1 className="text-lg font-semibold">
        {setup
          ? zh
            ? '设置管理员密码'
            : 'Set administrator password'
          : zh
            ? '团队登录'
            : 'Team sign in'}
      </h1>
      {setup ? (
        !bootstrap && (
          <label>
            {zh ? '初始化令牌' : 'Bootstrap token'}
            <Input
              type="password"
              autoComplete="off"
              name="bootstrapToken"
              required
            />
          </label>
        )
      ) : (
        <label>
          {zh ? '用户名' : 'Username'}
          <Input name="username" autoComplete="username" required />
        </label>
      )}
      {setup ? (
        <PasswordField />
      ) : (
        <label>
          {zh ? '密码' : 'Password'}
          <Input
            name="password"
            type="password"
            autoComplete="current-password"
            required
          />
        </label>
      )}
      {failed && (
        <p role="alert">
          {setup
            ? zh
              ? '设置失败，请检查初始化令牌和密码。'
              : 'Setup failed. Check your bootstrap token and password.'
            : zh
              ? '登录失败，请检查用户名和密码。'
              : 'Sign-in failed. Check your username and password.'}
        </p>
      )}
      <Button type="submit" disabled={busy}>
        {busy
          ? zh
            ? '请稍候…'
            : 'Please wait…'
          : setup
            ? zh
              ? '设置并登录'
              : 'Set password and sign in'
            : zh
              ? '登录'
              : 'Sign in'}
      </Button>
    </form>
  );
}

export function TeamAccount({
  user,
  token,
  onLogout,
  children,
}: {
  user: TeamUser;
  token: string;
  onLogout: () => void;
  children?: ReactNode;
}) {
  const { zh, busy, failed, run } = useAuthAction();
  const [editing, setEditing] = useState(false);
  const role =
    user.role === 'ADMIN'
      ? zh
        ? '管理员'
        : 'Administrator'
      : zh
        ? '成员'
        : 'Member';
  return (
    <section
      className={styles.account}
      aria-label={zh ? '团队账户' : 'Team account'}
    >
      <strong>
        {user.username} · {role}
      </strong>
      {children}
      <Button
        type="button"
        className={styles.action}
        variant="outline"
        disabled={busy}
        aria-expanded={editing}
        onClick={() => setEditing(!editing)}
      >
        {zh ? '修改密码' : 'Change password'}
      </Button>
      <Button
        type="button"
        className={styles.action}
        variant="outline"
        disabled={busy}
        onClick={() =>
          void run(async (signal) => {
            try {
              await request('logout', signal, undefined, token);
            } catch (error) {
              if (error instanceof TeamRequestError && error.status === 401) {
                if (!signal.aborted) onLogout();
                return;
              }
              throw error;
            }
            if (!signal.aborted) onLogout();
          })
        }
      >
        {zh ? '退出登录' : 'Sign out'}
      </Button>
      {editing && (
        <form
          className={styles.form}
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            const currentPassword = readTeamPassword(
              event.currentTarget,
              'currentPassword',
            );
            const password = readTeamPassword(event.currentTarget);
            void run(async (signal) => {
              if (!currentPassword || !password) throw new Error();
              try {
                const response = await request(
                  'password',
                  signal,
                  { currentPassword, password },
                  token,
                );
                if (response.status !== 204) throw new Error();
              } catch (error) {
                if (error instanceof TeamRequestError && error.status === 401) {
                  if (!signal.aborted) onLogout();
                  return;
                }
                throw error;
              }
              if (!signal.aborted) onLogout();
            });
          }}
        >
          <PasswordField current />
          <PasswordField />
          <Button type="submit" disabled={busy}>
            {zh ? '保存并退出登录' : 'Save and sign out'}
          </Button>
        </form>
      )}
      {failed && (
        <p role="alert">
          {zh
            ? '操作失败，请检查账户信息后重试。'
            : 'Request failed. Check your account details and try again.'}
        </p>
      )}
    </section>
  );
}
