/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type { WebShellLanguage } from '../../i18n-language';
import type { PrConflictPreflightData } from '../status-actions/pr-conflict-preflight';
import type { PromptLanguageSettingsInput } from '../status-actions/pr-prompt-language';
import {
  buildOverviewBatchConflictPrompt,
  type OverviewBatchConflictPromptInput,
} from './overview-pr-batch-conflict-prompt';
import {
  getSessionIdentity,
  isLiveVoiceCard,
  openSessionContext,
  type SessionCard,
} from './overview-model';
import {
  inspectModel,
  previewStatus,
  type ModelRoute,
  type ModelRow,
} from './overview-model-switch';

export type OverviewPrBatchPresetTemplateId =
  | 'triple_fix'
  | 'conflict'
  | 'ci_and_verify'
  | 'review_comments';

export type OverviewPrBatchTemplateId =
  | OverviewPrBatchPresetTemplateId
  | 'custom';

export interface OverviewPrBatchTemplate {
  readonly id: OverviewPrBatchPresetTemplateId;
  readonly prompt: string;
}

export const OVERVIEW_PR_BATCH_MAX_CONCURRENCY = 2;

export const OVERVIEW_PR_BATCH_TEMPLATES: readonly OverviewPrBatchTemplate[] = [
  {
    id: 'triple_fix',
    prompt:
      '处理评论和CI报错和冲突，然后对当前PR做多轮无方向审计和对抗审计直至没问题，然后再本地构造真实环境验证直至没问题',
  },
  {
    id: 'conflict',
    prompt:
      '先确认当前 PR 的目标仓库、基线分支及对应 Git remote，不要假设 origin/main；拉取最新基线与当前分支并解决全部合并冲突。浅克隆缺少共同祖先时，按需同时加深基线和源分支历史，严禁使用 git merge --allow-unrelated-histories；用 git diff --name-only --diff-filter=U 核对未解冲突，完成构建与受影响测试验证后推送更新并回读 mergeable 状态，不要自动合并 PR。',
  },
  {
    id: 'ci_and_verify',
    prompt:
      '排查并修复当前 PR 的 CI 与沙箱验证报错，运行对应构建、类型检查与测试确认通过后推送更新',
  },
  {
    id: 'review_comments',
    prompt:
      '逐条处理当前 PR 的未解决评审评论与修订要求，补齐测试验证后推送并回复对应评审线程',
  },
];

export interface OverviewPrBatchTemplatePromptContext {
  readonly pr?: OverviewBatchConflictPromptInput['pr'];
  readonly preflight?: PrConflictPreflightData | null;
  readonly language?: WebShellLanguage;
}

export function getOverviewPrBatchTemplatePrompt(
  templateId: OverviewPrBatchPresetTemplateId,
  context?: OverviewPrBatchTemplatePromptContext,
): string {
  if (templateId === 'conflict' && context?.pr) {
    return buildOverviewBatchConflictPrompt({
      pr: context.pr,
      preflight: context.preflight,
      language: context.language,
    });
  }
  return (
    OVERVIEW_PR_BATCH_TEMPLATES.find((entry) => entry.id === templateId)
      ?.prompt ?? OVERVIEW_PR_BATCH_TEMPLATES[0]!.prompt
  );
}

export type OverviewPrBatchSkipReason =
  | 'managed_only'
  | 'no_workspace'
  | 'no_owned_pr'
  | 'busy';

export interface OverviewPrBatchCandidate {
  readonly identity: string;
  readonly card: SessionCard;
  readonly modelRow?: ModelRow;
  readonly prNumbers: readonly number[];
  readonly eligible: boolean;
  readonly skipReason?: OverviewPrBatchSkipReason;
}

export type OverviewPrBatchExecutionStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'aborted';

export type OverviewPrBatchFailureStage = 'model_switch' | 'prompt';

export interface OverviewPrBatchItemResult {
  readonly identity: string;
  readonly sessionId: string;
  readonly label: string;
  readonly status: OverviewPrBatchExecutionStatus;
  readonly skipReason?: OverviewPrBatchSkipReason;
  readonly failureStage?: OverviewPrBatchFailureStage;
  readonly error?: string;
  readonly modelSwitched?: boolean;
}

