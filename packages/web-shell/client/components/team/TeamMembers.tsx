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
  const zh = useI18n().language.startsWith('zh');
  const id = useId();
  const [users, setUsers] = useState<User[]>();
  const [target, setTarget] = useState<User>();
  const [busy, setBusy] = useState(true);
  const errors = {
    conflict: zh
      ? '用户信息冲突，请检查用户名或刷新列表。'
      : 'User conflict. Check the username or refresh the list.',
    failure: zh ? '请求失败，请重试。' : 'Request failed. Please try again.',
    full: zh
      ? '成员数量已达到上限，无法继续添加。'
      : 'Member limit reached. No more members can be added.',
    password: zh
      ? '密码应为 12–128 个字符。'
      : 'Password must be 12–128 characters.',
  };
  const [error, setError] = useState<keyof typeof errors | ''>('');
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController | null>(null);
  const unauthorized = useRef(onUnauthorized);
  const trigger = useRef<HTMLButtonElement | null>(null);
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
          mode: 'same-origin',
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

  const reset = zh ? '重置密码' : 'Reset password';
  const create = zh ? '创建成员' : 'Create member';
  return (
    <section className={styles.panel} aria-labelledby={id}>
      <div className={styles.row}>
        <h2 id={id} className="text-base font-semibold">
          {zh ? '团队成员' : 'Team members'}
        </h2>
        <Button
          type="button"
          variant="outline"
          disabled={busy || !!target}
          onClick={() => void send()}
        >
          {zh ? '刷新' : 'Refresh'}
        </Button>
      </div>
      <div role="status">{busy ? (zh ? '处理中…' : 'Working…') : notice}</div>
      {error && (
        <p role="alert" className="text-destructive">
          {errors[error]}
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
                    setNotice(
                      zh
                        ? `已重置 ${target.username} 的密码。`
                        : `Password reset for ${target.username}.`,
                    );
                    setTarget(undefined);
                  },
                );
              } else {
                const form = event.currentTarget;
                const username = String(new FormData(form).get('username'));
                void send(
                  '',
                  { username, password: secret },
                  async (response) => {
                    const { user } = await response.json();
                    setUsers([...users, user]);
                    form.reset();
                    setNotice(
                      zh ? `已创建 ${username}。` : `Created ${username}.`,
                    );
                  },
                );
              }
            }}
          >
            {target ? (
              <strong>
                {reset}: {target.username}
              </strong>
            ) : (
              <label>
                {zh ? '用户名' : 'Username'}
                <Input
                  name="username"
                  required
                  pattern="[a-z][a-z0-9_\-]{0,31}"
                  autoCapitalize="none"
                  autoComplete="off"
                  readOnly={busy}
                  aria-describedby={`${id}-name`}
                />
                <span id={`${id}-name`} className="text-muted-foreground">
                  {zh
                    ? '1–32 位，以小写字母开头，仅限小写字母、数字、_ 和 -。'
                    : '1–32 characters. Start with a lowercase letter; use lowercase letters, digits, _ or -.'}
                </span>
              </label>
            )}
            <label>
              {zh ? '新密码' : 'New password'}
              <Input
                ref={password}
                name="password"
                type="password"
                autoComplete="new-password"
                required
                readOnly={busy}
                aria-describedby={`${id}-password`}
              />
              <span id={`${id}-password`} className="text-muted-foreground">
                {zh ? '12–128 个字符' : '12–128 characters'}
              </span>
            </label>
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
                  {zh ? '取消' : 'Cancel'}
                </Button>
              )}
            </div>
          </form>
          {!users.length && <p>{zh ? '暂无成员' : 'No members yet'}</p>}
          <ul>
            {users.map((user) => {
              const admin = user.role === 'ADMIN';
              const toggle = user.enabled
                ? zh
                  ? '禁用'
                  : 'Disable'
                : zh
                  ? '启用'
                  : 'Enable';
              return (
                <li key={user.actorId} className={styles.row}>
                  <div>
                    <strong>{user.username}</strong>
                    <div className="text-muted-foreground">
                      {admin
                        ? zh
                          ? '管理员'
                          : 'Admin'
                        : zh
                          ? '成员'
                          : 'Member'}{' '}
                      ·{' '}
                      {user.enabled
                        ? zh
                          ? '已启用'
                          : 'Enabled'
                        : zh
                          ? '已禁用'
                          : 'Disabled'}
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
                                zh
                                  ? `已${toggle} ${user.username}。`
                                  : `${enabled ? 'Enabled' : 'Disabled'} ${user.username}.`,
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
