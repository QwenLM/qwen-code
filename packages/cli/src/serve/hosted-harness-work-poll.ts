/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setTimeout as delay } from 'node:timers/promises';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  HOSTED_HARNESS_BOOT_ID_HEADER,
  HOSTED_HARNESS_PROTOCOL_HEADER,
  HOSTED_HARNESS_PROTOCOL_VERSION,
  HOSTED_HARNESS_WORK_URL_ENV,
  type HostedHarnessContract,
} from './hosted-harness-contract.js';
import { isLoopbackBind } from './loopback-binds.js';

const POLL_PATH = '/internal/managed-harness-work/v1/poll';
// The control plane holds a poll at most this long.
const WAIT_MILLIS = 20_000;
// Well inside the control plane's 30-second push fallback, so polling
// resumes in time once the control plane is reachable again.
const RETRY_CAP_MS = 5_000;
const POLL_STALL_MS = 45_000;
const WATCHDOG_INTERVAL_MS = 1_000;
const REMEMBERED_REQUESTS = 4096;
const REQUEST_HEADERS = [
  'accept',
  'accept-encoding',
  'cache-control',
  'content-type',
  'last-event-id',
  'x-qwen-client-id',
  'x-qwen-event-epoch',
  HOSTED_HARNESS_PROTOCOL_HEADER.toLowerCase(),
  HOSTED_HARNESS_BOOT_ID_HEADER.toLowerCase(),
] as const;
const RESPONSE_HEADERS = [
  'content-type',
  'last-event-id',
  'location',
  'retry-after',
  'x-qwen-event-epoch',
  HOSTED_HARNESS_BOOT_ID_HEADER.toLowerCase(),
] as const;

interface WorkClaim {
  readonly sessionId: string;
  readonly placementEpoch: number;
  readonly pullHeld?: boolean;
  readonly load: Record<string, unknown>;
}

interface WorkRequest {
  readonly requestId: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly placementEpoch: number;
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly deadline: number;
}

interface UnaryReply {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

type PollOutcome =
  | {
      readonly claims: readonly WorkClaim[];
      readonly requests: readonly WorkRequest[];
    }
  | { readonly refused: string }
  | { readonly failed: string };

/** The poll carries the Harness token, so plain HTTP is allowed only on loopback. */
export function resolveHostedHarnessWorkUrl(raw: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(raw);
  } catch {
    // Reported below.
  }
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error(
      `${HOSTED_HARNESS_WORK_URL_ENV} must be an HTTP(S) origin.`,
    );
  if (url.protocol === 'http:' && !isLoopbackBind(url.hostname))
    throw new Error(
      `${HOSTED_HARNESS_WORK_URL_ENV} must use HTTPS outside the loopback interface.`,
    );
  return url;
}

function isClaim(value: unknown): value is WorkClaim {
  const claim = value as Partial<WorkClaim> | null;
  return (
    typeof claim?.sessionId === 'string' &&
    Number.isSafeInteger(claim.placementEpoch) &&
    (claim.pullHeld === undefined || typeof claim.pullHeld === 'boolean') &&
    typeof claim.load === 'object' &&
    claim.load !== null &&
    !Array.isArray(claim.load)
  );
}

function isOriginForm(path: unknown): path is string {
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('#') ||
    path.includes('\\')
  )
    return false;
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function isBase64(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Buffer.from(value, 'base64').toString('base64') === value
  );
}

function isRequest(value: unknown): value is WorkRequest {
  const request = value as Partial<WorkRequest> | null;
  const headers = request?.headers as Record<string, unknown> | undefined;
  return (
    typeof request?.requestId === 'string' &&
    /^[A-Za-z0-9._:-]{1,128}$/u.test(request.requestId) &&
    typeof request.tenantId === 'string' &&
    typeof request.sessionId === 'string' &&
    Number.isSafeInteger(request.placementEpoch) &&
    (request.method === 'GET' ||
      request.method === 'POST' ||
      request.method === 'DELETE') &&
    isOriginForm(request.path) &&
    typeof headers === 'object' &&
    headers !== null &&
    !Array.isArray(headers) &&
    Object.values(headers).every((header) => typeof header === 'string') &&
    isBase64(request.body) &&
    (request.method !== 'GET' || request.body === '') &&
    Number.isSafeInteger(request.deadline)
  );
}

