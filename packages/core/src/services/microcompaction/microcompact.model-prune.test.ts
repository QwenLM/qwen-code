/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, afterEach } from 'vitest';
import type { Content, Part } from '@google/genai';
import type { ClearContextOnIdleSettings } from '../../config/config.js';
import { setToolOutputRecovery } from '../../tools/tool-output-recovery.js';

import {
  collectMicrocompactionEdits,
  formatMicrocompactionLog,
  formatPrunedToolResultSummary,
  isPrunedToolResultPlaceholder,
  MAX_PRUNED_SUMMARY_CHARS,
  microcompactHistory,
  MICROCOMPACT_CLEARED_MESSAGE,
  MICROCOMPACT_PRUNED_PREFIX,
  replayMicrocompactionEdits,
} from './microcompact.js';

function clearEnv() {
  delete process.env['QWEN_MC_KEEP_RECENT'];
}

function makeUserMessage(text: string): Content {
  return { role: 'user', parts: [{ text }] };
}

function makeModelMessage(text: string): Content {
  return { role: 'model', parts: [{ text }] };
}

const DEFAULT_SETTINGS: ClearContextOnIdleSettings = {
  toolResultsThresholdMinutes: 5,
  toolResultsNumToKeep: 1,
};

describe('microcompactHistory — modelPrune trigger', () => {
  afterEach(clearEnv);

  const callWithId = (
    id: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Content => ({
    role: 'model',
    parts: [{ functionCall: { id, name, args } }],
  });

  const resultWithId = (
    id: string,
    name: string,
    output: string,
    extra?: {
      error?: string;
      parts?: Array<{ inlineData: { mimeType: string; data: string } }>;
    },
  ): Content => ({
    role: 'user',
    parts: [
      {
        functionResponse: {
          id,
          name,
          response: extra?.error ? { error: extra.error } : { output },
          ...(extra?.parts ? { parts: extra.parts } : {}),
        } as NonNullable<Part['functionResponse']>,
      },
    ],
  });

  it('normalizes summaries into a bounded single-line placeholder', () => {
    expect(formatPrunedToolResultSummary('  line1\n\tline2  ')).toBe(
      `${MICROCOMPACT_PRUNED_PREFIX} line1 line2`,
    );
    expect(formatPrunedToolResultSummary('   \n\t  ')).toBe('');

    const long = 'a'.repeat(MAX_PRUNED_SUMMARY_CHARS + 50);
    const formatted = formatPrunedToolResultSummary(long);
    expect(formatted.startsWith(`${MICROCOMPACT_PRUNED_PREFIX} `)).toBe(true);
    expect(formatted.endsWith('…')).toBe(true);
    expect(formatted.length).toBeLessThanOrEqual(
      MICROCOMPACT_PRUNED_PREFIX.length + 1 + MAX_PRUNED_SUMMARY_CHARS,
    );
    expect(isPrunedToolResultPlaceholder(formatted)).toBe(true);
    expect(
      isPrunedToolResultPlaceholder(`${MICROCOMPACT_PRUNED_PREFIX} a\nb`),
    ).toBe(false);
  });

  it('prunes a current-turn compactable tool result and leaves siblings untouched', () => {
    const junk = 'target/debug/fingerprint/abc '.repeat(400);
    const kept = 'src/app.ts:42: match';
    const history: Content[] = [
      makeUserMessage('find app entry'),
      callWithId('c1', 'grep_search'),
      resultWithId('c1', 'grep_search', junk),
      callWithId('c2', 'grep_search'),
      resultWithId('c2', 'grep_search', kept),
    ];

    const result = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: {
        callId: 'c1',
        summary: 'grep hit target/ fingerprints, irrelevant',
      },
    });

    expect(result.pruneRejection).toBeUndefined();
    expect(result.meta?.triggerReason).toBe('model');
    expect(result.meta?.prunedCallId).toBe('c1');
    expect(result.meta?.toolsCleared).toBe(1);
    expect(result.meta?.tokensSaved).toBeGreaterThan(0);
    expect(
      result.history[2]?.parts?.[0]?.functionResponse?.response?.['output'],
    ).toBe('[Pruned] grep hit target/ fingerprints, irrelevant');
    expect(
      result.history[4]?.parts?.[0]?.functionResponse?.response?.['output'],
    ).toBe(kept);
    expect(formatMicrocompactionLog(result.meta!)).toContain(
      '[MODEL-PRUNE MC]',
    );
    expect(formatMicrocompactionLog(result.meta!)).toContain('call_id=c1');
  });

  it('preserves earlier-turn cached prefix by rejecting results from previous turns', () => {
    const junk = 'x'.repeat(2000);
    const history: Content[] = [
      makeUserMessage('turn 1'),
      callWithId('c1', 'run_shell_command'),
      resultWithId('c1', 'run_shell_command', junk),
      makeModelMessage('turn 1 done'),
      makeUserMessage('turn 2'),
      callWithId('c2', 'run_shell_command'),
      resultWithId('c2', 'run_shell_command', junk),
    ];

    const rejected = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'c1', summary: 'old junk' },
    });
    expect(rejected.meta).toBeUndefined();
    expect(rejected.pruneRejection?.reason).toBe('outside_current_turn');
    expect(rejected.history).toBe(history);

    const currentTurn = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'c2', summary: 'current turn junk' },
    });
    expect(currentTurn.meta?.triggerReason).toBe('model');
    expect(
      currentTurn.history[6]?.parts?.[0]?.functionResponse?.response?.[
        'output'
      ],
    ).toBe('[Pruned] current turn junk');
  });

  it('treats a mixed user-input/tool-response message as the turn start', () => {
    const junk = 'x'.repeat(2000);
    const history: Content[] = [
      makeUserMessage('turn 1'),
      callWithId('c1', 'grep_search'),
      resultWithId('c1', 'grep_search', junk),
      makeModelMessage('turn 1 done'),
      {
        role: 'user',
        parts: [
          { text: 'turn 2' },
          {
            functionResponse: {
              id: 'c2',
              name: 'grep_search',
              response: { output: junk },
            },
          },
        ],
      },
    ];

    const rejected = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'c1', summary: 'old junk' },
    });
    expect(rejected.meta).toBeUndefined();
    expect(rejected.pruneRejection?.reason).toBe('outside_current_turn');
    expect(rejected.history).toBe(history);

    const currentTurn = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'c2', summary: 'current turn junk' },
    });
    expect(currentTurn.meta?.triggerReason).toBe('model');
    expect(currentTurn.meta?.prunedCallId).toBe('c2');
  });

  it('fails closed when no turn boundary is recognizable', () => {
    const history: Content[] = [
      callWithId('c1', 'grep_search'),
      resultWithId('c1', 'grep_search', 'x'.repeat(2000)),
    ];

    const result = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'c1', summary: 'no boundary' },
    });
    expect(result.meta).toBeUndefined();
    expect(result.pruneRejection?.reason).toBe('outside_current_turn');
    expect(result.history).toBe(history);
  });

  it('reports zero savings when the replacement estimates the same size', () => {
    // A 100-char output and a 99-char replacement both estimate 25 tokens.
    const summary = 's'.repeat(90);
    const history: Content[] = [
      makeUserMessage('run build'),
      callWithId('c1', 'run_shell_command'),
      resultWithId('c1', 'run_shell_command', 'z'.repeat(100)),
    ];

    const result = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'c1', summary },
    });

    expect(result.pruneRejection).toBeUndefined();
    expect(result.meta?.triggerReason).toBe('model');
    expect(result.meta?.toolsCleared).toBe(1);
    expect(result.meta?.tokensSaved).toBe(0);
    expect(
      result.history[2]?.parts?.[0]?.functionResponse?.response?.['output'],
    ).toBe(`${MICROCOMPACT_PRUNED_PREFIX} ${summary}`);
  });

  it('prunes a current-turn tool result with nested inline media even when text output is short', () => {
    const history: Content[] = [
      makeUserMessage('inspect image'),
      callWithId('img1', 'read_file', { file_path: '/repo/wrong.png' }),
      resultWithId('img1', 'read_file', '', {
        parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
      }),
    ];

    const result = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'img1', summary: 'wrong screenshot, irrelevant' },
    });
    expect(result.meta?.triggerReason).toBe('model');
    expect(result.meta?.tokensSaved).toBeGreaterThan(1000);
    expect(result.meta?.evictedReadPaths).toEqual(['/repo/wrong.png']);
    const prunedFnResp = result.history[2]?.parts?.[0]?.functionResponse as
      | (NonNullable<Part['functionResponse']> & { parts?: unknown })
      | undefined;
    expect(prunedFnResp?.response?.['output']).toBe(
      '[Pruned] wrong screenshot, irrelevant',
    );
    expect(prunedFnResp?.parts).toBeUndefined();
  });

  it('ignores intervening system-reminder entries when locating the current turn', () => {
    const junk = 'y'.repeat(1500);
    const history: Content[] = [
      makeUserMessage('turn 1'),
      callWithId('c1', 'grep_search'),
      resultWithId('c1', 'grep_search', junk),
      {
        role: 'user',
        parts: [
          { text: '<system-reminder>\nMCP tools updated\n</system-reminder>' },
        ],
      },
    ];

    const result = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'c1', summary: 'noisy search output' },
    });
    expect(result.meta?.triggerReason).toBe('model');
    expect(
      result.history[2]?.parts?.[0]?.functionResponse?.response?.['output'],
    ).toBe('[Pruned] noisy search output');
  });

  it('reports evicted read paths (#4239) and respects preserveReadFileResult', () => {
    const body = 'line\n'.repeat(500);
    const history: Content[] = [
      makeUserMessage('read files'),
      callWithId('r1', 'read_file', { file_path: '/repo/junk.log' }),
      resultWithId('r1', 'read_file', body),
      callWithId('r2', 'read_file', { file_path: '/repo/MEMORY.md' }),
      resultWithId('r2', 'read_file', body),
    ];

    const preserve = (filePath: string) => filePath.endsWith('MEMORY.md');

    const pruned = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'r1', summary: 'large build log, irrelevant' },
      preserveReadFileResult: preserve,
    });
    expect(pruned.meta?.evictedReadPaths).toEqual(['/repo/junk.log']);

    const protectedResult = microcompactHistory(
      history,
      null,
      DEFAULT_SETTINGS,
      {
        modelPrune: { callId: 'r2', summary: 'memory file' },
        preserveReadFileResult: preserve,
      },
    );
    expect(protectedResult.meta).toBeUndefined();
    expect(protectedResult.pruneRejection?.reason).toBe('protected');
  });

  it('resolves tool_call-bridged calls and allows pruning persisted-output stubs', () => {
    const stub =
      'Output too large (40000 chars). Saved full output to /tmp/out.txt\n' +
      'preview '.repeat(250);
    const stubResult = resultWithId('b1', 'tool_call', stub);
    setToolOutputRecovery(stubResult.parts![0]!, {
      persistedOutputFiles: ['/tmp/out.txt'],
    });
    const history: Content[] = [
      makeUserMessage('fetch page'),
      callWithId('b1', 'tool_call', {
        name: 'web_fetch',
        arguments: { url: 'https://example.com' },
      }),
      stubResult,
    ];

    const result = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'b1', summary: 'fetched wrong landing page' },
    });
    expect(result.meta?.triggerReason).toBe('model');
    expect(
      result.history[2]?.parts?.[0]?.functionResponse?.response?.['output'],
    ).toBe('[Pruned] fetched wrong landing page');
  });

  it('rejects non-compactable tools, errors, already-pruned results, and non-shrinking summaries', () => {
    const history: Content[] = [
      makeUserMessage('go'),
      callWithId('ask1', 'ask_user_question'),
      resultWithId('ask1', 'ask_user_question', 'long user answer '.repeat(50)),
      callWithId('err1', 'run_shell_command'),
      resultWithId('err1', 'run_shell_command', '', {
        error: 'command failed',
      }),
      callWithId('short1', 'run_shell_command'),
      resultWithId('short1', 'run_shell_command', 'ok'),
      callWithId('done1', 'grep_search'),
      resultWithId('done1', 'grep_search', '[Pruned] already replaced'),
    ];

    expect(
      microcompactHistory(history, null, DEFAULT_SETTINGS, {
        modelPrune: { callId: 'ask1', summary: 'nope' },
      }).pruneRejection?.reason,
    ).toBe('not_compactable');

    expect(
      microcompactHistory(history, null, DEFAULT_SETTINGS, {
        modelPrune: { callId: 'err1', summary: 'nope' },
      }).pruneRejection?.reason,
    ).toBe('error_response');

    expect(
      microcompactHistory(history, null, DEFAULT_SETTINGS, {
        modelPrune: { callId: 'short1', summary: 'this summary is longer' },
      }).pruneRejection?.reason,
    ).toBe('not_smaller');

    expect(
      microcompactHistory(history, null, DEFAULT_SETTINGS, {
        modelPrune: { callId: 'done1', summary: 'again' },
      }).pruneRejection?.reason,
    ).toBe('already_pruned');

    expect(
      microcompactHistory(history, null, DEFAULT_SETTINGS, {
        modelPrune: { callId: 'missing', summary: 'nope' },
      }).pruneRejection?.reason,
    ).toBe('not_found');
  });

  it('preserves model-pruned summaries across subsequent microcompaction and edit replay', () => {
    const history: Content[] = [
      makeUserMessage('search'),
      callWithId('c1', 'grep_search'),
      resultWithId('c1', 'grep_search', 'noise '.repeat(300)),
      callWithId('c2', 'grep_search'),
      resultWithId('c2', 'grep_search', 'older useful result '.repeat(100)),
      callWithId('c3', 'grep_search'),
      resultWithId('c3', 'grep_search', 'latest result'),
    ];

    const pruned = microcompactHistory(history, null, DEFAULT_SETTINGS, {
      modelPrune: { callId: 'c1', summary: 'grep hit build artifacts' },
    });
    expect(pruned.meta?.triggerReason).toBe('model');

    // Subsequent force microcompaction must not overwrite the model's summary
    const forced = microcompactHistory(
      pruned.history,
      null,
      { toolResultsThresholdMinutes: 60, toolResultsNumToKeep: 1 },
      { force: true },
    );
    expect(
      forced.history[2]?.parts?.[0]?.functionResponse?.response?.['output'],
    ).toBe('[Pruned] grep hit build artifacts');
    expect(
      forced.history[4]?.parts?.[0]?.functionResponse?.response?.['output'],
    ).toBe(MICROCOMPACT_CLEARED_MESSAGE);

    // Edit recording and replay preserve the custom summary on session resume
    const edits = collectMicrocompactionEdits(history, pruned.history);
    expect(edits).toEqual([
      {
        source: 'call:c1',
        occurrence: 0,
        kind: 'tool',
        replacementText: '[Pruned] grep hit build artifacts',
      },
    ]);

    const replayed = structuredClone(history);
    replayMicrocompactionEdits(replayed, edits);
    expect(
      replayed[2]?.parts?.[0]?.functionResponse?.response?.['output'],
    ).toBe('[Pruned] grep hit build artifacts');

    const malformedReplayed = structuredClone(history);
    replayMicrocompactionEdits(malformedReplayed, [
      {
        source: 'call:c1',
        occurrence: 0,
        kind: 'tool',
        replacementText: 'not a placeholder',
      },
    ]);
    expect(
      malformedReplayed[2]?.parts?.[0]?.functionResponse?.response?.['output'],
    ).toBe(MICROCOMPACT_CLEARED_MESSAGE);
  });

  it('truncates long astral summaries without splitting UTF-16 surrogate pairs', () => {
    for (const input of [
      `${'a'.repeat(MAX_PRUNED_SUMMARY_CHARS - 2)}😀${'b'.repeat(10)}`,
      '😀'.repeat(MAX_PRUNED_SUMMARY_CHARS),
    ]) {
      const formatted = formatPrunedToolResultSummary(input);
      expect(isPrunedToolResultPlaceholder(formatted)).toBe(true);
      expect(formatted.endsWith('…')).toBe(true);
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          formatted,
        ),
      ).toBe(false);
    }
  });
});
