/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { TurnBudget } from '../../core/turn-budget.js';
import { WorkflowRunner } from './workflow-runner.js';
import { MAX_TOKENS_PER_WORKFLOW_ENV } from './workflow-budget.js';
import {
  MAX_WORKFLOW_AGENTS_ENV,
  MAX_WORKFLOW_CONCURRENCY_ENV,
} from './workflow-orchestrator.js';

const config = {} as Config;
beforeEach(() => {
  vi.stubEnv(MAX_TOKENS_PER_WORKFLOW_ENV, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it('isolates simultaneous starts and preserves explicit and named agents', async () => {
  vi.stubEnv(MAX_WORKFLOW_AGENTS_ENV, '3');
  const calls: string[] = [];
  const start = (id: string, maxAgents: number) =>
    WorkflowRunner.start({
      config,
      signal: new AbortController().signal,
      args: undefined,
      limits: { maxAgents, defaultModel: id },
      script: `await agent('first'); await agent('explicit',{model:'inherit'}); await agent('named',{agentType:'review'}); await agent('last')`,
      dispatch: async (prompt, opts) => {
        calls.push(`${id}/${prompt}/${opts.model ?? '-'}`);
        return 'ok';
      },
    });
  const runs = await Promise.all([start('small', 1), start('large', 8)]);
  for (const run of runs)
    expect(await run.completion).toMatchObject({
      ok: false,
      message: expect.stringContaining('agent() calls per run'),
    });
  expect(calls.sort()).toEqual([
    'large/explicit/inherit',
    'large/first/large',
    'large/named/-',
    'small/first/small',
  ]);
});

it.each([
  [1, 4],
  [4, 1],
])(
  'checks output after waiting for a slot (request %i, host %i)',
  async (concurrency, host) => {
    vi.stubEnv(MAX_WORKFLOW_CONCURRENCY_ENV, String(host));
    const dispatched: string[] = [];
    const run = await WorkflowRunner.start({
      config,
      signal: new AbortController().signal,
      args: undefined,
      limits: { concurrency, maxOutputTokens: 10 },
      script: `return await parallel([()=>agent('first'),()=>agent('queued')])`,
      dispatch: async (prompt) => {
        dispatched.push(prompt);
        await new Promise<void>((resolve) => setImmediate(resolve));
        run.budget.recordSpent(12);
        return 'ok';
      },
    });
    const outcome = await run.completion;
    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining(
        'token budget exceeded (12 / 10 output tokens)',
      ),
    });
    expect(dispatched).toEqual(['first']);
    expect(run.budget.runSpent()).toBe(12);
    expect(run.budget.runCap()).toBe(10);
  },
);

it('attributes a per-run budget refusal to the run figures under a wider turn directive', async () => {
  const turns = new TurnBudget();
  turns.beginTurn({
    promptId: 'turn',
    sessionId: 'directive-run-exceeded',
    budget: 500_000,
    directiveText: '+500k',
    outputTokensAtTurnStart: 0,
  });
  const turnConfig = {
    getSessionId: () => 'directive-run-exceeded',
    getTurnBudget: () => turns,
  } as unknown as Config;
  const dispatched: string[] = [];
  const run = await WorkflowRunner.start({
    config: turnConfig,
    signal: new AbortController().signal,
    args: undefined,
    limits: { maxOutputTokens: 42 },
    script: `await agent('first'); await agent('second'); return 'done';`,
    dispatch: async (prompt) => {
      dispatched.push(prompt);
      await new Promise<void>((resolve) => setImmediate(resolve));
      run.budget.recordSpent(42);
      return 'ok';
    },
  });
  const result = await run.completion;
  expect(dispatched).toEqual(['first']);
  expect(result).toMatchObject({
    ok: false,
    message: expect.stringContaining(
      'token budget exceeded (42 / 42 output tokens)',
    ),
  });
  expect(result.ok === false && result.message).not.toContain('500000');
});
