/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import {
  DEFAULT_TOOL_RESULTS_SCALING_BASE_TOKENS,
  DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
  MAX_DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
  resolveDefaultToolResultsTotalCharsThreshold,
} from '../../config/clearContextDefaults.js';
import {
  collectMicrocompactionEdits,
  isClearedToolResultPlaceholder,
  microcompactHistory,
  MICROCOMPACT_CLEARED_MESSAGE,
  MICROCOMPACT_CLEARED_PREFIX,
  replayMicrocompactionEdits,
} from './microcompact.js';

const TWO_HOURS_AGO = Date.now() - 2 * 60 * 60 * 1000;

function readCall(id: string, args: Record<string, unknown>): Content {
  return {
    role: 'model',
    parts: [{ functionCall: { id, name: 'read_file', args } }],
  };
}

function readResult(id: string, output: string): Content {
  return {
    role: 'user',
    parts: [
      { functionResponse: { id, name: 'read_file', response: { output } } },
    ],
  };
}

function shellCall(id: string): Content {
  return {
    role: 'model',
    parts: [
      {
        functionCall: {
          id,
          name: 'run_shell_command',
          args: { command: 'ls' },
        },
      },
    ],
  };
}

function shellResult(id: string, output: string): Content {
  return {
    role: 'user',
    parts: [
      {
        functionResponse: {
          id,
          name: 'run_shell_command',
          response: { output },
        },
      },
    ],
  };
}

describe('resolveDefaultToolResultsTotalCharsThreshold', () => {
  it('keeps the 500,000 char baseline for omitted, invalid, or <= 256K windows', () => {
    expect(resolveDefaultToolResultsTotalCharsThreshold(undefined)).toBe(
      DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
    );
    expect(resolveDefaultToolResultsTotalCharsThreshold(Number.NaN)).toBe(
      DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
    );
    expect(
      resolveDefaultToolResultsTotalCharsThreshold(Number.POSITIVE_INFINITY),
    ).toBe(DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD);
    expect(resolveDefaultToolResultsTotalCharsThreshold(0)).toBe(
      DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
    );
    expect(resolveDefaultToolResultsTotalCharsThreshold(-100_000)).toBe(
      DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
    );
    expect(resolveDefaultToolResultsTotalCharsThreshold(131_072)).toBe(
      DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
    );
    expect(resolveDefaultToolResultsTotalCharsThreshold(200_000)).toBe(
      DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
    );
    expect(
      resolveDefaultToolResultsTotalCharsThreshold(
        DEFAULT_TOOL_RESULTS_SCALING_BASE_TOKENS,
      ),
    ).toBe(DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD);
  });

  it('scales linearly above 256K and caps at 2,000,000 chars', () => {
    expect(resolveDefaultToolResultsTotalCharsThreshold(524_288)).toBe(
      1_000_000,
    );
    expect(resolveDefaultToolResultsTotalCharsThreshold(1_000_000)).toBe(
      Math.round((500_000 * 1_000_000) / 262_144),
    );
    expect(resolveDefaultToolResultsTotalCharsThreshold(1_048_576)).toBe(
      MAX_DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
    );
    expect(resolveDefaultToolResultsTotalCharsThreshold(2_000_000)).toBe(
      MAX_DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
    );
  });
});

