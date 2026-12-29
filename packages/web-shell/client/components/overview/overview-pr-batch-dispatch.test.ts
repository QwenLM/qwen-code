/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { SessionCard } from './overview-model';
import type { ModelRow } from './overview-model-switch';
import {
  collectOverviewPrBatchModelRoutes,
  getOverviewPrBatchTemplatePrompt,
  getRetryablePrBatchCandidates,
  OVERVIEW_PR_BATCH_TEMPLATES,
  prepareOverviewPrBatchCandidates,
  runOverviewPrBatchDispatch,
  type OverviewPrBatchDispatchClient,
  type OverviewPrBatchItemResult,
} from './overview-pr-batch-dispatch';

function makeCard(
  sessionId: string,
  extra: Partial<SessionCard> = {},
): SessionCard {
  return {
    sessionId,
    label: `Session ${sessionId}`,
    status: 'idle',
    isCurrent: false,
    workspaceCwd: `/repo/${sessionId}`,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: true,
    hasPrMergedPendingCleanup: false,
    prs: [
      {
        number: 100,
        url: 'https://github.com/QwenLM/qwen-code/pull/100',
        state: 'open',
      },
    ],
    ...extra,
  };
}

const TARGET_KEY = JSON.stringify(['qwen3-coder', 'openai', '', undefined]);
const CURRENT_KEY = JSON.stringify(['qwen3-max', 'openai', '', undefined]);

function makeModelRow(
  card: SessionCard,
  options: {
    currentKey?: string;
    guard?: string;
    status?: ModelRow['status'];
    includeTarget?: boolean;
  } = {},
): ModelRow {
  const currentRoute = {
    id: `m-cur-${card.sessionId}`,
    key: options.currentKey ?? CURRENT_KEY,
    model: options.currentKey === TARGET_KEY ? 'qwen3-coder' : 'qwen3-max',
    channel: 'openai',
  };
  const targetRoute = {
    id: `m-target-${card.sessionId}`,
    key: TARGET_KEY,
    model: 'qwen3-coder',
    channel: 'openai',
  };
  const routes =
    options.currentKey === TARGET_KEY
      ? [currentRoute]
      : options.includeTarget === false
        ? [currentRoute]
        : [currentRoute, targetRoute];
  return {
    card,
    status: options.status ?? 'ready',
    guard:
      options.guard === undefined ? `guard-${card.sessionId}` : options.guard,
    current: currentRoute,
    routes,
  };
}

function makeVerifiedSessionContext(
  switchedIds: Set<string>,
  initiallyOnTarget?: ReadonlySet<string>,
) {
  return vi.fn(async (sessionId: string) => {
    const isSwitched =
      switchedIds.has(sessionId) || Boolean(initiallyOnTarget?.has(sessionId));
    return {
      sessionId,
      workspaceCwd: `/repo/${sessionId}`,
      modelSwitchGuard: { token: `guard-next-${sessionId}` },
      state: {
        models: {
          currentModelId: isSwitched
            ? `m-target-${sessionId}`
            : `m-cur-${sessionId}`,
          availableModels: [
            {
              modelId: `m-cur-${sessionId}`,
              _meta: { baseModelId: 'qwen3-max', authType: 'openai' },
            },
            {
              modelId: `m-target-${sessionId}`,
              _meta: { baseModelId: 'qwen3-coder', authType: 'openai' },
            },
          ],
        },
      },
    };
  });
}

function makeDispatchClient(client: {
  sessionContext?: unknown;
  setSessionModel?: unknown;
  promptNonBlocking?: unknown;
}): OverviewPrBatchDispatchClient {
  return client as OverviewPrBatchDispatchClient;
}

function prepareWithRows(
  entries: readonly (readonly [SessionCard, ModelRow])[],
) {
  return prepareOverviewPrBatchCandidates(
    entries.map(([card]) => card),
    {
      modelRows: new Map(
        entries.map(([card, row]) => [
          `${card.workspaceCwd}\0${card.sessionId}`,
          row,
        ]),
      ),
    },
  );
}

