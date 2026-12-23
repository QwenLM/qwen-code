/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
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
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  executeRestrictedReadOnlyTool,
  isSensitiveWorkspacePath,
  RESTRICTED_READONLY_LIMITS,
  RESTRICTED_READONLY_TOOL_NAMES,
  runReadOnlyWorkspacePrompt,
} from './restricted-readonly-tools.js';
import type { RestrictedTurnCapture } from './tool-ceiling.js';

function createWorkspaceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'ro-tools-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(join(ws, 'src', 'nested'), { recursive: true });
  mkdirSync(join(ws, '.github', 'workflows'), { recursive: true });
  mkdirSync(join(ws, '.git', 'hooks'), { recursive: true });
  mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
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
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET=never-leak\n');

  symlinkSync(join(outside, 'secret.txt'), join(ws, 'link-outside.txt'));
  symlinkSync(outside, join(ws, 'link-outside-dir'));
  symlinkSync(join(outside, 'does-not-exist.txt'), join(ws, 'broken-link.txt'));
  symlinkSync(join(ws, '.env'), join(ws, 'link-env.txt'));
  symlinkSync(join(ws, '.git', 'config'), join(ws, 'link-git-config.txt'));
  symlinkSync(join(ws, 'src', 'app.ts'), join(ws, 'link-safe.ts'));

  return { root, ws, outside };
}

