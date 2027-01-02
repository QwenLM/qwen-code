/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Coordinates fail-open context pre-compression before dispatching manual PR
 * repair prompts (resolve conflicts, fix CI, address comments) to an existing
 * session. Uses a conservative warm-cache threshold (0.85 with 128K remaining
 * headroom protection, capped at 0.90) so large-window hot caches are not
 * evicted prematurely, while keeping a lower 0.30 threshold after a model
 * switch (cold KV cache).
 */

export const DEFAULT_PR_ACTION_PRECOMPRESS_RATIO = 0.85;
export const DEFAULT_PR_ACTION_PRECOMPRESS_MIN_REMAINING_TOKENS = 128_000;
export const DEFAULT_PR_ACTION_PRECOMPRESS_FORCE_RATIO = 0.9;
export const DEFAULT_PR_ACTION_MODEL_SWITCH_PRECOMPRESS_RATIO = 0.3;
export const MIN_PR_ACTION_PRECOMPRESS_RATIO = 0.2;
export const MAX_PR_ACTION_PRECOMPRESS_RATIO = 0.95;
export const DEFAULT_PR_ACTION_PRECOMPRESS_COOLDOWN_MS = 5 * 60 * 1000;
export const DEFAULT_PR_ACTION_PRECOMPRESS_TIMEOUT_MS = 30_000;

const MAX_COOLDOWN_STORE_ENTRIES = 200;

export type PrActionPrecompressSkipReason =
  | 'session_busy'
  | 'missing_context_usage'
  | 'cooldown'
  | 'below_threshold';

export type PrActionPrecompressTriggerReason =
  | 'context_ratio'
  | 'model_switch_cold_cache';

export type PrActionPrecompressFailureReason =
  | 'unsupported'
  | 'timeout'
  | 'aborted'
  | 'error';

export interface PrActionPrecompressConfig {
  /** Explicit warm-cache threshold override; clamped to [0.2, 0.95]. */
  readonly threshold?: number;
}

export interface PrActionPrecompressDecisionInput
  extends PrActionPrecompressConfig {
  readonly sessionId?: string;
  readonly workspaceCwd?: string;
  /** Defaults to true when omitted; pass false when the target session is busy. */
  readonly sessionIdle?: boolean;
  /** Context occupancy ratio (e.g. tokenCount / contextWindow). */
  readonly contextUsageRatio?: number;
  /** Optional fallback inputs used when `contextUsageRatio` is omitted. */
  readonly tokenCount?: number;
  readonly contextWindow?: number;
  /** True when the active model changed since the last completed turn. */
  readonly modelSwitchedSinceLastTurn?: boolean;
  /** Explicit timestamp (epoch ms) of the last successful compression. */
  readonly lastCompressedAtMs?: number;
  /** Injectable per-session cooldown store (defaults to a bounded module store). */
  readonly cooldownStore?: Map<string, number>;
  /** Deterministic clock value in epoch ms (defaults to `Date.now()`). */
  readonly nowMs?: number;
}

export type PrActionPrecompressDecision =
  | {
      readonly shouldCompress: true;
      readonly reason: PrActionPrecompressTriggerReason;
      readonly contextUsageRatio: number;
      readonly effectiveThreshold: number;
    }
  | {
      readonly shouldCompress: false;
      readonly reason: PrActionPrecompressSkipReason;
      readonly contextUsageRatio?: number;
      readonly effectiveThreshold?: number;
      readonly cooldownRemainingMs?: number;
    };

export interface PrActionCompactSessionContext {
  readonly sessionId: string;
  readonly workspaceCwd?: string;
  readonly signal: AbortSignal;
  readonly reason: PrActionPrecompressTriggerReason;
  readonly contextUsageRatio: number;
}

export type PrActionCompactSessionFn = (
  context: PrActionCompactSessionContext,
) => Promise<unknown>;

export type PrActionCancelSessionFn = (sessionId: string) => Promise<unknown>;

export interface RunPrActionPrecompressInput
  extends PrActionPrecompressDecisionInput {
  readonly compactSession?: PrActionCompactSessionFn;
  readonly cancelSession?: PrActionCancelSessionFn;
  readonly signal?: AbortSignal;
}

