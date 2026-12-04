/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DaemonHttpError,
  type RemoteSessionResolutionResponse,
  type RemoteSessionTarget,
} from '@qwen-code/sdk/daemon';
import { getAllowedDaemonOrigin, getDaemonToken } from '../config/daemon';
import { getHostClient } from '../config/host-fanout';
import { readRemoteConnections } from '../config/remote-connections';
import { readWorkspaceHosts } from '../config/workspace-hosts';

export function remoteSessionTabId(target: RemoteSessionTarget): string {
  return `remote-session:${target.ownerId ?? ''}:${target.workspaceId}:${target.program}:${target.nativeSessionId}:${target.workspaceGeneration}`;
}

export interface RemoteSessionCandidateOrigin {
  origin: string;
  workspaceCwd: string;
  displayName?: string;
}

export type RemoteSessionResolveResult =
  | {
      status: 'ready';
      origin: string;
      resolution: RemoteSessionResolutionResponse;
    }
  | {
      status: 'ambiguous';
      candidates: RemoteSessionCandidateOrigin[];
    }
  | {
      status: 'csp_blocked';
      origins: string[];
    }
  | {
      status: 'auth_required';
      origins: string[];
    }
  | {
      status: 'unsupported_adapter';
      reason: string;
    }
  | {
      status: 'generation_mismatch';
      reason: string;
    }
  | {
      status: 'untrusted';
      reason: string;
    }
  | {
      status: 'draining';
      reason: string;
    }
  | {
      status: 'unavailable';
      reason: string;
    };

export interface ResolveRemoteSessionOptions {
  activeOrigin: string;
  coversOrigin: (origin: string) => boolean;
  preferredOrigin?: string;
  signal?: AbortSignal;
}

function collectOperatorSavedOrigins(activeOrigin: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (raw: string | undefined) => {
    if (!raw) return;
    const normalized = getAllowedDaemonOrigin(raw);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    ordered.push(normalized);
  };
  push(activeOrigin);
  for (const origin of readRemoteConnections()) {
    push(origin);
  }
  for (const host of readWorkspaceHosts()) {
    push(host.origin);
  }
  return ordered;
}