describe('microcompactHistory window-scaled default size threshold', () => {
  function buildToolHistory(count: number, charsEach: number): Content[] {
    const history: Content[] = [];
    for (let i = 0; i < count; i++) {
      history.push(
        shellCall(`s${i}`),
        shellResult(`s${i}`, 'X'.repeat(charsEach)),
      );
    }
    return history;
  }

  it('does not trigger at 700K chars on a 1M window when threshold is unconfigured, but triggers on 200K', () => {
    // 7 * 100K = 700K chars (> 500K baseline, well below ~1.91M scaled 1M threshold).
    const history = buildToolHistory(7, 100_000);
    const settings = {
      toolResultsThresholdMinutes: 60,
      toolResultsNumToKeep: 1,
    };

    const on200k = microcompactHistory(history, Date.now(), settings, {
      sizeOnly: true,
      contextWindowTokens: 200_000,
    });
    expect(on200k.meta?.triggerReason).toBe('size');
    expect(on200k.meta?.toolResultsTotalCharsThreshold).toBe(500_000);
    expect(on200k.meta?.toolsCleared).toBeGreaterThan(0);

    const on1m = microcompactHistory(history, Date.now(), settings, {
      sizeOnly: true,
      contextWindowTokens: 1_000_000,
    });
    expect(on1m.meta).toBeUndefined();
    expect(on1m.history).toBe(history);
  });

  it('triggers on a 1M window once cumulative tool chars exceed the scaled threshold and clears toward half', () => {
    // 10 * 210K = 2,100K chars (> 1,907,349 scaled threshold for 1M decimal window).
    const history = buildToolHistory(10, 210_000);
    const settings = {
      toolResultsThresholdMinutes: 60,
      toolResultsNumToKeep: 1,
    };

    const result = microcompactHistory(history, Date.now(), settings, {
      sizeOnly: true,
      contextWindowTokens: 1_000_000,
    });
    const expectedThreshold =
      resolveDefaultToolResultsTotalCharsThreshold(1_000_000);
    expect(result.meta?.triggerReason).toBe('size');
    expect(result.meta?.toolResultsTotalCharsThreshold).toBe(expectedThreshold);
    expect(result.meta?.toolResultsLowWatermark).toBe(
      Math.floor(expectedThreshold / 2),
    );
    expect(result.meta!.toolResultCharsAfter!).toBeLessThanOrEqual(
      Math.floor(expectedThreshold / 2),
    );
  });

  it('respects an explicit toolResultsTotalCharsThreshold even on a 1M window', () => {
    const history = buildToolHistory(6, 100_000); // 600K chars
    const explicitFixed = microcompactHistory(
      history,
      Date.now(),
      {
        toolResultsThresholdMinutes: 60,
        toolResultsNumToKeep: 1,
        toolResultsTotalCharsThreshold: 500_000,
      },
      {
        sizeOnly: true,
        contextWindowTokens: 1_000_000,
      },
    );
    expect(explicitFixed.meta?.triggerReason).toBe('size');
    expect(explicitFixed.meta?.toolResultsTotalCharsThreshold).toBe(500_000);

    const explicitDisabled = microcompactHistory(
      buildToolHistory(12, 200_000), // 2.4M chars
      Date.now(),
      {
        toolResultsThresholdMinutes: 60,
        toolResultsNumToKeep: 1,
        toolResultsTotalCharsThreshold: -1,
      },
      {
        sizeOnly: true,
        contextWindowTokens: 1_000_000,
      },
    );
    expect(explicitDisabled.meta).toBeUndefined();
  });

  it('keeps legacy negative toolResultsThresholdMinutes disabling size clearing on 1M windows', () => {
    const result = microcompactHistory(
      buildToolHistory(12, 200_000),
      Date.now(),
      {
        toolResultsThresholdMinutes: -1,
        toolResultsNumToKeep: 1,
      },
      {
        sizeOnly: true,
        contextWindowTokens: 1_000_000,
      },
    );
    expect(result.meta).toBeUndefined();
  });
});

