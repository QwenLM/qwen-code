/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lookup } from 'node:dns';
import type { Agent } from 'undici';
import {
  normalizeSessionIdForLookup,
  parseCallerSuppliedSessionId,
} from './support/config/session-id.js';
import { loadUndici } from './support/utils/load-undici.js';
import { daemonLinkUrl, type DaemonLink } from './daemon-links.js';
import { isLoopbackAddress, isLoopbackBind } from './loopback-binds.js';

/** The version of the routes another daemon mounts for its link grants. */
const PROTOCOL_VERSION = 1;

const RESOLVE_TIMEOUT_MS = 30_000;
const MAX_RESOLVE_BYTES = 1024 * 1024;
/** B writes a keepalive every 15 seconds. */
export const LINK_IDLE_TIMEOUT_MS = 60_000;
const MAX_EVENT_BYTES = 4 * 1024 * 1024;
const MAX_REMOTE_TEXT = 1_000;
const PRE_DISPATCH_UNAVAILABLE_CODES = new Set([
  'daemon_runtime_failed',
  'daemon_runtime_starting',
  'draining',
  'not_ready',
  'parent_not_persisted',
  'sse_connection_limit_exceeded',
]);

/** A launch failure, with whether the turn may have started on the target. */
export class DaemonLinkError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly mayHaveStarted: boolean,
  ) {
    super(message);
  }
}

export interface LinkedWorkspace {
  workspaceId: string;
  workspaceCwd: string;
  workspaceGeneration: string;
}

export interface LinkedLaunchRequest extends LinkedWorkspace {
  prompt: string;
  completion: 'sent' | 'first-turn';
  approvalMode: string;
  callerSessionId: string;
  callerWorkspaceCwd: string;
  callerTitle?: string;
  sessionId?: string;
  name?: string;
  model?: string;
  reasoningEffort?: string;
  callerReasoningEffort?: string;
}

