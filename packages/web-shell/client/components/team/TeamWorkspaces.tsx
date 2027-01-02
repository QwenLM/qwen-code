/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { randomUUID } from '../../utils/random-uuid';
import { Button } from '../ui/button';
import { getTeamCopy } from './team-copy';
import { TeamSessions } from './TeamSessions';
import styles from './TeamWorkspaces.module.css';

interface Props {
  token: string;
  admin: boolean;
  onUnauthorized: () => void;
}

interface Workspace {
  workspaceId: string;
  displayName: string;
  state: 'active' | 'draining' | 'removed';
  canCreateSession: boolean;
}

interface User {
  actorId: string;
  username: string;
  enabled: boolean;
  role: 'MEMBER' | 'ADMIN';
}

type Role = 'READER' | 'OPERATOR' | 'NONE';
interface Member {
  actorId: string;
  role: Exclude<Role, 'NONE'> | 'OWNER';
}

export function TeamWorkspaces(props: Props) {
  return <WorkspacePanel key={`${props.admin}:${props.token}`} {...props} />;
}

function WorkspacePanel({ token, admin, onUnauthorized }: Props) {
  const {
    gate,
    members: labels,
    workspace: copy,
  } = getTeamCopy(useI18n().language);
  const id = useId();
  const [workspaces, setWorkspaces] = useState<Workspace[]>();
  const [cursor, setCursor] = useState<string>();
  const [selected, setSelected] = useState<Workspace>();
  const [users, setUsers] = useState<User[]>([]);
  const [members, setMembers] = useState<Member[]>();
  const [draftRoles, setDraftRoles] = useState<Record<string, Role>>({});
  const trigger = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const pendingCreates = useRef(new Map<string, string>());
  const [busy, setBusy] = useState<'list' | 'query' | 'save'>();
  const [failed, setFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const [created, setCreated] = useState<string>();
  const [sessions, setSessions] = useState<Workspace>();
  const request = useRef<AbortController | null>(null);
  const unauthorized = useRef(onUnauthorized);
  useEffect(() => {
    unauthorized.current = onUnauthorized;
  }, [onUnauthorized]);

  const run = useCallback(
    async (
      action: 'list' | 'query' | 'save',
      task: (
        send: <T>(
          path: string,
          body?: object,
          onRejected?: (status: number) => void,
        ) => Promise<T>,
      ) => Promise<void>,
    ) => {
      request.current?.abort();
      const controller = new AbortController();
      const { signal } = controller;
      request.current = controller;
      setBusy(action);
      setFailed(false);
      setSaved(false);
      setCreated(undefined);
      setSessions(undefined);
      try {
        await task(async (path, body, onRejected) => {
          const response = await fetch(path, {
            method: body ? 'POST' : 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              ...(body && { 'Content-Type': 'application/json' }),
            },
            body: JSON.stringify(body),
            signal,
            // As in TeamLogin, keep the default mode so WebKit sends the real Origin under no-referrer.
            redirect: 'error',
            cache: 'no-store',
          });
          signal.throwIfAborted();
          if (response.status === 401) unauthorized.current();
          if (!response.ok) {
            const { status } = response;
            if (status >= 400 && status < 500 && status !== 408)
              onRejected?.(status);
            throw new Error();
          }
          const result = await response.json();
          signal.throwIfAborted();
          return result;
        });
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) setBusy(undefined);
      }
    },
    [token],
  );

  useEffect(() => {
    if (busy) return;
    const control = restoreFocus.current;
    restoreFocus.current = null;
    if (control && document.activeElement === document.body) {
      (control.isConnected ? control : trigger.current)?.focus();
    }
  }, [busy]);

  const load = useCallback(
    (next?: string) => {
      if (!next) {
        setSelected(undefined);
        setDraftRoles({});
      }
      void run('list', async (send) => {
        const { data, hasMore, nextCursor } = await send<{
          data: Workspace[];
          hasMore: boolean;
          nextCursor?: string;
        }>('/team/workspaces/query', {
          limit: 50,
          cursor: next,
        });
        if (!Array.isArray(data) || (hasMore && !nextCursor)) throw new Error();
        setWorkspaces((previous) =>
          next ? [...(previous ?? []), ...data] : data,
        );
        setCursor(hasMore ? nextCursor : undefined);
      });
    },
    [run],
  );

  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, [load]);

  function refreshAfterDenial() {
    setWorkspaces(undefined);
    setCursor(undefined);
    load();
    setFailed(true);
  }

  const focusHeading = useCallback((heading: HTMLHeadingElement | null) => {
    if (document.activeElement === trigger.current) heading?.focus();
  }, []);

  function manage(workspace: Workspace) {
    setSelected(workspace);
    setDraftRoles({});
    setMembers(undefined);
    void run('query', async (send) => {
      const { users } = await send<{ users: User[] }>('/team/users');
      const { members } = await send<{ members: Member[] }>(
        '/team/workspaces/members/query',
        { workspaceId: workspace.workspaceId },
      );
      if (!Array.isArray(users) || !Array.isArray(members)) throw new Error();
      setUsers(users);
      setMembers(members);
    });
  }

  const grants = new Map(
    members?.map((member) => [member.actorId, member.role]),
  );
  const { save, revoke, manage: manageLabel } = copy;
  return (
    <section className={styles.panel} aria-labelledby={id}>
      <div className={styles.row}>
        <h2 id={id} className="text-base font-semibold">
          {gate.workspaces}
        </h2>
        <Button
          type="button"
          variant="outline"
          disabled={!!busy}
          onClick={() => load()}
        >
          {labels.refresh}
        </Button>
      </div>
      <div role="status">
        {busy ? labels.working : saved && copy.saved}
        {created && copy.created(created)}
      </div>
      {failed && (
        <p role="alert" className="text-destructive">
          {labels.failure}
        </p>
      )}
      {workspaces?.length === 0 && !cursor && <p>{copy.empty}</p>}
      <ul role="list">
        {workspaces?.map((workspace) => (
          <li key={workspace.workspaceId} className={styles.row}>
            <div>
              <strong>{workspace.displayName}</strong> · {workspace.workspaceId}
              <div className="text-muted-foreground">
                {copy[workspace.state] ?? workspace.state} ·{' '}
                {workspace.canCreateSession
                  ? copy.canCreate
                  : copy.cannotCreate}
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={!!busy}
              aria-pressed={sessions?.workspaceId === workspace.workspaceId}
              aria-label={`${copy.viewSessions}: ${workspace.displayName} (${workspace.workspaceId})`}
              onClick={() => {
                setSelected(undefined);
                setFailed(false);
                setSaved(false);
                setCreated(undefined);
                setSessions(sessions === workspace ? undefined : workspace);
              }}
            >
              {copy.viewSessions}
            </Button>
            {!admin && workspace.canCreateSession && (
              <Button
                type="button"
                disabled={!!busy}
                onClick={() =>
                  void run('save', async (send) => {
                    const { workspaceId } = workspace;
                    const pending = pendingCreates.current;
                    const idempotencyKey =
                      pending.get(workspaceId) ?? randomUUID();
                    pending.set(workspaceId, idempotencyKey);
                    const clear = () => pending.delete(workspaceId);
                    const { sessionId } = await send<{ sessionId: string }>(
                      '/team/workspaces/sessions/create',
                      { workspaceId, idempotencyKey },
                      (status) => {
                        clear();
                        if (status === 403 || status === 404)
                          refreshAfterDenial();
                      },
                    );
                    if (typeof sessionId !== 'string' || !sessionId)
                      throw new Error();
                    clear();
                    setCreated(sessionId);
                    setSessions(workspace);
                  })
                }
              >
                {copy.create}
              </Button>
            )}
            {admin && (
              <Button
                type="button"
                variant="outline"
                disabled={busy === 'list' || busy === 'save'}
                aria-pressed={selected?.workspaceId === workspace.workspaceId}
                aria-label={`${manageLabel}: ${workspace.displayName} (${workspace.workspaceId})`}
                onClick={(event) => {
                  trigger.current = event.currentTarget;
                  manage(workspace);
                }}
              >
                {manageLabel}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {cursor && (
        <Button
          type="button"
          variant="outline"
          disabled={!!busy}
          onClick={() => load(cursor)}
        >
          {copy.loadMore}
        </Button>
      )}
      {sessions && (
        <TeamSessions
          key={sessions.workspaceId}
          workspaceId={sessions.workspaceId}
          displayName={sessions.displayName}
          allowChat={admin === false && sessions.canCreateSession === true}
          token={token}
          onUnauthorized={onUnauthorized}
          onRevoked={refreshAfterDenial}
        />
      )}
      {admin && selected && members && (
        <>
          <h3 className="mt-4 font-semibold" tabIndex={-1} ref={focusHeading}>
            {manageLabel}: {selected.displayName} ({selected.workspaceId})
          </h3>
          {!users.length && <p>{labels.noMembers}</p>}
          <ul role="list">
            {users.map((user) => {
              const confirmedRole = grants.get(user.actorId) ?? 'NONE';
              const role = draftRoles[user.actorId] ?? confirmedRole;
              const isAdmin = user.role === 'ADMIN';
              const action = user.enabled ? save : revoke;
              const canEdit =
                !isAdmin &&
                confirmedRole !== 'OWNER' &&
                (user.enabled || confirmedRole !== 'NONE');
              return (
                <li key={user.actorId} className={styles.row}>
                  <div>
                    <strong>{user.username}</strong>
                    {!user.enabled && ` (${labels.disabled})`}
                    <div className="text-muted-foreground">
                      {isAdmin && `${labels.admin} · `}
                      {copy[confirmedRole]}
                    </div>
                  </div>
                  {canEdit && (
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        const value = user.enabled ? role : 'NONE';
                        if (
                          busy ||
                          value === confirmedRole ||
                          (value !== 'READER' &&
                            value !== 'OPERATOR' &&
                            value !== 'NONE')
                        )
                          return;
                        const active = document.activeElement;
                        if (
                          active instanceof HTMLElement &&
                          event.currentTarget.contains(active)
                        ) {
                          restoreFocus.current = active;
                        }
                        void run('save', async (send) => {
                          const { members } = await send<{ members: Member[] }>(
                            '/team/workspaces/members/set',
                            {
                              workspaceId: selected.workspaceId,
                              actorId: user.actorId,
                              role: value,
                            },
                          );
                          if (!Array.isArray(members)) throw new Error();
                          setMembers(members);
                          setSaved(true);
                          setDraftRoles((current) => {
                            const next = { ...current };
                            delete next[user.actorId];
                            return next;
                          });
                        });
                      }}
                    >
                      {user.enabled && (
                        <select
                          name="role"
                          aria-label={`${copy.access}: ${user.username}`}
                          value={role}
                          disabled={!!busy}
                          onChange={(event) =>
                            setDraftRoles((current) => ({
                              ...current,
                              [user.actorId]: event.target.value as Role,
                            }))
                          }
                        >
                          {(['NONE', 'READER', 'OPERATOR'] as const).map(
                            (value) => (
                              <option key={value} value={value}>
                                {copy[value]}
                              </option>
                            ),
                          )}
                        </select>
                      )}
                      <Button
                        type="submit"
                        variant="outline"
                        disabled={!!busy}
                        aria-label={`${action}: ${user.username}`}
                      >
                        {action}
                      </Button>
                    </form>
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
