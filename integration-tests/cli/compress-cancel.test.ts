/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { spawnDaemon, type SpawnedDaemon } from './_daemon-harness.js';

describe.skipIf(process.platform === 'win32')(
  'daemon /compress cancellation',
  () => {
    it('aborts the in-flight compression request through the prompt signal', async () => {
      const root = realpathSync(
        mkdtempSync(path.join(tmpdir(), 'qwen-compress-abort-')),
      );
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      const qwenHome = path.join(home, '.qwen');
      mkdirSync(workspace);
      mkdirSync(qwenHome, { recursive: true });
      writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          memory: { enableManagedAutoMemory: false },
          security: { auth: { selectedType: 'openai' } },
        }),
      );

      let releaseCompression!: () => void;
      const compressionHold = new Promise<void>((resolve) => {
        releaseCompression = resolve;
      });
      let compressionRequestIndex = -1;
      let daemon: SpawnedDaemon | undefined;
      const fakeModel = await startFakeOpenAIServer(
        async ({ body, requestIndex }) => {
          const messages = JSON.stringify(body['messages']) ?? '';
          if (messages.includes('produce the <state_snapshot> XML')) {
            compressionRequestIndex = requestIndex;
            await compressionHold;
            return {
              content: '<state_snapshot>Compressed summary.</state_snapshot>',
            };
          }
          return { content: `${'history '.repeat(100)}done` };
        },
      );

      try {
        daemon = await spawnDaemon({
          workspaceCwd: workspace,
          bootTimeoutMs: 60_000,
          envDrop: [/^(QWEN|OPENAI)_/, /^(HTTPS?_PROXY|ALL_PROXY)$/i],
          env: {
            HOME: home,
            QWEN_HOME: qwenHome,
            QWEN_SANDBOX: 'false',
            QWEN_CODE_NO_RELAUNCH: 'true',
            OPENAI_API_KEY: 'fake-key',
            OPENAI_BASE_URL: fakeModel.baseUrl,
            OPENAI_MODEL: 'fake-model',
            QWEN_MODEL: 'fake-model',
          },
        });
        const { client } = daemon;
        const { sessionId, clientId } = await client.createOrAttachSession({
          workspaceCwd: workspace,
          sessionScope: 'thread',
        });
        const seeded = await client.prompt(
          sessionId,
          {
            prompt: [
              {
                type: 'text',
                text: 'Explain the history of physics in detail. '.repeat(20),
              },
            ],
          },
          AbortSignal.timeout(45_000),
          clientId,
        );
        expect(seeded.stopReason).toBe('end_turn');

        const compression = client.prompt(
          sessionId,
          { prompt: [{ type: 'text', text: '/compress' }] },
          AbortSignal.timeout(45_000),
          clientId,
        );
        await expect
          .poll(() => compressionRequestIndex, { timeout: 30_000 })
          .toBeGreaterThanOrEqual(0);

        await client.cancel(sessionId, clientId);
        await expect
          .poll(
            () =>
              fakeModel.requests[compressionRequestIndex]?.transport.closedAt,
            { timeout: 10_000 },
          )
          .toBeDefined();
        let promptTimer: ReturnType<typeof setTimeout> | undefined;
        let settled;
        try {
          const timeout = new Promise<never>((_resolve, reject) => {
            promptTimer = setTimeout(
              () => reject(new Error('compression prompt did not settle')),
              15_000,
            );
          });
          settled = await Promise.race([compression, timeout]);
        } finally {
          clearTimeout(promptTimer);
        }
        expect(settled.stopReason).toBe('cancelled');

        const projectDir = Storage.runWithResolvedRuntimeBaseDir(qwenHome, () =>
          new Storage(realpathSync(workspace)).getProjectDir(),
        );
        const transcript = readFileSync(
          path.join(projectDir, 'chats', `${sessionId}.jsonl`),
          'utf8',
        );
        expect(transcript).not.toContain('Compressing context...');
      } finally {
        releaseCompression();
        await daemon?.dispose();
        await fakeModel.close();
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);
  },
);