describe('overview-pr-batch-dispatch templates & candidate preparation', () => {
  it('exposes all four built-in PR maintenance templates', () => {
    expect(OVERVIEW_PR_BATCH_TEMPLATES.map((t) => t.id)).toEqual([
      'triple_fix',
      'conflict',
      'ci_and_verify',
      'review_comments',
    ]);
    expect(getOverviewPrBatchTemplatePrompt('triple_fix')).toBe(
      '处理评论和CI报错和冲突，然后对当前PR做多轮无方向审计和对抗审计直至没问题，然后再本地构造真实环境验证直至没问题',
    );
  });

  it('builds a PR-specific conflict preset when given PR context', () => {
    const prompt = getOverviewPrBatchTemplatePrompt('conflict', {
      pr: {
        number: 42,
        url: 'https://github.com/acme/tools/pull/42',
        headRefName: 'feat/x',
        baseRefName: 'main',
      },
      preflight: {
        status: 'conflicting',
        baseRef: 'refs/remotes/origin/main',
        baseRefRemoteName: 'origin',
        headRef: 'feat/x',
        behindCount: 404,
        conflictedFiles: ['src/app.ts'],
      },
      language: 'zh-CN',
    });
    expect(prompt).toContain('#42');
    expect(prompt).toContain('feat/x');
    expect(prompt).toContain('src/app.ts');
    expect(prompt).toContain('落后基线 404 个提交');
    expect(getOverviewPrBatchTemplatePrompt('conflict')).toContain(
      '不要假设 origin/main',
    );
  });

  it('classifies idle/error eligible sessions and skips busy, waiting, standalone, restricted, or managed-only sessions', () => {
    const idle = makeCard('idle-1');
    const errored = makeCard('err-1', { status: 'error' });
    const running = makeCard('run-1', { status: 'running' });
    const waitingApproval = makeCard('wait-1', { status: 'needsApproval' });
    const waitingQuestion = makeCard('wait-2', { status: 'askUserQuestion' });
    const queued = makeCard('queued-1', { pendingPromptCount: 1 });
    const background = makeCard('bg-1', { hasRunningBackgroundTasks: true });
    const standalone = makeCard('standalone-1', { sourceType: 'standalone' });
    const noWorkspace = makeCard('no-ws-1', { workspaceCwd: '   ' });
    const restricted = makeCard('restricted-1');

    const prepared = prepareOverviewPrBatchCandidates(
      [
        idle,
        errored,
        running,
        waitingApproval,
        waitingQuestion,
        queued,
        background,
        standalone,
        noWorkspace,
        restricted,
      ],
      {
        isRestrictedCard: (card) => card.sessionId === 'restricted-1',
      },
    );

    expect(
      prepared.map((c) => [c.card.sessionId, c.eligible, c.skipReason]),
    ).toEqual([
      ['idle-1', true, undefined],
      ['err-1', true, undefined],
      ['run-1', false, 'busy'],
      ['wait-1', false, 'busy'],
      ['wait-2', false, 'busy'],
      ['queued-1', false, 'busy'],
      ['bg-1', false, 'busy'],
      ['standalone-1', false, 'no_workspace'],
      ['no-ws-1', false, 'no_workspace'],
      ['restricted-1', false, 'managed_only'],
    ]);

    const managedPrepared = prepareOverviewPrBatchCandidates([idle], {
      isManagedOnly: true,
    });
    expect(managedPrepared[0]).toMatchObject({
      eligible: false,
      skipReason: 'managed_only',
    });
  });

  it('deduplicates model routes across candidates', () => {
    const a = makeCard('a');
    const b = makeCard('b');
    const modelRows = new Map([
      [`${a.workspaceCwd}\0${a.sessionId}`, makeModelRow(a)],
      [`${b.workspaceCwd}\0${b.sessionId}`, makeModelRow(b)],
    ]);
    const candidates = prepareOverviewPrBatchCandidates([a, b], { modelRows });
    expect(
      collectOverviewPrBatchModelRoutes(candidates).map((r) => r.model),
    ).toEqual(['qwen3-max', 'qwen3-coder']);
  });
});

