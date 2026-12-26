/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GenerateContentResponse } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  FinishReason,
  type ProviderCompletion,
} from '@qwen-code/qwen-code-core/core/genai-compat.js';
import { onTestFinished, vi } from 'vitest';

export function createWorkspaceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'ro-tools-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(join(ws, 'src', 'nested'), { recursive: true });
  mkdirSync(join(ws, '.github', 'workflows'), { recursive: true });
  mkdirSync(join(ws, '.git', 'hooks'), { recursive: true });
  mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(ws, 'vendor', 'inner'), { recursive: true });
  mkdirSync(outside, { recursive: true });

  writeFileSync(join(ws, 'README.md'), '# Sample\nline 2\nline 3\n');
  writeFileSync(
    join(ws, 'src', 'app.ts'),
    'export const VERSION = "1.2.3";\nexport function greet(name: string) {\n  return `hi ${name}`;\n}\n',
  );
  writeFileSync(
    join(ws, 'src', 'nested', 'util.ts'),
    'export const NEEDLE = "FIND_ME_42";\n',
  );
  writeFileSync(join(ws, 'src', 'empty.txt'), '');
  writeFileSync(
    join(ws, 'src', 'binary.bin'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x46, 0x49, 0x4e, 0x44]),
  );
  writeFileSync(join(ws, '.gitignore'), 'dist/\n');
  writeFileSync(join(ws, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
  writeFileSync(join(ws, '.env'), 'SECRET_KEY=top-secret-env\n');
  writeFileSync(join(ws, '.env.local'), 'LOCAL_SECRET=local-secret\n');
  writeFileSync(join(ws, '.env.production'), 'PROD_SECRET=prod-secret\n');
  writeFileSync(join(ws, '.envrc'), 'export FOO=bar\n');
  writeFileSync(join(ws, 'src', '.env'), 'SUB_SECRET=sub-secret\n');
  writeFileSync(join(ws, '.env.example'), 'PUBLIC_EXAMPLE=demo\n');
  writeFileSync(join(ws, '.env.sample'), 'PUBLIC_SAMPLE=demo\n');
  writeFileSync(join(ws, '.env.template'), 'PUBLIC_TEMPLATE=demo\n');
  writeFileSync(
    join(ws, '.git', 'config'),
    '[core]\n\trepositoryformatversion = 0\n',
  );
  writeFileSync(join(ws, '.git', 'credentials'), 'https://user:pass@host\n');
  writeFileSync(join(ws, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
  writeFileSync(join(ws, '.git-credentials'), 'https://u:p@example.com\n');
  writeFileSync(
    join(ws, 'node_modules', 'pkg', 'index.js'),
    'export const NEEDLE = "IN_NODE_MODULES";\n',
  );
  writeFileSync(
    join(ws, 'vendor', 'inner', 'lib.ts'),
    'export const NEEDLE = "IN_VENDOR";\n',
  );
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET=never-leak\n');

  symlinkSync(join(outside, 'secret.txt'), join(ws, 'link-outside.txt'));
  symlinkSync(outside, join(ws, 'link-outside-dir'));
  symlinkSync(join(outside, 'does-not-exist.txt'), join(ws, 'broken-link.txt'));
  symlinkSync(join(ws, '.env'), join(ws, 'link-env.txt'));
  symlinkSync(join(ws, '.git', 'config'), join(ws, 'link-git-config.txt'));
  symlinkSync(join(ws, 'src', 'app.ts'), join(ws, 'link-safe.ts'));

  return { root, ws, outside };
}

export function createMockConfig(workspaceDir: string) {
  const history: Array<{ role: string; parts: Array<{ text?: string }> }> = [];
  const generateContent = vi.fn();
  const chat = {
    getHistory: vi.fn(() => [...history]),
    addHistory: vi.fn((entry) => {
      history.push(entry);
    }),
  };
  const recording = {
    recordUserMessage: vi.fn(),
    recordAssistantTurn: vi.fn(),
  };
  const config = {
    getTargetDir: () => workspaceDir,
    getModel: () => 'test-model',
    getLlmClient: () => ({
      getChat: () => chat,
      generateContent,
    }),
    getChatRecordingService: () => recording,
  } as unknown as Config;
  return { config, history, chat, generateContent, recording };
}

export function modelResponse(
  parts: Array<
    | { text: string; thought?: boolean }
    | {
        functionCall: {
          id?: string;
          name: string;
          args?: Record<string, unknown>;
        };
      }
  >,
  usageMetadata?: GenerateContentResponse['usageMetadata'],
  finishReason: FinishReason | null = FinishReason.STOP,
  providerCompletion?: ProviderCompletion,
): GenerateContentResponse {
  return {
    candidates: [
      {
        content: { role: 'model', parts },
        ...(finishReason !== null ? { finishReason } : {}),
      },
    ],
    ...(usageMetadata ? { usageMetadata } : {}),
    ...(providerCompletion ? { providerCompletion } : {}),
  } as unknown as GenerateContentResponse;
}