function buildAuthHeaders(origin: string): Record<string, string> {
  const token = getDaemonToken(origin);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function resolveRemoteSessionTarget(
  target: RemoteSessionTarget,
  options: ResolveRemoteSessionOptions,
): Promise<RemoteSessionResolveResult> {
  if (target.kind === 'adapter-session' || target.program !== 'qwen') {
    return {
      status: 'unsupported_adapter',
      reason: `Direct session view is not supported for program "${target.program}".`,
    };
  }
  if (target.kind !== 'qwen-agent-session') {
    return {
      status: 'unavailable',
      reason: 'Direct session view only supports hidden Qwen agent sessions.',
    };
  }

  const savedOrigins = collectOperatorSavedOrigins(options.activeOrigin);
  const covered: string[] = [];
  const cspBlocked: string[] = [];
  for (const origin of savedOrigins) {
    if (options.coversOrigin(origin)) {
      covered.push(origin);
    } else {
      cspBlocked.push(origin);
    }
  }

  const matched: RemoteSessionCandidateOrigin[] = [];
  const authRequired: string[] = [];
  let untrustedMatch = false;

  await Promise.all(
    covered.map(async (origin) => {
      try {
        const client = getHostClient(origin);
        const cap = await client.capabilities();
        const ws = cap.workspaces?.find(
          (entry) =>
            entry.id === target.workspaceId &&
            entry.workspaceGeneration === target.workspaceGeneration,
        );
        if (!ws) return;
        if (!ws.trusted) {
          untrustedMatch = true;
          return;
        }
        matched.push({
          origin,
          workspaceCwd: ws.cwd,
          ...(ws.displayName ? { displayName: ws.displayName } : {}),
        });
      } catch (error) {
        if (
          error instanceof DaemonHttpError &&
          (error.status === 401 || error.status === 403)
        ) {
          authRequired.push(origin);
        }
      }
    }),
  );

  if (options.signal?.aborted) {
    return { status: 'unavailable', reason: 'Resolution cancelled.' };
  }

  if (matched.length === 0) {
    if (untrustedMatch) {
      return {
        status: 'untrusted',
        reason: 'The target workspace is not trusted.',
      };
    }
    if (cspBlocked.length > 0) {
      return { status: 'csp_blocked', origins: cspBlocked };
    }
    if (authRequired.length > 0) {
      return { status: 'auth_required', origins: authRequired };
    }
    return {
      status: 'unavailable',
      reason:
        'No connected daemon matches this session workspace and runtime generation.',
    };
  }

  let selected = matched[0]!;
  if (matched.length > 1) {
    const preferred = options.preferredOrigin;
    const chosen = preferred
      ? matched.find((item) => item.origin === preferred)
      : undefined;
    if (!chosen) {
      return { status: 'ambiguous', candidates: matched };
    }
    selected = chosen;
  }

  const resolveUrl = `${selected.origin}/workspaces/${encodeURIComponent(target.workspaceId)}/remote-sessions/resolve`;
  let response: Response;
  try {
    response = await fetch(resolveUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildAuthHeaders(selected.origin),
      },
      body: JSON.stringify(target),
      signal: options.signal,
    });
  } catch (error) {
    return {
      status: 'unavailable',
      reason:
        error instanceof Error
          ? error.message
          : 'Could not reach the target daemon.',
    };
  }

  const payload = (await response.json().catch(() => undefined)) as
    | (RemoteSessionResolutionResponse & { error?: string; code?: string })
    | undefined;

  if (response.status === 401) {
    return { status: 'auth_required', origins: [selected.origin] };
  }
  if (response.status === 403) {
    return {
      status: 'untrusted',
      reason: payload?.error ?? 'Access to the target workspace was denied.',
    };
  }
  if (response.status === 409) {
    return {
      status: 'generation_mismatch',
      reason:
        payload?.error ??
        'The target workspace runtime generation changed and is no longer live.',
    };
  }
  if (response.status === 422) {
    return {
      status: 'unsupported_adapter',
      reason:
        payload?.error ??
        `Direct session view is not supported for program "${target.program}".`,
    };
  }
  if (response.status === 503) {
    return {
      status: 'draining',
      reason:
        payload?.error ??
        'The target workspace is currently draining or not ready.',
    };
  }
  if (!response.ok || !payload?.target) {
    return {
      status: 'unavailable',
      reason:
        payload?.error ?? `Target validation failed (${response.status}).`,
    };
  }

  return {
    status: 'ready',
    origin: selected.origin,
    resolution: payload,
  };
}

export interface RemoteTranscriptEvent {
  type?: string;
  sessionUpdate?: string;
  content?: unknown;
  text?: string;
  title?: string;
  status?: string;
  toolCallId?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  [key: string]: unknown;
}

export interface RemoteTranscriptPage {
  events: RemoteTranscriptEvent[];
  hasMore?: boolean;
  nextCursor?: string;
  live: boolean;
  accessMode: 'read-only';
  /** Live-stream watermark captured by the daemon before it read the page, so
   * the client can resume the SSE stream where the snapshot ends instead of
   * losing the frames published in between. */
  lastEventId?: number;
}