function streamingPath(path: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(
      new URL(path, 'http://harness.invalid').pathname,
    );
  } catch {
    return false;
  }
  return /^\/session\/[^/]+\/events\/?$/u.test(decoded);
}

function reason(cause: unknown): string {
  const inner = cause instanceof Error ? (cause.cause ?? cause) : cause;
  return inner instanceof Error ? inner.message : String(inner);
}

/**
 * Claims released Sessions and serves their unary calls over the control
 * plane's work poll. Returns a function that stops polling and request work.
 */
export function startHostedHarnessWorkPoll(options: {
  readonly workUrl: URL;
  /** This Harness's own listener origin. */
  readonly selfUrl: () => string;
  readonly token: string;
  readonly contract: HostedHarnessContract & { readonly instanceId: string };
  /** Cold-open slots a claim's load could take now; 0 while draining. */
  readonly freeSlots: () => number;
  /** Existing ownership also prunes claims whose load or residency ended. */
  readonly owns: (sessionId: string) => boolean;
  /** Stops renewal only if the resident still owns this placement epoch. */
  readonly stopWriterRenewal: (
    sessionId: string,
    placementEpoch: number,
  ) => boolean;
  readonly pauseMs?: number;
  readonly retryCapMs?: number;
  readonly refusedMs?: number;
  readonly stallMs?: number;
  readonly watchdogIntervalMs?: number;
}): () => Promise<void> {
  const { contract, token } = options;
  const pauseMs = options.pauseMs ?? 1_000;
  const retryCapMs = options.retryCapMs ?? RETRY_CAP_MS;
  const refusedMs = options.refusedMs ?? 60_000;
  const stallMs = options.stallMs ?? POLL_STALL_MS;
  const pollUrl = new URL(POLL_PATH, options.workUrl);
  const stopping = new AbortController();
  // A reply that carries claims lists each live reservation of this process,
  // and one is re-offered until its load acquires the writer or it lapses. A
  // claim is therefore new only when the last such reply did not carry it; a
  // load that failed is left to lapse rather than retried. An empty reply may
  // be a deadline that passed while a reservation was being committed, so it
  // proves nothing about the reservations still live.
  let offered = new Set<string>();
  const loading = new Set<string>();
  const loadTasks = new Map<string, Promise<void>>();
  const pullHeld = new Map<string, number>();
  const runningRequests = new Set<string>();
  const answeredRequests = new Set<string>();
  const answeredOrder: string[] = [];
  const requestTasks = new Set<Promise<void>>();
  let failure: string | undefined;
  let lastValidPollAt = Date.now();
  const stoppedRenewals = new Set<string>();

  const pause = (ms: number): Promise<void> =>
    delay(ms, undefined, { signal: stopping.signal }).catch(() => undefined);

  const note = (next: string | undefined): void => {
    if (next === failure) return;
    writeStderrLineSafe(
      next === undefined
        ? 'qwen serve: Harness work poll recovered'
        : `qwen serve: Harness work poll failed: ${next}`,
    );
    failure = next;
  };

  const prunePullHeld = (): void => {
    for (const [sessionId, placementEpoch] of pullHeld) {
      if (
        !options.owns(sessionId) &&
        !loading.has(`${sessionId}:${placementEpoch}`)
      )
        pullHeld.delete(sessionId);
    }
  };

  const watchdog = setInterval(() => {
    if (stopping.signal.aborted || Date.now() - lastValidPollAt < stallMs)
      return;
    prunePullHeld();
    for (const [sessionId, placementEpoch] of pullHeld) {
      const key = `${sessionId}:${placementEpoch}`;
      if (stoppedRenewals.has(key)) continue;
      try {
        if (options.stopWriterRenewal(sessionId, placementEpoch))
          stoppedRenewals.add(key);
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Harness could not stop pull-held writer renewal for ${sessionId}: ${reason(cause)}`,
        );
      }
    }
  }, options.watchdogIntervalMs ?? WATCHDOG_INTERVAL_MS);
  watchdog.unref();

  const load = async (claim: WorkClaim, key: string): Promise<void> => {
    loading.add(key);
    try {
      const response = await fetch(
        `${options.selfUrl()}/session/${encodeURIComponent(claim.sessionId)}/load`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            [HOSTED_HARNESS_PROTOCOL_HEADER]: String(
              HOSTED_HARNESS_PROTOCOL_VERSION,
            ),
            [HOSTED_HARNESS_BOOT_ID_HEADER]: contract.bootId,
          },
          body: JSON.stringify(claim.load),
          signal: stopping.signal,
        },
      );
      const body = (await response.json().catch(() => ({}))) as {
        code?: unknown;
      };
      if (!response.ok)
        writeStderrLineSafe(
          `qwen serve: claimed Session ${claim.sessionId} at placement ${claim.placementEpoch} did not load: ${response.status} ${String(body.code ?? '')}`,
        );
    } catch (cause) {
      if (!stopping.signal.aborted)
        writeStderrLineSafe(
          `qwen serve: claimed Session ${claim.sessionId} at placement ${claim.placementEpoch} did not load: ${reason(cause)}`,
        );
    } finally {
      loading.delete(key);
    }
  };

  const reply = async (
    request: WorkRequest,
    answer: UnaryReply,
    signal: AbortSignal,
  ): Promise<void> => {
    const response = await fetch(
      new URL(
        `/internal/managed-harness-work/v1/requests/${encodeURIComponent(request.requestId)}:reply`,
        options.workUrl,
      ),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          instanceId: contract.instanceId,
          bootId: contract.bootId,
          status: answer.status,
          headers: answer.headers,
          body: answer.body,
        }),
        redirect: 'manual',
        signal,
      },
    );
    await response.arrayBuffer();
    if (!response.ok) throw new Error(`reply returned HTTP ${response.status}`);
  };

  const execute = async (request: WorkRequest): Promise<void> => {
    const remaining = request.deadline - Date.now();
    if (remaining <= 0) return;
    const signal = AbortSignal.any([
      stopping.signal,
      AbortSignal.timeout(remaining),
    ]);
    try {
      if (streamingPath(request.path)) {
        await reply(
          request,
          {
            status: 400,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: Buffer.from(
              JSON.stringify({
                error:
                  'Hosted Harness streaming is unavailable on this channel.',
                code: 'hosted_harness_streaming_refused',
              }),
            ).toString('base64'),
          },
          signal,
        );
        return;
      }
      const headers = new Headers();
      headers.set('accept-encoding', 'identity');
      for (const [name, value] of Object.entries(request.headers)) {
        const lower = name.toLowerCase();
        if ((REQUEST_HEADERS as readonly string[]).includes(lower))
          headers.set(lower, value);
      }
      headers.set('authorization', `Bearer ${token}`);
      const response = await fetch(`${options.selfUrl()}${request.path}`, {
        method: request.method,
        headers,
        body:
          request.method === 'GET'
            ? undefined
            : Buffer.from(request.body, 'base64'),
        redirect: 'manual',
        signal,
      });
      const responseHeaders: Record<string, string> = {};
      for (const name of RESPONSE_HEADERS) {
        const value = response.headers.get(name);
        if (value !== null) responseHeaders[name] = value;
      }
      await reply(
        request,
        {
          status: response.status,
          headers: responseHeaders,
          body: Buffer.from(await response.arrayBuffer()).toString('base64'),
        },
        signal,
      );
    } catch (cause) {
      // The request remains answered at most once locally. In particular, a
      // failed reply POST never turns an unknown reply into a second mutation.
      if (!stopping.signal.aborted && !signal.aborted)
        writeStderrLineSafe(
          `qwen serve: Harness request ${request.requestId} failed: ${reason(cause)}`,
        );
    }
  };

  const dispatch = (request: WorkRequest): void => {
    if (
      runningRequests.has(request.requestId) ||
      answeredRequests.has(request.requestId)
    )
      return;
    runningRequests.add(request.requestId);
    const claimLoad = loadTasks.get(
      `${request.sessionId}:${request.placementEpoch}`,
    );
    const operation = claimLoad
      ? claimLoad.then(() => execute(request))
      : execute(request);
    const pending = operation.then(() => {
      runningRequests.delete(request.requestId);
      answeredRequests.add(request.requestId);
      answeredOrder.push(request.requestId);
      if (answeredOrder.length > REMEMBERED_REQUESTS) {
        const oldest = answeredOrder.shift();
        if (oldest !== undefined) answeredRequests.delete(oldest);
      }
    });
    requestTasks.add(pending);
    void pending.then(() => requestTasks.delete(pending));
  };

  const poll = async (freeSlots: number): Promise<PollOutcome> => {
    try {
      const response = await fetch(pollUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          instanceId: contract.instanceId,
          bootId: contract.bootId,
          capabilityDigest: contract.capabilityDigest,
          features: contract.features,
          capabilities: contract,
          freeSlots,
          waitMillis: WAIT_MILLIS,
        }),
        redirect: 'manual',
        signal: AbortSignal.any([
          stopping.signal,
          AbortSignal.timeout(WAIT_MILLIS + 10_000),
        ]),
      });
      const body = (await response.json().catch(() => ({}))) as {
        claims?: unknown;
        requests?: unknown;
        code?: unknown;
      };
      const status = `${response.status} ${String(body.code ?? '')}`.trim();
      if (response.status === 403) return { refused: status };
      if (!response.ok) return { failed: status };
      if (
        !Array.isArray(body.claims) ||
        !body.claims.every(isClaim) ||
        (body.requests !== undefined &&
          (!Array.isArray(body.requests) || !body.requests.every(isRequest)))
      )
        return { failed: 'invalid reply' };
      return {
        claims: body.claims,
        requests: body.requests ?? [],
      };
    } catch (cause) {
      return { failed: reason(cause) };
    }
  };

  const run = async (): Promise<void> => {
    let retryMs = pauseMs;
    while (!stopping.signal.aborted) {
      prunePullHeld();
      const freeSlots = options.freeSlots();
      // Requests use existing residents, not cold-open slots. An otherwise
      // empty Harness with no slot retains the P1.1 paused behavior.
      if (freeSlots <= 0 && pullHeld.size === 0) {
        await pause(pauseMs);
        continue;
      }
      const outcome = await poll(freeSlots);
      if (stopping.signal.aborted) return;
      if ('refused' in outcome) {
        // The Harness and the control plane disagree on the contract.
        note(outcome.refused);
        await pause(refusedMs);
        continue;
      }
      if ('failed' in outcome) {
        note(outcome.failed);
        await pause(retryMs);
        retryMs = Math.min(retryMs * 2, retryCapMs);
        continue;
      }
      lastValidPollAt = Date.now();
      stoppedRenewals.clear();
      note(undefined);
      retryMs = pauseMs;
      const keys = new Set<string>();
      let fresh = 0;
      for (const claim of outcome.claims) {
        const key = `${claim.sessionId}:${claim.placementEpoch}`;
        keys.add(key);
        if (claim.pullHeld) pullHeld.set(claim.sessionId, claim.placementEpoch);
        else pullHeld.delete(claim.sessionId);
        if (offered.has(key) || loading.has(key)) continue;
        fresh += 1;
        const task = load(claim, key);
        loadTasks.set(key, task);
        void task.then(() => {
          if (loadTasks.get(key) === task) loadTasks.delete(key);
        });
      }
      for (const request of outcome.requests) dispatch(request);
      if (outcome.claims.length === 0) continue;
      offered = keys;
      // A pending reservation is answered at once on every poll, so pace the
      // polls instead of spinning on it until its load acquires the writer.
      // A reply that also carried work may have more items ready immediately.
      if (fresh === 0 && outcome.requests.length === 0) await pause(pauseMs);
    }
  };

  const running = run();
  return async () => {
    stopping.abort();
    clearInterval(watchdog);
    await running;
    await Promise.all([...loadTasks.values(), ...requestTasks]);
    loadTasks.clear();
    pullHeld.clear();
    stoppedRenewals.clear();
  };
}
