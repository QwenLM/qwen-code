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

const PREFERRED_ORIGINS_STORAGE_KEY = 'qwen-remote-session-preferred-origins';

export function remoteSessionTabId(target: RemoteSessionTarget): string {
  return `remote-session:${target.ownerId ?? ''}:${target.workspaceId}:${target.program}:${target.nativeSessionId}:${target.workspaceGeneration}`;
}

export function remoteSessionPreferenceKey(
  target: Pick<
    RemoteSessionTarget,
    'ownerId' | 'workspaceId' | 'workspaceGeneration'
  >,
): string {
  return `${target.ownerId ?? ''}:${target.workspaceId}:${target.workspaceGeneration}`;
}

function readPreferredOriginsMap(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(PREFERRED_ORIGINS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function getPreferredRemoteOrigin(
  target: Pick<
    RemoteSessionTarget,
    'ownerId' | 'workspaceId' | 'workspaceGeneration'
  >,
): string | undefined {
  return readPreferredOriginsMap()[remoteSessionPreferenceKey(target)];
}

export function setPreferredRemoteOrigin(
  target: Pick<
    RemoteSessionTarget,
    'ownerId' | 'workspaceId' | 'workspaceGeneration'
  >,
  origin: string,
): void {
  try {
    const map = readPreferredOriginsMap();
    map[remoteSessionPreferenceKey(target)] = origin;
    // Keep the preference map bounded.
    const entries = Object.entries(map).slice(-64);
    window.localStorage.setItem(
      PREFERRED_ORIGINS_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(entries)),
    );
  } catch {
    // Storage unavailable (private mode / quota).
  }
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
    const preferred =
      options.preferredOrigin ?? getPreferredRemoteOrigin(target);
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
  hasMoreBackward?: boolean;
  nextCursor?: string;
  backwardCursor?: string;
  live: boolean;
  accessMode: 'interactive' | 'read-only';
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
      body?.error ?? `Transcript request failed (${response.status}).`,
      body?.code ?? 'http_error',
    );
  }
  return (await response.json()) as RemoteTranscriptPage;
}

export interface RemoteSessionStreamHandlers {
  onEvent: (event: Record<string, unknown>) => void;
  onStale: (reason: string) => void;
  onError: (error: Error) => void;
}

export function subscribeRemoteSessionEvents(
  origin: string,
  target: RemoteSessionTarget,
  handlers: RemoteSessionStreamHandlers,
): () => void {
  const controller = new AbortController();
  const params = new URLSearchParams({
    workspaceGeneration: target.workspaceGeneration,
    kind: target.kind,
    program: target.program,
  });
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
          handlers.onEvent(parsed);
        } catch {
          // Ignore malformed keepalive frames.
        }
      };

      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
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
