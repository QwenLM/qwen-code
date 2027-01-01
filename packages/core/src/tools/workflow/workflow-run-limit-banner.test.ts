/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { TurnBudget } from '../../core/turn-budget.js';
import { MAX_TOKENS_PER_WORKFLOW_ENV } from '../../agents/runtime/workflow-budget.js';
import { WorkflowRunRegistry } from '../../agents/workflow-run-registry.js';
import { ToolNames } from '../tool-names.js';
import { WorkflowTool } from './workflow.js';

const unused = async () => 'unused';
const live = () => new AbortController().signal;

function configWithRegistry(overrides: Record<string, unknown> = {}) {
  const registry = new WorkflowRunRegistry();
  const config = {
    getSkillManager: () => ({ getCachedSkills: () => null }),
    getToolRegistry: () => ({
      getAllToolNames: () => [ToolNames.SKILL, ToolNames.WORKFLOW],
      getTool: () => undefined,
    }),
    isSkillEnabled: () => true,
    getWorkflowRunRegistry: () => registry,
    ...overrides,
  } as unknown as Config;
  return { config, registry };
}

describe('WorkflowTool per-run limit banner and trailer', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shows both the turn target and the saved run limit', async () => {
    vi.stubEnv(MAX_TOKENS_PER_WORKFLOW_ENV, '');
    const turns = new TurnBudget();
    turns.beginTurn({
      promptId: 'turn',
      sessionId: 'budgeted-start',
      budget: 500_000,
      directiveText: '+500k',
      outputTokensAtTurnStart: 0,
    });
    const { config, registry } = configWithRegistry({
      getSessionId: () => 'budgeted-start',
      getTurnBudget: () => turns,
    });
    registry.setCompletionCallback(vi.fn());
    const result = await new WorkflowTool(config, { dispatch: unused })
      .buildSessionOwnedBackground({ script: 'return 1' }, 'saved', {
        maxOutputTokens: 42,
      })
      .execute(live());
    await registry.getHandle(result.workflowRunId!)?.completion;
    expect(result.returnDisplay).toContain('output-token target is 500000');
    expect(result.returnDisplay).toContain('this run reports 42 output tokens');
  });

  it('attributes a saved start cap to the run, not the environment', async () => {
    vi.stubEnv(MAX_TOKENS_PER_WORKFLOW_ENV, '100');
    const { config, registry } = configWithRegistry();
    registry.setCompletionCallback(vi.fn());
    const result = await new WorkflowTool(config, { dispatch: unused })
      .buildSessionOwnedBackground({ script: 'return 1' }, 'saved', {
        maxOutputTokens: 42,
      })
      .execute(live());
    await registry.getHandle(result.workflowRunId!)?.completion;
    expect(result.returnDisplay).toContain(
      'Workflow token cap is 42 (this run)',
    );
    expect(registry.get(result.workflowRunId!)?.tokenBudgetTotal).toBe(42);
  });

  it('attributes an environment-only cap to the environment variable', async () => {
    vi.stubEnv(MAX_TOKENS_PER_WORKFLOW_ENV, '30');
    const { config } = configWithRegistry();
    const result = await new WorkflowTool(config, { dispatch: unused })
      .build({ script: 'return 1' })
      .execute(live());
    expect(result.returnDisplay).toContain(
      'Workflow token cap is 30 (per `QWEN_CODE_MAX_TOKENS_PER_WORKFLOW`)',
    );
  });

  it('clamps a looser saved cap to a tighter environment cap', async () => {
    vi.stubEnv(MAX_TOKENS_PER_WORKFLOW_ENV, '30');
    const { config, registry } = configWithRegistry();
    registry.setCompletionCallback(vi.fn());
    const result = await new WorkflowTool(config, { dispatch: unused })
      .buildSessionOwnedBackground({ script: 'return 1' }, 'saved', {
        maxOutputTokens: 42,
      })
      .execute(live());
    await registry.getHandle(result.workflowRunId!)?.completion;
    expect(result.returnDisplay).toContain(
      'Workflow token cap is 30 (per `QWEN_CODE_MAX_TOKENS_PER_WORKFLOW`)',
    );
    expect(registry.get(result.workflowRunId!)?.tokenBudgetTotal).toBe(30);
  });

  it('reports a tighter per-run cap in the trailer alongside the turn target', async () => {
    vi.stubEnv(MAX_TOKENS_PER_WORKFLOW_ENV, '42');
    const turns = new TurnBudget();
    turns.beginTurn({
      promptId: 'turn',
      sessionId: 'trailer-run-cap',
      budget: 500_000,
      directiveText: '+500k',
      outputTokensAtTurnStart: 0,
    });
    const { config } = configWithRegistry({
      getSessionId: () => 'trailer-run-cap',
      getTurnBudget: () => turns,
      getSkipWorkflowUsageWarning: () => true,
    });
    const result = await new WorkflowTool(config, { dispatch: unused })
      .build({ script: 'return 1' })
      .execute(live());
    const parts = Array.isArray(result.llmContent) ? result.llmContent : [];
    const trailer = parts
      .map((part) =>
        typeof part === 'object' && 'text' in part ? part.text : '',
      )
      .join('\n');
    expect(trailer).toContain(
      'tokens: 0 / 42 spent by this run · 0 / 500000 this turn (+500k directive)',
    );
  });
});
