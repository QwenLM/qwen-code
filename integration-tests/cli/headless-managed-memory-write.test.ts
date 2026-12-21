/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, describe, it, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

// A one-shot run in the default, plan or auto approval mode denies the write
// tools because it cannot prompt. That deny used to catch the managed memory
// extractor's writes too, so a headless run could never save memory while
// still paying for the attempt (#15597).
describe('Headless managed memory write', () => {
  let rig: TestRig;
  let fakeServer: FakeOpenAIServer;
  // Whether a request of the extractor's shape carried the write tool.
  let extractorOfferedWriter: boolean;

  // The CLI may reach the project through its real path.
  const memoryFile = (): string =>
    join(realpathSync(rig.testDir!), '.qwen', 'memory', 'project', 'pnpm.md');

  // The extractor is the only conversation that is offered the write tools
  // without the deferred-tool bridge the main session carries.
  const isExtractorRequest = (body: Record<string, unknown>): boolean => {
    const tools = (
      body['tools'] as Array<{ function?: { name?: string } }> | undefined
    )?.map((tool) => tool.function?.name);
    return (
      Array.isArray(tools) &&
      tools.includes('write_file') &&
      !tools.includes('tool_search')
    );
  };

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
    extractorOfferedWriter = false;
    fakeServer = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      if (!isExtractorRequest(body)) {
        return { contentChunks: ['OK'] };
      }
      extractorOfferedWriter = true;
      if (hasToolResult(body)) {
        return { contentChunks: ['Saved.'] };
      }
      return {
        toolCalls: [
          fakeToolCall('write_file', {
            file_path: memoryFile(),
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

  const runHeadless = (approvalMode: string): Promise<string> =>
    rig.runCommand([
      '-p',
      'Remember that this project uses pnpm for every script.',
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

  it.each(['default', 'plan', 'auto'] as const)(
    'saves project memory in the %s approval mode',
    async (approvalMode) => {
      await runHeadless(approvalMode);

      expect(existsSync(memoryFile())).toBe(true);
      expect(readFileSync(memoryFile(), 'utf8')).toContain('Use pnpm.');
    },
  );

  // The control from the report: this mode never denied the write tools, so
  // the same run saved memory before the fix as well.
  it('saves project memory in the auto-edit approval mode', async () => {
    await runHeadless('auto-edit');

    expect(existsSync(memoryFile())).toBe(true);
  });

  // The alias is denied ahead of the host's own rule with the bare name, so
  // it is the rule that matches.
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

      expect(existsSync(memoryFile())).toBe(false);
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

    // The writer was offered and called; the call is what was refused.
    expect(extractorOfferedWriter).toBe(true);
    expect(existsSync(memoryFile())).toBe(false);
  });

  // The worker's writer stays subject to the core tool allowlist.
  it('does not offer the writer when the core tool allowlist leaves it out', async () => {
    await rig.cleanup();
    await rig.setup('headless-managed-memory-write-core-tools', {
      settings: {
        tools: { core: ['read_file', 'grep_search', 'list_directory'] },
        memory: { enableManagedAutoMemory: true },
      },
    });

    await runHeadless('default');

    expect(extractorOfferedWriter).toBe(false);
    expect(existsSync(memoryFile())).toBe(false);
  });
});
