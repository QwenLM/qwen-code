/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { spawnDaemon, type SpawnedDaemon } from './_daemon-harness.js';

describe.skipIf(
  process.platform === 'win32' ||
    Boolean(
      process.env['QWEN_SANDBOX'] && process.env['QWEN_SANDBOX'] !== 'false',
    ),
)('Code Mode timing through the daemon', () => {
  it('reports standalone and nested exec timing on the default ACP tool path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-tool-timing-'));
    const workspace = join(root, 'project');
    const qwenHome = join(root, 'home');
    mkdirSync(workspace);
    mkdirSync(qwenHome);
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        general: { enableAutoUpdate: false },
        memory: E2E_MEMORY_SETTINGS_DEFAULTS,
        model: { skipNextSpeakerCheck: true },
        ui: { enableFollowupSuggestions: false },
        security: {
          folderTrust: { enabled: false },
          auth: { selectedType: 'openai' },
        },
        tools: { codeModeOnly: true },
      }),
    );
    const model = await startFakeOpenAIServer(({ body }) => {
      const messages = body['messages'] as Array<{
        role: string;
        content: unknown;
      }>;
      if (messages.some(({ role }) => role === 'tool'))
        return { content: 'Done.' };
      const prompt = messages.findLast(({ role }) => role === 'user');
      const nested = JSON.stringify(prompt?.content ?? '').includes('NESTED');
      return {
        toolCalls: [
          fakeToolCall('exec', {
            source: nested
              ? 'const result = await tools.run_shell_command({command: "sleep 0.15", description: "Wait briefly"}); text(result.output);'
              : 'text("standalone");',
          }),
        ],
      };
    });
    let daemon: SpawnedDaemon | undefined;
    try {
      daemon = await spawnDaemon({
        workspaceCwd: workspace,
        bootTimeoutMs: 60_000,
        envDrop: [/^QWEN_/, /^OPENAI_/, /^https?_proxy$/i, /^all_proxy$/i],
        env: {
          QWEN_HOME: qwenHome,
          QWEN_RUNTIME_DIR: join(root, 'runtime'),
          QWEN_SERVE_NO_PERSISTENT_REGISTRATION: '1',
          QWEN_CODE_NO_RELAUNCH: 'true',
          QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
          QWEN_SANDBOX: 'false',
          OPENAI_API_KEY: 'local-fixture',
          OPENAI_BASE_URL: model.baseUrl,
          OPENAI_MODEL: 'fixture',
          QWEN_MODEL: 'fixture',
          NO_PROXY: '127.0.0.1,localhost',
        },
      });
      const { client } = daemon;
      for (const text of ['STANDALONE', 'NESTED']) {
        const { sessionId, clientId } = await client.createOrAttachSession({
          workspaceCwd: workspace,
          sessionScope: 'thread',
        });
        await client.setSessionApprovalMode(sessionId, 'yolo');
        const result = await client.prompt(
          sessionId,
          { prompt: [{ type: 'text', text }] },
          AbortSignal.timeout(30_000),
          clientId,
        );
        expect(result.stopReason).toBe('end_turn');
        const { tools } = await client.sessionStats(sessionId, clientId);
        const exec = tools.byName['exec'];
        expect(exec).toMatchObject({ count: 1, success: 1 });
        const timing = exec?.timing;
        expect(timing?.attributedMs).toBeGreaterThan(0);
        expect(timing!.attributedMs + timing!.overlapMs).toBeLessThanOrEqual(
          exec!.durationMs,
        );
        if (text === 'NESTED') {
          const shell = tools.byName['run_shell_command'];
          expect(shell).toMatchObject({ count: 1, success: 1 });
          expect(timing!.overlapMs).toBeGreaterThan(0);
          expect(timing!.overlapMs).toBeLessThanOrEqual(shell!.durationMs);
        } else {
          expect(timing!.overlapMs).toBe(0);
        }
      }
    } finally {
      try {
        await daemon?.dispose();
      } finally {
        await model.close();
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 120_000);
});
