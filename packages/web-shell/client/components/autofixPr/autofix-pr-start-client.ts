/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { createDaemonRestRequest } from '../../daemon/rest-request';
import type {
  AutofixPrBatchStartSummary,
  AutofixPrDirectStartRequest,
  AutofixPrFleetAuditRequest,
  AutofixPrStartOutcome,
} from './AutofixPrContext';
import {
  parseAutofixPrFleetSnapshot,
  type AutofixFleetAuditTriggerResponse,
  type AutofixPrFleetSnapshot,
} from './watch-fleet-model';

export type DaemonRestRequestFn = (
  path: string,
  init?: RequestInit,
) => Promise<Response>;

export type AutofixPrStartWorkspaceMode = 'auto' | 'in_place' | 'worktree';

export interface StartWatchRestInput {
  workspaceSelector: string;
  sessionId: string;
  prUrl: string;
  prNumber: number;
  mode: AutofixPrStartWorkspaceMode;
  autonomous: boolean;
  auditOnStart: boolean;
  strict?: boolean;
}

export type StartWatchRestResult =
  | { ok: true; queued: boolean; state?: string }
  | { ok: false; unsupported: true; status: number }
  | { ok: false; unsupported: false; status?: number; error: string };

export type FleetFetchResult =
  | { supported: true; snapshot: AutofixPrFleetSnapshot; error?: undefined }
  | { supported: true; snapshot: null; error: string }
  | { supported: false; snapshot: null; error?: undefined };

export type FleetMutationResult =
  | {
      ok: true;
      supported: true;
      snapshot: AutofixPrFleetSnapshot | null;
      error?: undefined;
    }
  | { ok: false; supported: false; snapshot: null; error?: undefined }
  | { ok: false; supported: true; snapshot: null; error: string };

export type FleetAuditTriggerResult =
  | {
      ok: true;
      supported: true;
      response: AutofixFleetAuditTriggerResponse;
      error?: undefined;
    }
  | {
      ok: false;
      supported: false;
      status?: number;
      error?: undefined;
    }
  | {
      ok: false;
      supported: true;
      status?: number;
      code?: string;
      error: string;
    };

export interface AutofixPrStartClient {
  startWatch: (input: StartWatchRestInput) => Promise<StartWatchRestResult>;
  getFleet: () => Promise<FleetFetchResult>;
  pauseFleet: () => Promise<FleetMutationResult>;
  resumeFleet: () => Promise<FleetMutationResult>;
  triggerAudit?: (
    input: AutofixPrFleetAuditRequest,
  ) => Promise<FleetAuditTriggerResult>;
}

const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

function isUnsupportedStatus(status: number): boolean {
  return UNSUPPORTED_STATUSES.has(status);
}

const RESOURCE_NOT_FOUND_CODES = [
  'workspace_not_found',
  'session_not_found',
] as const;

const AUDIT_SCOPED_NOT_FOUND_CODES = new Set<string>([
  'workspace_not_found',
  'session_not_found',
  'watch_not_found',
]);

const VALID_AUDIT_TRIGGER_STATUSES = new Set<
  AutofixFleetAuditTriggerResponse['status']
>(['started', 'queued', 'already_running', 'already_clean']);

function parseAuditTriggerResponse(
  payload: unknown,
): AutofixFleetAuditTriggerResponse | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const rec = payload as Record<string, unknown>;
  if (rec['ok'] !== true) return null;
  const status = rec['status'];
  if (
    typeof status !== 'string' ||
    !VALID_AUDIT_TRIGGER_STATUSES.has(
      status as AutofixFleetAuditTriggerResponse['status'],
    )
  ) {
    return null;
  }
  const prKey = typeof rec['prKey'] === 'string' ? rec['prKey'].trim() : '';
  if (!prKey) return null;
  const auditSessionId =
    typeof rec['auditSessionId'] === 'string' && rec['auditSessionId'].trim()
      ? rec['auditSessionId'].trim()
      : undefined;
  return {
    ok: true,
    status: status as AutofixFleetAuditTriggerResponse['status'],
    ...(auditSessionId ? { auditSessionId } : {}),
    prKey,
  };
}

async function readErrorBody(
  res: Response,
  fallback: string,
): Promise<{ code?: string; error: string }> {
  const text = await res.text().catch(() => '');
  if (!text.trim()) return { error: `${fallback} (${res.status})` };
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const code =
      typeof parsed['code'] === 'string' && parsed['code'].trim()
        ? parsed['code'].trim()
        : undefined;
    const msg =
      typeof parsed['error'] === 'string'
        ? parsed['error']
        : typeof parsed['message'] === 'string'
          ? parsed['message']
          : null;
    if (msg && msg.trim()) {
      return { ...(code ? { code } : {}), error: msg.trim() };
    }
    if (code) {
      return { code, error: code };
    }
  } catch {
    // Non-JSON response body (e.g. proxy text).
  }
  const snippet = text.trim().slice(0, 160);
  return { error: snippet || `${fallback} (${res.status})` };
}