export type PrActionPrecompressResult =
  | {
      readonly status: 'skipped';
      readonly reason: PrActionPrecompressSkipReason;
      readonly decision: Extract<
        PrActionPrecompressDecision,
        { shouldCompress: false }
      >;
    }
  | {
      readonly status: 'compressed';
      readonly reason: PrActionPrecompressTriggerReason;
      readonly decision: Extract<
        PrActionPrecompressDecision,
        { shouldCompress: true }
      >;
      readonly elapsedMs: number;
    }
  | {
      readonly status: 'cancelled';
      readonly reason: 'user_cancelled';
      readonly decision: Extract<
        PrActionPrecompressDecision,
        { shouldCompress: true }
      >;
      readonly elapsedMs: number;
    }
  | {
      readonly status: 'failed_open';
      readonly reason: PrActionPrecompressFailureReason;
      readonly error: string;
      readonly cause?: unknown;
      readonly decision: Extract<
        PrActionPrecompressDecision,
        { shouldCompress: true }
      >;
      readonly elapsedMs: number;
    };

export interface DaemonCompactCapableClient {
  readonly prompt?: (
    sessionId: string,
    req: {
      prompt: Array<{ type: 'text'; text: string }>;
      suppressInputHistory?: boolean;
    },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly cancel?: (
    sessionId: string,
    clientId?: string,
    options?: { cancelReason?: 'user' | 'interrupted' },
  ) => Promise<unknown>;
  readonly workspaceByCwd?: (workspaceCwd: string) => {
    readonly compactSession?: (
      sessionId: string,
      options?: { signal?: AbortSignal },
    ) => Promise<unknown>;
  };
  readonly compactSession?: (
    sessionId: string,
    options?: { cwd?: string; signal?: AbortSignal },
  ) => Promise<unknown>;
}

const defaultCooldownStore = new Map<string, number>();

function normalizeWorkspaceKey(workspaceCwd?: string): string {
  if (!workspaceCwd) return '';
  const trimmed = workspaceCwd.trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || '/';
}

function cooldownKey(sessionId: string, workspaceCwd?: string): string {
  const ws = normalizeWorkspaceKey(workspaceCwd);
  const id = sessionId.trim();
  return ws ? `${ws}\0${id}` : id;
}

export function clampPrecompressRatio(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(
    MAX_PR_ACTION_PRECOMPRESS_RATIO,
    Math.max(MIN_PR_ACTION_PRECOMPRESS_RATIO, value),
  );
}

export function computeContextUsageRatio(
  tokenCount?: number,
  contextWindow?: number,
): number | undefined {
  if (
    typeof tokenCount !== 'number' ||
    typeof contextWindow !== 'number' ||
    !Number.isFinite(tokenCount) ||
    !Number.isFinite(contextWindow) ||
    tokenCount < 0 ||
    contextWindow <= 0
  ) {
    return undefined;
  }
  return tokenCount / contextWindow;
}

export function getLastPrActionPrecompressAt(
  sessionId: string,
  workspaceCwd?: string,
  store: Map<string, number> = defaultCooldownStore,
): number | undefined {
  const trimmed = sessionId.trim();
  if (!trimmed) return undefined;
  return store.get(cooldownKey(trimmed, workspaceCwd));
}

export function recordPrActionPrecompressAt(
  sessionId: string,
  workspaceCwd?: string,
  timestampMs: number = Date.now(),
  store: Map<string, number> = defaultCooldownStore,
): void {
  const trimmed = sessionId.trim();
  if (!trimmed || !Number.isFinite(timestampMs)) return;
  const key = cooldownKey(trimmed, workspaceCwd);
  store.delete(key);
  store.set(key, timestampMs);
  while (store.size > MAX_COOLDOWN_STORE_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
}

export function clearPrActionPrecompressCooldown(
  sessionId?: string,
  workspaceCwd?: string,
  store: Map<string, number> = defaultCooldownStore,
): void {
  if (sessionId === undefined) {
    store.clear();
    return;
  }
  const trimmed = sessionId.trim();
  if (!trimmed) return;
  store.delete(cooldownKey(trimmed, workspaceCwd));
}

function resolveDefaultWarmThreshold(contextWindow?: number): number {
  if (
    typeof contextWindow !== 'number' ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return DEFAULT_PR_ACTION_PRECOMPRESS_RATIO;
  }
  const headroomThreshold =
    1 - DEFAULT_PR_ACTION_PRECOMPRESS_MIN_REMAINING_TOKENS / contextWindow;
  return Math.min(
    DEFAULT_PR_ACTION_PRECOMPRESS_FORCE_RATIO,
    Math.max(DEFAULT_PR_ACTION_PRECOMPRESS_RATIO, headroomThreshold),
  );
}

/**
 * Pure predicate deciding whether a manual PR action should pre-compress the
 * target session before dispatching its prompt.
 */
export function shouldPrecompressBeforePrAction(
  input: PrActionPrecompressDecisionInput,
): PrActionPrecompressDecision {
  if (input.sessionIdle === false) {
    return { shouldCompress: false, reason: 'session_busy' };
  }

  const ratio =
    input.contextUsageRatio !== undefined
      ? input.contextUsageRatio
      : computeContextUsageRatio(input.tokenCount, input.contextWindow);
  if (ratio === undefined || !Number.isFinite(ratio) || ratio < 0) {
    return { shouldCompress: false, reason: 'missing_context_usage' };
  }

  const cooldownMs = DEFAULT_PR_ACTION_PRECOMPRESS_COOLDOWN_MS;
  const nowMs =
    input.nowMs !== undefined && Number.isFinite(input.nowMs)
      ? input.nowMs
      : Date.now();
  const lastCompressedAtMs =
    input.lastCompressedAtMs !== undefined
      ? input.lastCompressedAtMs
      : input.sessionId
        ? getLastPrActionPrecompressAt(
            input.sessionId,
            input.workspaceCwd,
            input.cooldownStore,
          )
        : undefined;

  if (
    cooldownMs > 0 &&
    lastCompressedAtMs !== undefined &&
    Number.isFinite(lastCompressedAtMs)
  ) {
    const elapsed = nowMs - lastCompressedAtMs;
    if (elapsed >= 0 && elapsed < cooldownMs) {
      return {
        shouldCompress: false,
        reason: 'cooldown',
        contextUsageRatio: ratio,
        cooldownRemainingMs: cooldownMs - elapsed,
      };
    }
  }

  const defaultThreshold = resolveDefaultWarmThreshold(input.contextWindow);
  const threshold = clampPrecompressRatio(input.threshold, defaultThreshold);
  const modelSwitchThreshold = DEFAULT_PR_ACTION_MODEL_SWITCH_PRECOMPRESS_RATIO;

  if (ratio >= threshold) {
    return {
      shouldCompress: true,
      reason: 'context_ratio',
      contextUsageRatio: ratio,
      effectiveThreshold: threshold,
    };
  }

  if (
    input.modelSwitchedSinceLastTurn === true &&
    ratio >= modelSwitchThreshold
  ) {
    return {
      shouldCompress: true,
      reason: 'model_switch_cold_cache',
      contextUsageRatio: ratio,
      effectiveThreshold: modelSwitchThreshold,
    };
  }

  const effectiveThreshold =
    input.modelSwitchedSinceLastTurn === true
      ? Math.min(threshold, modelSwitchThreshold)
      : threshold;
  return {
    shouldCompress: false,
    reason: 'below_threshold',
    contextUsageRatio: ratio,
    effectiveThreshold,
  };
}

function isCancelledCompactOutcome(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    record['stopReason'] === 'cancelled' ||
    record['state'] === 'cancelled' ||
    record['cancelled'] === true
  );
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === 'string' && err.trim()) return err.trim();
  return fallback;
}