export type LinkedLaunchEvent =
  | ({ type: 'accepted'; sessionId: string; taskId?: string } & LinkedWorkspace)
  | { type: 'dispatched' }
  | { type: 'waiting'; waitingForInput: boolean }
  | { type: 'first_turn'; result: string; stopReason: string }
  | { type: 'completion'; notification: Record<string, unknown> }
  | {
      type: 'settled';
      status: 'completed' | 'failed' | 'cancelled';
      lostContact?: boolean;
    };

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** Text another daemon sent, made safe to show the model. */
function remoteText(value: unknown, max = MAX_REMOTE_TEXT): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(CONTROL_CHARS, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function endpoint(link: DaemonLink, route: string): URL {
  const base = daemonLinkUrl(link);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return new URL(route, base);
}

/** Never names the URL: the model knows the daemon only by its link. */
/** Failures before a connection opened: the request never left this host. */
const NOT_CONNECTED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function unreachable(link: DaemonLink, error: unknown): DaemonLinkError {
  const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause
    ?.code;
  const detail =
    typeof cause === 'string'
      ? ` (${cause})`
      : error instanceof Error && error.name === 'TimeoutError'
        ? ' (timed out)'
        : '';
  return new DaemonLinkError(
    `Could not reach daemon "${link.name}"${detail}.`,
    'unreachable',
    false,
  );
}

export async function readCapped(
  response: Response,
  max: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new Error('response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The target's refusal, passed on with the workspaces it lists. */
function refusal(
  link: DaemonLink,
  status: number,
  body: Record<string, unknown> | undefined,
): DaemonLinkError {
  const code = remoteText(body?.['code'], 64) || `http_${status}`;
  const reason = remoteText(body?.['error']) || `HTTP ${status}`;
  const workspaces = Array.isArray(body?.['workspaces'])
    ? (body['workspaces'] as unknown[])
        .slice(0, 50)
        .map((entry) => {
          const workspace = entry as Record<string, unknown> | null;
          const cwd = remoteText(workspace?.['workspaceCwd'], 300);
          const id = remoteText(workspace?.['workspaceId'], 64);
          return cwd && id ? `${cwd} (${id})` : cwd || id;
        })
        .filter(Boolean)
    : [];
  const list =
    workspaces.length > 0
      ? ` Workspaces this link can use: ${workspaces.join(', ')}.`
      : '';
  return new DaemonLinkError(
    `Daemon "${link.name}" refused: ${reason}${list}`,
    code,
    false,
  );
}

let loopbackDispatcher: Agent | undefined;

async function post(
  link: DaemonLink,
  url: URL,
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  const init: RequestInit = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${link.secret}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
    // A redirect would replay the secret to another origin.
    redirect: 'error',
    signal,
  };
  return fetchDaemonLink(url, init);
}

export async function fetchDaemonLink(url: URL, init: RequestInit) {
  if (url.protocol !== 'http:' || !isLoopbackBind(url.hostname)) {
    return fetch(url, init);
  }

  // The plaintext loopback exception requires a direct connection.
  const undici = await loadUndici();
  loopbackDispatcher ??= new undici.Agent({
    connect: {
      lookup(hostname, options, callback) {
        lookup(hostname, { ...options, all: true }, (error, addresses) => {
          if (error) return callback(error, '');
          const loopbacks = addresses.filter(({ address }) =>
            isLoopbackAddress(address),
          );
          const first = loopbacks[0];
          if (!first) {
            return callback(
              new Error(
                'The link hostname did not resolve to a loopback address.',
              ),
              '',
            );
          }
          if (options.all) return callback(null, loopbacks);
          callback(null, first.address, first.family);
        });
      },
    },
  });
  const directFetch = undici.fetch as unknown as typeof fetch;
  const directInit = { ...init, dispatcher: loopbackDispatcher };
  // Node's FormData would otherwise be sent by the separate undici
  // implementation as the literal text "[object FormData]".
  if (init.body instanceof FormData) {
    const form = new undici.FormData();
    init.body.forEach((value, key) => form.append(key, value));
    directInit.body = form as unknown as FormData;
  }
  return directFetch(url, directInit);
}

const isBinding = (value: Record<string, unknown>): boolean =>
  ['workspaceId', 'workspaceCwd', 'workspaceGeneration'].every(
    (key) =>
      typeof value[key] === 'string' &&
      (value[key] as string).length > 0 &&
      (value[key] as string).length <= 4096,
  );

/** Resolve a workspace selector on the linked daemon. */
export async function resolveLinkedWorkspace(
  link: DaemonLink,
  selector: string,
  signal?: AbortSignal,
  requireFollowUp = false,
  capabilities?: {
    callerReasoningEffort?: boolean;
    requestedReasoningEffort?: boolean;
  },
): Promise<LinkedWorkspace> {
  // The URL policy is checked before anything is sent.
  const url = endpoint(link, 'daemon-link/sub-sessions/resolve');
  const timeout = AbortSignal.timeout(RESOLVE_TIMEOUT_MS);
  let response: Response;
  let text: string;
  try {
    response = await post(
      link,
      url,
      { protocolVersion: PROTOCOL_VERSION, workspace: selector },
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    text = await readCapped(response, MAX_RESOLVE_BYTES);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw unreachable(link, error);
  }
  const body = parseJson(text);
  if (!response.ok) throw refusal(link, response.status, body);
  if (!body || !isBinding(body)) {
    throw new DaemonLinkError(
      `Daemon "${link.name}" sent an invalid workspace binding.`,
      'invalid_response',
      false,
    );
  }
  if (
    requireFollowUp &&
    (body['protocolVersion'] !== PROTOCOL_VERSION ||
      body['supportsSessionFollowUp'] !== true)
  ) {
    throw new DaemonLinkError(
      `Daemon "${link.name}" does not support sub-session follow-ups. Upgrade the target daemon.`,
      'follow_up_unsupported',
      false,
    );
  }
  if (capabilities) {
    capabilities.callerReasoningEffort =
      body['supportsCallerReasoningEffort'] === true;
    capabilities.requestedReasoningEffort =
      body['supportsRequestedReasoningEffort'] === true;
  }
  return {
    workspaceId: body['workspaceId'] as string,
    workspaceCwd: body['workspaceCwd'] as string,
    workspaceGeneration: body['workspaceGeneration'] as string,
  };
}

function matchesLaunch(
  request: LinkedLaunchRequest,
  event: LinkedLaunchEvent | undefined,
): boolean {
  if (
    event?.type !== 'accepted' ||
    event.workspaceId !== request.workspaceId ||
    event.workspaceCwd !== request.workspaceCwd ||
    event.workspaceGeneration !== request.workspaceGeneration
  )
    return false;
  if (request.sessionId === undefined) return true;
  const sessionId = normalizeSessionIdForLookup(request.sessionId);
  const prefix = `${sessionId}:`;
  return (
    event.sessionId === sessionId &&
    event.taskId?.startsWith(prefix) === true &&
    parseCallerSuppliedSessionId(event.taskId.slice(prefix.length)).kind ===
      'valid'
  );
}

function parseEvent(
  link: DaemonLink,
  name: string,
  data: string,
): LinkedLaunchEvent | DaemonLinkError | undefined {
  const value = parseJson(data);
  if (!value) return undefined;
  switch (name) {
    case 'accepted':
      return typeof value['sessionId'] === 'string' &&
        /^[A-Za-z0-9_-]{1,128}$/.test(value['sessionId']) &&
        isBinding(value)
        ? {
            type: 'accepted',
            sessionId: value['sessionId'],
            ...(typeof value['taskId'] === 'string'
              ? { taskId: value['taskId'] }
              : {}),
            workspaceId: value['workspaceId'] as string,
            workspaceCwd: value['workspaceCwd'] as string,
            workspaceGeneration: value['workspaceGeneration'] as string,
          }
        : undefined;
    case 'dispatched':
      return { type: 'dispatched' };
    case 'waiting':
      return typeof value['waitingForInput'] === 'boolean'
        ? { type: 'waiting', waitingForInput: value['waitingForInput'] }
        : undefined;
    case 'first_turn':
      return typeof value['result'] === 'string'
        ? {
            type: 'first_turn',
            result: value['result'],
            stopReason: remoteText(value['stopReason'], 128) || 'end_turn',
          }
        : undefined;
    case 'completion': {
      const notification = value['notification'];
      return typeof notification === 'object' &&
        notification !== null &&
        !Array.isArray(notification)
        ? {
            type: 'completion',
            notification: notification as Record<string, unknown>,
          }
        : undefined;
    }
    case 'settled': {
      const status = value['status'];
      return status === 'completed' ||
        status === 'failed' ||
        status === 'cancelled'
        ? {
            type: 'settled',
            status,
            ...(value['lostContact'] === true ? { lostContact: true } : {}),
          }
        : undefined;
    }
    case 'error':
      return new DaemonLinkError(
        `Daemon "${link.name}": ${remoteText(value['message']) || 'the launch failed'}`,
        remoteText(value['code'], 64) || 'launch_failed',
        value['mayHaveStarted'] !== false,
      );
    default:
      return undefined;
  }
}

/**
 * Send a launch and pass its events on until the target settles it. Throws
 * a {@link DaemonLinkError} for a refusal, an `error` event, or lost
 * contact: no byte for {@link LINK_IDLE_TIMEOUT_MS}, a closed connection, or
 * a failed request. Never resends.
 */
export async function streamLinkedLaunch(
  link: DaemonLink,
  request: LinkedLaunchRequest,
  onEvent: (event: LinkedLaunchEvent) => void,
  signal: AbortSignal,
  idleMs = LINK_IDLE_TIMEOUT_MS,
): Promise<void> {
  const url = endpoint(link, 'daemon-link/sub-sessions');
  const idle = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), idleMs);
    timer.unref?.();
  };
  let sent = false;
  const lost = (started: boolean, detail?: string) =>
    new DaemonLinkError(
      `Lost contact with daemon "${link.name}"${detail ? ` (${detail})` : ''}.`,
      'lost_contact',
      started,
    );
  try {
    touch();
    let response: Response;
    try {
      response = await post(
        link,
        url,
        { protocolVersion: PROTOCOL_VERSION, ...request },
        AbortSignal.any([signal, idle.signal]),
      );
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause
        ?.code;
      if (typeof cause === 'string' && NOT_CONNECTED_CODES.has(cause)) {
        throw unreachable(link, error);
      }
      // The request may have reached the target before the connection failed.
      throw lost(true);
    }
    sent = true;
    if (!response.ok) {
      const { status } = response;
      if (status === 408 || status === 502 || status === 504) {
        // A proxy can return these errors after it forwards the POST.
        await response.body?.cancel().catch(() => undefined);
        throw lost(true, `HTTP ${status}`);
      }
      let text = '';
      try {
        text = await readCapped(response, MAX_RESOLVE_BYTES);
      } catch {
        // The status alone still says why.
      }
      const body = parseJson(text);
      if (status >= 500) {
        const code = body?.['code'];
        const reason = remoteText(body?.['error']);
        const refusedBeforeDispatch =
          status === 503 &&
          typeof code === 'string' &&
          PRE_DISPATCH_UNAVAILABLE_CODES.has(code) &&
          reason !== '';
        if (!refusedBeforeDispatch) {
          throw lost(
            true,
            reason ? `HTTP ${status}: ${reason}` : `HTTP ${status}`,
          );
        }
      }
      throw refusal(link, status, body);
    }
    const reader = response.body?.getReader();
    if (!reader) throw lost(true);
    const decoder = new TextDecoder();
    let buffer = '';
    let previousChunkEndedWithCr = false;
    let settled = false;
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        if (signal.aborted) throw signal.reason;
        throw lost(true);
      }
      if (chunk.done) break;
      touch();
      const text = decoder.decode(chunk.value, { stream: true });
      if (!text) continue;
      // A CR at the end of the previous chunk already became a newline.
      const start = previousChunkEndedWithCr && text.startsWith('\n') ? 1 : 0;
      previousChunkEndedWithCr = text.endsWith('\r');
      buffer += text.slice(start).replace(/\r\n?/g, '\n');
      if (buffer.length > MAX_EVENT_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new DaemonLinkError(
          `Daemon "${link.name}" sent an event that is too large.`,
          'invalid_response',
          true,
        );
      }
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let name = 'message';
        const data: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon === -1 ? line : line.slice(0, colon);
          const value =
            colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') name = value;
          else if (field === 'data') data.push(value);
        }
        if (data.length === 0 && name !== 'accepted') continue;
        const event = parseEvent(link, name, data.join('\n'));
        if (event instanceof DaemonLinkError) {
          await reader.cancel().catch(() => undefined);
          throw event;
        }
        if (name === 'accepted' && !matchesLaunch(request, event)) {
          await reader.cancel().catch(() => undefined);
          throw new DaemonLinkError(
            `Daemon "${link.name}" sent an invalid launch receipt.`,
            'invalid_response',
            true,
          );
        }
        if (!event) continue;
        onEvent(event);
        if (event.type === 'settled') {
          settled = true;
          await reader.cancel().catch(() => undefined);
          return;
        }
      }
    }
    if (!settled) throw lost(true);
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (error instanceof DaemonLinkError) throw error;
    throw sent ? lost(true) : unreachable(link, error);
  } finally {
    clearTimeout(timer);
  }
}
