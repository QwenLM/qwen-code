/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content, Part } from '@google/genai';
import type { Config } from '../config/config.js';
import {
  CompactionRereadGuard,
  DEFAULT_MAX_REMINDERS_PER_TURN,
  DEFAULT_MIN_SIZE_MICROCOMPACTIONS,
  DEFAULT_REREAD_AFTER_EVICTION_THRESHOLD,
  resolveEffectiveContextWindowTokens,
} from './compaction-reread-guard.js';

function modelCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
): Content {
  return {
    role: 'model',
    parts: [{ functionCall: { id, name, args } }],
  };
}

function bridgedModelCall(
  id: string,
  targetName: string,
  targetArgs: Record<string, unknown>,
): Content {
  return {
    role: 'model',
    parts: [
      {
        functionCall: {
          id,
          name: 'tool_call',
          args: { name: targetName, arguments: targetArgs },
        },
      },
    ],
  };
}

function okResponse(id: string, name = 'read_file'): Part {
  return {
    functionResponse: { id, name, response: { output: 'content' } },
  };
}

function errResponse(id: string, name = 'read_file'): Part {
  return {
    functionResponse: { id, name, response: { error: 'ENOENT' } },
  };
}

describe('CompactionRereadGuard', () => {
  it('stays silent when fewer than 2 size microcompactions have occurred', () => {
    const guard = new CompactionRereadGuard();
    const file = '/repo/src/autofix-pr.ts';
    guard.recordSizeMicrocompaction([file]);

    const history: Content[] = [];
    for (let i = 0; i < 6; i++) {
      const id = `r${i}`;
      history.push(modelCall(id, 'read_file', { file_path: file }));
      expect(
        guard.observeToolResultParts(history, [okResponse(id)]),
      ).toBeNull();
    }
  });

  it('emits a single soft reminder once size microcompactions >= 2 and post-eviction re-reads reach 4', () => {
    const guard = new CompactionRereadGuard();
    const file = '/repo/src/autofix-pr.ts';

    guard.recordSizeMicrocompaction([file]);
    guard.recordSizeMicrocompaction([file]);

    const history: Content[] = [];
    for (let i = 1; i < DEFAULT_REREAD_AFTER_EVICTION_THRESHOLD; i++) {
      const id = `r${i}`;
      history.push(modelCall(id, 'read_file', { file_path: file }));
      expect(
        guard.observeToolResultParts(history, [okResponse(id)]),
      ).toBeNull();
    }

    const triggerId = `r${DEFAULT_REREAD_AFTER_EVICTION_THRESHOLD}`;
    history.push(modelCall(triggerId, 'read_file', { file_path: file }));
    const reminder = guard.observeToolResultParts(history, [
      okResponse(triggerId),
    ]);

    expect(reminder).not.toBeNull();
    expect(reminder).toContain('autofix-pr.ts');
    expect(reminder).toContain(`(${DEFAULT_MIN_SIZE_MICROCOMPACTIONS} times)`);
    expect(reminder).toContain(
      `re-read ${DEFAULT_REREAD_AFTER_EVICTION_THRESHOLD} times since eviction`,
    );
  });

  it('ignores reads of files that were never evicted and ignores error responses', () => {
    const guard = new CompactionRereadGuard();
    const evicted = '/repo/src/evicted.ts';
    const untouched = '/repo/src/untouched.ts';
    guard.recordSizeMicrocompaction([evicted]);
    guard.recordSizeMicrocompaction([evicted]);

    const history: Content[] = [];
    for (let i = 0; i < 6; i++) {
      const uId = `u${i}`;
      history.push(modelCall(uId, 'read_file', { file_path: untouched }));
      expect(
        guard.observeToolResultParts(history, [okResponse(uId)]),
      ).toBeNull();

      const eId = `e${i}`;
      history.push(modelCall(eId, 'read_file', { file_path: evicted }));
      expect(
        guard.observeToolResultParts(history, [errResponse(eId)]),
      ).toBeNull();
    }
  });

  it('supports bridged tool_call read_file invocations and path normalization', () => {
    const guard = new CompactionRereadGuard();
    guard.recordSizeMicrocompaction(['/repo/src/core/../autofix-pr.ts']);
    guard.recordSizeMicrocompaction(['/repo/src/autofix-pr.ts']);

    const history: Content[] = [];
    const batchParts: Part[] = [];
    for (let i = 0; i < 4; i++) {
      const id = `b${i}`;
      history.push(
        bridgedModelCall(id, 'read_file', {
          file_path: '/repo/src/autofix-pr.ts',
        }),
      );
      batchParts.push(okResponse(id, 'tool_call'));
    }

    const reminder = guard.observeToolResultParts(history, batchParts);
    expect(reminder).not.toBeNull();
    expect(reminder).toContain('autofix-pr.ts');
    expect(reminder).toContain('re-read 4 times since eviction');
  });

  it('merges multiple thrashing files in one batch into a single reminder', () => {
    const guard = new CompactionRereadGuard();
    const fileA = '/repo/a.ts';
    const fileB = '/repo/b.ts';
    guard.recordSizeMicrocompaction([fileA, fileB]);
    guard.recordSizeMicrocompaction([fileA, fileB]);

    const history: Content[] = [];
    const batch: Part[] = [];
    for (let i = 0; i < 4; i++) {
      history.push(
        modelCall(`a${i}`, 'read_file', { file_path: fileA }),
        modelCall(`b${i}`, 'read_file', { file_path: fileB }),
      );
      batch.push(okResponse(`a${i}`), okResponse(`b${i}`));
    }

    const reminder = guard.observeToolResultParts(history, batch);
    expect(reminder).not.toBeNull();
    expect(reminder).toContain('`a.ts` (re-read 4 times since eviction)');
    expect(reminder).toContain('`b.ts` (re-read 4 times since eviction)');
    expect(reminder).toContain('same files');
  });

  it('enforces cooldown between reminders and caps reminders per turn', () => {
    const guard = new CompactionRereadGuard();
    const file = '/repo/src/loop.ts';
    guard.recordSizeMicrocompaction([file]);
    guard.recordSizeMicrocompaction([file]);

    const history: Content[] = [];
    const emittedAt: number[] = [];

    for (let count = 1; count <= 14; count++) {
      const id = `c${count}`;
      history.push(modelCall(id, 'read_file', { file_path: file }));
      const reminder = guard.observeToolResultParts(history, [okResponse(id)]);
      if (reminder) {
        emittedAt.push(count);
      }
    }

    expect(emittedAt).toEqual([4, 8]);
    expect(emittedAt).toHaveLength(DEFAULT_MAX_REMINDERS_PER_TURN);
  });

  it('resets tracking for a file when edit or write_file makes forward progress', () => {
    const guard = new CompactionRereadGuard();
    const file = '/repo/src/target.ts';
    guard.recordSizeMicrocompaction([file]);
    guard.recordSizeMicrocompaction([file]);

    const history: Content[] = [];
    for (let i = 1; i <= 3; i++) {
      history.push(modelCall(`r${i}`, 'read_file', { file_path: file }));
      expect(
        guard.observeToolResultParts(history, [okResponse(`r${i}`)]),
      ).toBeNull();
    }

    // Editing the file clears its thrash state.
    history.push(modelCall('ed1', 'edit', { file_path: file }));
    expect(
      guard.observeToolResultParts(history, [okResponse('ed1', 'edit')]),
    ).toBeNull();

    // Subsequent verification reads do not trigger because the file is no longer considered evicted.
    for (let i = 4; i <= 8; i++) {
      history.push(modelCall(`r${i}`, 'read_file', { file_path: file }));
      expect(
        guard.observeToolResultParts(history, [okResponse(`r${i}`)]),
      ).toBeNull();
    }
  });

  it('fails closed when a reused call_id maps to different file paths', () => {
    const guard = new CompactionRereadGuard();
    const file = '/repo/src/a.ts';
    guard.recordSizeMicrocompaction([file]);
    guard.recordSizeMicrocompaction([file]);

    const history: Content[] = [
      modelCall('dup', 'read_file', { file_path: file }),
      modelCall('dup', 'read_file', { file_path: '/repo/src/other.ts' }),
    ];

    for (let i = 0; i < 6; i++) {
      expect(
        guard.observeToolResultParts(history, [okResponse('dup')]),
      ).toBeNull();
    }
  });
});

