/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * In Code Mode the shell tool hands the script a cut of a long output: the
 * first fifth of the preview budget from its head and the rest from its
 * tail. The two cuts are made in UTF-16 units, and a four-byte character
 * spans two of them, so a cut can land inside one and leave half a
 * character at the seam of the result the script reads.
 */

import {
  afterEach,
  beforeAll,
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config/config.js';
import type { ShellExecutionResult } from '../services/shellExecutionService.js';
import { runWithToolCallSource } from '../code-mode/tool-call-runtime.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { ShellTool } from './shell.js';

// The executor is the only seam: the tool assembles its result from whatever
// the service settles with, so no process is spawned.
const mockExecute = vi.hoisted(() => vi.fn());
vi.mock('../services/shellExecutionService.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/shellExecutionService.js')
  >()),
  ShellExecutionService: { execute: mockExecute },
}));

// Two four-byte characters, each two UTF-16 units, and a one-unit
// character from the private use area that shell prompts print.
const G_CLEF = '\u{1D11E}';
const F_CLEF = '\u{1D122}';
const POWERLINE = '\uE0B0';
// The lowest two-unit character: its units are the first of each surrogate
// range, which is where a guard that starts one unit late lets it through.
const LOWEST_PAIR = '\u{10000}';
// The highest two-unit character: its units are the last of each surrogate
// range, which is where a guard that ends one unit early lets it through.
const HIGHEST_PAIR = '\u{10FFFF}';

describe('ShellTool Code Mode cut of a long output', () => {
  let workspace: string;
  let config: Config;
  let shellTool: ShellTool;
  /** Settles the run the service handed back. */
  let settle: (result: ShellExecutionResult) => void;

  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'qwen-shell-cut-'));
  });

  afterAll(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    config = makeFakeConfig({ targetDir: workspace, cwd: workspace });
    vi.spyOn(config, 'getWorkspaceContext').mockReturnValue(
      createMockWorkspaceContext(workspace),
    );
    shellTool = new ShellTool(config);
    mockExecute.mockImplementation(() => ({
      pid: 12345,
      result: new Promise((resolve) => {
        settle = resolve;
      }),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A settled execution result. */
  function execution(
    overrides: Partial<ShellExecutionResult> = {},
  ): ShellExecutionResult {
    return {
      rawOutput: Buffer.from(overrides.output ?? ''),
      output: '',
      exitCode: 0,
      signal: null,
      error: null,
      aborted: false,
      pid: 12345,
      executionMethod: 'child_process',
      ...overrides,
    };
  }

  /** The output a Code Mode script reads for a run that printed `output`. */
  async function codeModeOutput(output: string): Promise<string> {
    const invocation = shellTool.build({
      command: 'printf result',
      is_background: false,
    });
    const promise = runWithToolCallSource({ kind: 'code_mode' }, () =>
      invocation.execute(new AbortController().signal),
    );
    settle(execution({ output }));
    const result = await promise;
    const project = result.projectCodeModeShell;
    if (!project) throw new Error('the run carries no Code Mode projection');
    return project(String(result.llmContent)).output;
  }

  // The default budget keeps 800 units of the head and 3,200 of the tail of
  // an output past the shell's threshold. Each output is 40,000 units long
  // and places a two-unit character so that one cut lands inside it or ends
  // exactly at it; the other cut is on a character boundary. Four of the
  // inside cases use the lowest and the highest two-unit characters, and one
  // has both cuts inside characters. Two outputs place a
  // two-unit character right at the tail cut, kept whole when it starts there
  // and left out when it ends just before; the last one places a one-unit
  // character exactly there, where it is kept.
  it.each([
    [
      'backs the head cut off a character it lands inside',
      F_CLEF +
        'a'.repeat(797) +
        G_CLEF +
        'b'.repeat(35_999) +
        'c'.repeat(3_198) +
        F_CLEF,
      F_CLEF + 'a'.repeat(797) + 'c'.repeat(3_198) + F_CLEF,
    ],
    [
      'backs the tail cut off a character it lands inside',
      F_CLEF +
        'a'.repeat(798) +
        'b'.repeat(35_999) +
        G_CLEF +
        'c'.repeat(3_199),
      F_CLEF + 'a'.repeat(798) + 'c'.repeat(3_199),
    ],
    [
      'backs the head cut off the lowest two-unit character',
      F_CLEF +
        'a'.repeat(797) +
        LOWEST_PAIR +
        'b'.repeat(35_999) +
        'c'.repeat(3_198) +
        F_CLEF,
      F_CLEF + 'a'.repeat(797) + 'c'.repeat(3_198) + F_CLEF,
    ],
    [
      'backs the tail cut off the lowest two-unit character',
      F_CLEF +
        'a'.repeat(798) +
        'b'.repeat(35_999) +
        LOWEST_PAIR +
        'c'.repeat(3_199),
      F_CLEF + 'a'.repeat(798) + 'c'.repeat(3_199),
    ],
    [
      'backs the head cut off the highest two-unit character',
      F_CLEF +
        'a'.repeat(797) +
        HIGHEST_PAIR +
        'b'.repeat(35_999) +
        'c'.repeat(3_198) +
        F_CLEF,
      F_CLEF + 'a'.repeat(797) + 'c'.repeat(3_198) + F_CLEF,
    ],
    [
      'backs the tail cut off the highest two-unit character',
      F_CLEF +
        'a'.repeat(798) +
        'b'.repeat(35_999) +
        HIGHEST_PAIR +
        'c'.repeat(3_199),
      F_CLEF + 'a'.repeat(798) + 'c'.repeat(3_199),
    ],
    [
      'backs both cuts off when each lands inside a character',
      F_CLEF +
        'a'.repeat(797) +
        G_CLEF +
        'b'.repeat(35_998) +
        G_CLEF +
        'c'.repeat(3_199),
      F_CLEF + 'a'.repeat(797) + 'c'.repeat(3_199),
    ],
    [
      'keeps a character that ends exactly at the head cut',
      F_CLEF +
        'a'.repeat(796) +
        G_CLEF +
        'b'.repeat(36_000) +
        'c'.repeat(3_198) +
        F_CLEF,
      F_CLEF + 'a'.repeat(796) + G_CLEF + 'c'.repeat(3_198) + F_CLEF,
    ],
    [
      'keeps a private use character that sits exactly at the tail cut',
      F_CLEF +
        'a'.repeat(798) +
        'b'.repeat(36_000) +
        POWERLINE +
        'c'.repeat(3_199),
      F_CLEF + 'a'.repeat(798) + POWERLINE + 'c'.repeat(3_199),
    ],
    [
      'keeps a character that starts exactly at the tail cut',
      F_CLEF +
        'a'.repeat(798) +
        'b'.repeat(36_000) +
        G_CLEF +
        'c'.repeat(3_198),
      F_CLEF + 'a'.repeat(798) + G_CLEF + 'c'.repeat(3_198),
    ],
    [
      'leaves the tail cut where it is when a character ends exactly at it',
      F_CLEF +
        'a'.repeat(798) +
        'b'.repeat(35_998) +
        G_CLEF +
        'c'.repeat(3_200),
      F_CLEF + 'a'.repeat(798) + 'c'.repeat(3_200),
    ],
  ])('%s', async (_name, output, kept) => {
    expect(await codeModeOutput(output)).toBe(kept);
  });
});
