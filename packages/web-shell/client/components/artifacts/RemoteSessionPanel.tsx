/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DaemonWorkspaceProvider,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  DaemonHttpError,
  type RemoteSessionResolutionResponse,
  type RemoteSessionTarget,
  type SessionAgentRunFrame,
} from '@qwen-code/sdk/daemon';
import {
  AlertTriangleIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  SquareIcon,
} from 'lucide-react';
import { getAllowedDaemonOrigin, getDaemonToken } from '../../config/daemon';
import { useDaemonTargetOptional } from '../../config/daemon-target';
import { useI18n } from '../../i18n';
import {
  fetchRemoteSessionTranscript,
  resolveRemoteSessionTarget,
  setPreferredRemoteOrigin,
  subscribeRemoteSessionEvents,
  type RemoteSessionResolveResult,
  type RemoteTranscriptEvent,
} from '../../utils/remote-session-resolver';
import { Markdown } from '../messages/Markdown';
import { ToolApproval } from '../messages/ToolApproval';
import { toApprovalRequest } from '../workspace-agents/session-agent-live-runs';
import { Button } from '../ui/button';
import { SessionPanel } from './SessionPanel';

export interface RemoteSessionHostRunContext {
  sourceSessionId: string;
  runId: string;
  agentName: string;
}