describe('resolveEffectiveContextWindowTokens', () => {
  function configStub(overrides: {
    model?: string;
    contextWindowSize?: number;
    autoCompactTokenLimit?: number;
  }): Config {
    return {
      getModel: () => overrides.model ?? 'qwen3-coder-plus',
      getContentGeneratorConfig: () => ({
        contextWindowSize: overrides.contextWindowSize,
      }),
      autoCompactTokenLimit: overrides.autoCompactTokenLimit,
    } as unknown as Config;
  }

  it('returns the configured positive window for the base model', () => {
    expect(
      resolveEffectiveContextWindowTokens(
        configStub({ contextWindowSize: 1_000_000 }),
      ),
    ).toBe(1_000_000);
  });

  it('falls back to tokenLimit when configured window is missing or non-positive', () => {
    expect(resolveEffectiveContextWindowTokens(configStub({}))).toBe(1_000_000);
    expect(
      resolveEffectiveContextWindowTokens(configStub({ contextWindowSize: 0 })),
    ).toBe(1_000_000);
    expect(
      resolveEffectiveContextWindowTokens(
        configStub({ contextWindowSize: -10 }),
      ),
    ).toBe(1_000_000);
    expect(
      resolveEffectiveContextWindowTokens(
        configStub({ contextWindowSize: Number.NaN }),
      ),
    ).toBe(1_000_000);
  });

  it('uses the modelOverride window instead of the primary configured window', () => {
    expect(
      resolveEffectiveContextWindowTokens(
        configStub({ contextWindowSize: 1_000_000 }),
        'gpt-4o',
      ),
    ).toBe(131_072);
  });

  it('strips runtime snapshot prefixes when looking up the model window', () => {
    expect(
      resolveEffectiveContextWindowTokens(
        configStub({ model: '$runtime|openai|qwen3-coder-plus' }),
      ),
    ).toBe(1_000_000);
  });

  it('clamps the effective window by a positive autoCompactTokenLimit', () => {
    expect(
      resolveEffectiveContextWindowTokens(
        configStub({
          contextWindowSize: 1_000_000,
          autoCompactTokenLimit: 200_000,
        }),
      ),
    ).toBe(200_000);
  });
});
