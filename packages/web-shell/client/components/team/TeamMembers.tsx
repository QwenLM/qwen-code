/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { readTeamPassword } from './team-password';
import { getTeamCopy } from './team-copy';
import styles from './TeamMembers.module.css';

interface Props {
  token: string;
  onUnauthorized: () => void;
}

interface User {
  actorId: string;
  username: string;
  role: 'ADMIN' | 'MEMBER';
  enabled: boolean;
}

export function TeamMembers(props: Props) {
  return <MembersPanel key={props.token} {...props} />;
}

function MembersPanel({ token, onUnauthorized }: Props) {
  const copy = getTeamCopy(useI18n().language);
  const id = useId();
  const [users, setUsers] = useState<User[]>();
  const [target, setTarget] = useState<User>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<
    'conflict' | 'failure' | 'full' | 'password' | ''
  >('');
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController | null>(null);
  const unauthorized = useRef(onUnauthorized);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);

  useEffect(() => {
    unauthorized.current = onUnauthorized;
  }, [onUnauthorized]);

  useEffect(() => {
    if (target) password.current?.focus();
    else trigger.current?.focus();
  }, [target]);

  const send = useCallback(
    async (
      path = '',
      body?: { enabled: boolean } | { username?: string; password: string },
      success?: (response: Response) => Promise<void> | void,
    ) => {
      if (request.current) return;
      const controller = new AbortController();
      request.current = controller;
      setBusy(true);
      setError('');
      setNotice('');
      try {
        const response = await fetch(`/team/users${path}`, {
          method: !body ? 'GET' : 'enabled' in body ? 'PATCH' : 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body && { 'Content-Type': 'application/json' }),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
          // Default mode preserves the real Origin under WebKit's no-referrer rules.
          redirect: 'error',
          cache: 'no-store',
        });
        if (controller.signal.aborted) return;
        if (response.status === 401) {
          unauthorized.current();
          return;
        }
        if (!response.ok) {
          const { error: code } = await response.json();
          if (response.status === 507 || code === 'state_full') {
            setError('full');
            return;
          }
          if (response.status === 409 || code === 'username_taken') {
            setError('conflict');
            return;
          }
          throw new Error();
        }
        if (success) await success(response);
        else setUsers((await response.json()).users);
      } catch {
        if (!controller.signal.aborted) setError('failure');
      } finally {
        if (!controller.signal.aborted) {
          request.current = null;
          setBusy(false);
        }
      }
    },
    [token],
  );

  useEffect(() => {
    void send();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [send]);

  const reset = copy.members.reset;
  const create = copy.members.create;
  return (
    <section className={styles.panel} aria-labelledby={id}>
      <div className={styles.row}>
        <h2 id={id} className="text-base font-semibold">
          {copy.members.heading}
        </h2>
        <Button
          type="button"
          variant="outline"
          disabled={busy || !!target}
          onClick={() => void send()}
        >
          {copy.members.refresh}
        </Button>
      </div>
      <div role="status">{busy ? copy.members.working : notice}</div>
      {error && (
        <p role="alert" className="text-destructive">
          {copy.members[error]}
        </p>
      )}
      {users && (
        <>
          <form
            key={target?.actorId ?? 'create'}
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              const secret = readTeamPassword(event.currentTarget);
              if (!secret) {
                setError('password');
                return;
              }
              if (target) {
                void send(
                  `/${encodeURIComponent(target.actorId)}/reset-password`,
                  { password: secret },
                  async () => {
                    setNotice(copy.members.resetDone(target.username));
                    setTarget(undefined);
                  },
                );
              } else {
                const form = event.currentTarget;
                const usernameValue = String(
                  new FormData(form).get('username'),
                );
                void send(
                  '',
                  { username: usernameValue, password: secret },
                  async (response) => {
                    const { user } = await response.json();
                    setUsers([...users, user]);
                    form.reset();
                    setNotice(copy.members.created(usernameValue));
                  },
                );
              }
            }}
          >
            {target ? (
              <strong id={`${id}-target`}>
                {reset}: {target.username}
              </strong>
            ) : (
              <div className={styles.field}>
                <label htmlFor={`${id}-username`}>
                  {copy.members.username}
                </label>
                <Input
                  ref={username}
                  id={`${id}-username`}
                  name="username"
                  required
                  pattern="[a-z][a-z0-9_\-]{0,31}"
                  autoCapitalize="none"
                  autoComplete="off"
                  readOnly={busy}
                  aria-invalid={error === 'conflict' ? true : undefined}
                  aria-describedby={`${id}-name`}
                  onChange={() => {
                    if (error) setError('');
                  }}
                />
                <span id={`${id}-name`} className="text-muted-foreground">
                  {copy.members.usernameHint}
                </span>
              </div>
            )}
            <div className={styles.field}>
              <label htmlFor={`${id}-password`}>
                {copy.members.newPassword}
              </label>
              <Input
                ref={password}
                id={`${id}-password`}
                name="password"
                type="password"
                autoComplete="new-password"
                required
                readOnly={busy}
                aria-invalid={error === 'password' ? true : undefined}
                aria-describedby={
                  target
                    ? `${id}-target ${id}-password-hint`
                    : `${id}-password-hint`
                }
                onChange={() => {
                  if (error) setError('');
                }}
              />
              <span
                id={`${id}-password-hint`}
                className="text-muted-foreground"
              >
                {copy.members.passwordHint}
              </span>
            </div>
            <div className={styles.actions}>
              <Button type="submit" disabled={busy}>
                {target ? reset : create}
              </Button>
              {target && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setTarget(undefined);
                    setError('');
                  }}
                >
                  {copy.members.cancel}
                </Button>
              )}
            </div>
          </form>
          {!users.length && <p>{copy.members.noMembers}</p>}
          <ul role="list">
            {users.map((user) => {
              const admin = user.role === 'ADMIN';
              const toggle = user.enabled
                ? copy.members.disable
                : copy.members.enable;
              return (
                <li key={user.actorId} className={styles.row}>
                  <div>
                    <strong>{user.username}</strong>
                    <div className="text-muted-foreground">
                      {admin ? copy.members.admin : copy.members.member} ·{' '}
                      {user.enabled
                        ? copy.members.enabled
                        : copy.members.disabled}
                    </div>
                  </div>
                  {!admin && (
                    <div className={styles.actions}>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy || !!target}
                        aria-label={`${reset}: ${user.username}`}
                        onClick={(event) => {
                          trigger.current = event.currentTarget;
                          const hasDraft = Boolean(
                            username.current?.value || password.current?.value,
                          );
                          if (
                            hasDraft &&
                            !window.confirm(copy.members.discardDraft)
                          ) {
                            return;
                          }
                          setTarget(user);
                          setError('');
                          setNotice('');
                        }}
                      >
                        {reset}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy || !!target}
                        aria-label={`${toggle}: ${user.username}`}
                        onClick={() => {
                          const enabled = !user.enabled;
                          void send(
                            `/${encodeURIComponent(user.actorId)}`,
                            { enabled },
                            async () => {
                              setUsers(
                                users.map((item) =>
                                  item === user ? { ...item, enabled } : item,
                                ),
                              );
                              setNotice(
                                enabled
                                  ? copy.members.enabledNotice(user.username)
                                  : copy.members.disabledNotice(user.username),
                              );
                            },
                          );
                        }}
                      >
                        {toggle}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