export interface RemoteSessionPanelProps {
  tabId: string;
  title: string;
  target: RemoteSessionTarget;
  hostRun?: RemoteSessionHostRunContext;
  liveHostRuns?: readonly SessionAgentRunFrame[];
  onCancelHostRun?: (runId: string) => Promise<void>;
  onRespondHostPermission?: (
    runId: string,
    requestId: string,
    optionId: string,
  ) => Promise<void>;
  onError?: (error: unknown, fallback: string) => void;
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
      const title =
        typeof payload['title'] === 'string'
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
        existing.toolTitle = title;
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
  hostRun,
  liveHostRun,
  onCancelHostRun,
  onRespondHostPermission,
}: {
  origin: string;
  resolution: RemoteSessionResolutionResponse;
  hostRun?: RemoteSessionHostRunContext;
  liveHostRun?: SessionAgentRunFrame;
  onCancelHostRun?: (runId: string) => Promise<void>;
  onRespondHostPermission?: (
    runId: string,
    requestId: string,
    optionId: string,
  ) => Promise<void>;
}) {
  const { t } = useI18n();
  const [events, setEvents] = useState<RemoteTranscriptEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const [staleReason, setStaleReason] = useState<string | undefined>();
  const [live, setLive] = useState(resolution.live);
  const [reloadTick, setReloadTick] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [answeredRequestId, setAnsweredRequestId] = useState<
    string | undefined
  >();

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setError(undefined);
    setStaleReason(undefined);

    void fetchRemoteSessionTranscript(origin, resolution.target, {
      limit: 100,
      signal: abort.signal,
    })
      .then((page) => {
        if (abort.signal.aborted) return;
        setEvents(page.events ?? []);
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
              : 'Could not load remote transcript.',
          );
        }
      });

    return () => {
      abort.abort();
    };
  }, [origin, resolution.target, reloadTick]);

  useEffect(() => {
    if (loading || error || !live || staleReason) return;
    const unsubscribe = subscribeRemoteSessionEvents(
      origin,
      resolution.target,
      {
        onEvent: (ev) => {
          setEvents((prev) => [...prev, ev as RemoteTranscriptEvent]);
        },
        onStale: (reason) => {
          setLive(false);
          setStaleReason(reason);
        },
        onError: () => {
          setLive(false);
        },
      },
    );
    return unsubscribe;
  }, [error, live, loading, origin, resolution.target, staleReason]);

  const messages = useMemo(() => projectTranscriptEvents(events), [events]);
  const isHostRunActive =
    liveHostRun !== undefined &&
    (liveHostRun.status === 'queued' ||
      liveHostRun.status === 'running' ||
      liveHostRun.status === 'awaiting_approval');
  const pendingPermission =
    liveHostRun?.permission &&
    liveHostRun.permission.requestId !== answeredRequestId
      ? liveHostRun.permission
      : undefined;

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      data-testid="remote-session-readonly-view"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
            Read-only
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5">
            {staleReason ? 'Stale' : live ? 'Live' : 'Persisted'}
          </span>
          <span
            className="truncate"
            title={`${origin} · ${resolution.workspaceCwd}`}
          >
            {origin}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {hostRun && isHostRunActive && onCancelHostRun && (
            <Button
              size="xs"
              variant="ghost"
              disabled={stopping}
              onClick={() => {
                setStopping(true);
                void onCancelHostRun(hostRun.runId).finally(() =>
                  setStopping(false),
                );
              }}
            >
              <SquareIcon className="mr-1 h-3 w-3" />
              {stopping ? 'Stopping…' : 'Stop'}
            </Button>
          )}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setReloadTick((n) => n + 1)}
            title="Reload transcript"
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
            Live view ended ({staleReason}). Displayed transcript may be stale.
          </span>
        </div>
      )}

      {error && (
        <div className="border-b border-border bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-sm">
        {loading && messages.length === 0 ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderCircleIcon className="h-3.5 w-3.5 animate-spin" />
            <span>Loading remote session transcript…</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="text-xs text-muted-foreground">
            No transcript messages recorded yet.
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

      {hostRun && pendingPermission && onRespondHostPermission && (
        <div className="border-t border-border p-3">
          <ToolApproval
            request={toApprovalRequest(pendingPermission, hostRun.agentName, t)}
            keyboardActive={false}
            onConfirm={(requestId, optionId) => {
              setAnsweredRequestId(requestId);
              void onRespondHostPermission(
                hostRun.runId,
                requestId,
                optionId,
              ).catch(() => setAnsweredRequestId(undefined));
            }}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Isolated side panel for a delegated remote session. Keeps the source
 * conversation and its daemon provider untouched while resolving and rendering
 * the validated target directly from browser-owned connections.
 */
export function RemoteSessionPanel({
  tabId,
  title,
  target,
  hostRun,
  liveHostRuns,
  onCancelHostRun,
  onRespondHostPermission,
  onError,
}: RemoteSessionPanelProps) {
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

  const liveHostRun = useMemo(
    () =>
      hostRun && liveHostRuns
        ? liveHostRuns.find((run) => run.runId === hostRun.runId)
        : undefined,
    [hostRun, liveHostRuns],
  );

  if (state.status === 'loading') {
    return (
      <div
        className="flex h-full items-center justify-center gap-2 p-4 text-xs text-muted-foreground"
        data-testid="remote-session-panel-loading"
      >
        <LoaderCircleIcon className="h-4 w-4 animate-spin" />
        <span>Validating remote session target…</span>
      </div>
    );
  }

  if (state.status === 'ambiguous') {
    return (
      <div
        className="flex h-full flex-col gap-3 p-4 text-sm"
        data-testid="remote-session-panel-ambiguous"
      >
        <div className="font-medium">Select target connection</div>
        <p className="text-xs text-muted-foreground">
          Multiple saved daemon connections match this workspace and runtime
          generation. Choose which authorized connection to use:
        </p>
        <div className="flex flex-col gap-2">
          {state.candidates.map((candidate) => (
            <Button
              key={candidate.origin}
              variant="outline"
              size="sm"
              className="justify-start"
              onClick={() => {
                setPreferredRemoteOrigin(target, candidate.origin);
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
        <div className="font-medium">Connection requires page reload</div>
        <p className="text-xs text-muted-foreground">
          This saved daemon origin is outside the current page&apos;s Content
          Security Policy. Open it in a new tab or reload with fanout enabled so
          your current draft stays intact.
        </p>
        <div className="flex flex-col gap-2">
          {state.origins.map((origin) => {
            const url = new URL(window.location.href);
            url.searchParams.set('daemon', origin);
            return (
              <a
                key={origin}
                href={url.toString()}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs text-primary underline"
              >
                <ExternalLinkIcon className="h-3.5 w-3.5" />
                <span>Open {origin} in new tab</span>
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
            Retry
          </Button>
        </div>
      </div>
    );
  }

  if (state.status !== 'ready') {
    const message =
      state.status === 'auth_required'
        ? `Authentication required for target daemon (${state.origins.join(', ')}). Reconnect that daemon first.`
        : state.reason;
    return (
      <div
        className="flex h-full flex-col gap-3 p-4 text-sm"
        data-testid="remote-session-panel-unavailable"
      >
        <div className="flex items-center gap-2 font-medium">
          <AlertTriangleIcon className="h-4 w-4 text-muted-foreground" />
          <span>Remote session unavailable</span>
        </div>
        <p className="text-xs text-muted-foreground">{message}</p>
        <div>
          <Button
            size="xs"
            variant="outline"
            onClick={() => setAttempt((n) => n + 1)}
          >
            Retry
          </Button>
        </div>
      </div>
    );
  }

  if (state.resolution.accessMode === 'read-only') {
    return (
      <ReadOnlyRemoteSessionView
        origin={state.origin}
        resolution={state.resolution}
        hostRun={hostRun}
        liveHostRun={liveHostRun}
        onCancelHostRun={onCancelHostRun}
        onRespondHostPermission={onRespondHostPermission}
      />
    );
  }

  // Ordinary remote Qwen sub-session: mount an isolated DaemonWorkspaceProvider
  // bound strictly to the validated target origin and workspace, omitting host
  // panel callbacks so auxiliary previews never leak to the source daemon.
  const targetToken = getDaemonToken(state.origin);
  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="remote-session-interactive-view"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
        <span className="truncate" title={state.origin}>
          Remote: {state.origin}
        </span>
        <span className="truncate font-mono">
          {state.resolution.workspaceCwd}
        </span>
      </div>
      <div className="min-h-0 flex-1">
        <DaemonWorkspaceProvider
          key={`${state.origin}:${state.resolution.workspaceCwd}:${target.workspaceGeneration}`}
          baseUrl={state.origin}
          token={targetToken}
          workspaceCwd={state.resolution.workspaceCwd}
        >
          <SessionPanel
            tabId={tabId}
            sessionId={target.nativeSessionId}
            workspaceCwd={state.resolution.workspaceCwd}
            title={title}
            onError={onError}
          />
        </DaemonWorkspaceProvider>
      </div>
    </div>
  );
}
