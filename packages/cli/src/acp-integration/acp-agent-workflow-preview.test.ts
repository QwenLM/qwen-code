/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockResolveSavedWorkflowScript,
} from './__tests__/acp-agent-mocks.js';
import {
  bootAcpAgent,
  setupSessionMocks,
} from './__tests__/acp-agent-fixture.js';
import { afterEach, expect, it, vi } from 'vitest';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import * as preflight from '@qwen-code/qwen-code-core/agents/runtime/workflow-preflight.js';
import * as shape from '@qwen-code/qwen-code-core/agents/runtime/workflow-script-shape.js';

const meta = `export const meta = {
  name: 'audit',
  description: 'Review',
  inputs: [{ name: 'topic', type: 'string' }],
}
`;

afterEach(() => {
  vi.restoreAllMocks();
});

async function readWorkflow(script: string) {
  const sessionId = '11111111-1111-1111-1111-111111111111';
  const config = await setupSessionMocks(sessionId);
  config.isWorkflowsEnabled.mockReturnValue(true);
  mockResolveSavedWorkflowScript.mockResolvedValueOnce({
    name: 'audit',
    source: 'project',
    scriptPath: '/tmp/.qwen/workflows/audit.js',
    script,
  });
  const { agent, agentPromise } = await bootAcpAgent();
  try {
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const result = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow,
      {
        sessionId,
        name: 'audit',
      },
    );
    return result['workflow'];
  } finally {
    mockConnectionState.resolve();
    await agentPromise;
  }
}

it.each(['oversize', 'scan error'])(
  'keeps valid inputs and metadata without a preview on %s',
  async (reason) => {
    const scan = vi.spyOn(shape, 'scanWorkflowScriptShape');
    const large = reason === 'oversize';
    const script = meta + (large ? '// ' + '字'.repeat(3000) : 'return 1');
    if (!large)
      scan.mockImplementationOnce(() => {
        throw new Error('preview unavailable');
      });
    const workflow = await readWorkflow(script);
    expect(scan).toHaveBeenCalledTimes(large ? 0 : 1);
    expect(workflow).toMatchObject({
      script,
      meta: { name: 'audit', description: 'Review' },
      inputs: [{ name: 'topic', type: 'string' }],
    });
    expect(workflow).not.toHaveProperty('metaError');
    expect(workflow).not.toHaveProperty('preview');
  },
);

it.each(['Date.now()', 'Math.random()'])(
  'blocks %s at preview before the runtime refuses it',
  async (expression) => {
    const workflow = await readWorkflow(meta + 'return ' + expression);
    expect(workflow).toMatchObject({ preview: { error: 'determinism' } });
  },
);

it.each([
  ['Date.now()', 'determinism'],
  ['agent(42)', 'agent'],
] as const)(
  'keeps the known %s refusal when the shape scan throws',
  async (expression, error) => {
    const scan = vi.spyOn(shape, 'scanWorkflowScriptShape');
    scan.mockImplementationOnce(() => {
      throw new Error('preview unavailable');
    });
    const workflow = await readWorkflow(meta + 'return ' + expression);
    expect(workflow).toMatchObject({ preview: { error } });
  },
);

it('derives determinism from the single shape scan under the preview byte cap', async () => {
  const determinism = vi.spyOn(shape, 'scanWorkflowDeterminismViolations');
  const scan = vi.spyOn(shape, 'scanWorkflowScriptShape');
  const workflow = await readWorkflow(meta + 'return Math.random()');
  expect(workflow).toMatchObject({ preview: { error: 'determinism' } });
  expect(determinism).not.toHaveBeenCalled();
  expect(scan).toHaveBeenCalledTimes(1);
});

it('skips preflight and determinism scans above the hard byte bound', async () => {
  const compile = vi.spyOn(preflight, 'workflowPreflightError');
  const determinism = vi.spyOn(shape, 'scanWorkflowDeterminismViolations');
  const scan = vi.spyOn(shape, 'scanWorkflowScriptShape');
  const workflow = await readWorkflow(
    meta + '// ' + 'x'.repeat(70 * 1024) + '\nreturn agent(42)',
  );
  expect(compile).not.toHaveBeenCalled();
  expect(determinism).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
  expect(workflow).toMatchObject({
    meta: { name: 'audit', description: 'Review' },
    inputs: [{ name: 'topic', type: 'string' }],
  });
  expect(workflow).not.toHaveProperty('metaError');
  expect(workflow).not.toHaveProperty('preview');
});

it('bounds large metadata by full source bytes without parsing the body', async () => {
  const compile = vi.spyOn(preflight, 'workflowPreflightError');
  const determinism = vi.spyOn(shape, 'scanWorkflowDeterminismViolations');
  const scan = vi.spyOn(shape, 'scanWorkflowScriptShape');
  const largeMeta = `export const meta = {
  name: 'audit',
  description: '${'x'.repeat(70 * 1024)}',
  inputs: [{ name: 'topic', type: 'string' }],
}
`;
  const workflow = await readWorkflow(largeMeta + 'return agent(42)');
  expect(compile).not.toHaveBeenCalled();
  expect(determinism).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
  expect(workflow).toMatchObject({
    meta: { name: 'audit' },
    inputs: [{ name: 'topic', type: 'string' }],
  });
  expect(workflow).not.toHaveProperty('metaError');
  expect(workflow).not.toHaveProperty('preview');
});

it('measures the hard bound in UTF-8 bytes rather than characters', async () => {
  const compile = vi.spyOn(preflight, 'workflowPreflightError');
  const determinism = vi.spyOn(shape, 'scanWorkflowDeterminismViolations');
  const scan = vi.spyOn(shape, 'scanWorkflowScriptShape');
  const script = meta + '// ' + '字'.repeat(22_000) + '\nreturn agent(42)';
  expect(script.length).toBeLessThan(64 * 1024);
  expect(Buffer.byteLength(script)).toBeGreaterThan(64 * 1024);
  const workflow = await readWorkflow(script);
  expect(compile).not.toHaveBeenCalled();
  expect(determinism).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
  expect(workflow).not.toHaveProperty('preview');
});

it('keeps determinism refusals for scripts above the preview byte cap', async () => {
  const scan = vi.spyOn(shape, 'scanWorkflowScriptShape');
  const workflow = await readWorkflow(
    meta + '// ' + '字'.repeat(3000) + '\nreturn Math.random()',
  );
  expect(scan).not.toHaveBeenCalled();
  expect(workflow).toMatchObject({ preview: { error: 'determinism' } });
});

it('keeps preflight refusals for scripts above the preview byte cap', async () => {
  const workflow = await readWorkflow(
    meta + '// ' + '字'.repeat(3000) + '\nreturn await agent(42)',
  );
  expect(workflow).toMatchObject({ preview: { error: 'agent' } });
});

it('keeps loops advisory when clock and random calls are only text', async () => {
  const workflow = await readWorkflow(
    meta + "for (const x of [1, 2]) await agent('Date.now()') // Math.random()",
  );
  expect(workflow).toMatchObject({ preview: { fanOut: true } });
  expect(workflow).not.toHaveProperty('preview.error');
});

it('reports invalid metadata without attempting a shape scan', async () => {
  const scan = vi.spyOn(shape, 'scanWorkflowScriptShape');
  const workflow = await readWorkflow('export const meta = {name: "audit"}');
  expect(workflow).toMatchObject({
    meta: null,
    metaError: 'Invalid workflow metadata.',
  });
  expect(scan).not.toHaveBeenCalled();
});
