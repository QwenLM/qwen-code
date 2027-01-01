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
    const check = vi.spyOn(preflight, 'workflowPreflightError');
    const large = reason === 'oversize';
    const script =
      meta + (large ? 'return ( ; // ' + '字'.repeat(3000) : 'return 1');
    if (!large)
      scan.mockImplementationOnce(() => {
        throw new Error('preview unavailable');
      });
    const workflow = await readWorkflow(script);
    expect(scan).toHaveBeenCalledTimes(large ? 0 : 1);
    expect(check).toHaveBeenCalledTimes(0);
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

it('omits the preview when the metadata block alone exceeds 8 KB', async () => {
  const scan = vi.spyOn(shape, 'scanWorkflowScriptShape');
  const check = vi.spyOn(preflight, 'workflowPreflightError');
  const script =
    `export const meta = {\n  name: 'audit',\n  description: 'Review ${'x'.repeat(9000)}',\n  inputs: [{ name: 'topic', type: 'string' }],\n}\n` +
    'return 1';
  const workflow = await readWorkflow(script);
  expect(scan).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
  expect(workflow).toMatchObject({
    script,
    meta: { name: 'audit' },
    inputs: [{ name: 'topic', type: 'string' }],
  });
  expect(workflow).not.toHaveProperty('metaError');
  expect(workflow).not.toHaveProperty('preview');
});

it.each([
  ['return ( ;', 'syntax'],
  ['await agent()', 'agent'],
  ['await agent`write code`', 'agent'],
  ['await parallel({})', 'parallel'],
  ['await pipeline(null)', 'pipeline'],
  ['await pipeline`x${42}`', 'pipeline'],
] as const)(
  'reports preflight failure %s as preview.error %s',
  async (body, code) => {
    const workflow = await readWorkflow(meta + body);
    expect(workflow).toMatchObject({ preview: { error: code } });
  },
);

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