describe('runOverviewPrBatchDispatch execution guarantees', () => {
  it('switches model transiently with persistDefault:false before dispatching prompt, and skips setSessionModel when already on target', async () => {
    const a = makeCard('a');
    const b = makeCard('b');
    const busy = makeCard('busy', { status: 'running' });
    const modelRows = new Map([
      [`${a.workspaceCwd}\0${a.sessionId}`, makeModelRow(a)],
      [
        `${b.workspaceCwd}\0${b.sessionId}`,
        makeModelRow(b, { currentKey: TARGET_KEY }),
      ],
      [`${busy.workspaceCwd}\0${busy.sessionId}`, makeModelRow(busy)],
    ]);
    const candidates = prepareOverviewPrBatchCandidates([a, b, busy], {
      modelRows,
    });

    const switchedIds = new Set<string>();
    const setSessionModel = vi.fn(async (sessionId: string) => {
      switchedIds.add(sessionId);
      return {};
    });
    const promptNonBlocking = vi.fn(async () => ({
      promptId: 'p1',
      lastEventId: 1,
    }));
    const onModelRowResult = vi.fn();
    const client: OverviewPrBatchDispatchClient = {
      sessionContext: makeVerifiedSessionContext(
        switchedIds,
        new Set(['b']),
      ) as unknown as OverviewPrBatchDispatchClient['sessionContext'],
      setSessionModel:
        setSessionModel as unknown as OverviewPrBatchDispatchClient['setSessionModel'],
      promptNonBlocking:
        promptNonBlocking as unknown as OverviewPrBatchDispatchClient['promptNonBlocking'],
    };

    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Fix CI',
      targetModelKey: TARGET_KEY,
      client,
      onModelRowResult,
    });

    expect(setSessionModel).toHaveBeenCalledTimes(1);
    expect(setSessionModel).toHaveBeenCalledWith('a', 'm-target-a', undefined, {
      persistDefault: false,
      modelSwitchGuard: 'guard-a',
    });
    expect(onModelRowResult).toHaveBeenCalledTimes(1);
    expect(onModelRowResult).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'applied',
        current: expect.objectContaining({ key: TARGET_KEY }),
      }),
    );
    expect(promptNonBlocking).toHaveBeenCalledTimes(2);
    expect(promptNonBlocking).toHaveBeenCalledWith(
      'a',
      { prompt: [{ type: 'text', text: 'Fix CI' }] },
      undefined,
    );
    expect(
      results.map((r) => [r.sessionId, r.status, r.modelSwitched]),
    ).toEqual([
      ['a', 'succeeded', true],
      ['b', 'succeeded', false],
      ['busy', 'skipped', undefined],
    ]);
  });

  it('fails closed without sending prompt when transient model switch rejects or cannot be confirmed, while isolating failures', async () => {
    const switchErr = makeCard('err-switch');
    const unconfirmed = makeCard('unconfirmed');
    const ok = makeCard('ok');
    const modelRows = new Map([
      [
        `${switchErr.workspaceCwd}\0${switchErr.sessionId}`,
        makeModelRow(switchErr),
      ],
      [
        `${unconfirmed.workspaceCwd}\0${unconfirmed.sessionId}`,
        makeModelRow(unconfirmed),
      ],
      [`${ok.workspaceCwd}\0${ok.sessionId}`, makeModelRow(ok)],
    ]);
    const candidates = prepareOverviewPrBatchCandidates(
      [switchErr, unconfirmed, ok],
      { modelRows },
    );

    const switchedIds = new Set<string>();
    const setSessionModel = vi.fn(async (sessionId: string) => {
      if (sessionId === 'err-switch') {
        throw Object.assign(new Error('500 model error'), { status: 500 });
      }
      if (sessionId === 'ok') {
        switchedIds.add(sessionId);
      }
      // `unconfirmed` resolves setSessionModel but sessionContext still reports old model.
      return {};
    });
    const promptNonBlocking = vi.fn(async () => ({
      promptId: 'p-ok',
      lastEventId: 1,
    }));
    const client = makeDispatchClient({
      sessionContext: makeVerifiedSessionContext(switchedIds),
      setSessionModel,
      promptNonBlocking,
    });

    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Audit PR',
      targetModelKey: TARGET_KEY,
      client,
    });

    expect(promptNonBlocking).toHaveBeenCalledTimes(1);
    expect(promptNonBlocking).toHaveBeenCalledWith(
      'ok',
      { prompt: [{ type: 'text', text: 'Audit PR' }] },
      undefined,
    );
    expect(results.map((r) => [r.sessionId, r.status, r.failureStage])).toEqual(
      [
        ['err-switch', 'failed', 'model_switch'],
        ['unconfirmed', 'pending', 'model_switch'],
        ['ok', 'succeeded', undefined],
      ],
    );

    const resultMap = new Map<string, OverviewPrBatchItemResult>(
      results.map((r) => [r.identity, r]),
    );
    expect(
      getRetryablePrBatchCandidates(candidates, resultMap).map(
        (c) => c.card.sessionId,
      ),
    ).toEqual(['err-switch']);
  });

  it('re-inspects the server before trusting a cached unchanged target model', async () => {
    const stale = makeCard('stale');
    const switchedIds = new Set<string>();
    const candidates = prepareWithRows([
      [stale, makeModelRow(stale, { currentKey: TARGET_KEY })],
    ]);
    const setSessionModel = vi.fn(async (sessionId: string) => {
      switchedIds.add(sessionId);
      return {};
    });
    const promptNonBlocking = vi.fn(async () => ({
      promptId: 'p-stale',
      lastEventId: 1,
    }));
    const client = makeDispatchClient({
      sessionContext: makeVerifiedSessionContext(switchedIds),
      setSessionModel,
      promptNonBlocking,
    });

    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Fix CI',
      targetModelKey: TARGET_KEY,
      client,
    });

    expect(setSessionModel).toHaveBeenCalledTimes(1);
    expect(setSessionModel).toHaveBeenCalledWith(
      'stale',
      'm-target-stale',
      undefined,
      { persistDefault: false, modelSwitchGuard: 'guard-next-stale' },
    );
    expect(promptNonBlocking).toHaveBeenCalledTimes(1);
    expect(results[0]).toMatchObject({
      sessionId: 'stale',
      status: 'succeeded',
      modelSwitched: true,
    });
  });

  it('fails closed without sending prompt for a session missing the target route', async () => {
    const covered = makeCard('covered');
    const missing = makeCard('missing');
    const candidates = prepareWithRows([
      [covered, makeModelRow(covered)],
      [missing, makeModelRow(missing, { includeTarget: false })],
    ]);
    const switchedIds = new Set<string>();
    const setSessionModel = vi.fn(async (sessionId: string) => {
      switchedIds.add(sessionId);
      return {};
    });
    const promptNonBlocking = vi.fn(async () => ({
      promptId: 'p-covered',
      lastEventId: 1,
    }));
    const client = makeDispatchClient({
      sessionContext: makeVerifiedSessionContext(switchedIds),
      setSessionModel,
      promptNonBlocking,
    });

    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Fix CI',
      targetModelKey: TARGET_KEY,
      client,
    });

    expect(setSessionModel).toHaveBeenCalledTimes(1);
    expect(setSessionModel).toHaveBeenCalledWith(
      'covered',
      'm-target-covered',
      undefined,
      { persistDefault: false, modelSwitchGuard: 'guard-covered' },
    );
    expect(promptNonBlocking).toHaveBeenCalledTimes(1);
    expect(promptNonBlocking).toHaveBeenCalledWith(
      'covered',
      { prompt: [{ type: 'text', text: 'Fix CI' }] },
      undefined,
    );
    expect(results.map((r) => [r.sessionId, r.status, r.failureStage])).toEqual(
      [
        ['covered', 'succeeded', undefined],
        ['missing', 'failed', 'model_switch'],
      ],
    );
  });

  it('refreshes a stale model guard before switching when refreshModelContext is true', async () => {
    const retry = makeCard('retry');
    const switchedIds = new Set<string>();
    const candidates = prepareWithRows([
      [retry, makeModelRow(retry, { guard: 'guard-stale' })],
    ]);
    const setSessionModel = vi.fn(
      async (
        _sessionId: string,
        _modelId: string,
        _clientId?: string,
        options?: { modelSwitchGuard?: string },
      ) => {
        if (options?.modelSwitchGuard !== 'guard-next-retry') {
          throw Object.assign(new Error('guard conflict'), { status: 409 });
        }
        switchedIds.add('retry');
        return {};
      },
    );
    const promptNonBlocking = vi.fn(async () => ({
      promptId: 'p-retry',
      lastEventId: 1,
    }));
    const client = makeDispatchClient({
      sessionContext: makeVerifiedSessionContext(switchedIds),
      setSessionModel,
      promptNonBlocking,
    });

    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Fix CI',
      targetModelKey: TARGET_KEY,
      client,
      refreshModelContext: true,
    });

    expect(setSessionModel).toHaveBeenCalledWith(
      'retry',
      'm-target-retry',
      undefined,
      { persistDefault: false, modelSwitchGuard: 'guard-next-retry' },
    );
    expect(results[0]).toMatchObject({
      status: 'succeeded',
      modelSwitched: true,
    });
  });

  it('classifies timeout-like switch and prompt outcomes as unconfirmed pending without retrying them', async () => {
    const timeoutSwitch = makeCard('timeout-switch');
    const timeoutPrompt = makeCard('timeout-prompt');
    const candidates = prepareWithRows([
      [timeoutSwitch, makeModelRow(timeoutSwitch)],
      [timeoutPrompt, makeModelRow(timeoutPrompt)],
    ]);
    const switchedIds = new Set<string>();
    const setSessionModel = vi.fn(async (sessionId: string) => {
      if (sessionId === 'timeout-switch') {
        throw Object.assign(new Error('gateway timeout'), { status: 504 });
      }
      switchedIds.add(sessionId);
      return {};
    });
    const promptNonBlocking = vi.fn(async (sessionId: string) => {
      if (sessionId === 'timeout-prompt') {
        throw new Error('socket hang up');
      }
      return { promptId: 'p1', lastEventId: 1 };
    });
    const client = makeDispatchClient({
      sessionContext: makeVerifiedSessionContext(switchedIds),
      setSessionModel,
      promptNonBlocking,
    });

    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Fix CI',
      targetModelKey: TARGET_KEY,
      client,
    });

    expect(promptNonBlocking).toHaveBeenCalledTimes(1);
    expect(promptNonBlocking).toHaveBeenCalledWith(
      'timeout-prompt',
      { prompt: [{ type: 'text', text: 'Fix CI' }] },
      undefined,
    );
    expect(results.map((r) => [r.sessionId, r.status, r.failureStage])).toEqual(
      [
        ['timeout-switch', 'pending', 'model_switch'],
        ['timeout-prompt', 'pending', 'prompt'],
      ],
    );
    const resultMap = new Map<string, OverviewPrBatchItemResult>(
      results.map((r) => [r.identity, r]),
    );
    expect(getRetryablePrBatchCandidates(candidates, resultMap)).toEqual([]);
  });

  it('aborts remaining items via AbortSignal and reports real-time progress', async () => {
    const c1 = makeCard('c1');
    const c2 = makeCard('c2');
    const c3 = makeCard('c3');
    const candidates = prepareOverviewPrBatchCandidates([c1, c2, c3]);

    const controller = new AbortController();
    const seen: string[] = [];
    const promptNonBlocking = vi.fn(async (sessionId: string) => {
      seen.push(sessionId);
      if (sessionId === 'c1') {
        controller.abort();
      }
      return { promptId: `p-${sessionId}`, lastEventId: 1 };
    });
    const progressEvents: Array<[string, string]> = [];

    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Fix conflicts',
      concurrency: 1,
      signal: controller.signal,
      client: makeDispatchClient({ promptNonBlocking }),
      onProgress: (item) => progressEvents.push([item.sessionId, item.status]),
    });

    expect(seen).toEqual(['c1']);
    expect(results.map((r) => [r.sessionId, r.status])).toEqual([
      ['c1', 'succeeded'],
      ['c2', 'aborted'],
      ['c3', 'aborted'],
    ]);
    expect(progressEvents).toContainEqual(['c1', 'running']);
    expect(progressEvents).toContainEqual(['c1', 'succeeded']);
    expect(progressEvents).toContainEqual(['c2', 'aborted']);
    expect(progressEvents).toContainEqual(['c3', 'aborted']);
  });

  it('reports a missing prompt client capability as an explicit failure, not pending', async () => {
    const card = makeCard('no-prompt-client');
    const candidates = prepareOverviewPrBatchCandidates([card]);
    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Fix CI',
      client: {},
    });

    expect(results.map((r) => [r.sessionId, r.status, r.failureStage])).toEqual(
      [['no-prompt-client', 'failed', 'prompt']],
    );
    expect(results[0]?.error).toContain('unavailable');
  });

  it('dispatches per-candidate prompts and falls back when tailoring fails or returns empty', async () => {
    const a = makeCard('a');
    const b = makeCard('b');
    const c = makeCard('c');
    const candidates = prepareOverviewPrBatchCandidates([a, b, c]);
    const promptNonBlocking = vi.fn(async () => ({
      promptId: 'p',
      lastEventId: 1,
    }));
    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Shared fallback',
      promptForCandidate: async (candidate) => {
        if (candidate.card.sessionId === 'a') return 'PR-specific A';
        if (candidate.card.sessionId === 'b') throw new Error('boom');
        return '   ';
      },
      concurrency: 1,
      client: makeDispatchClient({ promptNonBlocking }),
    });

    expect(
      promptNonBlocking.mock.calls.map(([sessionId, request]) => [
        sessionId,
        request.prompt[0].text,
      ]),
    ).toEqual([
      ['a', 'PR-specific A'],
      ['b', 'Shared fallback'],
      ['c', 'Shared fallback'],
    ]);
    expect(results.every((result) => result.status === 'succeeded')).toBe(true);
  });

  it('reports aborted instead of dispatching when aborted while tailoring the prompt', async () => {
    const card = makeCard('aborted-during-tailor');
    const candidates = prepareOverviewPrBatchCandidates([card]);
    const controller = new AbortController();
    const promptNonBlocking = vi.fn(async () => ({
      promptId: 'p',
      lastEventId: 1,
    }));
    const results = await runOverviewPrBatchDispatch({
      candidates,
      prompt: 'Fix conflicts',
      promptForCandidate: async () => {
        controller.abort();
        return 'Tailored prompt';
      },
      signal: controller.signal,
      client: makeDispatchClient({ promptNonBlocking }),
    });

    expect(promptNonBlocking).not.toHaveBeenCalled();
    expect(results.map((result) => [result.sessionId, result.status])).toEqual([
      ['aborted-during-tailor', 'aborted'],
    ]);
  });
});