export interface OverviewPrBatchWorkspaceClient {
  readonly compactSession?: (
    sessionId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  readonly getGitConflictPreflight?: (options?: {
    sessionId?: string;
    baseRef?: string;
    signal?: AbortSignal;
  }) => Promise<PrConflictPreflightData>;
  readonly workspaceGitRemotes?: (cwd?: string) => Promise<{
    readonly available?: boolean;
    readonly remotes?: readonly {
      readonly name?: string;
      readonly fetchUrl?: string;
      readonly effectiveFetchUrl?: string;
    }[];
  }>;
  readonly workspaceSettings?: () => Promise<PromptLanguageSettingsInput>;
}

export interface OverviewPrBatchDispatchClient {
  sessionContext?: DaemonClient['sessionContext'];
  setSessionModel?: DaemonClient['setSessionModel'];
  promptNonBlocking?: DaemonClient['promptNonBlocking'];
  workspaceByCwd?: (workspaceCwd: string) => OverviewPrBatchWorkspaceClient;
}

export interface PrepareOverviewPrBatchOptions {
  readonly isManagedOnly?: boolean;
  readonly modelRows?: ReadonlyMap<string, ModelRow>;
  readonly isRestrictedCard?: (card: SessionCard) => boolean;
  readonly requireOwnedPr?: boolean;
}

export interface RunOverviewPrBatchDispatchOptions {
  readonly candidates: readonly OverviewPrBatchCandidate[];
  readonly prompt: string;
  /** Optional per-candidate prompt; returning empty/failing falls back to `prompt`. */
  readonly promptForCandidate?: (
    candidate: OverviewPrBatchCandidate,
    signal?: AbortSignal,
  ) => string | Promise<string | undefined> | undefined;
  readonly targetModelKey?: string;
  readonly client: OverviewPrBatchDispatchClient;
  readonly concurrency?: number;
  readonly refreshModelContext?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (result: OverviewPrBatchItemResult) => void;
  readonly onModelRowResult?: (row: ModelRow) => void;
}

function formatPrNumbers(card: SessionCard): number[] {
  const prs = card.prs;
  if (!prs || prs.length === 0) {
    return card.prSummary ? [card.prSummary.prNumber] : [];
  }
  const open = prs
    .filter((pr) => pr.state !== 'merged' && pr.state !== 'closed')
    .map((pr) => pr.number);
  return open.length > 0 ? open : prs.map((pr) => pr.number);
}

export function getPrBatchSkipReason(
  card: SessionCard,
  options?: Pick<
    PrepareOverviewPrBatchOptions,
    'isManagedOnly' | 'isRestrictedCard' | 'requireOwnedPr'
  >,
): OverviewPrBatchSkipReason | undefined {
  if (options?.isManagedOnly || options?.isRestrictedCard?.(card)) {
    return 'managed_only';
  }
  if (
    !card.workspaceCwd.trim() ||
    openSessionContext(card) !== undefined ||
    isLiveVoiceCard(card)
  ) {
    return 'no_workspace';
  }
  if (
    card.status === 'running' ||
    card.status === 'needsApproval' ||
    card.status === 'askUserQuestion' ||
    card.hasActivePrompt ||
    card.pendingPromptCount > 0 ||
    card.hasRunningBackgroundTasks
  ) {
    return 'busy';
  }
  if (options?.requireOwnedPr) {
    const hasOpenOwnedPr = (card.prs ?? []).some(
      (pr) =>
        pr.state !== 'merged' &&
        pr.state !== 'closed' &&
        pr.source !== 'review' &&
        pr.role !== 'review' &&
        pr.role !== 'verify',
    );
    if (!hasOpenOwnedPr) return 'no_owned_pr';
  }
  return undefined;
}

export function prepareOverviewPrBatchCandidates(
  cards: readonly SessionCard[],
  options: PrepareOverviewPrBatchOptions = {},
): OverviewPrBatchCandidate[] {
  return cards.map((card) => {
    const identity = getSessionIdentity(card);
    const modelRow = options.modelRows?.get(identity);
    const skipReason =
      getPrBatchSkipReason(card, options) ??
      (modelRow?.status === 'busy' ? 'busy' : undefined);
    return {
      identity,
      card,
      ...(modelRow ? { modelRow } : {}),
      prNumbers: formatPrNumbers(card),
      eligible: skipReason === undefined,
      ...(skipReason ? { skipReason } : {}),
    };
  });
}

export function collectOverviewPrBatchModelRoutes(
  candidates: readonly OverviewPrBatchCandidate[],
): ModelRoute[] {
  const byKey = new Map<string, ModelRoute>();
  for (const candidate of candidates) {
    for (const route of candidate.modelRow?.routes ?? []) {
      if (!byKey.has(route.key)) {
        byKey.set(route.key, route);
      }
    }
  }
  return [...byKey.values()];
}

export function getRetryablePrBatchCandidates(
  candidates: readonly OverviewPrBatchCandidate[],
  results: ReadonlyMap<string, OverviewPrBatchItemResult>,
): OverviewPrBatchCandidate[] {
  // Pending outcomes are unconfirmed and may already have applied server-side,
  // so replaying them could duplicate work or switch/send twice.
  return candidates.filter(
    (candidate) => results.get(candidate.identity)?.status === 'failed',
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  const text = String(error ?? '').trim();
  return text || 'Unknown error';
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

function isUnconfirmedError(error: unknown): boolean {
  // Mirrors runSwitch in overview-model-switch.ts: timeouts and non-HTTP
  // failures leave the outcome unconfirmed instead of explicitly failed.
  const code =
    typeof error === 'object' && error !== null
      ? (error as { status?: unknown }).status
      : undefined;
  return typeof code !== 'number' || code === 504 || code === 408;
}

async function performTransientModelSwitch(
  candidate: OverviewPrBatchCandidate,
  targetModelKey: string,
  client: OverviewPrBatchDispatchClient,
  refreshModelContext: boolean,
  onModelRowResult?: (row: ModelRow) => void,
): Promise<
  | { ok: true; switched: boolean }
  | { ok: false; status: 'failed' | 'pending'; error: string }
> {
  if (
    typeof client.setSessionModel !== 'function' ||
    typeof client.sessionContext !== 'function'
  ) {
    return {
      ok: false,
      status: 'failed',
      error: 'Transient model switching is unavailable on this client',
    };
  }
  const modelClient = {
    sessionContext: client.sessionContext.bind(client),
    setSessionModel: client.setSessionModel.bind(client),
  };

  let row = candidate.modelRow;
  let inspected = false;
  if (refreshModelContext || !row || !row.guard || row.routes.length === 0) {
    row = await inspectModel(candidate.card, modelClient);
    inspected = true;
  }
  let status = previewStatus({ ...row, status: 'ready' }, targetModelKey);
  // A cached `unchanged` verdict skips the switch entirely, so confirm it
  // against the server instead of trusting the dialog-open snapshot.
  if (status === 'unchanged' && !inspected) {
    row = await inspectModel(candidate.card, modelClient);
    status = previewStatus({ ...row, status: 'ready' }, targetModelKey);
  }
  if (status === 'unchanged') {
    return { ok: true, switched: false };
  }
  const target = row.routes.find((route) => route.key === targetModelKey);
  if (status !== 'ready' || !target || !row.guard) {
    return {
      ok: false,
      status: 'failed',
      error: 'Target model route is unavailable for this session',
    };
  }

  try {
    await modelClient.setSessionModel(
      candidate.card.sessionId,
      target.id,
      undefined,
      {
        persistDefault: false,
        modelSwitchGuard: row.guard,
      },
    );
  } catch (error) {
    return {
      ok: false,
      status: isUnconfirmedError(error) ? 'pending' : 'failed',
      error: errorMessage(error),
    };
  }

  const verified = await inspectModel(candidate.card, modelClient);
  if (
    verified.guard &&
    verified.current?.id === target.id &&
    verified.current.key === targetModelKey
  ) {
    onModelRowResult?.({ ...verified, status: 'applied' });
    return { ok: true, switched: true };
  }

  return {
    ok: false,
    status: 'pending',
    error: 'Transient model switch could not be confirmed',
  };
}

class PromptDispatchUnavailableError extends Error {}

async function dispatchPromptText(
  client: OverviewPrBatchDispatchClient,
  sessionId: string,
  prompt: string,
  signal?: AbortSignal,
): Promise<void> {
  if (typeof client.promptNonBlocking !== 'function') {
    throw new PromptDispatchUnavailableError(
      'Prompt dispatch is unavailable on this client',
    );
  }
  await client.promptNonBlocking(
    sessionId,
    { prompt: [{ type: 'text' as const, text: prompt }] },
    signal,
  );
}

export async function runOverviewPrBatchDispatch({
  candidates,
  prompt,
  promptForCandidate,
  targetModelKey,
  client,
  concurrency = OVERVIEW_PR_BATCH_MAX_CONCURRENCY,
  refreshModelContext = false,
  signal,
  onProgress,
  onModelRowResult,
}: RunOverviewPrBatchDispatchOptions): Promise<OverviewPrBatchItemResult[]> {
  const trimmedPrompt = prompt.trim();
  const normalizedTargetKey = targetModelKey?.trim() || '';
  const results = new Map<string, OverviewPrBatchItemResult>();
  const runnable: OverviewPrBatchCandidate[] = [];

  const report = (item: OverviewPrBatchItemResult) => {
    results.set(item.identity, item);
    onProgress?.(item);
  };

  for (const candidate of candidates) {
    if (!candidate.eligible) {
      report({
        identity: candidate.identity,
        sessionId: candidate.card.sessionId,
        label: candidate.card.label,
        status: 'skipped',
        ...(candidate.skipReason ? { skipReason: candidate.skipReason } : {}),
      });
      continue;
    }
    runnable.push(candidate);
  }

  if (runnable.length === 0) {
    return candidates.map((candidate) => results.get(candidate.identity)!);
  }

  if (!trimmedPrompt) {
    for (const candidate of runnable) {
      report({
        identity: candidate.identity,
        sessionId: candidate.card.sessionId,
        label: candidate.card.label,
        status: 'failed',
        failureStage: 'prompt',
        error: 'Prompt must not be empty',
      });
    }
    return candidates.map((candidate) => results.get(candidate.identity)!);
  }

  const workerCount = Math.max(
    1,
    Math.min(
      Math.floor(concurrency) || 1,
      OVERVIEW_PR_BATCH_MAX_CONCURRENCY,
      runnable.length,
    ),
  );
  const iterator = runnable.values();

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (const candidate of iterator) {
        const base = {
          identity: candidate.identity,
          sessionId: candidate.card.sessionId,
          label: candidate.card.label,
        };
        if (signal?.aborted) {
          report({ ...base, status: 'aborted' });
          continue;
        }

        report({ ...base, status: 'running' });

        let modelSwitched = false;
        if (normalizedTargetKey) {
          const switched = await performTransientModelSwitch(
            candidate,
            normalizedTargetKey,
            client,
            refreshModelContext,
            onModelRowResult,
          );
          if (signal?.aborted) {
            report({ ...base, status: 'aborted' });
            continue;
          }
          if (!switched.ok) {
            report({
              ...base,
              status: switched.status,
              failureStage: 'model_switch',
              error: switched.error,
            });
            continue;
          }
          modelSwitched = switched.switched;
        }

        if (signal?.aborted) {
          report({ ...base, status: 'aborted' });
          continue;
        }

        let candidatePrompt = trimmedPrompt;
        if (promptForCandidate) {
          try {
            const resolvedPrompt = (
              await promptForCandidate(candidate, signal)
            )?.trim();
            if (resolvedPrompt) candidatePrompt = resolvedPrompt;
          } catch {
            // Fail open to the shared prompt when tailoring fails.
          }
        }
        if (signal?.aborted) {
          report({ ...base, status: 'aborted' });
          continue;
        }

        try {
          await dispatchPromptText(
            client,
            candidate.card.sessionId,
            candidatePrompt,
            signal,
          );
          report({
            ...base,
            status: 'succeeded',
            modelSwitched,
          });
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) {
            report({ ...base, status: 'aborted' });
            continue;
          }
          report({
            ...base,
            status:
              !(error instanceof PromptDispatchUnavailableError) &&
              isUnconfirmedError(error)
                ? 'pending'
                : 'failed',
            failureStage: 'prompt',
            error: errorMessage(error),
            modelSwitched,
          });
        }
      }
    }),
  );

  return candidates.map((candidate) => results.get(candidate.identity)!);
}
