/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { randomUUID } from '../../utils/random-uuid';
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

type ChatFailure =
  | { error: 'session_not_chattable' }
  | { error: 'model_not_allowed'; models: NonNullable<Session['models']> };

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

function projectItems(items: TeamMessage[]) {
  return items
    .filter(
      (item) =>
        (item.type === undefined || item.type === 'message') &&
        (item.role === 'user' || item.role === 'assistant'),
    )
    .map(message)
    .filter((m) => m.text);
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
  const [notice, setNotice] = useState<
    'cancelled' | 'conflict' | 'unconfirmed'
  >();
  const needsRefresh = notice === 'conflict' || notice === 'unconfirmed';
  const canChat =
    allowChat === true &&
    selected?.mine === true &&
    selected.shared === false &&
    selected.canShare === true &&
    selected.canChat === true;
  const heading = useRef<HTMLHeadingElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const restoreFocus = useRef(false);
  const request = useRef<AbortController | null>(null);
  const drafts = useRef(new Map<string, string>());
  const pendingSends = useRef(
    new Map<string, { text: string; baselineId?: string }>(),
  );
  const hintId = useId();
  const counterId = useId();
  const callbacks = useRef({ onUnauthorized, onRevoked });
  useEffect(() => {
    callbacks.current = { onUnauthorized, onRevoked };
  }, [onUnauthorized, onRevoked]);
  useEffect(() => {
    if (!restoreFocus.current || busy) return;
    restoreFocus.current = false;
    if (canChat && selected) composer.current?.focus();
  }, [busy, canChat, selected]);

  const run = useCallback(
    async <T,>(
      action: 'query' | 'read' | 'share' | 'chat' | 'cancel',
      body: object,
      apply: (result: T) => void,
      options?: { onError?: (failure?: ChatFailure) => void },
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
      let failure: ChatFailure | undefined;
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
        if (!response.ok) {
          if (
            action === 'chat' &&
            (response.status === 403 || response.status === 409)
          ) {
            const body: unknown = await response.json().catch(() => undefined);
            if (request.current !== controller || signal.aborted) return;
            if (typeof body === 'object' && body !== null && 'error' in body) {
              if (
                response.status === 409 &&
                body.error === 'session_not_chattable'
              ) {
                failure = { error: 'session_not_chattable' };
              } else if (
                response.status === 403 &&
                body.error === 'model_not_allowed'
              ) {
                if (
                  'models' in body &&
                  Array.isArray(body.models) &&
                  body.models.every(
                    (model: unknown) =>
                      typeof model === 'object' &&
                      model !== null &&
                      'id' in model &&
                      typeof model.id === 'string' &&
                      'model' in model &&
                      typeof model.model === 'string',
                  )
                )
                  failure = { error: 'model_not_allowed', models: body.models };
                throw new Error();
              }
            }
          }
          if (response.status === 403 || response.status === 404)
            return callbacks.current.onRevoked();
          throw new Error();
        }
        const result = await response.json();
        if (request.current === controller && !signal.aborted) apply(result);
      } catch {
        if (request.current === controller && !signal.aborted) {
          setFailed(true);
          if (action === 'cancel') setNotice('unconfirmed');
          options?.onError?.(failure);
        }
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
        setOlder(undefined);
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

  function clearDraftIf(sessionId: string, sent: string) {
    if (drafts.current.get(sessionId) !== sent) return;
    drafts.current.delete(sessionId);
    setText((current) => (current === sent ? '' : current));
  }

  function read(session: Session, next?: string) {
    if (!next) {
      setNotice(
        pendingSends.current.has(session.sessionId) ? 'unconfirmed' : undefined,
      );
      setText(drafts.current.get(session.sessionId) ?? '');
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
        const page = projectItems(items);
        setMessages((previous) => (next ? [...page, ...previous] : page));
        setOlder(hasMore ? nextCursor : undefined);
        if (!next) reconcile(session.sessionId, page);
      },
    );
  }

  function reconcile(sessionId: string, page: ReturnType<typeof message>[]) {
    setNotice(undefined);
    const sent = pendingSends.current.get(sessionId);
    if (!sent) return false;
    pendingSends.current.delete(sessionId);
    const last = page.at(-1);
    const previous = page.at(-2);
    if (!last || last.user || last.id === sent.baselineId) return false;
    if (!previous?.user || previous.text !== sent.text) return false;
    clearDraftIf(sessionId, sent.text);
    return true;
  }

  function refresh(
    session: Session,
    options?: { chatFailure?: boolean; retryOnError?: boolean },
  ) {
    const previousMessages = messages;
    const previousOlder = older;
    void run<Page & { items: TeamMessage[] }>(
      'read',
      { sessionId: session.sessionId, limit: 50 },
      ({ items, hasMore, nextCursor }) => {
        if (hasMore && !nextCursor) throw new Error();
        const page = projectItems(items);
        const pageIds = new Set(page.map((m) => m.id));
        const retained = previousMessages.filter((m) => !pageIds.has(m.id));
        setMessages([...retained, ...page]);
        setOlder(
          previousMessages.length > 0
            ? previousOlder
            : hasMore
              ? nextCursor
              : undefined,
        );
        const committed = reconcile(session.sessionId, page);
        if (options?.chatFailure && !committed) setFailed(true);
      },
      {
        onError: () => {
          if (options?.retryOnError) setNotice('unconfirmed');
        },
      },
    );
  }

  const canSend =
    canChat &&
    !busy &&
    !needsRefresh &&
    !!text.trim() &&
    text.length <= maxLength;

  function send(session: Session) {
    if (!canSend) return;
    restoreFocus.current = true;
    composer.current?.focus();
    const sentText = text;
    const requestId = randomUUID();
    pendingSends.current.set(session.sessionId, {
      text: sentText,
      baselineId: messages.at(-1)?.id,
    });
    setSending(requestId);
    void run<{ saved: boolean }>(
      'chat',
      {
        sessionId: session.sessionId,
        requestId,
        text: sentText,
        modelId: modelId ?? session.models?.[0]?.id,
      },
      ({ saved }) => {
        if (saved !== true) throw new Error();
        refresh(session, { retryOnError: true });
      },
      {
        onError: (failure) => {
          if (failure?.error === 'model_not_allowed') {
            pendingSends.current.delete(session.sessionId);
            const models = failure.models;
            const update = (item: Session) =>
              item.sessionId === session.sessionId
                ? { ...item, models, canChat: models.length > 0 }
                : item;
            setSelected((current) => current && update(current));
            setSessions((previous) => previous.map(update));
            setModelId(undefined);
            return;
          }
          if (failure) {
            pendingSends.current.delete(session.sessionId);
            setSelected((current) =>
              current?.sessionId === session.sessionId
                ? { ...current, canChat: false }
                : current,
            );
            setSessions((previous) =>
              previous.map((item) =>
                item.sessionId === session.sessionId
                  ? { ...item, canChat: false }
                  : item,
              ),
            );
          } else setNotice('unconfirmed');
          refresh(session, {
            chatFailure: failure?.error !== 'session_not_chattable',
          });
        },
      },
    );
  }

  function cancel(session: Session) {
    if (!sending) return;
    restoreFocus.current = true;
    composer.current?.focus();
    void run<{ cancelled: boolean }>(
      'cancel',
      { sessionId: session.sessionId, requestId: sending },
      ({ cancelled }) => {
        if (cancelled !== true) throw new Error();
        pendingSends.current.delete(session.sessionId);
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
          {older && !needsRefresh && (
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
              <p id={hintId}>{copy.chatHint}</p>
              <Textarea
                ref={composer}
                aria-label={copy.messageLabel}
                aria-describedby={`${hintId} ${counterId}`}
                value={text}
                maxLength={maxLength}
                onChange={(event) => {
                  const value = event.target.value;
                  setText(value);
                  drafts.current.set(selected.sessionId, value);
                }}
              />
              {notice === 'cancelled' && <p role="status">{copy.cancelled}</p>}
              {notice === 'conflict' && (
                <p role="alert" className="text-destructive">
                  {copy.cancelConflict}
                </p>
              )}
              <div className={styles.row}>
                <span
                  id={counterId}
                  className="tabular-nums text-muted-foreground"
                >
                  {text.length} / {maxLength}
                </span>
                <div className="flex items-center gap-2">
                  {needsRefresh ? (
                    <Button
                      key="refresh"
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        restoreFocus.current = true;
                        refresh(selected);
                        composer.current?.focus();
                      }}
                    >
                      {copy.refreshSession}
                    </Button>
                  ) : (
                    <>
                      {sending && (
                        <Button
                          key="cancel"
                          type="button"
                          variant="outline"
                          onClick={() => cancel(selected)}
                        >
                          {members.cancel}
                        </Button>
                      )}
                      <Button
                        key="send"
                        type="button"
                        disabled={sending !== undefined || !canSend}
                        onClick={() => send(selected)}
                      >
                        {copy.send}
                      </Button>
                    </>
                  )}
                </div>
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
