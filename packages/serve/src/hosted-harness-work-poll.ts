/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setTimeout as delay } from 'node:timers/promises';
import type { Application } from 'express';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';
import {
  HOSTED_HARNESS_BOOT_ID_HEADER,
  HOSTED_HARNESS_PROTOCOL_HEADER,
  HOSTED_HARNESS_PROTOCOL_VERSION,
  HOSTED_HARNESS_WORK_URL_ENV,
  HOSTED_SESSION_IMPORT_PREFIX,
  HOSTED_TURN_RECEIVED_HEADER,
  type HostedHarnessContract,
} from './hosted-harness-contract.js';
import {
  HostedHarnessHealthReporter,
  resolveHostedHarnessHealthFile,
  type HostedHarnessHealthState,
} from './hosted-harness-health.js';
import {
  createHostedHarnessLocalDispatch,
  type HostedHarnessLocalDispatch,
} from './hosted-harness-local-dispatch.js';
import type {
  HostedSuspensionPollReport,
  HostedSuspensionStats,
} from './hosted-harness-session/session-state.js';
import { isServeDebugMode } from './debug-mode.js';
import { isLoopbackBind } from './loopback-binds.js';

const POLL_PATH = '/internal/managed-harness-work/v1/poll';
const REPLY_PATH = '/internal/managed-harness-work/v1/requests/';
const ABANDON_PATH = '/internal/managed-harness-work/v1/claims:abandon';
// The control plane holds a poll at most this long.
const WAIT_MILLIS = 20_000;
// While no Turn slot is free, or claim loads and delivered opens take every
// cold-open slot, the control plane learns of the next one only from a poll, so
// a full Harness polls this often.
const FULL_WAIT_MILLIS = 250;
// The control plane reserves claims only within 2 s of a poll's arrival
// (CLAIM_FRESH_NANOS in HarnessWorkPoll), plus time for its reply to arrive.
const CLAIM_WINDOW_MS = 2_500;
// The control plane delivers a Turn start only into a reported free slot.
const TURN_START = /^\/session\/[^/?]+\/prompt$/u;
// A Session create or load, which takes a cold-open slot.
const SESSION_OPEN = /^\/session(?:\/[^/?]+\/load)?$/u;
const isSessionImportPath = (path: string): boolean =>
  path.startsWith(`${HOSTED_SESSION_IMPORT_PREFIX}/`);
// How long a Session-free answer may take to post, even while stopping.
const REPLY_TIMEOUT_MS = 10_000;
// Well inside the control plane's 30-second push fallback, so polling
// resumes in time once the control plane is reachable again.
const RETRY_CAP_MS = 5_000;
// Before the first successful poll, the control plane may still be booting
// alongside this process, so retry quickly during startup before backing off.
const BOOTSTRAP_RETRY_MS = 100;
const BOOTSTRAP_RETRY_CAP_MS = 250;
const BOOTSTRAP_WINDOW_MS = 15_000;
// Work poll starts during app construction before the runtime replaces the
// bootstrap listener, so retry local /capabilities quickly before backing off.
const CAPABILITIES_RETRY_MS = 50;
// More than twice the long-poll wait: past it, requests for the Sessions this
// process holds can no longer arrive, so their writer leases must lapse.
const STALL_MS = 45_000;
// The local request supplies its own credential and framing.
const LOCAL_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'host',
  'transfer-encoding',
]);
// What the control plane's client reads from a reply. fetch has already
// decoded the body, so its content encoding is not forwarded.
const REPLY_HEADERS = [
  'content-type',
  HOSTED_HARNESS_BOOT_ID_HEADER.toLowerCase(),
];

interface WorkClaim {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly placementEpoch: number;
  /** Null for a Session never created: its create arrives as a request. */
  readonly load: Record<string, unknown> | null;
}