export async function fetchRemoteSessionTranscript(
  origin: string,
  target: RemoteSessionTarget,
  options?: { limit?: number; cursor?: string; signal?: AbortSignal },
): Promise<RemoteTranscriptPage> {
  const params = new URLSearchParams({
    workspaceGeneration: target.workspaceGeneration,
    kind: target.kind,
    program: target.program,
  });
  if (options?.limit !== undefined) {
    params.set('limit', String(options.limit));
  }
  if (options?.cursor) {
    params.set('cursor', options.cursor);
  }
  const url = `${origin}/workspaces/${encodeURIComponent(target.workspaceId)}/remote-sessions/${encodeURIComponent(target.nativeSessionId)}/transcript?${params.toString()}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: buildAuthHeaders(origin),
    signal: options?.signal,
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as
      | { error?: string; code?: string }
      | undefined;
    throw new DaemonHttpError(
      response.status,
      body,
      body?.error ?? `Transcript request failed (${response.status}).`,
    );
  }
  return (await response.json()) as RemoteTranscriptPage;
}

export interface RemoteSessionStreamHandlers {
  onEvent: (event: Record<string, unknown>) => void;
  onStale: (reason: string) => void;
  onError: (error: Error) => void;
  /**
   * The bus asked for a state resync (`state_resync_required`): the ring
   * dropped frames before this cursor. The stream stays open, so callers
   * refetch the snapshot instead of treating the session as stale.
   */
  onResync?: (reason: string) => void;
  onClose?: () => void;
}

export function subscribeRemoteSessionEvents(
  origin: string,
  target: RemoteSessionTarget,
  handlers: RemoteSessionStreamHandlers,
  options?: { lastEventId?: number },
): () => void {
  const controller = new AbortController();
  const params = new URLSearchParams({
    workspaceGeneration: target.workspaceGeneration,
    kind: target.kind,
    program: target.program,
  });
  // The daemon replays only when a watermark is supplied; without it every
  // frame published between the transcript read and this attach is lost.
  if (options?.lastEventId !== undefined) {
    params.set('lastEventId', String(options.lastEventId));
  }
  const url = `${origin}/workspaces/${encodeURIComponent(target.workspaceId)}/remote-sessions/${encodeURIComponent(target.nativeSessionId)}/events?${params.toString()}`;

  void (async () => {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          ...buildAuthHeaders(origin),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => undefined)) as
          | { error?: string; code?: string }
          | undefined;
        if (
          response.status === 401 ||
          response.status === 403 ||
          response.status === 409 ||
          response.status === 503
        ) {
          handlers.onStale(
            body?.code ?? body?.error ?? `status_${response.status}`,
          );
          return;
        }
        handlers.onError(
          new Error(
            body?.error ?? `Event subscription failed (${response.status}).`,
          ),
        );
        return;
      }
      const reader = response.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = 'message';
      let dataLines: string[] = [];

      const flushFrame = () => {
        if (dataLines.length === 0) {
          eventName = 'message';
          return;
        }
        const rawData = dataLines.join('\n');
        const currentEvent = eventName;
        eventName = 'message';
        dataLines = [];
        try {
          const parsed = JSON.parse(rawData) as Record<string, unknown>;
          if (currentEvent === 'remote_session_stale') {
            handlers.onStale(
              typeof parsed['reason'] === 'string'
                ? parsed['reason']
                : 'generation_changed',
            );
            controller.abort();
            return;
          }
          // The bridge's synthetic control frames carry no `event:` line and
          // put their discriminator in the JSON body, so without this branch
          // an eviction or resync request would be handed to the transcript
          // projector and silently dropped.
          const frameType =
            typeof parsed['type'] === 'string' ? parsed['type'] : undefined;
          const frameData =
            parsed['data'] && typeof parsed['data'] === 'object'
              ? (parsed['data'] as Record<string, unknown>)
              : undefined;
          const frameReason = (fallback: string): string =>
            typeof frameData?.['reason'] === 'string'
              ? (frameData['reason'] as string)
              : fallback;
          if (frameType === 'client_evicted') {
            // Terminal: the bus closes this subscriber right after the frame.
            handlers.onStale(frameReason('client_evicted'));
            controller.abort();
            return;
          }
          if (frameType === 'stream_error') {
            handlers.onStale(frameReason('stream_error'));
            controller.abort();
            return;
          }
          if (frameType === 'state_resync_required') {
            // Recovery-oriented: the stream keeps flowing, so the caller
            // refetches the snapshot instead of going stale.
            handlers.onResync?.(frameReason('state_resync_required'));
            return;
          }
          if (frameType === 'slow_client_warning') {
            // Advisory backpressure notice: never a transcript frame and not
            // terminal, so it is not forwarded to either handler.
            return;
          }
          handlers.onEvent(parsed);
        } catch {
          // Ignore malformed keepalive frames.
        }
      };

      let reachedEnd = false;
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          reachedEnd = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).replace(/\r$/, '');
          buffer = buffer.slice(newlineIdx + 1);
          if (line === '') {
            flushFrame();
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
          newlineIdx = buffer.indexOf('\n');
        }
      }
      flushFrame();
      if (reachedEnd && !controller.signal.aborted) {
        handlers.onClose?.();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      handlers.onError(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  })();

  return () => {
    controller.abort();
  };
}
