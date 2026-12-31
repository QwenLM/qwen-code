/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  mockConnectionState,
  mockListSavedWorkflows,
} from './__tests__/acp-agent-mocks.js';
import {
  bootAcpAgent,
  setupSessionMocks,
} from './__tests__/acp-agent-fixture.js';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { computeWorkflowScriptDigest } from '@qwen-code/qwen-code-core/agents/runtime/workflow-saved.js';

it('creates one project copy without trusting client paths, scope or overwrite', async () => {
  const sessionId = '11111111-1111-1111-1111-111111111111';
  const config = await setupSessionMocks(sessionId);
  const target = await mkdtemp(join(tmpdir(), 'workflow-copy-'));
  config.getTargetDir.mockReturnValue(target);
  config.isWorkflowsEnabled.mockReturnValue(true);
  const { agent, agentPromise } = await bootAcpAgent();
  try {
    await agent.newSession({ cwd: target, mcpServers: [] });
    const save = (taskId: string, script = 'return 1') =>
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId,
        action: 'save-copy',
        script,
        overwrite: true,
        scope: 'extension',
        scriptPath: join(target, 'ignored.js'),
      });
    config.isTrustedFolder.mockReturnValue(false);
    await expect(save('denied')).resolves.toEqual({ changed: false });
    config.isTrustedFolder.mockReturnValue(true);
    mockListSavedWorkflows.mockResolvedValueOnce([
      { name: 'user-copy', source: 'user' },
    ]);
    await expect(save('user-copy')).resolves.toEqual({
      changed: false,
      exists: true,
    });
    await expect(save('../outside')).resolves.toEqual({ changed: false });
    await expect(save('blank', '  ')).resolves.toEqual({ changed: false });
    await expect(readdir(target)).resolves.not.toContain('.qwen');
    const results = await Promise.allSettled([save('copy'), save('copy')]);
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
    ]);
    const values = results.map((result) =>
      result.status === 'fulfilled' ? result.value : undefined,
    );
    expect(values.filter((value) => value?.['changed'] === true)).toHaveLength(
      1,
    );
    expect(
      values.filter(
        (value) => value?.['changed'] === false && value['exists'] === true,
      ),
    ).toHaveLength(1);
    await expect(save('copy', 'return 2')).resolves.toEqual({
      changed: false,
      exists: true,
    });
    expect(
      await readFile(join(target, '.qwen/workflows/copy.js'), 'utf8'),
    ).toBe('return 1');
    expect(await readdir(target)).not.toContain('ignored.js');

    const run = {
      runId: 'wf_abc',
      parentSessionId: sessionId,
      status: 'completed',
      script: 'return 3',
    };
    Object.assign(config.storage, {
      getGeneratedWorkflowsDir: () => join(target, 'generated'),
    });
    Object.assign(config, {
      getWorkflowRunRegistry: () => ({ get: () => run }),
    });
    const capture = (name: string) =>
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: run.runId,
        action: 'save-run',
        capture: { name, digest: computeWorkflowScriptDigest(run.script) },
        script: 'ignored',
        overwrite: true,
      });
    await expect(capture('copy')).resolves.toEqual({
      changed: false,
      exists: true,
    });
    await expect(capture('captured')).resolves.toEqual({ changed: true });
    await expect(save('captured')).resolves.toEqual({
      changed: false,
      exists: true,
    });
    for (const [name, source] of [
      ['copy', 'return 1'],
      ['captured', run.script],
    ]) {
      expect(
        await readFile(join(target, `.qwen/workflows/${name}.js`), 'utf8'),
      ).toBe(source);
    }
  } finally {
    mockConnectionState.resolve();
    await agentPromise;
    await rm(target, { recursive: true, force: true });
  }
});