describe('isClearedToolResultPlaceholder & read_file locating placeholders', () => {
  it('recognizes both the legacy bare placeholder and locating placeholders while rejecting invalid shapes', () => {
    expect(isClearedToolResultPlaceholder(MICROCOMPACT_CLEARED_MESSAGE)).toBe(
      true,
    );
    expect(
      isClearedToolResultPlaceholder(
        '[Old tool result content cleared: read_file autofix-pr.ts]',
      ),
    ).toBe(true);
    expect(
      isClearedToolResultPlaceholder(
        '[Old tool result content cleared: read_file autofix-pr.ts (lines 101-250)]',
      ),
    ).toBe(true);

    // Reject empty detail, missing bracket, embedded bracket, newlines, tabs, or oversized strings.
    expect(
      isClearedToolResultPlaceholder(`${MICROCOMPACT_CLEARED_PREFIX} ]`),
    ).toBe(false);
    expect(
      isClearedToolResultPlaceholder(`${MICROCOMPACT_CLEARED_PREFIX}    ]`),
    ).toBe(false);
    expect(
      isClearedToolResultPlaceholder(
        `${MICROCOMPACT_CLEARED_PREFIX} read_file a.ts`,
      ),
    ).toBe(false);
    expect(
      isClearedToolResultPlaceholder(
        `${MICROCOMPACT_CLEARED_PREFIX} read_file a]b.ts]`,
      ),
    ).toBe(false);
    expect(
      isClearedToolResultPlaceholder(
        `${MICROCOMPACT_CLEARED_PREFIX} read_file a.ts\nfake]`,
      ),
    ).toBe(false);
    expect(
      isClearedToolResultPlaceholder(
        `${MICROCOMPACT_CLEARED_PREFIX} read_file a.ts\tfake]`,
      ),
    ).toBe(false);
    expect(
      isClearedToolResultPlaceholder(
        `${MICROCOMPACT_CLEARED_PREFIX} ${'a'.repeat(300)}]`,
      ),
    ).toBe(false);
  });

  it('prefers the Showing lines header when formatting a cleared read_file placeholder', () => {
    const history: Content[] = [
      readCall('r1', {
        file_path: '/repo/packages/cli/src/autofix-pr.ts',
        offset: 0,
        limit: 500,
      }),
      readResult(
        'r1',
        'Showing lines 101-250 of 900 total lines.\n\n---\n\n' +
          'x'.repeat(200),
      ),
      shellCall('s1'),
      shellResult('s1', 'kept'),
    ];

    const result = microcompactHistory(history, TWO_HOURS_AGO, {
      toolResultsThresholdMinutes: 5,
      toolResultsNumToKeep: 1,
    });
    const output = result.history[1]!.parts![0]!.functionResponse!.response![
      'output'
    ] as string;
    expect(output).toBe(
      '[Old tool result content cleared: read_file autofix-pr.ts (lines 101-250)]',
    );
    expect(isClearedToolResultPlaceholder(output)).toBe(true);
  });

  it('derives line/page ranges from read_file args when no header is present', () => {
    const history: Content[] = [
      readCall('r-both', { file_path: '/proj/a.ts', offset: 10, limit: 25 }),
      readResult('r-both', 'body-a'),
      readCall('r-offset', { file_path: '/proj/b.ts', offset: 40 }),
      readResult('r-offset', 'body-b'),
      readCall('r-limit', { file_path: '/proj/c.ts', limit: 100 }),
      readResult('r-limit', 'body-c'),
      readCall('r-pages', { file_path: '/proj/spec.pdf', pages: '3-7' }),
      readResult('r-pages', 'body-pdf'),
      readCall('r-full', { file_path: 'C:\\work\\sub\\win.ts' }),
      readResult('r-full', 'body-win'),
      shellCall('kept'),
      shellResult('kept', 'latest'),
    ];

    const result = microcompactHistory(history, TWO_HOURS_AGO, {
      toolResultsThresholdMinutes: 5,
      toolResultsNumToKeep: 1,
    });
    const clearedOutputs = [1, 3, 5, 7, 9].map(
      (idx) =>
        result.history[idx]!.parts![0]!.functionResponse!.response!['output'],
    );
    expect(clearedOutputs).toEqual([
      '[Old tool result content cleared: read_file a.ts (lines 11-35)]',
      '[Old tool result content cleared: read_file b.ts (from line 41)]',
      '[Old tool result content cleared: read_file c.ts (lines 1-100)]',
      '[Old tool result content cleared: read_file spec.pdf (pages 3-7)]',
      '[Old tool result content cleared: read_file win.ts]',
    ]);
  });

  it('formats bridged tool_call read_file results and falls back to bare message on ambiguous reused ids', () => {
    const history: Content[] = [
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'bridge-1',
              name: 'tool_call',
              args: {
                name: 'read_file',
                arguments: {
                  file_path: '/repo/src/bridged.ts',
                  offset: 5,
                  limit: 10,
                },
              },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'bridge-1',
              name: 'tool_call',
              response: { output: 'bridged body' },
            },
          },
        ],
      },
      readCall('dup-id', { file_path: '/repo/first.ts' }),
      readResult('dup-id', 'first body'),
      readCall('dup-id', { file_path: '/repo/second.ts' }),
      readResult('dup-id', 'second body'),
      shellCall('kept'),
      shellResult('kept', 'kept shell'),
    ];

    const result = microcompactHistory(history, TWO_HOURS_AGO, {
      toolResultsThresholdMinutes: 5,
      toolResultsNumToKeep: 1,
    });
    expect(
      result.history[1]!.parts![0]!.functionResponse!.response!['output'],
    ).toBe(
      '[Old tool result content cleared: read_file bridged.ts (lines 6-15)]',
    );
    // Reused call id pointing to different paths fails closed to bare placeholder.
    expect(
      result.history[3]!.parts![0]!.functionResponse!.response!['output'],
    ).toBe(MICROCOMPACT_CLEARED_MESSAGE);
    expect(
      result.history[5]!.parts![0]!.functionResponse!.response!['output'],
    ).toBe(MICROCOMPACT_CLEARED_MESSAGE);
  });

  it('sanitizes adversarial file names and keeps locating placeholders idempotent (0 chars on re-run)', () => {
    const weirdPath = `/tmp/dir/evil]\n\t${'z'.repeat(120)}.ts`;
    const history: Content[] = [
      readCall('w1', { file_path: weirdPath }),
      readResult('w1', 'Y'.repeat(1_000)),
      shellCall('s1'),
      shellResult('s1', 'kept'),
    ];

    const first = microcompactHistory(
      history,
      Date.now(),
      {
        toolResultsThresholdMinutes: 60,
        toolResultsNumToKeep: 1,
        toolResultsTotalCharsThreshold: 500,
      },
      { sizeOnly: true },
    );
    const placeholder = first.history[1]!.parts![0]!.functionResponse!
      .response!['output'] as string;
    expect(
      placeholder.startsWith(`${MICROCOMPACT_CLEARED_PREFIX} read_file `),
    ).toBe(true);
    expect(isClearedToolResultPlaceholder(placeholder)).toBe(true);

    // A second size pass must count the locating placeholder as 0 chars and NOOP.
    const second = microcompactHistory(
      first.history,
      Date.now(),
      {
        toolResultsThresholdMinutes: 60,
        toolResultsNumToKeep: 1,
        toolResultsTotalCharsThreshold: 10,
      },
      { sizeOnly: true },
    );
    expect(second.meta).toBeUndefined();
    expect(second.history).toBe(first.history);
  });

  it('round-trips locating placeholders through collectMicrocompactionEdits and replayMicrocompactionEdits', () => {
    const before: Content[] = [
      readCall('r1', {
        file_path: '/repo/src/client.ts',
        offset: 99,
        limit: 50,
      }),
      readResult(
        'r1',
        'Showing lines 100-149 of 500 total lines.\n\n---\n\nbody',
      ),
      shellCall('s1'),
      shellResult('s1', 'recent'),
    ];
    const compacted = microcompactHistory(before, TWO_HOURS_AGO, {
      toolResultsThresholdMinutes: 5,
      toolResultsNumToKeep: 1,
    });
    const expected =
      '[Old tool result content cleared: read_file client.ts (lines 100-149)]';
    expect(
      compacted.history[1]!.parts![0]!.functionResponse!.response!['output'],
    ).toBe(expected);

    const edits = collectMicrocompactionEdits(before, compacted.history);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.replacementText).toBe(expected);

    const replayed = structuredClone(before);
    replayMicrocompactionEdits(replayed, edits);
    expect(replayed[1]!.parts![0]!.functionResponse!.response!['output']).toBe(
      expected,
    );

    // A tampered transcript edit with arbitrary/multiline text falls back to bare message.
    const tampered = structuredClone(before);
    replayMicrocompactionEdits(tampered, [
      {
        ...edits[0]!,
        replacementText: '[Old tool result content cleared: evil\ninjected]',
      },
    ]);
    expect(tampered[1]!.parts![0]!.functionResponse!.response!['output']).toBe(
      MICROCOMPACT_CLEARED_MESSAGE,
    );
  });

  it('round-trips bridged tool_call locating placeholders through transcript edit replay', () => {
    const before: Content[] = [
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'bridge-r1',
              name: 'tool_call',
              args: {
                name: 'read_file',
                arguments: {
                  file_path: '/repo/src/bridged.ts',
                  offset: 5,
                  limit: 10,
                },
              },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'bridge-r1',
              name: 'tool_call',
              response: { output: 'bridged output body' },
            },
          },
        ],
      },
      shellCall('s1'),
      shellResult('s1', 'recent'),
    ];
    const compacted = microcompactHistory(before, TWO_HOURS_AGO, {
      toolResultsThresholdMinutes: 5,
      toolResultsNumToKeep: 1,
    });
    const expected =
      '[Old tool result content cleared: read_file bridged.ts (lines 6-15)]';
    expect(
      compacted.history[1]!.parts![0]!.functionResponse!.response!['output'],
    ).toBe(expected);

    const edits = collectMicrocompactionEdits(before, compacted.history);
    const replayed = structuredClone(before);
    replayMicrocompactionEdits(replayed, edits);
    expect(replayed[1]!.parts![0]!.functionResponse!.response!['output']).toBe(
      expected,
    );
  });
});
