/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Coordinates fail-open context pre-compression before dispatching manual PR
 * repair prompts (resolve conflicts, fix CI, address comments) to an existing
 * session. Mirrors `autofix-round-precompress.ts` defaults while adding a lower
 * threshold when the model switched since the last turn (cold KV cache).
 */

export const DEFAULT_PR_ACTION_PRECOMPRESS_RATIO = 0.65;
export const DEFAULT_PR_ACTION_MODEL_SWITCH_PRECOMPRESS_RATIO = 0.35;
export const MIN_PR_ACTION_PRECOMPRESS_RATIO = 0.2;
export const MAX_PR_ACTION_PRECOMPRESS_RATIO = 0.95;
export const DEFAULT_PR_ACTION_PRECOMPRESS_COOLDOWN_MS = 5 * 60 * 1000;
export const DEFAULT_PR_ACTION_PRECOMPRESS_TIMEOUT_MS = 30_000;

const MAX_COOLDOWN_STORE_ENTRIES = 200;

export type PrActionPrecompressSkipReason =
  | 'disabled'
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

export type PrActionPrecompressPhase = 'compressing' | 'idle';

export interface PrActionPrecompressConfig {
  readonly enabled?: boolean;
  /** Regular long-context threshold; clamped to [0.2, 0.95], default 0.65. */
  readonly threshold?: number;
  /** Cold-cache threshold after switching models; clamped to [0.2, 0.95], default 0.35. */
  readonly modelSwitchThreshold?: number;
  /** Per-session cooldown window in ms; default 5 minutes. */
  readonly cooldownMs?: number;
  /** Max wait time before failing open in ms; default 30 seconds. */
  readonly timeoutMs?: number;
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

export interface RunPrActionPrecompressInput
  extends PrActionPrecompressDecisionInput {
  readonly compactSession?: PrActionCompactSessionFn;
  readonly signal?: AbortSignal;
  readonly onPhaseChange?: (phase: PrActionPrecompressPhase) => void;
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

export interface WithPrActionPrecompressOptions<
  TArgs extends readonly unknown[] = readonly unknown[],
> {
  /** Static input or per-invocation sync/async resolver for pre-compression. */
  readonly precompress?:
    | RunPrActionPrecompressInput
    | ((
        ...args: TArgs
      ) =>
        | RunPrActionPrecompressInput
        | undefined
        | Promise<RunPrActionPrecompressInput | undefined>);
  /** Optional observer called with the precompress result before dispatching. */
  readonly onPrecompressResult?: (
    result: PrActionPrecompressResult,
    ...args: TArgs
  ) => void;
}

export interface DaemonCompactCapableClient {
  readonly prompt?: (
    sessionId: string,
    req: { prompt: Array<{ type: 'text'; text: string }> },
    signal?: AbortSignal,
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

/**
 * Pure predicate deciding whether a manual PR action should pre-compress the
 * target session before dispatching its prompt.
 */
export function shouldPrecompressBeforePrAction(
  input: PrActionPrecompressDecisionInput,
): PrActionPrecompressDecision {
  if (input.enabled === false) {
    return { shouldCompress: false, reason: 'disabled' };
  }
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

  const cooldownMs =
    input.cooldownMs !== undefined && Number.isFinite(input.cooldownMs)
      ? Math.max(0, input.cooldownMs)
      : DEFAULT_PR_ACTION_PRECOMPRESS_COOLDOWN_MS;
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

  const threshold = clampPrecompressRatio(
    input.threshold,
    DEFAULT_PR_ACTION_PRECOMPRESS_RATIO,
  );
  const modelSwitchThreshold = clampPrecompressRatio(
    input.modelSwitchThreshold,
    DEFAULT_PR_ACTION_MODEL_SWITCH_PRECOMPRESS_RATIO,
  );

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

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === 'string' && err.trim()) return err.trim();
  return fallback;
}

function notifyPhase(
  onPhaseChange: ((phase: PrActionPrecompressPhase) => void) | undefined,
  phase: PrActionPrecompressPhase,
): void {
  if (!onPhaseChange) return;
  try {
    onPhaseChange(phase);
  } catch {
    // UI phase callbacks must never break fail-open pre-compression.
  }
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

  const timeoutMs =
    input.timeoutMs !== undefined &&
    Number.isFinite(input.timeoutMs) &&
    input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_PR_ACTION_PRECOMPRESS_TIMEOUT_MS;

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

  notifyPhase(input.onPhaseChange, 'compressing');
  try {
    await Promise.race(racePromises);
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
    notifyPhase(input.onPhaseChange, 'idle');
  }
}

/**
 * Higher-order wrapper that runs fail-open pre-compression before invoking a
 * manual PR repair dispatcher. Reusable across `PrDecisionConsole`,
 * `session-pr-actions`, and `StatusTail` / `PrSuggestions`.
 */
export function withPrActionPrecompress<
  TArgs extends readonly unknown[],
  TResult,
>(
  action: (...args: TArgs) => Promise<TResult> | TResult,
  options: WithPrActionPrecompressOptions<TArgs>,
): (...args: TArgs) => Promise<TResult> {
  return async (...args: TArgs): Promise<TResult> => {
    let resolved: RunPrActionPrecompressInput | undefined;
    try {
      resolved =
        typeof options.precompress === 'function'
          ? await options.precompress(...args)
          : options.precompress;
    } catch {
      resolved = undefined;
    }

    if (resolved) {
      const result = await runPrActionPrecompress(resolved);
      try {
        options.onPrecompressResult?.(result, ...args);
      } catch {
        // Observer failures must never block PR action dispatch.
      }
    }

    return await action(...args);
  };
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
    return async ({ sessionId, signal }) => {
      await promptFn(
        sessionId,
        { prompt: [{ type: 'text', text: '/compress' }] },
        signal,
      );
    };
  }
  if (workspaceCwd && typeof client.workspaceByCwd === 'function') {
    const wsClient = client.workspaceByCwd(workspaceCwd);
    if (typeof wsClient.compactSession === 'function') {
      const compactFn = wsClient.compactSession.bind(wsClient);
      return async ({ sessionId, signal }) => {
        await compactFn(sessionId, { signal });
      };
    }
  }
  if (typeof client.compactSession === 'function') {
    const compactFn = client.compactSession.bind(client);
    return async ({ sessionId, workspaceCwd: cwd, signal }) => {
      await compactFn(sessionId, { ...(cwd ? { cwd } : {}), signal });
    };
  }
  return undefined;
}