function createMockConfig(workspaceDir: string) {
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

function modelResponse(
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

describe('restricted read-only workspace tools', () => {
  it('supports read_file, list_directory, glob and grep_search inside the workspace', () => {
    const { ws } = createWorkspaceFixture();

    const readWhole = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', { path: 'README.md' }),
    );
    expect(readWhole).toEqual({
      path: 'README.md',
      totalLines: 3,
      startLine: 1,
      endLine: 3,
      content: '# Sample\nline 2\nline 3',
    });

    const readPaged = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', {
        file_path: join(ws, 'src', 'app.ts'),
        offset: 1,
        limit: 2,
      }),
    );
    expect(readPaged).toEqual({
      path: 'src/app.ts',
      totalLines: 4,
      startLine: 2,
      endLine: 3,
      content: 'export function greet(name: string) {\n  return `hi ${name}`;',
    });

    // Safe env templates, .gitignore, .github, in-workspace symlinks and empty files remain readable.
    for (const allowed of [
      '.env.example',
      '.env.sample',
      '.env.template',
      '.gitignore',
      '.github/workflows/ci.yml',
      'link-safe.ts',
    ]) {
      const res = JSON.parse(
        executeRestrictedReadOnlyTool(ws, 'read_file', { path: allowed }),
      );
      expect(res.error).toBeUndefined();
      expect(res.content.length).toBeGreaterThan(0);
    }

    const empty = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', { path: 'src/empty.txt' }),
    );
    expect(empty).toMatchObject({
      path: 'src/empty.txt',
      totalLines: 0,
      content: '',
    });

    const missing = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', {
        path: 'src/nonexistent.ts',
      }),
    );
    expect(missing).toEqual({
      error: 'File not found',
      path: 'src/nonexistent.ts',
    });

    const binary = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', {
        path: 'src/binary.bin',
      }),
    );
    expect(binary).toEqual({
      path: 'src/binary.bin',
      skipped: true,
      reason: 'Binary file skipped',
    });

    const listed = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'list_directory', {}),
    );
    const names = listed.entries.map((e: { name: string }) => e.name);
    expect(names).toContain('README.md');
    expect(names).toContain('src');
    expect(names).toContain('.env.example');
    expect(names).toContain('link-safe.ts');
    expect(names).not.toContain('.env');
    expect(names).not.toContain('.env.local');
    expect(names).not.toContain('.env.production');
    expect(names).not.toContain('.git');
    expect(names).not.toContain('link-outside.txt');
    expect(names).not.toContain('link-outside-dir');
    expect(names).not.toContain('link-env.txt');
    expect(names).not.toContain('link-git-config.txt');
    expect(names).not.toContain('broken-link.txt');

    const globbed = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '**/*.ts' }),
    );
    expect(globbed.files).toEqual(['src/app.ts', 'src/nested/util.ts']);

    const globbedEnv = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '.env*' }),
    );
    expect(globbedEnv.files).toEqual([
      '.env.example',
      '.env.sample',
      '.env.template',
    ]);

    const grepped = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'FIND_ME_42|SECRET',
      }),
    );
    expect(grepped.matches).toEqual([
      {
        path: 'src/nested/util.ts',
        line: 1,
        text: 'export const NEEDLE = "FIND_ME_42";',
      },
    ]);
    expect(grepped.skippedBinaryFiles).toBeGreaterThanOrEqual(1);

    const greppedFiltered = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'VERSION',
        path: 'src',
        glob: '*.ts',
      }),
    );
    expect(greppedFiltered.matches).toEqual([
      {
        path: 'src/app.ts',
        line: 1,
        text: 'export const VERSION = "1.2.3";',
      },
    ]);

    const greppedSingleFile = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'greet',
        path: 'src/app.ts',
      }),
    );
    expect(greppedSingleFile.matches).toHaveLength(1);
  });

  it('rejects path traversal, out-of-workspace absolute paths, symlink escapes, sensitive files and FIFOs', () => {
    const { ws, outside } = createWorkspaceFixture();

    const deniedReadPaths = [
      '../outside/secret.txt',
      'src/../../outside/secret.txt',
      join(outside, 'secret.txt'),
      '/etc/passwd',
      'link-outside.txt',
      'link-outside-dir/secret.txt',
      'link-outside-dir/does-not-exist.txt',
      'broken-link.txt',
      '.env',
      '.ENV',
      '.env.local',
      '.env.production',
      '.envrc',
      'src/.env',
      'src/../.env',
      'link-env.txt',
      '.git',
      '.git/config',
      '.git/credentials',
      '.git/hooks/pre-commit',
      '.git-credentials',
      'link-git-config.txt',
      'src\0app.ts',
    ];

    for (const denied of deniedReadPaths) {
      expect(
        () => executeRestrictedReadOnlyTool(ws, 'read_file', { path: denied }),
        `read_file should reject ${denied}`,
      ).toThrow();
    }

    for (const deniedDir of [
      '..',
      outside,
      'link-outside-dir',
      '.git',
      '.git/hooks',
    ]) {
      expect(
        () =>
          executeRestrictedReadOnlyTool(ws, 'list_directory', {
            path: deniedDir,
          }),
        `list_directory should reject ${deniedDir}`,
      ).toThrow();
      expect(
        () =>
          executeRestrictedReadOnlyTool(ws, 'glob', {
            pattern: '**/*',
            path: deniedDir,
          }),
        `glob should reject path ${deniedDir}`,
      ).toThrow();
      expect(
        () =>
          executeRestrictedReadOnlyTool(ws, 'grep_search', {
            pattern: '.*',
            path: deniedDir,
          }),
        `grep_search should reject path ${deniedDir}`,
      ).toThrow();
    }

    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '../*' }),
    ).toThrow();
    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '/etc/*' }),
    ).toThrow();
    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'a',
        glob: '../secret*',
      }),
    ).toThrow();

    if (process.platform === 'linux') {
      const fifoPath = join(ws, 'pipe.fifo');
      execFileSync('mkfifo', [fifoPath]);
      expect(() =>
        executeRestrictedReadOnlyTool(ws, 'read_file', { path: 'pipe.fifo' }),
      ).toThrow(/Non-regular/i);
    }

    expect(isSensitiveWorkspacePath('.env.example')).toBe(false);
    expect(isSensitiveWorkspacePath('.env.sample')).toBe(false);
    expect(isSensitiveWorkspacePath('.env.template')).toBe(false);
    expect(isSensitiveWorkspacePath('.env.example.local')).toBe(true);
    expect(isSensitiveWorkspacePath('nested/.git/config')).toBe(true);
  });

  it('skips oversized directories during glob/grep and truncates oversized list_directory', () => {
    const { ws } = createWorkspaceFixture();
    const hugeDir = join(ws, 'huge');
    mkdirSync(hugeDir);
    for (let i = 0; i < RESTRICTED_READONLY_LIMITS.maxDirScanEntries + 5; i++) {
      writeFileSync(join(hugeDir, `f-${i}.txt`), 'MARKER\n');
    }

    const globRes = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '**/*.txt' }),
    );
    expect(globRes.skippedLargeDirs).toBe(1);
    expect(globRes.truncated).toBe(true);
    expect(globRes.files.some((f: string) => f.startsWith('huge/'))).toBe(
      false,
    );

    const grepRes = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', { pattern: 'MARKER' }),
    );
    expect(grepRes.skippedLargeDirs).toBe(1);
    expect(grepRes.matches).toEqual([]);

    const listRes = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'list_directory', { path: 'huge' }),
    );
    expect(listRes.truncated).toBe(true);
    expect(listRes.entries).toHaveLength(
      RESTRICTED_READONLY_LIMITS.maxDirEntries,
    );
  });

  it('skips vendor directories even when addressed explicitly by path', () => {
    const { ws } = createWorkspaceFixture();
    const globResult = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', {
        pattern: '**/*',
        path: 'node_modules',
      }),
    );
    expect(globResult.files).toEqual([]);
    const grepResult = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'IN_NODE_MODULES',
        path: 'node_modules/pkg',
      }),
    );
    expect(grepResult.matches).toEqual([]);
  });

  it('distinguishes an exact grep match cap from cross-file truncation', () => {
    const { ws } = createWorkspaceFixture();
    const matchingLines = Array.from(
      { length: RESTRICTED_READONLY_LIMITS.maxGrepMatches },
      (_, i) => `LIMIT_HIT line ${i + 1}`,
    ).join('\n');
    writeFileSync(join(ws, 'a.txt'), `${matchingLines}\n`);
    writeFileSync(join(ws, 'b.txt'), 'no match\n');

    const exact = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'LIMIT_HIT',
      }),
    );
    expect(exact.matches).toHaveLength(
      RESTRICTED_READONLY_LIMITS.maxGrepMatches,
    );
    expect(exact.truncated).toBe(false);

    writeFileSync(join(ws, 'b.txt'), 'LIMIT_HIT extra\n');
    const overflow = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'LIMIT_HIT',
      }),
    );
    expect(overflow.matches).toHaveLength(
      RESTRICTED_READONLY_LIMITS.maxGrepMatches,
    );
    expect(
      overflow.matches.every(
        (match: { path: string }) => match.path === 'a.txt',
      ),
    ).toBe(true);
    expect(overflow.truncated).toBe(true);
  });

  it('rejects single files exceeding 64 KiB on read_file while skipping them in grep_search', () => {
    const { ws } = createWorkspaceFixture();
    writeFileSync(
      join(ws, 'oversized.txt'),
      'A'.repeat(RESTRICTED_READONLY_LIMITS.maxFileBytes + 1),
    );

    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'read_file', { path: 'oversized.txt' }),
    ).toThrow(/size limit/i);

    const grepRes = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', { pattern: 'AAA' }),
    );
    expect(grepRes.skippedLargeFiles).toBe(1);
    expect(grepRes.matches).toEqual([]);
  });

  it('runs a multi-step read-only investigation loop and commits only clean plain-text history', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const emitted: string[] = [];
    const capture: RestrictedTurnCapture = {
      promptId: 'daemon-prompt-1',
      ceiling: 'read-only-workspace',
      turnId: 'native-turn-1',
    };

    generateContent
      .mockResolvedValueOnce(
        modelResponse(
          [
            {
              functionCall: {
                id: 'c1',
                name: 'glob',
                args: { pattern: 'src/**/*.ts' },
              },
            },
            {
              functionCall: {
                id: 'c2',
                name: 'grep_search',
                args: { pattern: 'FIND_ME_42' },
              },
            },
          ],
          {
            promptTokenCount: 100,
            candidatesTokenCount: 20,
            totalTokenCount: 120,
          },
        ),
      )
      .mockResolvedValueOnce(
        modelResponse(
          [
            {
              functionCall: {
                id: 'c3',
                name: 'read_file',
                args: { path: 'src/nested/util.ts' },
              },
            },
          ],
          {
            promptTokenCount: 150,
            candidatesTokenCount: 15,
            totalTokenCount: 165,
          },
        ),
      )
      .mockResolvedValueOnce(
        modelResponse(
          [{ text: 'Found NEEDLE = FIND_ME_42 in src/nested/util.ts.' }],
          {
            promptTokenCount: 200,
            candidatesTokenCount: 30,
            totalTokenCount: 230,
          },
        ),
      );

    const response = await runReadOnlyWorkspacePrompt(
      config,
      'Locate NEEDLE in the repo.',
      'native-turn-1',
      new AbortController().signal,
      async (text) => {
        emitted.push(text);
      },
      capture,
    );

    expect(response).toEqual({ stopReason: 'end_turn' });
    expect(capture.generated).toBe(true);
    expect(emitted).toEqual([
      'Found NEEDLE = FIND_ME_42 in src/nested/util.ts.',
    ]);
    expect(generateContent).toHaveBeenCalledTimes(3);

    // Every model call declares ONLY the 4 read-only workspace tools.
    for (const call of generateContent.mock.calls) {
      const tools = call[1].tools;
      expect(tools).toHaveLength(1);
      expect(
        tools[0].functionDeclarations.map((d: { name: string }) => d.name),
      ).toEqual([...RESTRICTED_READONLY_TOOL_NAMES]);
      expect(call[4]).toBe('native-turn-1');
    }

    // Committed chat history and transcript contain ONLY plain-text user + assistant pair.
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      role: 'user',
      parts: [{ text: 'Locate NEEDLE in the repo.' }],
    });
    expect(history[1]).toEqual({
      role: 'model',
      parts: [{ text: 'Found NEEDLE = FIND_ME_42 in src/nested/util.ts.' }],
    });
    expect(recording.recordUserMessage).toHaveBeenCalledWith(
      [{ text: 'Locate NEEDLE in the repo.' }],
      undefined,
      undefined,
      'native-turn-1',
    );
    expect(recording.recordAssistantTurn).toHaveBeenCalledWith({
      model: 'test-model',
      message: [{ text: 'Found NEEDLE = FIND_ME_42 in src/nested/util.ts.' }],
      tokens: expect.objectContaining({
        promptTokenCount: 450,
        candidatesTokenCount: 65,
        totalTokenCount: 515,
      }),
    });
  });

  it('renames reused tool call ids across steps without stalling', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent } = createMockConfig(ws);
    const capture: RestrictedTurnCapture = {
      promptId: 'p-reuse',
      ceiling: 'read-only-workspace',
    };

    generateContent
      .mockResolvedValueOnce(
        modelResponse([
          {
            functionCall: {
              id: 'ro_1_0_1',
              name: 'list_directory',
              args: {},
            },
          },
        ]),
      )
      .mockResolvedValueOnce(
        modelResponse([
          {
            functionCall: {
              id: 'ro_1_0_1',
              name: 'read_file',
              args: { path: 'README.md' },
            },
          },
        ]),
      )
      .mockResolvedValueOnce(modelResponse([{ text: 'Done.' }]));

    const response = await runReadOnlyWorkspacePrompt(
      config,
      'Reuse a tool call id.',
      'turn-reuse',
      new AbortController().signal,
      async () => {},
      capture,
    );

    expect(response).toEqual({ stopReason: 'end_turn' });
    expect(capture.generated).toBe(true);
    expect(history).toHaveLength(2);
    const finalContents = generateContent.mock.calls[2]![0] as Array<{
      parts?: Array<{ functionCall?: { id?: string } }>;
    }>;
    const callIds = finalContents
      .flatMap((content) => content.parts ?? [])
      .flatMap((part) => (part.functionCall?.id ? [part.functionCall.id] : []));
    expect(callIds).toEqual(['ro_1_0_1', 'ro_1_0_2']);
  });

  it.each([
    [
      FinishReason.MAX_TOKENS,
      'The cause of the failure is',
      'MAX_TOKENS',
      undefined,
    ],
    [
      FinishReason.FINISH_REASON_UNSPECIFIED,
      'Throttling: TPM(1/1)',
      'FINISH_REASON_UNSPECIFIED',
      undefined,
    ],
    [null, 'missing finish reason', 'missing', undefined],
    [
      FinishReason.STOP,
      'coerced missing finish reason',
      'missing',
      { explicitFinishReason: false, toolCallOutput: false },
    ],
  ] as const)(
    'fails closed when the model response stops abnormally (%s) without committing history',
    async (finishReason, partialText, expectedReason, providerCompletion) => {
      const { ws } = createWorkspaceFixture();
      const { config, history, generateContent, recording } =
        createMockConfig(ws);
      const emitted: string[] = [];
      const capture: RestrictedTurnCapture = {
        promptId: 'p-truncated',
        ceiling: 'read-only-workspace',
      };

      generateContent
        .mockResolvedValueOnce(
          modelResponse(
            [
              {
                functionCall: {
                  id: 'c1',
                  name: 'read_file',
                  args: { path: 'README.md' },
                },
              },
            ],
            undefined,
            FinishReason.STOP,
          ),
        )
        .mockResolvedValueOnce(
          modelResponse(
            [{ text: partialText }],
            undefined,
            finishReason,
            providerCompletion,
          ),
        );

      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Diagnose the failing check.',
          'turn-truncated',
          new AbortController().signal,
          async (value) => {
            emitted.push(value);
          },
          capture,
        ),
      ).rejects.toMatchObject({
        code: -32000,
        message: expect.stringContaining(expectedReason),
      });
      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
      expect(emitted).toEqual([]);
      expect(recording.recordUserMessage).not.toHaveBeenCalled();
      expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
      expect(generateContent).toHaveBeenCalledTimes(2);
    },
  );

  it('fails closed when the provider reports legacy or secondary tool calls without converted parts', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const capture: RestrictedTurnCapture = {
      promptId: 'p-legacy-tool',
      ceiling: 'read-only-workspace',
    };
    generateContent.mockResolvedValueOnce(
      modelResponse(
        [{ text: 'ignored tool call' }],
        undefined,
        FinishReason.STOP,
        { explicitFinishReason: true, toolCallOutput: true },
      ),
    );

    await expect(
      runReadOnlyWorkspacePrompt(
        config,
        'Investigate',
        'turn-legacy-tool',
        new AbortController().signal,
        async () => {},
        capture,
      ),
    ).rejects.toMatchObject({
      code: -32000,
      message: expect.stringContaining('tool call'),
    });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
  });

  it('fails closed before executing tools when hidden tool-call output accompanies a valid primary call', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const emitted: string[] = [];
    const capture: RestrictedTurnCapture = {
      promptId: 'p-hidden-tool',
      ceiling: 'read-only-workspace',
    };
    generateContent.mockResolvedValueOnce(
      modelResponse(
        [
          {
            functionCall: {
              id: 'c1',
              name: 'read_file',
              args: { path: 'README.md' },
            },
          },
        ],
        undefined,
        FinishReason.STOP,
        {
          explicitFinishReason: true,
          toolCallOutput: true,
          hiddenToolCallOutput: true,
        },
      ),
    );

    await expect(
      runReadOnlyWorkspacePrompt(
        config,
        'Investigate',
        'turn-hidden-tool',
        new AbortController().signal,
        async (value) => {
          emitted.push(value);
        },
        capture,
      ),
    ).rejects.toMatchObject({
      code: -32000,
      message: expect.stringContaining('tool call'),
    });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(emitted).toEqual([]);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('fails closed before executing tools when tool-call arguments failed to parse', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const emitted: string[] = [];
    const capture: RestrictedTurnCapture = {
      promptId: 'p-unparsed-args',
      ceiling: 'read-only-workspace',
    };
    generateContent.mockResolvedValueOnce(
      modelResponse(
        [{ functionCall: { id: 'c1', name: 'list_directory', args: {} } }],
        undefined,
        FinishReason.STOP,
        {
          explicitFinishReason: true,
          toolCallOutput: true,
          unparsedToolCallArguments: true,
        },
      ),
    );

    await expect(
      runReadOnlyWorkspacePrompt(
        config,
        'Investigate',
        'turn-unparsed-args',
        new AbortController().signal,
        async (value) => {
          emitted.push(value);
        },
        capture,
      ),
    ).rejects.toMatchObject({
      code: -32000,
      message: expect.stringContaining('tool call'),
    });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(emitted).toEqual([]);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('rejects secondary native candidates with function calls', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const capture: RestrictedTurnCapture = {
      promptId: 'p-secondary-native',
      ceiling: 'read-only-workspace',
    };
    const responseWithSecondary = {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: 'primary text' }] },
          finishReason: FinishReason.STOP,
        },
        {
          content: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'c2',
                  name: 'read_file',
                  args: { path: 'README.md' },
                },
              },
            ],
          },
          finishReason: FinishReason.STOP,
        },
      ],
    } as unknown as GenerateContentResponse;
    generateContent.mockResolvedValueOnce(responseWithSecondary);

    await expect(
      runReadOnlyWorkspacePrompt(
        config,
        'Investigate',
        'turn-secondary-native',
        new AbortController().signal,
        async () => {},
        capture,
      ),
    ).rejects.toMatchObject({ code: -32000 });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it.each(['write_file', 'edit', 'run_shell_command', 'web_fetch'])(
    'fails closed immediately when model requests forbidden tool %s without committing history',
    async (forbiddenTool) => {
      const { ws } = createWorkspaceFixture();
      const { config, history, generateContent, recording } =
        createMockConfig(ws);
      const capture: RestrictedTurnCapture = {
        promptId: 'daemon-prompt-2',
        ceiling: 'read-only-workspace',
      };

      // Even when batched with a valid read_file call, the entire batch fails closed.
      generateContent.mockResolvedValueOnce(
        modelResponse([
          {
            functionCall: {
              id: 'c1',
              name: 'read_file',
              args: { path: 'README.md' },
            },
          },
          {
            functionCall: {
              id: 'c2',
              name: forbiddenTool,
              args: { command: 'id' },
            },
          },
        ]),
      );

      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Investigate',
          'native-turn-2',
          new AbortController().signal,
          async () => {},
          capture,
        ),
      ).rejects.toMatchObject({ code: -32000 });

      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
      expect(recording.recordUserMessage).not.toHaveBeenCalled();
      expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
    },
  );

  it('fails closed when iteration limit, per-step call limit or cumulative byte limit is exceeded', async () => {
    const { ws } = createWorkspaceFixture();

    // 1. Iteration limit exceeded (maxIterations + 1 tool responses)
    {
      const { config, history, generateContent } = createMockConfig(ws);
      const capture: RestrictedTurnCapture = {
        promptId: 'p-iter',
        ceiling: 'read-only-workspace',
      };
      for (let i = 0; i <= RESTRICTED_READONLY_LIMITS.maxIterations; i++) {
        generateContent.mockResolvedValueOnce(
          modelResponse([
            {
              functionCall: {
                id: `iter-${i}`,
                name: 'list_directory',
                args: {},
              },
            },
          ]),
        );
      }
      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Loop forever',
          'turn-iter',
          new AbortController().signal,
          async () => {},
          capture,
        ),
      ).rejects.toThrow(/iteration limit/i);
      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
    }

    // 2. Tool calls per response exceeded (> maxToolCallsPerStep)
    {
      const { config, history, generateContent } = createMockConfig(ws);
      const capture: RestrictedTurnCapture = {
        promptId: 'p-calls',
        ceiling: 'read-only-workspace',
      };
      const tooManyCalls = Array.from(
        { length: RESTRICTED_READONLY_LIMITS.maxToolCallsPerStep + 1 },
        (_, i) => ({
          functionCall: {
            id: `call-${i}`,
            name: 'read_file',
            args: { path: 'README.md' },
          },
        }),
      );
      generateContent.mockResolvedValueOnce(modelResponse(tooManyCalls));
      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Too many parallel calls',
          'turn-calls',
          new AbortController().signal,
          async () => {},
          capture,
        ),
      ).rejects.toThrow(/call count/i);
      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
    }

    // 3. Cumulative tool result bytes exceeded (> 256 KiB across valid <= 64 KiB files)
    {
      const chunkBytes = 60 * 1024;
      for (let i = 0; i < 5; i++) {
        writeFileSync(join(ws, `chunk-${i}.txt`), 'x'.repeat(chunkBytes));
      }
      const { config, history, generateContent } = createMockConfig(ws);
      const capture: RestrictedTurnCapture = {
        promptId: 'p-bytes',
        ceiling: 'read-only-workspace',
      };
      generateContent.mockResolvedValueOnce(
        modelResponse(
          Array.from({ length: 5 }, (_, i) => ({
            functionCall: {
              id: `chunk-${i}`,
              name: 'read_file',
              args: { path: `chunk-${i}.txt` },
            },
          })),
        ),
      );
      await expect(
        runReadOnlyWorkspacePrompt(
          config,
          'Read too much',
          'turn-bytes',
          new AbortController().signal,
          async () => {},
          capture,
        ),
      ).rejects.toThrow(/cumulative tool result byte limit/i);
      expect(capture.generated).toBeUndefined();
      expect(history).toHaveLength(0);
    }
  });

  it('cancels cleanly mid-loop without polluting history or recording', async () => {
    const { ws } = createWorkspaceFixture();
    const { config, history, generateContent, recording } =
      createMockConfig(ws);
    const controller = new AbortController();
    const capture: RestrictedTurnCapture = {
      promptId: 'p-cancel',
      ceiling: 'read-only-workspace',
    };

    generateContent
      .mockResolvedValueOnce(
        modelResponse([
          {
            functionCall: {
              id: 'c1',
              name: 'read_file',
              args: { path: 'README.md' },
            },
          },
        ]),
      )
      .mockImplementationOnce(async () => {
        controller.abort();
        return modelResponse([{ text: 'late answer' }]);
      });

    const res = await runReadOnlyWorkspacePrompt(
      config,
      'Investigate then cancel',
      'turn-cancel',
      controller.signal,
      async () => {},
      capture,
    );

    expect(res).toEqual({ stopReason: 'cancelled' });
    expect(capture.generated).toBeUndefined();
    expect(history).toHaveLength(0);
    expect(recording.recordUserMessage).not.toHaveBeenCalled();
    expect(recording.recordAssistantTurn).not.toHaveBeenCalled();
  });
});
