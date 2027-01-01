/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { clearTeamSetupToken } from '../../config/daemon';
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
  | 'complete'
  | 'origin'
  | 'generic'
  | 'rule'
  | 'mismatch';

type PasswordFieldName = 'currentPassword' | 'password' | 'confirmPassword';

class TeamValidationError extends Error {
  constructor(
    readonly failure: 'rule' | 'mismatch',
    readonly field: PasswordFieldName,
  ) {
    super(failure);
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
  const [invalidField, setInvalidField] = useState<PasswordFieldName>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (pending.current) return;
    pending.current = new AbortController();
    setBusy(true);
    setFailure(undefined);
    setInvalidField(undefined);
    try {
      await action(pending.current.signal);
    } catch (error) {
      if (error instanceof TeamValidationError) {
        setFailure(error.failure);
        setInvalidField(error.field);
      } else if (error instanceof TeamRequestError) {
        if (error.status === 429) setFailure('rate');
        else if (error.status === 409) setFailure('complete');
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
  const clearFailure = () => {
    setFailure(undefined);
    setInvalidField(undefined);
  };
  return { language, busy, failure, invalidField, clearFailure, run };
}

function loginFailureMessage(
  failure: AuthFailure | undefined,
  setup: boolean,
  copy: TeamCopy,
) {
  if (failure === 'rate') return copy.login.rateLimited;
  if (failure === 'origin') return copy.login.originBlocked;
  if (failure === 'complete') return copy.login.setupComplete;
  if (failure === 'rule') return copy.login.passwordRule;
  if (failure === 'mismatch') return copy.login.passwordMismatch;
  return setup ? copy.login.setupFailed : copy.login.signInFailed;
}

function accountFailureMessage(
  failure: AuthFailure | undefined,
  copy: TeamCopy,
) {
  if (failure === 'password') return copy.account.wrongPassword;
  if (failure === 'rate') return copy.account.rateLimited;
  if (failure === 'origin') return copy.account.originBlocked;
  if (failure === 'rule') return copy.account.passwordRule;
  if (failure === 'mismatch') return copy.account.passwordMismatch;
  return copy.account.failed;
}

function PasswordField({
  current = false,
  confirm = false,
  invalid = false,
  variant = 'login',
  onEdit,
}: {
  current?: boolean;
  confirm?: boolean;
  invalid?: boolean;
  variant?: 'login' | 'account';
  onEdit?: () => void;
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
        aria-invalid={invalid || undefined}
        onChange={onEdit}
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
  const { language, busy, failure, invalidField, clearFailure, run } =
    useAuthAction();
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
        if (!needsSetup) clearTeamSetupToken();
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
        const username = String(data.get('username') ?? '').trim();
        const key =
          bootstrap || String(data.get('bootstrapToken') ?? '').trim();
        void run(async (signal) => {
          if (!(setup ? key : username)) throw new Error();
          const password = readTeamPassword(form);
          if (!password) throw new TeamValidationError('rule', 'password');
          if (setup) {
            const confirmPassword = readTeamPassword(form, 'confirmPassword');
            if (confirmPassword !== password) {
              throw new TeamValidationError('mismatch', 'confirmPassword');
            }
          }
          let response: Response;
          try {
            response = setup
              ? await request('setup', signal, { password }, key)
              : await request('login', signal, { username, password });
          } catch (error) {
            if (
              setup &&
              error instanceof TeamRequestError &&
              error.status === 409
            ) {
              clearTeamSetupToken();
              setSetup(false);
            }
            throw error;
          }
          const { user, token } = await response.json();
          if (!user?.actorId || !token) throw new Error();
          if (setup) clearTeamSetupToken();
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
              onChange={clearFailure}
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
            onChange={clearFailure}
          />
        </div>
      )}
      {setup ? (
        <>
          <PasswordField
            invalid={invalidField === 'password'}
            onEdit={clearFailure}
          />
          <PasswordField
            confirm
            invalid={invalidField === 'confirmPassword'}
            onEdit={clearFailure}
          />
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
            aria-invalid={invalidField === 'password' || undefined}
            onChange={clearFailure}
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
  const { language, busy, failure, invalidField, clearFailure, run } =
    useAuthAction();
  const copy = getTeamCopy(language);
  const [editing, setEditing] = useState(false);
  const form = useRef<HTMLFormElement>(null);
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
        onClick={() => {
          if (editing) {
            const inputs =
              form.current?.querySelectorAll<HTMLInputElement>('input');
            const hasDraft = inputs
              ? Array.from(inputs).some((input) => input.value !== '')
              : false;
            if (hasDraft && !window.confirm(copy.account.discardDraft)) return;
          }
          clearFailure();
          setEditing(!editing);
        }}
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
          ref={form}
          className={styles.form}
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            void run(async (signal) => {
              const currentPassword = readTeamPassword(form, 'currentPassword');
              if (!currentPassword) {
                throw new TeamValidationError('rule', 'currentPassword');
              }
              const password = readTeamPassword(form);
              if (!password) {
                throw new TeamValidationError('rule', 'password');
              }
              const confirmPassword = readTeamPassword(form, 'confirmPassword');
              if (confirmPassword !== password) {
                throw new TeamValidationError('mismatch', 'confirmPassword');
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
          <PasswordField
            current
            invalid={invalidField === 'currentPassword'}
            variant="account"
            onEdit={clearFailure}
          />
          <PasswordField
            invalid={invalidField === 'password'}
            variant="account"
            onEdit={clearFailure}
          />
          <PasswordField
            confirm
            invalid={invalidField === 'confirmPassword'}
            variant="account"
            onEdit={clearFailure}
          />
          <Button type="submit" disabled={busy}>
            {copy.account.saveAndSignOut}
          </Button>
        </form>
      )}
      {editing && failure && (
        <p role="alert">{accountFailureMessage(failure, copy)}</p>
      )}
    </section>
  );
}
