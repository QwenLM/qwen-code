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
import { getTeamCopy, type TeamCopy } from './team-copy';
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

type AuthFailure =
  | 'invalid'
  | 'password'
  | 'rate'
  | 'conflict'
  | 'origin'
  | 'generic';

async function request(
  action: 'status' | 'login' | 'setup' | 'password' | 'logout',
  signal: AbortSignal,
  body?: Record<string, string>,
  token?: string,
) {
  const response = await fetch(`/team/auth/${action}`, {
    method:
      action === 'status' ? 'GET' : action === 'password' ? 'PUT' : 'POST',
    // Keep the default fetch mode: under Referrer-Policy: no-referrer,
    // WebKit sends Origin: null for mode: 'same-origin' but the real origin
    // for default mode, and team auth rejects null origins.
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
  const language = useI18n().language;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AuthFailure>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (pending.current) return;
    pending.current = new AbortController();
    setBusy(true);
    setFailure(undefined);
    try {
      await action(pending.current.signal);
    } catch (error) {
      if (error instanceof TeamRequestError) {
        if (error.status === 429) setFailure('rate');
        else if (error.status === 409) setFailure('conflict');
        else if (error.status === 403) setFailure('origin');
        else if (error.status === 401) setFailure('invalid');
        else if (error.message === 'invalid_password') setFailure('password');
        else setFailure('generic');
      } else {
        setFailure('generic');
      }
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }
  return { language, busy, failure, run };
}

function loginFailureMessage(
  failure: AuthFailure | undefined,
  setup: boolean,
  copy: TeamCopy,
) {
  if (failure === 'rate') return copy.login.rateLimited;
  if (failure === 'origin') return copy.login.originBlocked;
  if (failure === 'conflict' && setup) return copy.login.setupComplete;
  return setup ? copy.login.setupFailed : copy.login.signInFailed;
}

function accountFailureMessage(
  failure: AuthFailure | undefined,
  copy: TeamCopy,
) {
  if (failure === 'password') return copy.account.wrongPassword;
  if (failure === 'rate') return copy.account.rateLimited;
  if (failure === 'origin') return copy.account.originBlocked;
  return copy.account.failed;
}

function PasswordField({
  current = false,
  confirm = false,
  variant = 'login',
}: {
  current?: boolean;
  confirm?: boolean;
  variant?: 'login' | 'account';
}) {
  const copy = getTeamCopy(useI18n().language);
  const id = useId();
  const hint = useId();
  const strings =
    variant === 'account'
      ? {
          current: copy.account.currentPassword,
          next: copy.account.newPassword,
          confirm: copy.account.confirmPassword,
          hint: copy.account.passwordHint,
        }
      : {
          current: copy.login.currentPassword,
          next: copy.login.newPassword,
          confirm: copy.login.confirmPassword,
          hint: copy.login.passwordHint,
        };
  return (
    <div className={styles.field}>
      <label htmlFor={id}>
        {current ? strings.current : confirm ? strings.confirm : strings.next}
      </label>
      <Input
        id={id}
        name={
          current ? 'currentPassword' : confirm ? 'confirmPassword' : 'password'
        }
        type="password"
        autoComplete={current ? 'current-password' : 'new-password'}
        required
        aria-describedby={current ? undefined : hint}
      />
      {!current && (
        <small id={hint} className="text-muted-foreground">
          {strings.hint}
        </small>
      )}
    </div>
  );
}

export function TeamLogin({
  bootstrapToken,
  onLogin,
}: {
  bootstrapToken?: string;
  onLogin: (user: TeamUser, token: string) => void;
}) {
  const { language, busy, failure, run } = useAuthAction();
  const copy = getTeamCopy(language);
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
            <p role="alert">{copy.login.statusFailed}</p>
            <Button onClick={() => setRetry(retry + 1)}>
              {copy.login.retry}
            </Button>
          </>
        ) : (
          <p role="status">{copy.login.checking}</p>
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
        const form = event.currentTarget;
        const data = new FormData(form);
        const password = readTeamPassword(form);
        const confirmPassword = setup
          ? readTeamPassword(form, 'confirmPassword')
          : undefined;
        const username = String(data.get('username') ?? '').trim();
        const key =
          bootstrap || String(data.get('bootstrapToken') ?? '').trim();
        void run(async (signal) => {
          if (
            !(setup ? key : username) ||
            !password ||
            (setup && confirmPassword !== password)
          ) {
            throw new Error();
          }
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
        {setup ? copy.login.setupHeading : copy.login.signInHeading}
      </h1>
      {setup ? (
        !bootstrap && (
          <div className={styles.field}>
            <label htmlFor="team-bootstrap-token">{copy.login.bootstrap}</label>
            <Input
              id="team-bootstrap-token"
              type="password"
              autoComplete="off"
              name="bootstrapToken"
              required
            />
          </div>
        )
      ) : (
        <div className={styles.field}>
          <label htmlFor="team-username">{copy.login.username}</label>
          <Input
            id="team-username"
            name="username"
            autoComplete="username"
            required
          />
        </div>
      )}
      {setup ? (
        <>
          <PasswordField />
          <PasswordField confirm />
        </>
      ) : (
        <div className={styles.field}>
          <label htmlFor="team-password">{copy.login.password}</label>
          <Input
            id="team-password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
          />
        </div>
      )}
      {failure && (
        <p role="alert">{loginFailureMessage(failure, setup, copy)}</p>
      )}
      <Button type="submit" disabled={busy}>
        {busy
          ? copy.login.busy
          : setup
            ? copy.login.setupSubmit
            : copy.login.signInSubmit}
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
  const { language, busy, failure, run } = useAuthAction();
  const copy = getTeamCopy(language);
  const [editing, setEditing] = useState(false);
  const role = user.role === 'ADMIN' ? copy.account.admin : copy.account.member;
  return (
    <section className={styles.account} aria-label={copy.account.aria}>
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
        {copy.account.changePassword}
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
            } catch {
              // Local sign-out must remain possible when the server is unreachable.
            }
            if (!signal.aborted) onLogout();
          })
        }
      >
        {copy.account.signOut}
      </Button>
      {editing && (
        <form
          className={styles.form}
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const currentPassword = readTeamPassword(form, 'currentPassword');
            const password = readTeamPassword(form);
            const confirmPassword = readTeamPassword(form, 'confirmPassword');
            void run(async (signal) => {
              if (
                !currentPassword ||
                !password ||
                confirmPassword !== password
              ) {
                throw new Error();
              }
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
          <PasswordField current variant="account" />
          <PasswordField variant="account" />
          <PasswordField confirm variant="account" />
          <Button type="submit" disabled={busy}>
            {copy.account.saveAndSignOut}
          </Button>
        </form>
      )}
      {failure && <p role="alert">{accountFailureMessage(failure, copy)}</p>}
    </section>
  );
}