/**
 * Runs pre-compression with strict fail-open semantics and timeout protection.
 * Never throws; callers can always proceed to dispatch the PR repair prompt.
 */
export async function runPrActionPrecompress(
  input: RunPrActionPrecompressInput,
): Promise<PrActionPrecompressResult> {
  const decision = shouldPrecompressBeforePrAction(input);
  if (!decision.shouldCompress) {
    return {
      status: 'skipped',
      reason: decision.reason,
      decision,
    };
  }

  const sessionId = input.sessionId?.trim();
  if (!sessionId || typeof input.compactSession !== 'function') {
    return {
      status: 'failed_open',
      reason: 'unsupported',
      error: !sessionId
        ? 'Missing sessionId for pre-compression'
        : 'Context compression is unavailable for this session',
      decision,
      elapsedMs: 0,
    };
  }

  if (input.signal?.aborted) {
    return {
      status: 'failed_open',
      reason: 'aborted',
      error: 'Pre-compression aborted before start',
      decision,
      elapsedMs: 0,
    };
  }

  const timeoutMs = DEFAULT_PR_ACTION_PRECOMPRESS_TIMEOUT_MS;

  const startedAt = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  const racePromises: Array<Promise<unknown>> = [];

  const compactPromise = Promise.resolve().then(() =>
    input.compactSession!({
      sessionId,
      workspaceCwd: input.workspaceCwd,
      signal: controller.signal,
      reason: decision.reason,
      contextUsageRatio: decision.contextUsageRatio,
    }),
  );
  // Prevent unhandled rejections if timeout or abort settles the race first.
  compactPromise.catch(() => {});
  racePromises.push(compactPromise);

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new Error(`Pre-compression timed out after ${timeoutMs}ms`),
      );
      reject(new Error(`Pre-compression timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  racePromises.push(timeoutPromise);

  if (input.signal) {
    const signal = input.signal;
    const externalAbortPromise = new Promise<never>((_resolve, reject) => {
      onExternalAbort = () => {
        externallyAborted = true;
        controller.abort(signal.reason);
        reject(new Error('Pre-compression aborted'));
      };
      signal.addEventListener('abort', onExternalAbort, { once: true });
    });
    racePromises.push(externalAbortPromise);
  }

  try {
    const outcome = await Promise.race(racePromises);
    if (isCancelledCompactOutcome(outcome)) {
      return {
        status: 'cancelled',
        reason: 'user_cancelled',
        decision,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      };
    }
    const completedAtMs =
      input.nowMs !== undefined && Number.isFinite(input.nowMs)
        ? input.nowMs
        : Date.now();
    recordPrActionPrecompressAt(
      sessionId,
      input.workspaceCwd,
      completedAtMs,
      input.cooldownStore,
    );
    return {
      status: 'compressed',
      reason: decision.reason,
      decision,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (err) {
    if (timedOut && typeof input.cancelSession === 'function') {
      try {
        void Promise.resolve(input.cancelSession(sessionId)).catch(() => {});
      } catch {
        // Ignore best-effort cancel errors; fail-open proceeds immediately.
      }
    }
    const failureReason: PrActionPrecompressFailureReason = timedOut
      ? 'timeout'
      : externallyAborted || input.signal?.aborted
        ? 'aborted'
        : 'error';
    return {
      status: 'failed_open',
      reason: failureReason,
      error: errorMessage(err, 'Context pre-compression failed'),
      cause: err,
      decision,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (input.signal && onExternalAbort) {
      input.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Resolves a default daemon compression callback when a caller does not supply
 * an explicit `compactSession` handler.
 *
 * Live sessions compact their LLM context window via `/compress` (matching
 * `autofix-round-precompress.ts` and `useContextUsageControls.ts`). Clients
 * that only expose the transcript compaction route fall back to
 * `workspaceByCwd(cwd).compactSession` / `compactSession`.
 */
export function resolveDaemonPrActionCompactSession(
  client: DaemonCompactCapableClient | undefined,
  workspaceCwd?: string,
): PrActionCompactSessionFn | undefined {
  if (!client) return undefined;
  if (typeof client.prompt === 'function') {
    const promptFn = client.prompt.bind(client);
    return async ({ sessionId, signal }) =>
      promptFn(
        sessionId,
        {
          prompt: [{ type: 'text', text: '/compress' }],
          suppressInputHistory: true,
        },
        signal,
      );
  }
  if (workspaceCwd && typeof client.workspaceByCwd === 'function') {
    const wsClient = client.workspaceByCwd(workspaceCwd);
    if (typeof wsClient.compactSession === 'function') {
      const compactFn = wsClient.compactSession.bind(wsClient);
      return async ({ sessionId, signal }) => compactFn(sessionId, { signal });
    }
  }
  if (typeof client.compactSession === 'function') {
    const compactFn = client.compactSession.bind(client);
    return async ({ sessionId, workspaceCwd: cwd, signal }) =>
      compactFn(sessionId, { ...(cwd ? { cwd } : {}), signal });
  }
  return undefined;
}

export function resolveDaemonPrActionCancelSession(
  client: DaemonCompactCapableClient | undefined,
): PrActionCancelSessionFn | undefined {
  if (!client || typeof client.cancel !== 'function') return undefined;
  const cancelFn = client.cancel.bind(client);
  return async (sessionId) =>
    cancelFn(sessionId, undefined, { cancelReason: 'interrupted' });
}
