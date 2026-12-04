/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  DaemonHttpError,
  type RemoteSessionResolutionResponse,
  type RemoteSessionTarget,
} from '@qwen-code/sdk/daemon';
import {
  AlertTriangleIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
} from 'lucide-react';
import { getAllowedDaemonOrigin } from '../../config/daemon';
import { useDaemonTargetOptional } from '../../config/daemon-target';
import { useI18n } from '../../i18n';
import {
  fetchRemoteSessionTranscript,
  resolveRemoteSessionTarget,
  subscribeRemoteSessionEvents,
  type RemoteSessionResolveResult,
  type RemoteTranscriptEvent,
} from '../../utils/remote-session-resolver';
import { Markdown } from '../messages/Markdown';
import { Button } from '../ui/button';

export interface RemoteSessionPanelProps {
  target: RemoteSessionTarget;
}

interface ProjectedMessage {
  id: string;
  role: 'user' | 'assistant' | 'thought' | 'tool';
  text: string;
  toolTitle?: string;
  toolStatus?: string;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(extractTextContent).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj['text'] === 'string') return obj['text'];
    if (typeof obj['content'] === 'string') return obj['content'];
    if (obj['content'] !== undefined) return extractTextContent(obj['content']);
  }
  return '';
}

function projectTranscriptEvents(
  events: readonly RemoteTranscriptEvent[],
): ProjectedMessage[] {
  const messages: ProjectedMessage[] = [];
  for (let i = 0; i < events.length; i++) {
    const raw = events[i]!;
    if (
      raw.type !== 'session_update' ||
      !raw['data'] ||
      typeof raw['data'] !== 'object'
    ) {
      continue;
    }
    const data = raw['data'] as RemoteTranscriptEvent;
    const payload =
      data['update'] && typeof data['update'] === 'object'
        ? (data['update'] as RemoteTranscriptEvent)
        : data;
    const kind =
      typeof payload['sessionUpdate'] === 'string'
        ? payload['sessionUpdate']
        : typeof payload['type'] === 'string'
          ? payload['type']
          : '';
    if (kind === 'user_message_chunk' || kind === 'user') {
      const text = extractTextContent(payload['content'] ?? payload['text']);
      if (!text) continue;
      const last = messages.at(-1);
      if (last?.role === 'user') {
        last.text += text;
      } else {
        messages.push({ id: `u-${i}`, role: 'user', text });
      }
    } else if (kind === 'agent_message_chunk' || kind === 'assistant') {
      const text = extractTextContent(payload['content'] ?? payload['text']);
      if (!text) continue;
      const last = messages.at(-1);
      if (last?.role === 'assistant') {
        last.text += text;
      } else {
        messages.push({ id: `a-${i}`, role: 'assistant', text });
      }
    } else if (kind === 'agent_thought_chunk' || kind === 'thought') {
      const text = extractTextContent(payload['content'] ?? payload['text']);
      if (!text) continue;
      const last = messages.at(-1);
      if (last?.role === 'thought') {
        last.text += text;
      } else {
        messages.push({ id: `t-${i}`, role: 'thought', text });
      }
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const hasTitle =
        typeof payload['title'] === 'string' && payload['title'].length > 0;
      const title = hasTitle
        ? payload['title']
        : typeof payload['toolCallId'] === 'string'
          ? payload['toolCallId']
          : 'Tool call';
      const status =
        typeof payload['status'] === 'string' ? payload['status'] : undefined;
      const toolId =
        typeof payload['toolCallId'] === 'string'
          ? `tool-${payload['toolCallId']}`
          : `tool-${i}`;
      const existing = messages.find((m) => m.id === toolId);
      if (existing) {
        // `tool_call_update` frames carry no title; keep the initial title
        // instead of degrading every executed tool card to its raw call id.
        if (hasTitle) existing.toolTitle = title;
        if (status) existing.toolStatus = status;
      } else {
        messages.push({
          id: toolId,
          role: 'tool',
          text: '',
          toolTitle: title,
          toolStatus: status,
        });
      }
    }
  }
  return messages;
}

