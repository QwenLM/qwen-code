/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, describe, it, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  incrementalMemoryResponseKey,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

// A one-shot run in the default, plan or auto approval mode refuses writes
// because it cannot prompt. That used to catch the managed memory extractor's
// writes too, so a headless run could never save memory while still paying
// for the attempt (#15597).
const routes = ['incremental', 'legacy'];
describe.each(routes)('Headless managed memory write (%s)', (route) => {
  const fact = 'This project uses pnpm for every script.';
  let rig: TestRig;
  let fakeServer: FakeOpenAIServer;
  let incrementalRequests: Record<string, unknown>[];
  let legacyRequests: number;
  let legacyOfferedWriter: boolean;

  const projectDir = (): string =>
    join(realpathSync(rig.testDir!), '.qwen', 'memory', 'project');
  const memoryFiles = (): string[] =>
    existsSync(projectDir())
      ? readdirSync(projectDir()).filter((name) => name.endsWith('.md'))
      : [];

  function expectSavedMemory() {
    const files = memoryFiles();
    expect(files).toHaveLength(1);
    const content = readFileSync(join(projectDir(), files[0]), 'utf8');
    if (route === 'incremental') {
      expect(content).toContain(`\n\n${fact}`);
    } else {
      expect(files[0]).toBe('pnpm.md');
      expect(content).toContain('Use pnpm.');
    }
  }

  // The extractor is told apart by a fixed line of its instructions, not
  // by its tools.
  const isLegacyRequest = (body: Record<string, unknown>): boolean =>
    JSON.stringify(body['messages'] ?? []).includes(
      'managed memory extraction subagent',
    );
  const offersTool = (body: Record<string, unknown>, name: string): boolean =>
    (
      (body['tools'] as Array<{ function?: { name?: string } }> | undefined) ??
      []
    ).some((tool) => tool.function?.name === name);

  const hasToolResult = (body: Record<string, unknown>): boolean =>
    ((body['messages'] ?? []) as Array<{ role?: string }>).some(
      (message) => message.role === 'tool',
    );

  beforeEach(async () => {
    rig = new TestRig();
    // The spawned CLI routes through any inherited HTTP(S)_PROXY; a loopback
    // NO_PROXY entry keeps the fake endpoint direct.
    const noProxy = IS_CONTAINER_SANDBOX
      ? CONTAINER_SANDBOX_NO_PROXY
      : '127.0.0.1,localhost';
    vi.stubEnv('NO_PROXY', noProxy);
    vi.stubEnv('no_proxy', noProxy);
    // Project memory inside the project, where the test can look for the file
    // the extractor is told to write.
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
    await rig.setup('headless-managed-memory-write', {
      settings: { memory: { enableManagedAutoMemory: true } },
    });
    incrementalRequests = [];
    legacyRequests = 0;
    legacyOfferedWriter = false;
    fakeServer = await startFakeOpenAIServer(({ body }) => {
      const memoryKey = incrementalMemoryResponseKey(body);
      if (memoryKey) {
        incrementalRequests.push(body);
        const topic = {
          kind: 'standalone',
          scope: 'project',
          type: 'project',
        };
        const result =
          memoryKey === 'keep'
            ? {
                keep: [
                  {
                    ...topic,
                    id: 1,
                    first: 2,
                    last: 2,
                    signal: 'This project uses',
                  },
                ],
              }
            : {
                changes: [
                  {
                    ...topic,
                    target: 0,
                    category: 'practice_standard',
                    name: 'Project tooling',
                    keywords: ['pnpm', 'scripts'],
                    fact,
                    evidence: 'This project uses',
                  },
                ],
              };
        return { toolCalls: [fakeToolCall('respond_in_schema', result)] };
      }
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      if (!isLegacyRequest(body)) {
        return { contentChunks: ['OK'] };
      }
      legacyRequests += 1;
      if (!offersTool(body, 'write_file')) {
        return { contentChunks: ['Nothing to save.'] };
      }
      legacyOfferedWriter = true;
      if (hasToolResult(body)) {
        return { contentChunks: ['Saved.'] };
      }
      return {
        toolCalls: [
          fakeToolCall('write_file', {
            file_path: join(projectDir(), 'pnpm.md'),
            content:
              '---\ntype: project\ntitle: pnpm\n---\n\n# pnpm\n\n- Use pnpm.\n',
          }),
        ],
      };
    }, fakeServerHostOptions());
  });

  afterEach(async () => {
    await fakeServer?.close();
    vi.unstubAllEnvs();
    await rig.cleanup();
  });

  async function runHeadless(
    approvalMode: string,
    responseKey: 'keep' | 'changes' = 'keep',
  ) {
    // 指代上文的请求需要完整上下文，借此覆盖原有提取路径。
    const prompt =
      responseKey === 'changes'
        ? 'Correction: ' + fact
        : route === 'incremental'
          ? `Remember this project rule. ${fact}`
          : `${fact} Remember the above.`;
    await rig.runCommand([
      '-p',
      prompt,
      '--output-format',
      'json',
      '--approval-mode',
      approvalMode,
      '--auth-type',
      'openai',
      '--model',
      'fake-model',
      '--openai-base-url',
      fakeServer.baseUrl,
      '--openai-api-key',
      'fake-key',
    ]);
    if (route === 'incremental') {
      expect(incrementalRequests).toHaveLength(1);
      expect(incrementalMemoryResponseKey(incrementalRequests[0])).toBe(
        responseKey,
      );
      expect(offersTool(incrementalRequests[0], 'respond_in_schema')).toBe(
        true,
      );
      expect(offersTool(incrementalRequests[0], 'write_file')).toBe(false);
      expect(legacyRequests).toBe(0);
    } else {
      expect(incrementalRequests).toHaveLength(0);
      expect(legacyRequests).toBeGreaterThan(0);
    }
  }

  it.runIf(route === 'incremental')(
    'saves an explicit correction through the full proposal',
    async () => {
      await runHeadless('default', 'changes');
      expectSavedMemory();
    },
  );

  it.each(['default', 'plan', 'auto'] as const)(
    'saves project memory in the %s approval mode',
    async (approvalMode) => {
      await runHeadless(approvalMode);

      expectSavedMemory();
    },
  );

  // The control from the report: this mode never denied the write tools, so
  // the same run saved memory before the fix as well.
  it('saves project memory in the auto-edit approval mode', async () => {
    await runHeadless('auto-edit');

    expectSavedMemory();
  });

  it.each(['write_file', 'WriteFile'])(
    'still honours the deny rule %s the user configured',
    async (rule) => {
      await rig.cleanup();
      await rig.setup('headless-managed-memory-write-deny', {
        settings: {
          permissions: { deny: [rule] },
          memory: { enableManagedAutoMemory: true },
        },
      });

      await runHeadless('default');

      expect(memoryFiles()).toEqual([]);
    },
  );

  // The worker runs without prompts, so a rule the user configured that asks
  // cannot be answered; `main` blocks the same write.
  it('still blocks the write when a rule the user configured asks', async () => {
    await rig.cleanup();
    await rig.setup('headless-managed-memory-write-ask', {
      settings: {
        permissions: { ask: ['write_file'] },
        memory: { enableManagedAutoMemory: true },
      },
    });

    await runHeadless('default');

    if (route === 'legacy') expect(legacyOfferedWriter).toBe(true);
    expect(memoryFiles()).toEqual([]);
  });

  const coreToolsWithoutWriter = {
    tools: { core: ['read_file', 'grep_search', 'list_directory'] },
    memory: { enableManagedAutoMemory: true },
  };

  // The allowlist limits the session's own tools; the worker's writer is
  // limited to the memory folders instead, in every approval mode.
  it.each(['default', 'auto-edit'])(
    'saves project memory in the %s approval mode whatever the core tool allowlist',
    async (approvalMode) => {
      await rig.cleanup();
      await rig.setup('headless-managed-memory-write-core-tools', {
        settings: coreToolsWithoutWriter,
      });

      await runHeadless(approvalMode);

      if (route === 'legacy') expect(legacyOfferedWriter).toBe(true);
      expectSavedMemory();
    },
  );
});
