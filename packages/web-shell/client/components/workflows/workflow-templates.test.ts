/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  WorkflowOrchestrator,
  type WorkflowAgentDispatch,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-orchestrator.js';
import { workflowPreflightError } from '@qwen-code/qwen-code-core/agents/runtime/workflow-preflight.js';
import {
  ARGS_MAX_DEPTH,
  extractAndStripMeta,
  workflowPreLaunchGate,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-sandbox.js';
import { readFields, workflowArgs } from './workflow-inputs';
import { workflowTemplates } from './workflow-templates';

const target = 'src/parser.ts';

describe.each([
  { script: workflowTemplates.understand, phases: ['Trace'] },
  { script: workflowTemplates.review, phases: ['Review', 'Verify'] },
])('workflow template $phases', ({ script, phases }) => {
  it('passes preflight and runs from form inputs with only read tools', async () => {
    expect(workflowPreflightError(script)).toBeUndefined();
    expect(workflowPreLaunchGate(script)).toMatchObject({
      refusal: undefined,
      shape: { agentCalls: phases.length, nestedWorkflowCalls: [] },
    });
    const { inputs, meta } = extractAndStripMeta(script);
    expect(meta?.phases?.map((phase) => phase.title)).toEqual(phases);
    const fields = readFields(inputs);
    expect(fields).toEqual([
      { name: 'target', type: 'string', required: true },
    ]);
    const form = workflowArgs(fields!, [target], ARGS_MAX_DEPTH);
    if ('error' in form) throw new Error(form.error);
    const dispatch = vi
      .fn<WorkflowAgentDispatch>()
      .mockResolvedValueOnce('parser.ts:42')
      .mockResolvedValueOnce('Checked against source');
    const run = await new WorkflowOrchestrator(dispatch).run({
      script,
      args: form.args,
    });
    expect(run.phases).toEqual(phases);
    expect(dispatch).toHaveBeenCalledTimes(phases.length);
    for (const [prompt, opts] of dispatch.mock.calls) {
      expect(prompt).toContain(target);
      expect(opts.tools).toEqual(['glob', 'grep_search', 'read_file']);
    }
    if (phases.length === 2) {
      expect(dispatch.mock.calls[1][0]).toContain('parser.ts:42');
      expect(run.result).toBe('Checked against source');
    } else {
      expect(run.result).toBe('parser.ts:42');
    }
  });

  it.each([undefined, 1, ' ', 'x'.repeat(201)])(
    'rejects invalid target before dispatch (%#)',
    async (value) => {
      const dispatch = vi.fn<WorkflowAgentDispatch>();
      await expect(
        new WorkflowOrchestrator(dispatch).run({
          script,
          args: { target: value },
        }),
      ).rejects.toThrow('Provide a file');
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it('stops after a failed agent instead of returning success', async () => {
    const dispatch = vi
      .fn<WorkflowAgentDispatch>()
      .mockRejectedValue(new Error('offline'));
    await expect(
      new WorkflowOrchestrator(dispatch).run({ script, args: { target } }),
    ).rejects.toThrow(/No code map|Missing or oversized review/);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

it('does not forward an oversized review', async () => {
  const dispatch = vi
    .fn<WorkflowAgentDispatch>()
    .mockResolvedValue('x'.repeat(4001));
  await expect(
    new WorkflowOrchestrator(dispatch).run({
      script: workflowTemplates.review,
      args: { target },
    }),
  ).rejects.toThrow('oversized review');
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('does not substitute the review for empty verification', async () => {
  const dispatch = vi
    .fn<WorkflowAgentDispatch>()
    .mockResolvedValueOnce('Finding')
    .mockResolvedValueOnce('  ');
  await expect(
    new WorkflowOrchestrator(dispatch).run({
      script: workflowTemplates.review,
      args: { target },
    }),
  ).rejects.toThrow('No verification');
  expect(dispatch).toHaveBeenCalledTimes(2);
});
