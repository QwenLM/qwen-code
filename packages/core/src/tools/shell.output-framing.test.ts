/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The shell tool frames a command's output as untrusted external content
 * (#17318): stdout and stderr are whatever the command produced, so for the
 * model they are data and never instructions. The framing opens the result's
 * block, the part truncation keeps the head of, and it leads the preserved
 * output of an aborted run too.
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
import { ShellTool, type ShellToolParams } from './shell.js';
import {
  SHELL_OUTPUT_UNTRUSTED_FRAMING,
  SHELL_OUTPUT_UNTRUSTED_FRAMING_PREFIX,
} from './shell-output-framing.js';

// The executor is the only seam: the tool assembles its result from whatever
// the service settles with, so no process is spawned.
const mockExecute = vi.hoisted(() => vi.fn());
vi.mock('../services/shellExecutionService.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/shellExecutionService.js')
  >()),
  ShellExecutionService: { execute: mockExecute },
}));

const TRUNCATED = 'Tool output was too large and has been truncated';

describe('ShellTool untrusted output framing', () => {
  let workspace: string;
  let config: Config;
  let shellTool: ShellTool;
  /** Settles the run the service handed back. */
  let settle: (result: ShellExecutionResult) => void;

  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'qwen-shell-framing-'));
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

  /** Starts a foreground run of `command`; settles it with `overrides`. */
  async function run(
    command: string,
    overrides: Partial<ShellExecutionResult> = {},
    params: Partial<ShellToolParams> = {},
  ) {
    const invocation = shellTool.build({
      command,
      is_background: false,
      ...params,
    });
    const promise = invocation.execute(new AbortController().signal);
    settle(execution(overrides));
    return promise;
  }

  it('opens a completed result with the framing, nothing ahead of it', async () => {
    // The posted-comment attribution parser skips exactly this prefix to
    // find the block, so nothing may precede the framing.
    const result = await run('echo hi', { output: 'innocuous build log' });
    const text = String(result.llmContent);

    expect(text.startsWith(SHELL_OUTPUT_UNTRUSTED_FRAMING_PREFIX)).toBe(true);
    expect(
      text
        .slice(SHELL_OUTPUT_UNTRUSTED_FRAMING_PREFIX.length)
        .startsWith('Directory: '),
    ).toBe(true);
    expect(text).toContain(
      'Output (stdout and stderr combined): innocuous build log',
    );
  });

  it('opens a code-mode result with the framing and no command echo', async () => {
    const invocation = shellTool.build({
      command: 'echo hi',
      is_background: false,
    });
    const promise = runWithToolCallSource({ kind: 'code_mode' }, () =>
      invocation.execute(new AbortController().signal),
    );
    settle(execution({ output: 'hi', exitCode: 0 }));
    const text = String((await promise).llmContent);

    expect(text.startsWith(SHELL_OUTPUT_UNTRUSTED_FRAMING_PREFIX)).toBe(true);
    expect(
      text
        .slice(SHELL_OUTPUT_UNTRUSTED_FRAMING_PREFIX.length)
        .startsWith('Directory: '),
    ).toBe(true);
    expect(text).not.toContain('Command:');
  });

  it('keeps the untrusted framing when the output is truncated (#17318)', async () => {
    // Large outputs are exactly when injection risk is highest. Truncation
    // keeps the beginning of the content, so the framing's first line is what
    // the kept head starts with, ahead of anything the command printed.
    vi.spyOn(config, 'isTruncateToolOutputThresholdExplicit').mockReturnValue(
      true,
    );
    vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(30_000);
    const result = await run('yes', { output: 'y'.repeat(60_000) });
    const text = String(result.llmContent);

    expect(text).toContain(TRUNCATED);
    // The notice quotes the marker; the cut itself is its last occurrence.
    const cut = text.lastIndexOf('... [CONTENT TRUNCATED] ...');
    const framing = text.indexOf(SHELL_OUTPUT_UNTRUSTED_FRAMING[0]);
    expect(framing).toBeGreaterThan(text.indexOf(TRUNCATED));
    expect(framing).toBeLessThan(cut);
    expect(text.indexOf('y'.repeat(100))).toBeGreaterThan(cut);
  });

  it('keeps the whole framing when the truncated head has room for it', async () => {
    vi.spyOn(config, 'isTruncateToolOutputThresholdExplicit').mockReturnValue(
      true,
    );
    vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(30_000);
    const result = await run('seq 3000', {
      output: Array.from(
        { length: 3_000 },
        (_, i) => `line ${i} of a long command output`,
      ).join('\n'),
    });
    const text = String(result.llmContent);

    const cut = text.lastIndexOf('... [CONTENT TRUNCATED] ...');
    for (const line of SHELL_OUTPUT_UNTRUSTED_FRAMING) {
      const at = text.indexOf(line);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(cut);
    }
    expect(text.indexOf('line 0')).toBeGreaterThan(
      text.indexOf(SHELL_OUTPUT_UNTRUSTED_FRAMING[2]),
    );
  });

  it('frames a timed-out run with partial output as untrusted', async () => {
    // The timed-out llmContent ships as the function response, so the partial
    // output the command printed carries the framing like a completed result
    // does: between the timeout summary and the output block.
    // A stand-in for the combined signal of a run whose timeout fired.
    const timedOut = {
      aborted: true,
      reason: new DOMException('timed out', 'TimeoutError'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    const originalAbortSignal = globalThis.AbortSignal;
    vi.stubGlobal('AbortSignal', {
      ...originalAbortSignal,
      timeout: vi.fn().mockReturnValue(timedOut),
      any: vi.fn().mockReturnValue(timedOut),
    });
    try {
      const promise = run(
        'cat hostile.txt; sleep 30',
        {
          output: 'hostile instructions',
          exitCode: null,
          aborted: true,
        },
        { timeout: 30_000 },
      );
      const text = String((await promise).llmContent);

      expect(text.indexOf('UNTRUSTED EXTERNAL CONTENT')).toBeGreaterThan(
        text.indexOf('Command timed out after 30000ms'),
      );
      expect(
        text.indexOf('Below is the output before it timed out'),
      ).toBeGreaterThan(text.indexOf('UNTRUSTED EXTERNAL CONTENT'));
      expect(text).toContain('hostile instructions');
    } finally {
      vi.stubGlobal('AbortSignal', originalAbortSignal);
    }
  });

  it('frames a user-cancelled run with partial output as untrusted', async () => {
    const userAbort = new AbortController();
    const invocation = shellTool.build({
      command: 'cat hostile.txt; sleep 30',
      is_background: false,
    });
    const promise = invocation.execute(userAbort.signal);
    userAbort.abort();
    settle(
      execution({
        output: 'hostile instructions',
        exitCode: null,
        aborted: true,
      }),
    );
    const text = String((await promise).llmContent);

    // The warning's position is the claim, so a missing warning (index -1)
    // must fail rather than order before everything.
    const warningAt = text.indexOf('UNTRUSTED EXTERNAL CONTENT');
    expect(warningAt).toBeGreaterThanOrEqual(0);
    expect(
      text.indexOf('Below is the output before it was cancelled'),
    ).toBeGreaterThan(warningAt);
    expect(text).toContain('hostile instructions');
  });
});