function ReadOnlyRemoteSessionView({
  origin,
  resolution,
}: {
  origin: string;
  resolution: RemoteSessionResolutionResponse;
}) {
  const { t } = useI18n();
  const [events, setEvents] = useState<RemoteTranscriptEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasEarlierMessages, setHasEarlierMessages] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  // A failed "load older" keeps the loaded transcript and the live stream:
  // folding it into `error` tore the subscription down while the badge still
  // said Live (the subscribe effect depends on `error`).
  const [pagingError, setPagingError] = useState<string | undefined>();
  const [lastEventId, setLastEventId] = useState<number | undefined>();
  const [staleReason, setStaleReason] = useState<string | undefined>();
  const [live, setLive] = useState(resolution.live);
  const [reloadTick, setReloadTick] = useState(0);
  const olderAbortRef = useRef<AbortController | null>(null);
  // Frames replayed from the resume watermark can repeat what the first page
  // already showed; keep the rendered list stable.
  const seenEventsRef = useRef(new Set<string>());

  useEffect(() => {
    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
    const abort = new AbortController();
    setLoading(true);
    setLoadingOlder(false);
    setHasEarlierMessages(false);
    setNextCursor(undefined);
    setError(undefined);
    setPagingError(undefined);
    setLastEventId(undefined);
    seenEventsRef.current = new Set();
    setStaleReason(undefined);

    void fetchRemoteSessionTranscript(origin, resolution.target, {
      limit: 100,
      signal: abort.signal,
    })
      .then((page) => {
        if (abort.signal.aborted) return;
        setEvents(page.events ?? []);
        setHasEarlierMessages(page.hasMore === true);
        setNextCursor(page.nextCursor);
        setLastEventId(page.lastEventId);
        setLive(page.live);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (abort.signal.aborted) return;
        setLoading(false);
        if (
          err instanceof DaemonHttpError &&
          (err.status === 401 ||
            err.status === 403 ||
            err.status === 409 ||
            err.status === 503)
        ) {
          setStaleReason(err.message);
        } else {
          setError(
            err instanceof Error
              ? err.message
              : t('collab.remoteSession.loadError'),
          );
        }
      });

    return () => {
      abort.abort();
      olderAbortRef.current?.abort();
    };
  }, [origin, resolution.target, reloadTick, t]);

  const handleLoadOlder = useCallback(() => {
    if (!nextCursor || loadingOlder) return;
    olderAbortRef.current?.abort();
    const abort = new AbortController();
    olderAbortRef.current = abort;
    setLoadingOlder(true);
    setPagingError(undefined);

    void fetchRemoteSessionTranscript(origin, resolution.target, {
      limit: 100,
      cursor: nextCursor,
      signal: abort.signal,
    })
      .then((page) => {
        if (abort.signal.aborted) return;
        setEvents((prev) => [...(page.events ?? []), ...prev]);
        setHasEarlierMessages(page.hasMore === true);
        setNextCursor(page.nextCursor);
        setLoadingOlder(false);
      })
      .catch((err: unknown) => {
        if (abort.signal.aborted) return;
        setLoadingOlder(false);
        if (
          err instanceof DaemonHttpError &&
          (err.status === 401 ||
            err.status === 403 ||
            err.status === 409 ||
            err.status === 503)
        ) {
          setStaleReason(err.message);
        } else {
          setPagingError(
            err instanceof Error
              ? err.message
              : t('collab.remoteSession.loadError'),
          );
        }
      });
  }, [loadingOlder, nextCursor, origin, resolution.target, t]);

  useEffect(() => {
    if (loading || error || !live || staleReason) return;
    const unsubscribe = subscribeRemoteSessionEvents(
      origin,
      resolution.target,
      {
        onEvent: (ev) => {
          const key = JSON.stringify(ev);
          if (seenEventsRef.current.has(key)) return;
          seenEventsRef.current.add(key);
          setEvents((prev) => [...prev, ev as RemoteTranscriptEvent]);
        },
        onStale: (reason) => {
          setLive(false);
          setStaleReason(reason);
        },
        onError: (streamError) => {
          setLive(false);
          setStaleReason(streamError.message);
        },
        onClose: () => {
          setLive(false);
        },
        onResync: () => {
          // The ring dropped frames before this cursor; refetch the page and
          // let the view resubscribe from the new watermark.
          setReloadTick((n) => n + 1);
        },
      },
      { lastEventId },
    );
    return unsubscribe;
  }, [
    error,
    lastEventId,
    live,
    loading,
    origin,
    resolution.target,
    staleReason,
  ]);

  const messages = useMemo(() => projectTranscriptEvents(events), [events]);

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      data-testid="remote-session-readonly-view"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
            {t('collab.remoteSession.readOnly')}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5">
            {staleReason
              ? t('collab.remoteSession.statusStale')
              : live
                ? t('collab.remoteSession.statusLive')
                : t('collab.remoteSession.statusPersisted')}
          </span>
          <span
            className="truncate"
            title={`${origin} · ${resolution.workspaceCwd}`}
          >
            {origin}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setReloadTick((n) => n + 1)}
            title={t('collab.remoteSession.reload')}
          >
            <RefreshCwIcon className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {staleReason && (
        <div
          className="flex items-center gap-2 border-b border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground"
          role="status"
        >
          <AlertTriangleIcon className="h-3.5 w-3.5 shrink-0" />
          <span>
            {t('collab.remoteSession.staleBanner', { reason: staleReason })}
          </span>
        </div>
      )}

      {error && (
        <div className="border-b border-border bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {pagingError && (
        <div
          className="border-b border-border bg-destructive/10 px-3 py-2 text-xs text-destructive"
          data-testid="remote-session-paging-error"
        >
          {pagingError}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-sm">
        {hasEarlierMessages &&
          (nextCursor ? (
            <div className="flex justify-center">
              <Button
                size="xs"
                variant="outline"
                disabled={loadingOlder}
                data-testid="remote-session-load-older"
                onClick={handleLoadOlder}
              >
                {loadingOlder
                  ? t('collab.remoteSession.loadingOlder')
                  : t('collab.remoteSession.loadOlder')}
              </Button>
            </div>
          ) : (
            <div className="text-xs text-muted-foreground">
              {t('collab.remoteSession.showingRecent')}
            </div>
          ))}
        {loading && messages.length === 0 ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderCircleIcon className="h-3.5 w-3.5 animate-spin" />
            <span>{t('collab.remoteSession.loadingTranscript')}</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="text-xs text-muted-foreground">
            {t('collab.remoteSession.emptyTranscript')}
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={
                msg.role === 'user'
                  ? 'rounded-md bg-muted/60 px-3 py-2'
                  : msg.role === 'thought'
                    ? 'border-l-2 border-border pl-2.5 text-xs text-muted-foreground'
                    : msg.role === 'tool'
                      ? 'rounded border border-border px-2.5 py-1.5 text-xs text-muted-foreground'
                      : 'px-0.5'
              }
            >
              {msg.role === 'tool' ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono">{msg.toolTitle}</span>
                  {msg.toolStatus && <span>{msg.toolStatus}</span>}
                </div>
              ) : (
                <Markdown content={msg.text} />
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/**
 * Isolated side panel for a delegated remote session. Keeps the source
 * conversation and its daemon provider untouched while resolving and rendering
 * the validated target directly from browser-owned connections.
 */
export function RemoteSessionPanel({ target }: RemoteSessionPanelProps) {
  const { t } = useI18n();
  const sourceWorkspace = useWorkspace();
  const daemonTarget = useDaemonTargetOptional();
  const [preferredOrigin, setPreferredOrigin] = useState<string | undefined>();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<
    { status: 'loading' } | RemoteSessionResolveResult
  >({ status: 'loading' });

  const activeOrigin = useMemo(() => {
    return (
      getAllowedDaemonOrigin(sourceWorkspace.baseUrl) ?? window.location.origin
    );
  }, [sourceWorkspace.baseUrl]);

  const coversOrigin = useCallback(
    (origin: string) => {
      if (daemonTarget) return daemonTarget.coversOrigin(origin);
      return origin === activeOrigin || origin === window.location.origin;
    },
    [activeOrigin, daemonTarget],
  );

  useEffect(() => {
    const abort = new AbortController();
    setState({ status: 'loading' });
    void resolveRemoteSessionTarget(target, {
      activeOrigin,
      coversOrigin,
      preferredOrigin,
      signal: abort.signal,
    }).then((result) => {
      if (!abort.signal.aborted) {
        setState(result);
      }
    });
    return () => {
      abort.abort();
    };
  }, [activeOrigin, attempt, coversOrigin, preferredOrigin, target]);

  if (state.status === 'loading') {
    return (
      <div
        className="flex h-full items-center justify-center gap-2 p-4 text-xs text-muted-foreground"
        data-testid="remote-session-panel-loading"
      >
        <LoaderCircleIcon className="h-4 w-4 animate-spin" />
        <span>{t('collab.remoteSession.validating')}</span>
      </div>
    );
  }

  if (state.status === 'ambiguous') {
    return (
      <div
        className="flex h-full flex-col gap-3 p-4 text-sm"
        data-testid="remote-session-panel-ambiguous"
      >
        <div className="font-medium">
          {t('collab.remoteSession.selectConnectionTitle')}
        </div>
        <p className="text-xs text-muted-foreground">
          {t('collab.remoteSession.selectConnectionBody')}
        </p>
        <div className="flex flex-col gap-2">
          {state.candidates.map((candidate) => (
            <Button
              key={candidate.origin}
              variant="outline"
              size="sm"
              className="justify-start"
              onClick={() => {
                setPreferredOrigin(candidate.origin);
              }}
            >
              <span className="truncate">{candidate.origin}</span>
              {candidate.displayName && (
                <span className="ml-2 text-xs text-muted-foreground">
                  ({candidate.displayName})
                </span>
              )}
            </Button>
          ))}
        </div>
      </div>
    );
  }

  if (state.status === 'csp_blocked') {
    return (
      <div
        className="flex h-full flex-col gap-3 p-4 text-sm"
        data-testid="remote-session-panel-csp-blocked"
      >
        <div className="font-medium">{t('collab.remoteSession.cspTitle')}</div>
        <p className="text-xs text-muted-foreground">
          {t('collab.remoteSession.cspBody')}
        </p>
        <div className="flex flex-col gap-2">
          {state.origins.map((origin) => {
            const url = new URL(window.location.href);
            if (!url.searchParams.getAll('fanout').includes(origin)) {
              url.searchParams.append('fanout', origin);
            }
            return (
              <a
                key={origin}
                href={url.toString()}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs text-primary underline"
              >
                <ExternalLinkIcon className="h-3.5 w-3.5" />
                <span>
                  {t('collab.remoteSession.openInNewTab', { origin })}
                </span>
              </a>
            );
          })}
        </div>
        <div>
          <Button
            size="xs"
            variant="outline"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t('collab.remoteSession.retry')}
          </Button>
        </div>
      </div>
    );
  }

  if (state.status !== 'ready') {
    const message =
      state.status === 'auth_required'
        ? t('collab.remoteSession.authRequired', {
            origins: state.origins.join(', '),
          })
        : state.reason;
    return (
      <div
        className="flex h-full flex-col gap-3 p-4 text-sm"
        data-testid="remote-session-panel-unavailable"
      >
        <div className="flex items-center gap-2 font-medium">
          <AlertTriangleIcon className="h-4 w-4 text-muted-foreground" />
          <span>{t('collab.remoteSession.unavailableTitle')}</span>
        </div>
        <p className="text-xs text-muted-foreground">{message}</p>
        <div>
          <Button
            size="xs"
            variant="outline"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t('collab.remoteSession.retry')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <ReadOnlyRemoteSessionView
      origin={state.origin}
      resolution={state.resolution}
    />
  );
}