interface WorkRequest {
  readonly requestId: string;
  readonly tenantId: string;
  /** Null for Session-free work, such as a package preparation. */
  readonly sessionId: string | null;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Base64 request body, or null when the exchange has none. */
  readonly body: string | null;
  /** Epoch ms after which the control plane refuses replies, when sent. */
  readonly deadline?: number;
}

type PollOutcome =
  | {
      readonly claims: readonly WorkClaim[];
      readonly requests: readonly WorkRequest[];
      readonly bootLeaseEpoch?: number;
    }
  | { readonly refused: string }
  | { readonly failed: string };

/** The poll carries the Harness token, so remote HTTP requires an explicit opt-in. */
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
  if (
    url.protocol === 'http:' &&
    !isLoopbackBind(url.hostname) &&
    process.env['QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP'] !== 'true'
  )
    throw new Error(
      `${HOSTED_HARNESS_WORK_URL_ENV} must use HTTPS outside the loopback interface.`,
    );
  return url;
}

function isClaim(value: unknown): value is WorkClaim {
  const claim = value as Partial<WorkClaim> | null;
  return (
    typeof claim?.tenantId === 'string' &&
    typeof claim.sessionId === 'string' &&
    Number.isSafeInteger(claim.placementEpoch) &&
    (claim.load === null ||
      (typeof claim.load === 'object' && !Array.isArray(claim.load)))
  );
}

function isRequest(value: unknown): value is WorkRequest {
  const request = value as Partial<WorkRequest> | null;
  return (
    typeof request?.requestId === 'string' &&
    typeof request.tenantId === 'string' &&
    (typeof request.sessionId === 'string' || request.sessionId === null) &&
    typeof request.method === 'string' &&
    typeof request.path === 'string' &&
    request.path.startsWith('/') &&
    !request.path.startsWith('//') &&
    typeof request.headers === 'object' &&
    request.headers !== null &&
    !Array.isArray(request.headers) &&
    Object.values(request.headers).every((v) => typeof v === 'string') &&
    (request.body === null || typeof request.body === 'string') &&
    (request.deadline === undefined || Number.isSafeInteger(request.deadline))
  );
}

function reason(cause: unknown): string {
  const inner = cause instanceof Error ? (cause.cause ?? cause) : cause;
  return inner instanceof Error ? inner.message : String(inner);
}

function errorCode(body: {
  readonly code?: unknown;
  readonly error?: unknown;
}): string {
  if (typeof body.code === 'string') return body.code;
  if (typeof body.error === 'object' && body.error !== null) {
    const nested = (body.error as { readonly code?: unknown }).code;
    if (typeof nested === 'string') return nested;
  }
  return '';
}

/**
 * Claims released Sessions over the control plane's work poll and runs each
 * claim's load through this Harness's own load route in-process, as if the
 * control plane had posted it. Requests for the Sessions it holds and
 * Session-free work (such as linked package preparations) arrive in the same
 * poll; each runs in-process and its answer is posted back.
 * Returns a function that stops polling.
 */
