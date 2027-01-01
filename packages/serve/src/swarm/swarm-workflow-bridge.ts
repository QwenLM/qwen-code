/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import {
  createProductionDispatch,
  DEFAULT_MAX_AGENTS_PER_RUN,
  WorkflowOrchestrator,
  type WorkflowAgentDispatch,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-orchestrator.js';
import {
  HARD_MAX_TOKENS_CEILING,
  resolveMaxTokensPerWorkflow,
  WorkflowBudgetExceededError,
  WorkflowBudgetImpl,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-budget.js';
import { WorkflowJournal } from '@qwen-code/qwen-code-core/agents/runtime/workflow-journal.js';
import {
  workflowPreLaunchGate,
  type WorkflowAgentOpts,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-sandbox.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig, type CliArgs } from '../support/config/config.js';
import { getSeparatedHookSettings } from '../support/config/hook-approvals.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { isPrototypeKey } from './swarm-store.js';
import type {
  SwarmWorkflowBatchParams,
  SwarmWorkflowBatchResult,
  SwarmWorkflowIdSetDiff,
  SwarmWorkflowItem,
  SwarmWorkflowVerifiedItemResult,
} from './types.js';

export const SWARM_WORKFLOW_MAX_ITEMS = DEFAULT_MAX_AGENTS_PER_RUN;
export const SWARM_WORKFLOW_MAX_ID_CHARS = 256;
export const SWARM_WORKFLOW_MAX_WALL_CLOCK_MS = 60 * 60 * 1000;

export type SwarmWorkflowVerificationStage =
  | 'manifest'
  | 'pre_dispatch'
  | 'post_collection';

export interface SwarmWorkflowDispatchContext {
  readonly runId: string;
  readonly swarmId: string;
  readonly coordinatorSessionId: string;
  readonly signal: AbortSignal;
  readonly onTokens: (outputTokens: number, opts: WorkflowAgentOpts) => void;
}

export interface SwarmWorkflowDispatchHandle {
  readonly dispatch: WorkflowAgentDispatch;
  dispose?(): Promise<void>;
}

export type SwarmWorkflowDispatchFactory = (
  ctx: SwarmWorkflowDispatchContext,
) => Promise<SwarmWorkflowDispatchHandle> | SwarmWorkflowDispatchHandle;

export interface SwarmWorkflowRunContext {
  readonly runtime: WorkspaceRuntime;
  readonly swarmId: string;
  readonly coordinatorSessionId: string;
  readonly journalDir: string;
  readonly runId?: string;
  readonly signal: AbortSignal;
  readonly teamBudgetTokens: number | null;
  readonly getTeamSpentTokens: () => number;
  readonly onTokensSpent?: (
    deltaOutputTokens: number,
    opts: WorkflowAgentOpts,
  ) => void;
  readonly dispatchFactory?: SwarmWorkflowDispatchFactory;
}

export interface SwarmWorkflowExecutionOutcome {
  readonly result: SwarmWorkflowBatchResult;
  readonly outputTokens: number;
  readonly dispatchedCount: number;
}

export interface SwarmWorkflowExecutionFailure {
  readonly runId: string;
  readonly outputTokens: number;
  readonly dispatchedCount: number;
  readonly status: 'failed' | 'cancelled' | 'budget_exceeded';
  readonly error: Error;
}

export class SwarmWorkflowVerificationError extends Error {
  override readonly name = 'SwarmWorkflowVerificationError';
  readonly __wfRunFailure = true;
  readonly stage: SwarmWorkflowVerificationStage;
  readonly diff?: SwarmWorkflowIdSetDiff;

  constructor(
    stage: SwarmWorkflowVerificationStage,
    message: string,
    diff?: SwarmWorkflowIdSetDiff,
  ) {
    super(message);
    this.stage = stage;
    this.diff = diff;
  }
}

export function isSwarmWorkflowVerificationError(
  error: unknown,
): error is SwarmWorkflowVerificationError {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'SwarmWorkflowVerificationError'
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  // Plain objects crossing Node's vm realm carry the vm realm's Object.prototype,
  // whose own prototype is null (unlike Date/Map/Set/Error/class instances).
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function normalizeItemId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > SWARM_WORKFLOW_MAX_ID_CHARS ||
    /[\p{Cc}]/u.test(trimmed) ||
    isPrototypeKey(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Computes set-equality between the expected input-ID manifest and an observed
 * ID sequence (dispatched or collected). Uses occurrence counts rather than
 * array length so swapped, dropped, extra, or duplicated IDs are all caught.
 */
export function verifyInputIdSetEquality(
  expectedIds: readonly string[],
  observedIds: readonly string[],
): SwarmWorkflowIdSetDiff {
  const expectedSet = new Set(expectedIds);
  const counts = new Map<string, number>();
  for (const id of observedIds) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  const missingIds: string[] = [];
  for (const id of expectedIds) {
    if (!counts.has(id)) {
      missingIds.push(id);
    }
  }

  const unexpectedIds: string[] = [];
  const duplicateIds: string[] = [];
  for (const [id, count] of counts.entries()) {
    if (!expectedSet.has(id)) {
      unexpectedIds.push(id);
    }
    if (count > 1) {
      duplicateIds.push(id);
    }
  }

  unexpectedIds.sort();
  duplicateIds.sort();

  return {
    expectedCount: expectedIds.length,
    actualCount: observedIds.length,
    missingIds,
    unexpectedIds,
    duplicateIds,
    equal:
      missingIds.length === 0 &&
      unexpectedIds.length === 0 &&
      duplicateIds.length === 0,
  };
}

function formatIdDiff(
  stage: SwarmWorkflowVerificationStage,
  diff: SwarmWorkflowIdSetDiff,
): string {
  const parts: string[] = [];
  if (diff.missingIds.length > 0) {
    parts.push(`missing=[${diff.missingIds.join(', ')}]`);
  }
  if (diff.duplicateIds.length > 0) {
    parts.push(`duplicate=[${diff.duplicateIds.join(', ')}]`);
  }
  if (diff.unexpectedIds.length > 0) {
    parts.push(`unexpected=[${diff.unexpectedIds.join(', ')}]`);
  }
  return `Swarm workflow ${stage} input-ID set-equality verification failed (expected ${diff.expectedCount}, got ${diff.actualCount}): ${parts.join('; ')}.`;
}

export function validateWorkflowItems(
  rawItems: readonly SwarmWorkflowItem[],
): SwarmWorkflowItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new SwarmWorkflowVerificationError(
      'manifest',
      'Swarm workflow `items` manifest must be a non-empty array.',
    );
  }
  if (rawItems.length > SWARM_WORKFLOW_MAX_ITEMS) {
    throw new SwarmWorkflowVerificationError(
      'manifest',
      `Swarm workflow \`items\` manifest exceeds the maximum of ${SWARM_WORKFLOW_MAX_ITEMS} items.`,
    );
  }

  const normalized: SwarmWorkflowItem[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (let i = 0; i < rawItems.length; i++) {
    const entry = rawItems[i];
    if (!isPlainRecord(entry)) {
      throw new SwarmWorkflowVerificationError(
        'manifest',
        `Swarm workflow item at index ${i} must be an object with a non-empty string \`id\`.`,
      );
    }
    const id = normalizeItemId(entry['id']);
    if (!id) {
      throw new SwarmWorkflowVerificationError(
        'manifest',
        `Swarm workflow item at index ${i} has an invalid \`id\`. IDs must be non-empty strings without control characters or reserved prototype keys.`,
      );
    }
    if (seen.has(id)) {
      duplicates.add(id);
    } else {
      seen.add(id);
    }
    normalized.push(
      entry['payload'] !== undefined
        ? { id, payload: entry['payload'] }
        : { id },
    );
  }

  if (duplicates.size > 0) {
    const duplicateIds = [...duplicates].sort();
    const diff: SwarmWorkflowIdSetDiff = {
      expectedCount: seen.size,
      actualCount: normalized.length,
      missingIds: [],
      unexpectedIds: [],
      duplicateIds,
      equal: false,
    };
    throw new SwarmWorkflowVerificationError(
      'manifest',
      formatIdDiff('manifest', diff),
      diff,
    );
  }

  return normalized;
}

export function extractCollectedItemEntries(
  rawResult: unknown,
  expectedIds?: ReadonlySet<string>,
): {
  ids: string[];
  valuesById: Map<string, unknown>;
} {
  let candidate: unknown = rawResult;
  if (
    isPlainRecord(candidate) &&
    Object.prototype.hasOwnProperty.call(candidate, 'results') &&
    !expectedIds?.has('results') &&
    (Array.isArray(candidate['results']) ||
      isPlainRecord(candidate['results'])) &&
    Object.keys(candidate).every(
      (key) => key === 'results' || key === 'summary' || key === 'meta',
    )
  ) {
    candidate = candidate['results'];
  }

  const ids: string[] = [];
  const valuesById = new Map<string, unknown>();

  if (Array.isArray(candidate)) {
    for (let i = 0; i < candidate.length; i++) {
      const entry = candidate[i];
      if (!isPlainRecord(entry)) {
        throw new SwarmWorkflowVerificationError(
          'post_collection',
          `Swarm workflow post_collection failed: result entry at index ${i} must be an object with a string \`id\`.`,
        );
      }
      const id = normalizeItemId(entry['id']);
      if (!id) {
        throw new SwarmWorkflowVerificationError(
          'post_collection',
          `Swarm workflow post_collection failed: result entry at index ${i} has a missing or invalid \`id\`.`,
        );
      }
      ids.push(id);
      if (!valuesById.has(id)) {
        const value = Object.prototype.hasOwnProperty.call(entry, 'result')
          ? entry['result']
          : entry;
        valuesById.set(id, value);
      }
    }
    return { ids, valuesById };
  }

  if (isPlainRecord(candidate)) {
    for (const key of Object.keys(candidate)) {
      const id = normalizeItemId(key);
      if (!id) {
        throw new SwarmWorkflowVerificationError(
          'post_collection',
          `Swarm workflow post_collection failed: result map contains invalid item id "${key}".`,
        );
      }
      ids.push(id);
      valuesById.set(id, candidate[key]);
    }
    return { ids, valuesById };
  }

  throw new SwarmWorkflowVerificationError(
    'post_collection',
    'Swarm workflow post_collection failed: script must return an array of `{ id, result }` entries, a `{ results }` envelope, or an item-ID keyed object.',
  );
}

export function validateWorkflowScript(script: unknown): string {
  if (typeof script !== 'string' || !script.trim()) {
    throw new SwarmWorkflowVerificationError(
      'manifest',
      'Swarm workflow `script` must be a non-empty string.',
    );
  }
  const gate = workflowPreLaunchGate(script);
  if (gate.refusal) {
    throw new Error(`Invalid Swarm workflow script: ${gate.refusal.detail}`);
  }
  return script;
}

export function validateBudgetTokens(
  value: unknown,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > HARD_MAX_TOKENS_CEILING
  ) {
    throw new Error(
      `budgetTokens must be null or a positive integer <= ${HARD_MAX_TOKENS_CEILING}.`,
    );
  }
  return value;
}

function unwrapCauseChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return chain;
}

function isAbortLikeError(error: unknown): boolean {
  for (const item of unwrapCauseChain(error)) {
    if (
      typeof item === 'object' &&
      item !== null &&
      (item as { name?: unknown }).name === 'AbortError'
    ) {
      return true;
    }
  }
  return false;
}

function findBudgetExceededError(
  error: unknown,
  budgetExhausted = false,
): Error | undefined {
  for (const item of unwrapCauseChain(error)) {
    if (typeof item !== 'object' || item === null) continue;
    if ((item as { name?: unknown }).name === 'WorkflowBudgetExceededError') {
      return item as Error;
    }
    if (
      budgetExhausted &&
      item instanceof Error &&
      /token budget exceeded/i.test(item.message)
    ) {
      return item;
    }
  }
  return undefined;
}

function findVerificationError(
  error: unknown,
): SwarmWorkflowVerificationError | undefined {
  for (const item of unwrapCauseChain(error)) {
    if (isSwarmWorkflowVerificationError(item)) {
      return item;
    }
  }
  return undefined;
}

/**
 * Default daemon-side headless dispatch for Swarm workflows.
 * Uses `readSettingsSnapshot` (no `process.env` mutation) scoped strictly to
 * the resolved workspace runtime and tears down `Config` on completion.
 */
export function createDefaultSwarmWorkflowDispatch(
  runtime: WorkspaceRuntime,
): SwarmWorkflowDispatchFactory {
  return async (ctx: SwarmWorkflowDispatchContext) => {
    const environment =
      runtime.env?.effectiveEnv ??
      (runtime.env?.mode === 'parent-process' ? process.env : undefined);
    if (!environment) {
      throw new Error(
        'Workspace runtime environment is unavailable for Swarm workflow execution.',
      );
    }

    return runWithWorkspaceRuntimeStorage(runtime, async () => {
      const settings = readSettingsSnapshot(runtime.workspaceCwd, {
        environment,
        workspaceTrusted: runtime.trusted,
      });
      const argv = {
        acp: true,
        safeMode: true,
        chatRecording: false,
        sessionIdGenerated: true,
        sessionId: `${ctx.coordinatorSessionId}:${ctx.runId}`,
      } as CliArgs;

      const config = await loadCliConfig(
        {
          ...settings.merged,
          model: { ...settings.merged.model, skipStartupContext: true },
        },
        argv,
        runtime.workspaceCwd,
        undefined,
        getSeparatedHookSettings(settings),
        undefined,
        undefined,
        undefined,
        true,
        { lspDisabled: true },
      );

      try {
        await config.initialize({
          signal: ctx.signal,
          skipHooks: true,
          skipMcpDiscovery: true,
          skipSkillManager: true,
          skipFileCheckpointing: true,
          lenientToolWarmup: true,
        });
        const authType = config.getModelsConfig().getCurrentAuthType();
        if (!authType) {
          throw new Error(
            'Model authentication is unavailable for Swarm workflow execution.',
          );
        }
        await config.refreshAuth(authType, true);
      } catch (error) {
        await config
          .shutdown({
            shutdownTelemetry: false,
            strictResourceCleanup: true,
          })
          .catch(() => {});
        throw error;
      }

      const dispatch = createProductionDispatch(
        config,
        ctx.signal,
        ctx.onTokens,
      );
      return {
        dispatch,
        async dispose() {
          await config
            .shutdown({
              shutdownTelemetry: false,
              strictResourceCleanup: true,
            })
            .catch(() => {});
        },
      };
    });
  };
}

export function generateSwarmWorkflowRunId(): string {
  return `wf_${randomBytes(8).toString('hex')}`;
}

/**
 * Executes an enumerable batch workflow on top of `WorkflowOrchestrator` while
 * enforcing pre-dispatch and post-collection input-ID set-equality, unified
 * Swarm team token budget limits, and Swarm stop/cancel propagation.
 */
export async function executeSwarmWorkflowBatch(
  params: SwarmWorkflowBatchParams,
  ctx: SwarmWorkflowRunContext,
): Promise<SwarmWorkflowExecutionOutcome> {
  const runId = ctx.runId ?? generateSwarmWorkflowRunId();

  if (ctx.signal.aborted) {
    const err = new DOMException('Swarm workflow cancelled.', 'AbortError');
    throw Object.assign(err, {
      swarmWorkflowFailure: {
        runId,
        outputTokens: 0,
        dispatchedCount: 0,
        status: 'cancelled' as const,
        error: err,
      } satisfies SwarmWorkflowExecutionFailure,
    });
  }

  const items = validateWorkflowItems(params.items);
  const expectedIds = items.map((item) => item.id);
  const expectedSet = new Set(expectedIds);

  const script = validateWorkflowScript(params.script);

  const maxTokens =
    params.maxTokens !== undefined
      ? validateBudgetTokens(params.maxTokens)
      : undefined;
  if (
    params.maxWallClockMs !== undefined &&
    (!Number.isSafeInteger(params.maxWallClockMs) ||
      params.maxWallClockMs < 1 ||
      params.maxWallClockMs > SWARM_WORKFLOW_MAX_WALL_CLOCK_MS)
  ) {
    throw new Error(
      `maxWallClockMs must be a positive integer <= ${SWARM_WORKFLOW_MAX_WALL_CLOCK_MS}.`,
    );
  }

  let effectiveCap: number | null;
  if (ctx.teamBudgetTokens !== null) {
    const alreadySpent = ctx.getTeamSpentTokens();
    const teamRemaining = Math.max(0, ctx.teamBudgetTokens - alreadySpent);
    if (teamRemaining <= 0) {
      const err = new WorkflowBudgetExceededError(
        runId,
        ctx.teamBudgetTokens,
        alreadySpent,
      );
      throw Object.assign(err, {
        swarmWorkflowFailure: {
          runId,
          outputTokens: 0,
          dispatchedCount: 0,
          status: 'budget_exceeded' as const,
          error: err,
        } satisfies SwarmWorkflowExecutionFailure,
      });
    }
    effectiveCap =
      maxTokens !== undefined && maxTokens !== null
        ? Math.min(teamRemaining, maxTokens)
        : teamRemaining;
  } else if (maxTokens !== undefined && maxTokens !== null) {
    effectiveCap = maxTokens;
  } else {
    effectiveCap = resolveMaxTokensPerWorkflow();
  }

  if (effectiveCap !== null && effectiveCap > HARD_MAX_TOKENS_CEILING) {
    effectiveCap = HARD_MAX_TOKENS_CEILING;
  }

  const budget = new WorkflowBudgetImpl(effectiveCap, { source: 'env' });
  const dispatchedIds: string[] = [];
  const dispatchedSet = new Set<string>();
  let preDispatchVerificationError: SwarmWorkflowVerificationError | undefined;
  let hostBudgetExceededError: WorkflowBudgetExceededError | undefined;
  const runAbort = new AbortController();
  const onParentAbort = () => {
    runAbort.abort(ctx.signal.reason ?? new Error('Swarm stopped.'));
  };
  ctx.signal.addEventListener('abort', onParentAbort, { once: true });

  const onTokens = (deltaOutputTokens: number, opts: WorkflowAgentOpts) => {
    if (!Number.isFinite(deltaOutputTokens) || deltaOutputTokens <= 0) return;
    budget.recordSpent(deltaOutputTokens);
    ctx.onTokensSpent?.(deltaOutputTokens, opts);
  };

  const factory =
    ctx.dispatchFactory ?? createDefaultSwarmWorkflowDispatch(ctx.runtime);
  const journalPath = path.join(ctx.journalDir, `${runId}.jsonl`);
  const journal = new WorkflowJournal(journalPath, ctx.journalDir);

  let handle: SwarmWorkflowDispatchHandle | undefined;
  try {
    handle = await factory({
      runId,
      swarmId: ctx.swarmId,
      coordinatorSessionId: ctx.coordinatorSessionId,
      signal: runAbort.signal,
      onTokens,
    });

    const verifiedDispatch: WorkflowAgentDispatch = async (
      prompt,
      opts,
      dispatchId,
      reportPendingToolTimeout,
    ) => {
      if (runAbort.signal.aborted) {
        throw new DOMException('Swarm workflow cancelled.', 'AbortError');
      }
      if (ctx.teamBudgetTokens !== null) {
        const currentTeamSpent = ctx.getTeamSpentTokens();
        if (currentTeamSpent >= ctx.teamBudgetTokens) {
          const err = new WorkflowBudgetExceededError(
            runId,
            ctx.teamBudgetTokens,
            currentTeamSpent,
          );
          hostBudgetExceededError ??= err;
          throw err;
        }
      }

      const rawId =
        typeof opts.stepId === 'string' && opts.stepId.trim().length > 0
          ? opts.stepId
          : typeof opts.label === 'string' && opts.label.trim().length > 0
            ? opts.label
            : undefined;
      const itemId = normalizeItemId(rawId);

      if (!itemId) {
        dispatchedIds.push('<missing>');
        const diff = verifyInputIdSetEquality(expectedIds, dispatchedIds);
        const err = new SwarmWorkflowVerificationError(
          'pre_dispatch',
          'Swarm workflow pre_dispatch failed: every `agent()` call must specify a valid input item id via `stepId` or `label`.',
          diff,
        );
        preDispatchVerificationError ??= err;
        throw err;
      }

      if (!expectedSet.has(itemId)) {
        dispatchedIds.push(itemId);
        const diff = verifyInputIdSetEquality(expectedIds, dispatchedIds);
        const err = new SwarmWorkflowVerificationError(
          'pre_dispatch',
          formatIdDiff('pre_dispatch', diff),
          diff,
        );
        preDispatchVerificationError ??= err;
        throw err;
      }

      if (dispatchedSet.has(itemId)) {
        dispatchedIds.push(itemId);
        const diff = verifyInputIdSetEquality(expectedIds, dispatchedIds);
        const err = new SwarmWorkflowVerificationError(
          'pre_dispatch',
          formatIdDiff('pre_dispatch', diff),
          diff,
        );
        preDispatchVerificationError ??= err;
        throw err;
      }

      dispatchedSet.add(itemId);
      dispatchedIds.push(itemId);
      return handle!.dispatch(
        prompt,
        opts,
        dispatchId,
        reportPendingToolTimeout,
      );
    };

    const orchestrator = new WorkflowOrchestrator(verifiedDispatch);
    const workflowArgs: Record<string, unknown> = {
      swarmId: ctx.swarmId,
      items,
      itemIds: expectedIds,
      ...(params.args ? { extra: params.args } : {}),
    };

    const outcome = await orchestrator.run({
      runId,
      script,
      args: workflowArgs,
      budget,
      abortOnTimeout: runAbort,
      ...(params.maxWallClockMs !== undefined
        ? { maxWallClockMs: params.maxWallClockMs }
        : {}),
      journal,
    });

    if (runAbort.signal.aborted) {
      throw new DOMException('Swarm workflow cancelled.', 'AbortError');
    }

    const dispatchedDiff = verifyInputIdSetEquality(expectedIds, dispatchedIds);
    if (!dispatchedDiff.equal) {
      throw new SwarmWorkflowVerificationError(
        'pre_dispatch',
        formatIdDiff('pre_dispatch', dispatchedDiff),
        dispatchedDiff,
      );
    }

    const collected = extractCollectedItemEntries(outcome.result, expectedSet);
    const collectedDiff = verifyInputIdSetEquality(expectedIds, collected.ids);
    if (!collectedDiff.equal) {
      throw new SwarmWorkflowVerificationError(
        'post_collection',
        formatIdDiff('post_collection', collectedDiff),
        collectedDiff,
      );
    }

    const verifiedResults: SwarmWorkflowVerifiedItemResult[] = expectedIds.map(
      (id) => ({
        id,
        result: collected.valuesById.get(id),
      }),
    );

    const outputTokens = budget.runSpent();
    return {
      result: {
        runId: outcome.runId,
        ...(params.title ? { title: params.title } : {}),
        results: verifiedResults,
        phases: outcome.phases,
        logs: outcome.logs,
        verification: {
          expectedCount: expectedIds.length,
          dispatchedCount: dispatchedIds.length,
          collectedCount: collected.ids.length,
        },
        usage: {
          outputTokens,
          teamTotalOutputTokens: ctx.getTeamSpentTokens(),
          teamBudgetTokens: ctx.teamBudgetTokens,
          remainingBudgetTokens:
            ctx.teamBudgetTokens !== null
              ? Math.max(0, ctx.teamBudgetTokens - ctx.getTeamSpentTokens())
              : null,
        },
      },
      outputTokens,
      dispatchedCount: dispatchedIds.length,
    };
  } catch (error) {
    const budgetExhausted =
      (budget.total !== null && budget.remaining() <= 0) ||
      (ctx.teamBudgetTokens !== null &&
        ctx.getTeamSpentTokens() >= ctx.teamBudgetTokens);
    const verificationErr =
      findVerificationError(error) ?? preDispatchVerificationError;
    const budgetErr =
      findBudgetExceededError(error, budgetExhausted) ??
      hostBudgetExceededError;
    const cancelled = runAbort.signal.aborted || isAbortLikeError(error);
    const normalizedErr =
      verificationErr ??
      budgetErr ??
      (error instanceof Error ? error : new Error(String(error)));
    const status: SwarmWorkflowExecutionFailure['status'] = cancelled
      ? 'cancelled'
      : budgetErr
        ? 'budget_exceeded'
        : 'failed';
    throw Object.assign(normalizedErr, {
      swarmWorkflowFailure: {
        runId,
        outputTokens: budget.runSpent(),
        dispatchedCount: dispatchedIds.length,
        status,
        error: normalizedErr,
      } satisfies SwarmWorkflowExecutionFailure,
    });
  } finally {
    ctx.signal.removeEventListener('abort', onParentAbort);
    await journal.drain().catch(() => {});
    if (handle?.dispose) {
      await handle.dispose().catch(() => {});
    }
  }
}

export function extractSwarmWorkflowFailure(
  error: unknown,
): SwarmWorkflowExecutionFailure | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'swarmWorkflowFailure' in error
  ) {
    return (error as { swarmWorkflowFailure?: SwarmWorkflowExecutionFailure })
      .swarmWorkflowFailure;
  }
  return undefined;
}
