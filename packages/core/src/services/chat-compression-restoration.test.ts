/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Content } from '@google/genai';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import { LlmChat } from '../core/llm-chat.js';
import { CompressionStatus } from '../core/turn.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';
import { markApiHistoryPrompt } from '../utils/api-history-metadata.js';
import * as sideQueryModule from '../utils/sideQuery.js';
import { fakeConfig } from './chat-compression-signature-routing-test-utils.js';
import {
  ChatCompressionService,
  type CompressOptions,
} from './chatCompressionService.js';
import { buildCompactionTranscriptHint } from './compaction-transcript-hint.js';

vi.mock('../telemetry/loggers.js');

function spySideQuery(text: string, promptTokenCount: number) {
  return vi.spyOn(sideQueryModule, 'runSideQuery').mockResolvedValue({
    text,
    usage: {
      promptTokenCount,
      candidatesTokenCount: 100,
      totalTokenCount: promptTokenCount + 100,
    },
  });
}

function screenshotSession(images: string[]): Content[] {
  const prompt = userText('Inspect the screenshots.');
  markApiHistoryPrompt(prompt, 'prompt-0');
  const name = 'mcp__node-repl__node_repl';
  return [
    prompt,
    ...images.flatMap((data) => {
      const functionResponse = {
        name,
        response: { output: 'ok' },
        parts: [{ inlineData: { mimeType: 'image/png', data } }],
      };
      return [
        content('model', fnCall(name, { app: 'Safari' })),
        content('user', { functionResponse }),
      ];
    }),
    modelText('Done.'),
  ];
}

async function compressWith(
  history: Content[],
  config: CompressOptions['config'],
  options: Pick<CompressOptions, 'originalTokenCount'> &
    Partial<CompressOptions>,
) {
  const result = await new ChatCompressionService().compress(
    new LlmChat(config, {}, history),
    {
      promptId: 'p',
      force: true,
      config,
      consecutiveFailures: 0,
      ...options,
    },
  );
  expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  expect(result.newHistory).not.toBeNull();
  return result;
}

describe('post-compaction restoration budget', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { window: 16_000, original: 18_000, newest: 2 },
    { window: 32_000, original: 18_000, newest: 4 },
    { window: 16_000, original: 21_000, newest: 0 },
    {
      window: 16_000,
      original: 18_000,
      newest: 0,
      fileCharacter: '中',
    },
    {
      window: 16_000,
      original: 18_000,
      newest: 0,
      pending: 'ท'.repeat(4000),
    },
  ])(
    'restores the newest files that fit a $window window at $original tokens (#15487)',
    async ({ window, original, newest, fileCharacter, pending }) => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-window-'));
      try {
        const history = [
          userText('Earlier conversation '.repeat(1800)),
          modelText('OK'),
        ];
        const files = Array.from({ length: 5 }, (_, i) => {
          const file = join(dir, `file-${i}.txt`);
          const body = (fileCharacter ?? String(i)).repeat(8000);
          writeFileSync(file, body);
          history.push(
            content(
              'model',
              fnCall('read_file', { file_path: file }, String(i)),
            ),
            content(
              'user',
              fnResponse('read_file', { output: 'First line' }, String(i)),
            ),
            modelText('Read.'),
          );
          return { file, body };
        });
        spySideQuery(
          '<state_snapshot>Inspected files.</state_snapshot>',
          13_000,
        );
        const transcriptPath = join(dir, 'chat.jsonl');
        const config = fakeConfig({ contextWindowSize: window });
        config.getApprovalMode = () => ApprovalMode.PLAN;
        config.getTargetDir = () => dir;
        const result = await compressWith(history, config, {
          originalTokenCount: original,
          pendingUserMessage: pending ? userText(pending) : undefined,
          getExistingTranscriptPath: async () => transcriptPath,
        });
        expect(result.info.newTokenCount + 3000).toBeLessThan(window);
        const restored = result
          .newHistory!.flatMap((entry) => entry.parts ?? [])
          .map((part) => part.text ?? '')
          .join('\n');
        expect(restored).toContain('<plan-mode-active>');
        expect(result.newHistory![0].parts?.[0].text).toContain(
          buildCompactionTranscriptHint(transcriptPath),
        );
        for (const [i, { file, body }] of files.entries()) {
          expect(restored).toContain(file);
          expect(restored.includes(body)).toBe(i >= files.length - newest);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { overhead: 9_000, autoCompactTokenLimit: undefined },
    { overhead: 0, autoCompactTokenLimit: 4_000 },
  ])(
    'prepares the retry without images at overhead $overhead and limit $autoCompactTokenLimit',
    async ({ overhead, autoCompactTokenLimit }) => {
      const history = screenshotSession(['img-1']);
      spySideQuery('<state_snapshot>Inspected.</state_snapshot>', 5000);
      const prepareRetry = vi.fn((summary: Content[]) => ({
        history: [...summary, userText('Continue.')],
        overhead,
      }));
      const result = await compressWith(
        history,
        Object.assign(fakeConfig({ contextWindowSize: 16_000 }), {
          autoCompactTokenLimit,
        }),
        { originalTokenCount: 5_000, repetitiveToolCalls: true, prepareRetry },
      );
      expect(JSON.stringify(prepareRetry.mock.calls[0][0])).toContain('img-1');
      expect(JSON.stringify(result.newHistory)).not.toContain('img-1');
      expect(prepareRetry).toHaveBeenLastCalledWith(result.newHistory);
    },
  );

  it.each(['main', 'other', 'retry'])(
    'bounds restored images by the window reported on the main route (%s)',
    async (route) => {
      const history = screenshotSession(['img-1', 'img-2', 'img-3']);
      const summary = spySideQuery(
        '<state_snapshot>Inspected images.</state_snapshot>',
        30_000,
      );
      if (route === 'retry') {
        summary.mockRejectedValueOnce(
          new Error(
            "This model's maximum context length is 16384 tokens. However, your prompt contains 17000 input tokens, which exceeds this limit even without any output tokens.",
          ),
        );
      }
      const result = await compressWith(
        history,
        fakeConfig({ model: 'main', contextWindowSize: 200_000 }),
        {
          originalTokenCount: 40_000,
          observedServerCeiling: route === 'retry' ? undefined : 16_384,
          observedServerCeilingKind: 'input',
          requestRouteKey: route === 'retry' ? 'main' : route,
        },
      );
      expect(JSON.stringify(result.newHistory).includes('img-3')).toBe(
        route === 'other',
      );
    },
  );
});