export function startHostedHarnessWorkPoll(options: {
  readonly workUrl: URL;
  /** Dispatches local HTTP requests directly into this Harness's Express app. */
  readonly dispatch: HostedHarnessLocalDispatch;
  readonly token: string;
  readonly contract: HostedHarnessContract & { readonly instanceId: string };
  /** Cold-open slots a claim's load could take now; 0 while draining. */
  readonly freeSlots: () => number;
  /** Whether this Harness no longer takes work. */
  readonly draining?: () => boolean;
  /** Package preparations this Harness would admit now; 0 while draining. */
  readonly preparationSlots?: () => number;
  /** JSONL session imports this Harness would admit now; 0 while draining. */
  readonly importSlots?: () => number;
  /**
   * Turns this Harness can start now, given the Sessions whose delivered
   * prompt it has not answered yet; undefined when prompts are not held back.
   */
  readonly turnSlots?: (delivering: ReadonlySet<string>) => number | undefined;
  /** Whether a Session is resident here or opening. */
  readonly owns: (sessionId: string) => boolean;
  /**
   * Stops a resident Session's writer renewal, so its lease lapses, until
   * `renewWriters` resumes it.
   */
  readonly stopWriterRenewal: (sessionId: string) => void;
  /**
   * Asks every writer this process holds to renew, after the control plane
   * moved this boot's lease to a new epoch: the heads they acquired stay
   * lapsed until each re-acquires.
   */
  readonly renewWriters?: () => void;
  /** Optional non-TCP health reporter updated on poll progress and heartbeats. */
  readonly health?: HostedHarnessHealthReporter;
  /** Optional unacknowledged suspension delta and reopen samples reported on accepted polls. */
  readonly peekSuspensionReport?: () =>
    | {
        readonly report: HostedSuspensionPollReport;
        readonly ack: () => void;
      }
    | undefined;
  readonly stallMs?: number;
  readonly pauseMs?: number;
  readonly retryCapMs?: number;
  readonly refusedMs?: number;
  readonly claimWindowMs?: number;
}): (() => Promise<void>) & {
  readonly inFlightCount: () => number;
  readonly claimsSettled: () => boolean;
} {
  const { contract, token } = options;
  const pauseMs = options.pauseMs ?? 1_000;
  const retryCapMs = options.retryCapMs ?? RETRY_CAP_MS;
  const refusedMs = options.refusedMs ?? 60_000;
  const stallMs = options.stallMs ?? STALL_MS;
  const claimWindowMs = options.claimWindowMs ?? CLAIM_WINDOW_MS;
  const pollUrl = new URL(POLL_PATH, options.workUrl);
  const stopping = new AbortController();
  // A reply that carries claims lists each live reservation of this process,
  // and one is re-offered until its load acquires the writer or it lapses. A
  // claim is therefore new only when the last such reply did not carry it; a
  // load that failed is never retried, and lapses unless it is abandoned. An
  // empty reply may be a deadline that passed while a reservation was being
  // committed, so it proves nothing about the reservations still live. Each
  // one here with a load had its load started, so polls list those claims
  // and the control plane does not answer at once for them.
  let offered = new Map<string, WorkClaim>();
  const loading = new Map<
    string,
    { readonly sessionId: string; readonly local: Promise<boolean> }
  >();
  // Sessions this process loaded from a claim or received a request for, so
  // the control plane reaches them only through this poll.
  const held = new Set<string>();
  const inFlightRequests = new Set<Promise<void>>();
  // Placement-only claims being handed back.
  const abandoning = new Set<Promise<void>>();
  // Until then the unanswered poll may still reserve a claim for this process.
  let claimableUntil = 0;
  // The Session of each delivered prompt not yet answered, by request.
  const delivering = new Map<string, string>();
  // Delivered Session creates and loads not yet answered, by request.
  const opening = new Set<string>();
  // Whether the last reply with claims carried a placement-only one, whose
  // create can arrive only through a poll.
  let awaitingCreate = false;
  // Session-free work received and not yet answered. Preparations and session
  // imports suppress only their own advertised slot class until their local
  // dispatch settles, so a long package preparation never blocks import slots.
  const unanswered = new Set<Promise<void>>();
  let unansweredPreparations = 0;
  let unansweredImports = 0;
  let failure: string | undefined;
  let lastPoll = Date.now();
  let stalled = false;
  let pollConfirmed = false;
  let bootLeaseEpoch: number | undefined;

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

  // A lost report leaves the reservation to lapse on its own.
  const abandon = async (claim: WorkClaim): Promise<void> => {
    try {
      const response = await fetch(new URL(ABANDON_PATH, options.workUrl), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          tenantId: claim.tenantId,
          sessionId: claim.sessionId,
          placementEpoch: claim.placementEpoch,
          instanceId: contract.instanceId,
          bootId: contract.bootId,
        }),
        signal: stopping.signal,
      });
      await response.arrayBuffer().catch(() => undefined);
      if (response.status !== 204)
        writeStderrLineSafe(
          `qwen serve: abandoning claimed Session ${claim.sessionId} was not accepted: ${response.status}`,
        );
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: abandoning claimed Session ${claim.sessionId} failed: ${reason(cause)}`,
      );
    }
  };

  const load = (
    claim: WorkClaim,
    payload: Record<string, unknown>,
    key: string,
  ): void => {
    const local = (async (): Promise<boolean> => {
      try {
        const response = await options.dispatch({
          method: 'POST',
          path: `/session/${encodeURIComponent(claim.sessionId)}/load`,
          headers: {
            'content-type': 'application/json',
            [HOSTED_HARNESS_PROTOCOL_HEADER]: String(
              HOSTED_HARNESS_PROTOCOL_VERSION,
            ),
            [HOSTED_HARNESS_BOOT_ID_HEADER]: contract.bootId,
          },
          body: JSON.stringify(payload),
        });
        let body: { code?: unknown } = {};
        try {
          if (response.body.length > 0) {
            body = JSON.parse(response.body.toString('utf8')) as {
              code?: unknown;
            };
          }
        } catch {
          // Non-JSON error body.
        }
        if (response.status >= 200 && response.status < 300) {
          if (stalled) options.stopWriterRenewal(claim.sessionId);
          else held.add(claim.sessionId);
          return false;
        }
        writeStderrLineSafe(
          `qwen serve: claimed Session ${claim.sessionId} at placement ${claim.placementEpoch} did not load: ${response.status} ${String(body.code ?? '')}`,
        );
        // A draining Harness refuses before it acquires a writer, so the
        // claim can go to another poller now rather than when it lapses.
        return (
          response.status === 409 && body.code === 'hosted_harness_quiescing'
        );
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: claimed Session ${claim.sessionId} at placement ${claim.placementEpoch} did not load: ${reason(cause)}`,
        );
        return false;
      }
    })();
    loading.set(key, { sessionId: claim.sessionId, local });
    void local
      .then((quiescing) => (quiescing ? abandon(claim) : undefined))
      .finally(() => {
        loading.delete(key);
      });
  };

  const skipExpired = (request: WorkRequest): boolean => {
    if (
      request.sessionId === null ||
      request.deadline === undefined ||
      request.deadline > Date.now()
    )
      return false;
    writeStderrLineSafe(
      `qwen serve: skipped expired request ${request.requestId} for Session ${request.sessionId}`,
    );
    return true;
  };

  const execute = async (request: WorkRequest): Promise<void> => {
    const receivedAt = Date.now();
    // A caller woken by the reservation can deliver a channel request while
    // this process's own claim load is still opening the Session; wait for
    // that local open so the request hits the resident Session rather than
    // 409 hosted_session_already_attached.
    const pending = [...loading.values()]
      .filter((entry) => entry.sessionId === request.sessionId)
      .map((entry) => entry.local);
    if (pending.length > 0) await Promise.all(pending);
    // Session-free work still answers below, so its caller need not wait out
    // the item's deadline.
    if (stopping.signal.aborted && request.sessionId !== null) return;
    if (skipExpired(request)) return;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers))
      if (!LOCAL_HEADERS.has(name.toLowerCase())) headers[name] = value;
    if (isServeDebugMode() && TURN_START.test(request.path))
      headers[HOSTED_TURN_RECEIVED_HEADER] = String(receivedAt);
    let reply: Record<string, unknown>;
    try {
      const response = await options.dispatch({
        method: request.method,
        path: request.path,
        headers,
        body:
          request.body === null ? null : Buffer.from(request.body, 'base64'),
        signal: stopping.signal,
      });
      if (request.sessionId !== null && options.owns(request.sessionId)) {
        if (stalled) options.stopWriterRenewal(request.sessionId);
        else held.add(request.sessionId);
      }
      reply = {
        tenantId: request.tenantId,
        instanceId: contract.instanceId,
        bootId: contract.bootId,
        status: response.status,
        headers: Object.fromEntries(
          REPLY_HEADERS.flatMap((name) => {
            const value = response.headers[name];
            return value === undefined ? [] : [[name, value]];
          }),
        ),
        body:
          response.body.length === 0 ? null : response.body.toString('base64'),
      };
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: request ${request.requestId}${request.sessionId === null ? '' : ` for Session ${request.sessionId}`} got no local answer: ${reason(cause)}`,
      );
      // Without a reply the caller times out with an unknown outcome, which
      // is the answer for a call that may have run. A package preparation
      // has no effect beyond its staged objects, so it fails at once.
      if (request.sessionId !== null) return;
      const unavailableCode = isSessionImportPath(request.path)
        ? 'hosted_session_import_unavailable'
        : 'managed_package_preparation_unavailable';
      reply = {
        tenantId: request.tenantId,
        instanceId: contract.instanceId,
        bootId: contract.bootId,
        status: 503,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ code: unavailableCode })).toString(
          'base64',
        ),
      };
    }
    try {
      const response = await fetch(
        new URL(
          `${REPLY_PATH}${encodeURIComponent(request.requestId)}:reply`,
          options.workUrl,
        ),
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(reply),
          // A stopping poll still reports Session-free work it cannot finish.
          signal:
            request.sessionId === null
              ? AbortSignal.timeout(REPLY_TIMEOUT_MS)
              : stopping.signal,
        },
      );
      await response.arrayBuffer().catch(() => undefined);
      if (response.status !== 204)
        writeStderrLineSafe(
          `qwen serve: reply to request ${request.requestId} was not accepted: ${response.status}`,
        );
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: reply to request ${request.requestId} failed: ${reason(cause)}`,
      );
    }
  };

  // The control plane answers a channel client's capability negotiation from
  // this document and refuses polls without it, so polling waits until our
  // own app serves a capabilities object.
  let capabilities: Record<string, unknown> | undefined;
  const ownCapabilities = async (): Promise<
    Record<string, unknown> | undefined
  > => {
    if (capabilities !== undefined) return capabilities;
    try {
      const response = await options.dispatch({
        method: 'GET',
        path: '/capabilities',
        signal: stopping.signal,
      });
      if (response.status < 200 || response.status >= 300) {
        return undefined;
      }
      const parsed: unknown = JSON.parse(response.body.toString('utf8'));
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        capabilities = parsed as Record<string, unknown>;
      }
    } catch {
      // Retried before the first poll.
    }
    return capabilities;
  };

  const poll = async (
    freeSlots: number,
    preparationSlots: number,
    freeImportSlots: number | undefined,
    turnSlots: number | undefined,
    waitMillis: number,
    document: Record<string, unknown>,
  ): Promise<PollOutcome> => {
    const pendingSuspension = options.peekSuspensionReport?.();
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
          freeSlots,
          preparationSlots,
          ...(freeImportSlots === undefined ? {} : { freeImportSlots }),
          ...(turnSlots === undefined ? {} : { turnSlots }),
          waitMillis,
          capabilities: document,
          startedClaims: [...offered.values()]
            .filter((claim) => claim.load !== null)
            .map(({ tenantId, sessionId, placementEpoch }) => ({
              tenantId,
              sessionId,
              placementEpoch,
            })),
          ...(pendingSuspension === undefined
            ? {}
            : { suspension: pendingSuspension.report }),
        }),
        signal: AbortSignal.any([
          stopping.signal,
          AbortSignal.timeout(waitMillis + 10_000),
        ]),
      });
      const raw: unknown = await response.json().catch(() => ({}));
      const body = (typeof raw === 'object' && raw !== null ? raw : {}) as {
        claims?: unknown;
        requests?: unknown;
        bootLeaseEpoch?: unknown;
        code?: unknown;
        error?: unknown;
      };
      const status = `${response.status} ${errorCode(body)}`.trim();
      if (response.status === 403) return { refused: status };
      if (!response.ok) return { failed: status };
      const requests = body.requests ?? [];
      if (
        !Array.isArray(body.claims) ||
        !body.claims.every(isClaim) ||
        !Array.isArray(requests) ||
        !requests.every(isRequest)
      )
        return { failed: 'invalid reply' };
      pendingSuspension?.ack();
      const epoch = body.bootLeaseEpoch;
      return {
        claims: body.claims,
        requests,
        ...(Number.isSafeInteger(epoch) && (epoch as number) >= 1
          ? { bootLeaseEpoch: epoch as number }
          : {}),
      };
    } catch (cause) {
      return { failed: reason(cause) };
    }
  };

  const run = async (): Promise<void> => {
    const startedAt = Date.now();
    let connected = false;
    let retryMs = Math.min(pauseMs, BOOTSTRAP_RETRY_MS);
    let capabilitiesRetryMs = Math.min(pauseMs, CAPABILITIES_RETRY_MS);
    while (!stopping.signal.aborted) {
      const freeSlots = options.freeSlots();
      if (freeSlots > 0) claimableUntil = Date.now() + claimWindowMs;
      const opensFillSlots =
        freeSlots <= 0 && (loading.size > 0 || opening.size > 0);
      const preparationSlots =
        unansweredPreparations > 0 ? 0 : (options.preparationSlots?.() ?? 0);
      const freeImportSlots =
        options.importSlots === undefined
          ? undefined
          : unansweredImports > 0
            ? 0
            : options.importSlots();
      // A claim's load takes a cold-open slot, so without one even a
      // re-offered claim could not run; a held Session still needs its
      // requests.
      if (
        freeSlots <= 0 &&
        preparationSlots <= 0 &&
        (freeImportSlots ?? 0) <= 0
      ) {
        for (const id of held) if (!options.owns(id)) held.delete(id);
        if (held.size === 0 && !awaitingCreate) {
          await pause(pauseMs);
          continue;
        }
      }
      const document = await ownCapabilities();
      if (stopping.signal.aborted) return;
      if (document === undefined) {
        await pause(capabilitiesRetryMs);
        capabilitiesRetryMs = Math.min(capabilitiesRetryMs * 2, pauseMs);
        continue;
      }
      const turnSlots = options.turnSlots?.(new Set(delivering.values()));
      // Use a zero-wait handshake poll on initial connect (or after failure,
      // refusal, or stall) so readiness health flips to "ok" immediately rather
      // than waiting out a 20-second idle long poll.
      const waitMillis = !pollConfirmed
        ? 0
        : turnSlots === 0 || opensFillSlots
          ? FULL_WAIT_MILLIS
          : WAIT_MILLIS;
      const outcome = await poll(
        freeSlots,
        preparationSlots,
        freeImportSlots,
        turnSlots,
        waitMillis,
        document,
      );
      if (stopping.signal.aborted) return;
      if ('refused' in outcome) {
        // The Harness and the control plane disagree on the contract.
        pollConfirmed = false;
        note(outcome.refused);
        options.health?.record('refused');
        await pause(refusedMs);
        continue;
      }
      if ('failed' in outcome) {
        pollConfirmed = false;
        note(outcome.failed);
        options.health?.record('failed');
        await pause(retryMs);
        const cap =
          !connected && Date.now() - startedAt < BOOTSTRAP_WINDOW_MS
            ? Math.min(retryCapMs, BOOTSTRAP_RETRY_CAP_MS)
            : retryCapMs;
        retryMs = Math.min(retryMs * 2, cap);
        continue;
      }
      claimableUntil = 0;
      connected = true;
      pollConfirmed = true;
      note(undefined);
      lastPoll = Date.now();
      stalled = false;
      retryMs = pauseMs;
      if (outcome.bootLeaseEpoch !== undefined) {
        if (
          bootLeaseEpoch !== undefined &&
          outcome.bootLeaseEpoch !== bootLeaseEpoch
        )
          options.renewWriters?.();
        bootLeaseEpoch = outcome.bootLeaseEpoch;
      }
      options.health?.record('ok', { polled: true });
      const keys = new Map<string, WorkClaim>();
      let fresh = 0;
      for (const claim of outcome.claims) {
        const key = `${claim.sessionId}:${claim.placementEpoch}`;
        keys.set(key, claim);
        if (freeSlots <= 0 || offered.has(key) || loading.has(key)) continue;
        fresh += 1;
        if (claim.load !== null) load(claim, claim.load, key);
        else if (options.draining?.()) {
          const handedBack = abandon(claim).finally(() =>
            abandoning.delete(handedBack),
          );
          abandoning.add(handedBack);
        }
      }
      for (const request of outcome.requests) {
        if (request.sessionId !== null) held.add(request.sessionId);
        if (skipExpired(request)) continue;
        if (
          request.sessionId !== null &&
          request.method === 'POST' &&
          TURN_START.test(request.path)
        )
          delivering.set(request.requestId, request.sessionId);
        if (request.method === 'POST' && SESSION_OPEN.test(request.path))
          opening.add(request.requestId);
        const importWork =
          request.sessionId === null && isSessionImportPath(request.path);
        const preparationWork = request.sessionId === null && !importWork;
        if (importWork) unansweredImports += 1;
        else if (preparationWork) unansweredPreparations += 1;
        const answered = execute(request).finally(() => {
          inFlightRequests.delete(answered);
          unanswered.delete(answered);
          if (importWork) unansweredImports -= 1;
          else if (preparationWork) unansweredPreparations -= 1;
          delivering.delete(request.requestId);
          opening.delete(request.requestId);
        });
        inFlightRequests.add(answered);
        if (request.sessionId === null) unanswered.add(answered);
      }
      if (outcome.claims.length === 0) continue;
      awaitingCreate = outcome.claims.some((claim) => claim.load === null);
      // Re-offers seen without a slot stay unloaded, so they stay new.
      if (freeSlots > 0) offered = keys;
      // A reply with nothing but re-offers was answered at once for them: a
      // control plane that predates startedClaims does so until the load
      // acquires the writer, and any does for a claim seen without a slot.
      // Pace the polls instead of spinning on them. A placement-only re-offer
      // does not end a poll by itself.
      if (
        fresh === 0 &&
        outcome.requests.length === 0 &&
        outcome.claims.some((claim) => claim.load !== null)
      )
        await pause(pauseMs);
    }
  };

  // A 403 backoff counts toward the stall too: a Harness whose polls the
  // control plane refuses receives no requests either.
  options.health?.record('starting');
  const stall = setInterval(
    () => {
      if (stalled || Date.now() - lastPoll < stallMs) {
        options.health?.record();
        return;
      }
      stalled = true;
      pollConfirmed = false;
      const stopped = [...held].filter((id) => options.owns(id));
      held.clear();
      for (const id of stopped) options.stopWriterRenewal(id);
      options.health?.record('stalled');
      if (stopped.length > 0)
        writeStderrLineSafe(
          `qwen serve: Harness work poll stalled; stopped writer renewal of ${stopped.length} held Session(s)`,
        );
    },
    Math.min(stallMs, 5_000),
  );
  stall.unref();

  const running = run();
  const stop = async () => {
    clearInterval(stall);
    stopping.abort();
    await running;
    await Promise.allSettled(unanswered);
    options.health?.remove();
  };
  return Object.assign(stop, {
    inFlightCount: () => inFlightRequests.size,
    // False while a claim may still arrive or is not handed back yet. A claim
    // left behind by an exit keeps its Session waiting for the reservation.
    claimsSettled: () =>
      loading.size === 0 &&
      abandoning.size === 0 &&
      Date.now() >= claimableUntil,
  });
}