async function readResourceNotFoundCode(res: Response): Promise<string | null> {
  const text = await res.text().catch(() => '');
  if (!text.trim()) return null;
  for (const code of RESOURCE_NOT_FOUND_CODES) {
    if (text.includes(code)) return code;
  }
  return null;
}

async function readJsonSafely(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function readErrorMessage(
  res: Response,
  fallback: string,
): Promise<string> {
  const text = await res.text().catch(() => '');
  if (!text.trim()) return `${fallback} (${res.status})`;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const msg =
      typeof parsed['error'] === 'string'
        ? parsed['error']
        : typeof parsed['message'] === 'string'
          ? parsed['message']
          : null;
    if (msg && msg.trim()) return msg.trim();
  } catch {
    // Non-JSON response body (e.g. proxy text).
  }
  const snippet = text.trim().slice(0, 160);
  return snippet || `${fallback} (${res.status})`;
}

export function buildStartWatchPath(
  workspaceSelector: string,
  sessionId: string,
): string {
  return `/workspaces/${encodeURIComponent(workspaceSelector)}/sessions/${encodeURIComponent(sessionId)}/autofix-pr/start`;
}

export function createAutofixPrStartClient(args: {
  requestRest?: DaemonRestRequestFn;
  baseUrl?: string;
  token?: string;
  client?: DaemonClient;
}): AutofixPrStartClient {
  const requestRest: DaemonRestRequestFn | null =
    args.requestRest ??
    (args.baseUrl
      ? createDaemonRestRequest(args.baseUrl, args.token, args.client)
      : null);

  const unavailableMutation = async (): Promise<FleetMutationResult> => ({
    ok: false,
    supported: false,
    snapshot: null,
  });

  if (!requestRest) {
    return {
      startWatch: async () => ({
        ok: false,
        unsupported: true,
        status: 404,
      }),
      getFleet: async () => ({ supported: false, snapshot: null }),
      pauseFleet: unavailableMutation,
      resumeFleet: unavailableMutation,
      triggerAudit: async () => ({ ok: false, supported: false, status: 404 }),
    };
  }

  const mutateFleet = async (
    path: '/autofix-pr/fleet/pause' | '/autofix-pr/fleet/resume',
    label: string,
  ): Promise<FleetMutationResult> => {
    try {
      const res = await requestRest(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (isUnsupportedStatus(res.status)) {
        return { ok: false, supported: false, snapshot: null };
      }
      if (!res.ok) {
        return {
          ok: false,
          supported: true,
          snapshot: null,
          error: await readErrorMessage(res, label),
        };
      }
      const payload = await readJsonSafely(res);
      return {
        ok: true,
        supported: true,
        snapshot: parseAutofixPrFleetSnapshot(payload),
      };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        snapshot: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return {
    async startWatch(input) {
      const path = buildStartWatchPath(
        input.workspaceSelector,
        input.sessionId,
      );
      try {
        const res = await requestRest(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prUrl: input.prUrl,
            prNumber: input.prNumber,
            mode: input.mode,
            autonomous: input.autonomous,
            auditOnStart: input.auditOnStart,
            ...(input.strict === true ? { strict: true } : {}),
          }),
        });
        if (isUnsupportedStatus(res.status)) {
          if (res.status === 404) {
            const resourceCode = await readResourceNotFoundCode(res);
            if (resourceCode) {
              return {
                ok: false,
                unsupported: false,
                status: 404,
                error: resourceCode,
              };
            }
          }
          return { ok: false, unsupported: true, status: res.status };
        }
        if (!res.ok) {
          return {
            ok: false,
            unsupported: false,
            status: res.status,
            error: await readErrorMessage(res, 'POST autofix-pr/start'),
          };
        }
        const payload = await readJsonSafely(res);
        const rec =
          payload && typeof payload === 'object'
            ? (payload as Record<string, unknown>)
            : null;
        const state =
          typeof rec?.['status'] === 'string'
            ? rec['status']
            : typeof rec?.['state'] === 'string'
              ? rec['state']
              : undefined;
        const queued =
          rec?.['queued'] === true || state?.toLowerCase() === 'queued';
        return {
          ok: true,
          queued,
          ...(state ? { state } : {}),
        };
      } catch (err) {
        return {
          ok: false,
          unsupported: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async getFleet() {
      try {
        const res = await requestRest('/autofix-pr/fleet', {
          method: 'GET',
        });
        if (isUnsupportedStatus(res.status)) {
          return { supported: false, snapshot: null };
        }
        if (!res.ok) {
          return {
            supported: true,
            snapshot: null,
            error: await readErrorMessage(res, 'GET /autofix-pr/fleet'),
          };
        }
        const payload = await readJsonSafely(res);
        const snapshot = parseAutofixPrFleetSnapshot(payload);
        if (!snapshot) {
          return {
            supported: true,
            snapshot: null,
            error: 'GET /autofix-pr/fleet returned an unrecognized payload',
          };
        }
        return { supported: true, snapshot };
      } catch (err) {
        return {
          supported: true,
          snapshot: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    pauseFleet() {
      return mutateFleet(
        '/autofix-pr/fleet/pause',
        'POST /autofix-pr/fleet/pause',
      );
    },

    resumeFleet() {
      return mutateFleet(
        '/autofix-pr/fleet/resume',
        'POST /autofix-pr/fleet/resume',
      );
    },

    async triggerAudit(input) {
      try {
        const res = await requestRest('/autofix-pr/fleet/audit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: input.sessionId,
            prKey: input.prKey,
            ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
            ...(input.workspaceCwd ? { workspaceCwd: input.workspaceCwd } : {}),
            ...(input.force !== undefined ? { force: input.force } : {}),
          }),
        });
        if (res.status === 405 || res.status === 501) {
          return { ok: false, supported: false, status: res.status };
        }
        if (res.status === 404) {
          const detail = await readErrorBody(
            res,
            'POST /autofix-pr/fleet/audit',
          );
          if (detail.code && AUDIT_SCOPED_NOT_FOUND_CODES.has(detail.code)) {
            return {
              ok: false,
              supported: true,
              status: 404,
              code: detail.code,
              error: detail.error,
            };
          }
          return { ok: false, supported: false, status: 404 };
        }
        if (!res.ok) {
          const detail = await readErrorBody(
            res,
            'POST /autofix-pr/fleet/audit',
          );
          return {
            ok: false,
            supported: true,
            status: res.status,
            ...(detail.code ? { code: detail.code } : {}),
            error: detail.error,
          };
        }
        const payload = await readJsonSafely(res);
        const response = parseAuditTriggerResponse(payload);
        if (!response) {
          return {
            ok: false,
            supported: true,
            status: res.status,
            error:
              'POST /autofix-pr/fleet/audit returned an unrecognized payload',
          };
        }
        return { ok: true, supported: true, response };
      } catch (err) {
        return {
          ok: false,
          supported: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

export const DEFAULT_BATCH_START_CONCURRENCY = 4;

/**
 * Orchestrates batch watch starts:
 * - Probes the first target first so an older daemon (404) switches directly
 *   to sequential session fallback instead of firing a burst of parallel 404s.
 * - When the first target uses Slice 1 REST start, dispatches remaining
 *   targets with bounded concurrency without switching views.
 */
export async function executeBatchWatchStarts(args: {
  targets: ReadonlyArray<AutofixPrDirectStartRequest>;
  startOne: (
    target: AutofixPrDirectStartRequest,
  ) => Promise<AutofixPrStartOutcome>;
  concurrency?: number;
  onProgress?: (completed: number, total: number) => void;
}): Promise<AutofixPrBatchStartSummary> {
  const { targets, startOne, onProgress } = args;
  const total = targets.length;
  if (total === 0) {
    return { total: 0, started: 0, queued: 0, degradedCount: 0, failed: [] };
  }

  let completed = 0;
  let started = 0;
  let queued = 0;
  let degradedCount = 0;
  let cancelled = 0;
  let stopped = false;
  const failed: Array<{
    prNumber: number;
    prUrl: string;
    error: string;
    paused?: boolean;
  }> = [];

  const recordOutcome = (
    target: AutofixPrDirectStartRequest,
    outcome: AutofixPrStartOutcome,
  ) => {
    completed += 1;
    if (outcome.cancelled) {
      cancelled += 1;
      stopped = true;
      onProgress?.(completed, total);
      return;
    }
    if (outcome.ok && !outcome.alreadyInFlight) {
      started += 1;
      if (outcome.queued) queued += 1;
      if (outcome.degraded) degradedCount += 1;
    } else {
      failed.push({
        prNumber: target.prNumber,
        prUrl: target.prUrl,
        error: outcome.alreadyInFlight
          ? 'Already starting'
          : (outcome.error ?? 'Failed to start watch'),
        ...(outcome.paused ? { paused: true } : {}),
      });
    }
    onProgress?.(completed, total);
  };

  onProgress?.(0, total);
  const [first, ...rest] = targets;
  const firstOutcome = await startOne(first!);
  recordOutcome(first!, firstOutcome);

  if (rest.length === 0) {
    return {
      total,
      started,
      queued,
      degradedCount,
      failed,
      ...(cancelled > 0 ? { cancelled } : {}),
    };
  }

  // When the first target degraded to legacy session dispatch (or lacked a
  // REST session path), run the rest sequentially so legacy pendingBoundRunRef
  // dispatch never cancels sibling PRs.
  const useSequential = firstOutcome.transport !== 'rest';
  if (useSequential) {
    for (const target of rest) {
      if (stopped) break;
      const outcome = await startOne(target);
      recordOutcome(target, outcome);
    }
    return {
      total,
      started,
      queued,
      degradedCount,
      failed,
      ...(cancelled > 0 ? { cancelled } : {}),
    };
  }

  const limit = Math.max(
    1,
    Math.min(args.concurrency ?? DEFAULT_BATCH_START_CONCURRENCY, rest.length),
  );
  let cursor = 0;
  const worker = async () => {
    while (cursor < rest.length && !stopped) {
      const idx = cursor++;
      const target = rest[idx]!;
      const outcome = await startOne(target);
      recordOutcome(target, outcome);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));

  return {
    total,
    started,
    queued,
    degradedCount,
    failed,
    ...(cancelled > 0 ? { cancelled } : {}),
  };
}
