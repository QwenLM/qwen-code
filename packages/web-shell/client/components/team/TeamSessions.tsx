/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Textarea } from '../ui/textarea';
import { getTeamCopy } from './team-copy';
import styles from './TeamSessions.module.css';

const maxLength = 4000;

interface Props {
  workspaceId: string;
  displayName: string;
  allowChat?: boolean;
  token: string;
  onUnauthorized: () => void;
  onRevoked: () => void;
}

interface Session {
  sessionId: string;
  title: string;
  mine: boolean;
  shared: boolean;
  canShare: boolean;
  canChat?: boolean;
  models?: { id: string; model: string }[];
}

interface Page {
  hasMore: boolean;
  nextCursor?: string;
}

interface TeamMessage {
  itemId: string;
  type?: string;
  role: 'user' | 'assistant';
  content: Array<{ type: string; text: string }>;
}

function message(item: TeamMessage) {
  const type = item.role === 'user' ? 'input_text' : 'output_text';
  const text = (item.content ?? [])
    .filter((part) => part.type === type && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
  return { id: item.itemId, user: item.role === 'user', text };
}

export function TeamSessions({
  workspaceId,
  displayName,
  allowChat,
  token,
  onUnauthorized,
  onRevoked,
}: Props) {
  const { sessions: copy, members } = getTeamCopy(useI18n().language);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [selected, setSelected] = useState<Session>();
  const [messages, setMessages] = useState<ReturnType<typeof message>[]>([]);
  const [older, setOlder] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [text, setText] = useState('');
  const [modelId, setModelId] = useState<string>();
  const [sending, setSending] = useState<string>();
  const [notice, setNotice] = useState<'cancelled' | 'conflict'>();
  const canChat =
    allowChat === true &&
    selected?.mine === true &&
    selected.shared === false &&
    selected.canShare === true &&
    selected.canChat === true;
  const heading = useRef<HTMLHeadingElement>(null);
  const request = useRef<AbortController | null>(null);
  const callbacks = useRef({ onUnauthorized, onRevoked });
  useEffect(() => {
    callbacks.current = { onUnauthorized, onRevoked };
  }, [onUnauthorized, onRevoked]);

  const run = useCallback(
    async <T,>(
      action: 'query' | 'read' | 'share' | 'chat' | 'cancel',
      body: object,
      apply: (result: T) => void,
    ) => {
      const previous = request.current;
      const controller = new AbortController();
      if (action === 'cancel') {
        controller.signal.addEventListener('abort', () => previous?.abort(), {
          once: true,
        });
      } else previous?.abort();
      request.current = controller;
      const { signal } = controller;
      setBusy(true);
      setFailed(false);
      if (action !== 'read') setNotice(undefined);
      if (action !== 'chat') setSending(undefined);
      try {
        const response = await fetch(`/team/workspaces/sessions/${action}`, {
          method: 'POST',
          redirect: 'error',
          cache: 'no-store',
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ workspaceId, ...body }),
        });
        if (request.current !== controller) return;
        signal.throwIfAborted();
        if (
          action === 'cancel' &&
          (response.status === 409 || response.status === 404)
        )
          return setNotice('conflict');
        if (response.status === 401) return callbacks.current.onUnauthorized();
        if (response.status === 403 || response.status === 404)
          return callbacks.current.onRevoked();
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (request.current === controller && !signal.aborted) apply(result);
      } catch {
        if (request.current === controller && !signal.aborted) setFailed(true);
      } finally {
        if (action === 'chat')
          window.dispatchEvent(new Event('qwen-team-usage'));
        if (action === 'cancel') previous?.abort();
        if (request.current === controller && !signal.aborted) {
          setBusy(false);
          setSending(undefined);
        }
      }
    },
    [token, workspaceId],
  );

  const load = useCallback(
    (next?: string) => {
      if (!next) {
        setText('');
        setSelected(undefined);
        setModelId(undefined);
        setMessages([]);
        setSessions([]);
        setCursor(undefined);
        heading.current?.focus();
      }
      void run<Page & { data: Session[] }>(
        'query',
        { cursor: next, limit: 50 },
        ({ data, hasMore, nextCursor }) => {
          if (hasMore && !nextCursor) throw new Error();
          const visible = data.filter(
            (s) => s.mine === true || s.shared === true,
          );
          setSessions((previous) =>
            next ? [...previous, ...visible] : visible,
          );
          setCursor(hasMore ? nextCursor : undefined);
        },
      );
    },
    [run],
  );

  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, [load]);

  function read(session: Session, next?: string) {
    if (!next) {
      setSelected(session);
      setMessages([]);
      setOlder(undefined);
      heading.current?.focus();
    }
    void run<Page & { items: TeamMessage[] }>(
      'read',
      { sessionId: session.sessionId, cursor: next, limit: 50 },
      ({ items, hasMore, nextCursor }) => {
        if (hasMore && !nextCursor) throw new Error();
        const page = items
          .filter(
            (item) =>
              (item.type === undefined || item.type === 'message') &&
              (item.role === 'user' || item.role === 'assistant'),
          )
          .map(message)
          .filter((m) => m.text);
        setMessages((previous) => (next ? [...page, ...previous] : page));
        setOlder(hasMore ? nextCursor : undefined);
        if (!next) setNotice(undefined);
      },
    );
  }

  const canSend =
    canChat &&
    !busy &&
    notice !== 'conflict' &&
    !!text.trim() &&
    text.length <= maxLength;

  function send(session: Session) {
    if (!canSend) return;
    const requestId = crypto.randomUUID();
    setSending(requestId);
    void run<{ saved: boolean }>(
      'chat',
      {
        sessionId: session.sessionId,
        requestId,
        text,
        modelId: modelId ?? session.models?.[0]?.id,
      },
      ({ saved }) => {
        if (saved !== true) throw new Error();
        setText('');
        read(session);
      },
    );
  }

  function cancel(session: Session) {
    if (!sending) return;
    void run<{ cancelled: boolean }>(
      'cancel',
      { sessionId: session.sessionId, requestId: sending },
      ({ cancelled }) => {
        if (cancelled !== true) throw new Error();
        setNotice('cancelled');
      },
    );
  }

  const title = (s: Session) => s.title || s.sessionId;
  const workspace = `${displayName} (${workspaceId})`;
  function share(session: Session) {
    const { sessionId, shared } = session;
    const question = shared
      ? copy.confirmStop(title(session), workspace)
      : copy.confirmShare(title(session), workspace);
    if (!window.confirm(question)) return;
    void run<{
      shared: boolean;
      canChat?: boolean;
      models?: { id: string; model: string }[];
    }>('share', { sessionId, shared: !shared }, (result) => {
      if (typeof result.shared !== 'boolean') throw new Error();
      setSessions((previous) =>
        previous.flatMap((s) => {
          if (s.sessionId !== sessionId) return [s];
          return s.mine || result.shared
            ? [
                {
                  ...s,
                  shared: result.shared,
                  canChat: result.canChat,
                  models: result.canChat ? result.models : undefined,
                },
              ]
            : [];
        }),
      );
    });
  }

  return (
    <section className={styles.sessions}>
      <div className={styles.row}>
        <h3 ref={heading} tabIndex={-1} className="font-semibold">
          {copy.heading}: {workspace}
        </h3>
        <Button
          type="button"
          variant="outline"
          disabled={!selected && busy}
          onClick={() => load()}
        >
          {selected ? copy.back : copy.refresh}
        </Button>
      </div>
      {busy && <p role="status">{members.working}</p>}
      {failed && (
        <p role="alert" className="text-destructive">
          {members.failure}
        </p>
      )}
      {selected ? (
        <>
          <h4 className="font-semibold">
            {title(selected)}
            {!canChat && ` · ${copy.readOnly}`}
          </h4>
          {older && notice !== 'conflict' && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => read(selected, older)}
            >
              {copy.earlier}
            </Button>
          )}
          {!busy && !failed && !older && !messages.length && (
            <p>{copy.noMessages}</p>
          )}
          {messages.map((m) => (
            <article key={m.id}>
              <strong>{m.user ? copy.user : copy.assistant}</strong>
              <p className={styles.text}>{m.text}</p>
            </article>
          ))}
          {canChat && (
            <div className={styles.composer}>
              {!!selected.models?.length && (
                <label className="mb-2 block">
                  {copy.modelLabel}
                  <select
                    className="block min-h-10 w-full min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-foreground focus-visible:outline-ring"
                    aria-label={copy.modelLabel}
                    value={modelId ?? selected.models[0]?.id}
                    disabled={busy}
                    onChange={(event) => setModelId(event.target.value)}
                  >
                    {selected.models.map(({ id, model }) => (
                      <option key={id} value={id}>
                        {model} ({id})
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                {copy.chatHint}
                <Textarea
                  aria-label={copy.messageLabel}
                  value={text}
                  maxLength={maxLength}
                  readOnly={busy}
                  onChange={(event) => setText(event.target.value)}
                />
              </label>
              {notice === 'cancelled' && <p role="status">{copy.cancelled}</p>}
              {notice === 'conflict' && (
                <p role="alert" className="text-destructive">
                  {copy.cancelConflict}
                </p>
              )}
              <div className={styles.row}>
                <span className="tabular-nums text-muted-foreground">
                  {text.length} / {maxLength}
                </span>
                {notice === 'conflict' ? (
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => read(selected)}
                  >
                    {copy.refreshSession}
                  </Button>
                ) : sending ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => cancel(selected)}
                  >
                    {members.cancel}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    disabled={!canSend}
                    onClick={() => send(selected)}
                  >
                    {copy.send}
                  </Button>
                )}
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          {!busy && !failed && !sessions.length && !cursor && (
            <p>{copy.empty}</p>
          )}
          <ul>
            {sessions.map((s) => (
              <li className={styles.row} key={s.sessionId}>
                <div className={styles.summary}>
                  <strong>{title(s)}</strong>
                  <div className="text-muted-foreground">
                    {s.mine && `${copy.mine} · `}
                    {s.shared ? copy.shared : copy.private}
                  </div>
                </div>
                <Button type="button" disabled={busy} onClick={() => read(s)}>
                  {copy.read}
                </Button>
                {s.canShare === true && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => share(s)}
                  >
                    {s.shared ? copy.stopSharing : copy.share}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {cursor && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => load(cursor)}
            >
              {copy.loadMore}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