export function attachHostedHarnessWorkPull(options: {
  readonly app: Application;
  readonly workUrl: URL;
  readonly instanceId: string;
  readonly token: string;
  readonly host: string;
  readonly getPort: () => number;
  readonly contract: HostedHarnessContract;
  readonly drainTimeoutMs: () => number;
  readonly ordinary: {
    readonly instanceState: () => HostedHarnessHealthState;
    readonly suspensionStats: () => HostedSuspensionStats;
    readonly freeClaimSlots: () => number;
    readonly freeTurnSlots: (
      delivering: ReadonlySet<string>,
    ) => number | undefined;
    readonly owns: (sessionId: string) => boolean;
    readonly stopWriterRenewal: (sessionId: string) => void;
    readonly renewWriters?: () => void;
    readonly peekSuspensionReport: () =>
      | {
          readonly report: HostedSuspensionPollReport;
          readonly ack: () => void;
        }
      | undefined;
    readonly beginDrain: () => void;
    readonly isDrained: () => boolean;
  };
  readonly preparation: {
    readonly freeSlots: () => number;
    readonly activeCount: () => number;
    readonly close: () => Promise<void>;
  };
  readonly sessionImports?: {
    readonly freeSlots: () => number;
    readonly activeCount: () => number;
    readonly close: () => Promise<void>;
  };
}): {
  readonly stopHostedWorkPoll: () => Promise<void>;
  readonly drainHostedHarness: () => Promise<void>;
} {
  const { app, workUrl, instanceId, token, host, getPort, contract, ordinary } =
    options;
  const { preparation, sessionImports, drainTimeoutMs } = options;
  const health = new HostedHarnessHealthReporter(
    resolveHostedHarnessHealthFile(),
    instanceId,
    contract.bootId,
    ordinary.instanceState,
    undefined,
    ordinary.suspensionStats,
  );
  const dispatch = createHostedHarnessLocalDispatch(app, {
    token,
    host: () => `${host}:${getPort()}`,
  });
  const stop = startHostedHarnessWorkPoll({
    workUrl,
    dispatch,
    token,
    contract: { ...contract, instanceId },
    freeSlots: ordinary.freeClaimSlots,
    draining: () => ordinary.instanceState() !== 'ACCEPTING',
    preparationSlots: preparation.freeSlots,
    ...(sessionImports === undefined
      ? {}
      : { importSlots: sessionImports.freeSlots }),
    turnSlots: ordinary.freeTurnSlots,
    owns: ordinary.owns,
    stopWriterRenewal: ordinary.stopWriterRenewal,
    renewWriters: ordinary.renewWriters,
    health,
    peekSuspensionReport: ordinary.peekSuspensionReport,
  });
  let hostedHarnessDrain: Promise<void> | undefined;
  const drainHostedHarness = () => {
    hostedHarnessDrain ??= (async () => {
      ordinary.beginDrain();
      health.record();
      const deadline = Date.now() + drainTimeoutMs();
      while (
        (!ordinary.isDrained() ||
          preparation.activeCount() > 0 ||
          (sessionImports?.activeCount() ?? 0) > 0 ||
          stop.inFlightCount() > 0 ||
          !stop.claimsSettled()) &&
        Date.now() < deadline
      ) {
        await delay(Math.min(100, Math.max(1, deadline - Date.now())));
      }
      await preparation.close();
      await sessionImports?.close();
      await stop();
      (
        app.locals as { stopHostedMountHandbacks?: () => void }
      ).stopHostedMountHandbacks?.();
    })();
    return hostedHarnessDrain;
  };
  (
    app.locals as {
      drainHostedHarness?: () => Promise<void>;
      stopHostedWorkPoll?: () => void;
    }
  ).drainHostedHarness = drainHostedHarness;
  // A runtime app disposed without its app drain stops here.
  (app.locals as { stopHostedWorkPoll?: () => void }).stopHostedWorkPoll = () =>
    void stop();
  return { stopHostedWorkPoll: stop, drainHostedHarness };
}
