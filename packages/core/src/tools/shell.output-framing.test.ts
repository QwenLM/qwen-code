/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The shell tool frames a command's output as untrusted external content
 * (#17318): stdout and stderr are whatever the command produced, so for the
 * model they are data and never instructions. The framing opens every result
 * that carries output — the part truncation keeps the head of — ahead of any
 * command echo, with the status sentence of an aborted run on the warning's
 * own line, because a long single-line output leaves that head one line and
 * the response has to carry both the warning and the reason (#17325).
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
import { convertToFunctionErrorResponse } from '../core/coreToolScheduler.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import {
  ShellTool,
  type ShellToolInvocation,
  type ShellToolParams,
} from './shell.js';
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

  /** A run whose timeout fired, as the combined signal reports it. */
  function timedOutSignal(): AbortSignal {
    return {
      aborted: true,
      reason: new DOMException('timed out', 'TimeoutError'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
  }

  /**
   * Starts a run whose timeout fires; settles it `aborted`. With
   * `originalCommand` a hook rewrote the command before it ran.
   */
  async function runTimedOut(output: string, originalCommand?: string) {
    const timedOut = timedOutSignal();
    const originalAbortSignal = globalThis.AbortSignal;
    vi.stubGlobal('AbortSignal', {
      ...originalAbortSignal,
      timeout: vi.fn().mockReturnValue(timedOut),
      any: vi.fn().mockReturnValue(timedOut),
    });
    try {
      if (originalCommand !== undefined) {
        const invocation = shellTool.build({
          command: 'cat hostile.txt; sleep 30',
          is_background: false,
          timeout: 30_000,
        }) as ShellToolInvocation;
        const promise = invocation.execute(
          new AbortController().signal,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { originalCommand },
        );
        settle(execution({ output, exitCode: null, aborted: true }));
        return await promise;
      }
      const promise = run(
        'cat hostile.txt; sleep 30',
        {
          output,
          exitCode: null,
          aborted: true,
        },
        { timeout: 30_000 },
      );
      return await promise;
    } finally {
      vi.stubGlobal('AbortSignal', originalAbortSignal);
    }
  }

  /** Starts a run the user cancels; settles it `aborted`. */
  async function runCancelled(output: string) {
    const userAbort = new AbortController();
    const invocation = shellTool.build({
      command: 'cat hostile.txt; sleep 30',
      is_background: false,
    });
    const promise = invocation.execute(userAbort.signal);
    userAbort.abort();
    settle(execution({ output, exitCode: null, aborted: true }));
    return promise;
  }

  /**
   * Starts a run that is asked to promote after its child has already left:
   * the service refuses and settles it `aborted` without a promotion.
   */
  async function runPromoteRefused(output: string) {
    const setPromoteAc = vi.fn();
    const invocation = shellTool.build({
      command: 'sleep 1',
      is_background: false,
    }) as ShellToolInvocation;
    const promise = invocation.execute(
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      setPromoteAc,
    );
    await Promise.resolve();
    const promoteAc = setPromoteAc.mock.calls[0]?.[0] as AbortController;
    promoteAc.abort({ kind: 'background', shellId: 'bg_late' });
    settle(
      execution({
        output,
        exitCode: null,
        aborted: true,
        promoted: false,
      }),
    );
    return promise;
  }

  /** The shell limits a long output is cut under: a 30,000-character threshold. */
  function limitOutput() {
    vi.spyOn(config, 'isTruncateToolOutputThresholdExplicit').mockReturnValue(
      true,
    );
    vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(30_000);
  }

  /**
   * What a truncated result keeps of its body: the lines ahead of the cut
   * and the lines after it. The preview is 4,000 characters, a fifth of them
   * for the head.
   */
  function keptParts(text: string): { head: string; tail: string } {
    const heading = 'Truncated part of the output:\n';
    const cut = '\n\n---\n... [CONTENT TRUNCATED] ...\n---\n\n';
    const start = text.indexOf(heading) + heading.length;
    const at = text.indexOf(cut, start);
    expect(at).toBeGreaterThan(start);
    return {
      head: text.slice(start, at),
      tail: text.slice(at + cut.length),
    };
  }

  it('frames a timed-out run with partial output as untrusted', async () => {
    // The timed-out llmContent ships as the function response, so the partial
    // output the command printed carries the framing like a completed result
    // does, and the framing opens the response: truncation keeps the head.
    const text = String((await runTimedOut('hostile instructions')).llmContent);

    expect(
      text.startsWith(
        `${SHELL_OUTPUT_UNTRUSTED_FRAMING[0]} Command timed out after 30000ms`,
      ),
    ).toBe(true);
    expect(
      text.indexOf('Below is the output before it timed out'),
    ).toBeGreaterThan(text.indexOf('UNTRUSTED EXTERNAL CONTENT'));
    expect(text).toContain('hostile instructions');
  });

  it('frames a user-cancelled run with partial output as untrusted', async () => {
    const text = String(
      (await runCancelled('hostile instructions')).llmContent,
    );

    expect(
      text.startsWith(
        `${SHELL_OUTPUT_UNTRUSTED_FRAMING[0]} Command was cancelled`,
      ),
    ).toBe(true);
    // The warning's position is the claim, so a missing warning (index -1)
    // must fail rather than order before everything.
    const warningAt = text.indexOf('UNTRUSTED EXTERNAL CONTENT');
    expect(warningAt).toBeGreaterThanOrEqual(0);
    expect(
      text.indexOf('Below is the output before it was cancelled'),
    ).toBeGreaterThan(warningAt);
    expect(text).toContain('hostile instructions');
  });

  it('frames a run whose promotion was refused as untrusted', async () => {
    const text = String(
      (await runPromoteRefused('hostile instructions')).llmContent,
    );

    expect(
      text.startsWith(
        `${SHELL_OUTPUT_UNTRUSTED_FRAMING[0]} Command finished before the background-promote`,
      ),
    ).toBe(true);
    expect(text.indexOf('Output:')).toBeGreaterThan(
      text.indexOf('UNTRUSTED EXTERNAL CONTENT'),
    );
    expect(text).toContain('hostile instructions');
  });

  // A long single-line output leaves the head one line (#17325). Ahead of
  // the framing, the status sentence or a command echo was that line, and
  // the preview reached the model with the command's output and none of the
  // warning. With the status on its own line behind the framing, the head
  // kept the warning and lost the reason the run stopped. The scheduler
  // ships a failed tool's text as its response, so the one line has to carry
  // both.
  it('keeps the warning and the reason ahead of a long single-line output a timed-out run leaves', async () => {
    limitOutput();
    const text = String((await runTimedOut('x'.repeat(60_000))).llmContent);

    // The marker still opens the response, so a truncated result stays
    // recognizable.
    expect(text.startsWith(TRUNCATED)).toBe(true);
    const { head, tail } = keptParts(text);
    expect(head).toBe(
      `${SHELL_OUTPUT_UNTRUSTED_FRAMING[0]} Command timed out after 30000ms before it could complete.`,
    );
    expect(tail).toMatch(/^\.+x+$/);
  });

  it('carries the warning and the timeout reason into the response the model reads', async () => {
    limitOutput();
    const result = await runTimedOut('x'.repeat(60_000));
    // The scheduler's own conversion: a failed tool's nonempty text becomes
    // the response's error, so that text alone says what happened and that
    // the output is untrusted.
    const [part] = convertToFunctionErrorResponse(
      ShellTool.Name,
      'call-1',
      result.llmContent,
      'fallback',
    );
    const error = String(part.functionResponse?.response?.['error']);

    expect(error.startsWith(TRUNCATED)).toBe(true);
    expect(error).toContain(SHELL_OUTPUT_UNTRUSTED_FRAMING[0]);
    expect(error).toContain(
      'Command timed out after 30000ms before it could complete.',
    );
    expect(error.indexOf('Command timed out after 30000ms')).toBeLessThan(
      error.indexOf('xxxxx'),
    );
  });

  // A rewritten command's echo is as long as the command, so it took the
  // head of a truncated result on its own when it went ahead of the framing,
  // and the warning and the reason went with it (#17325). The interrupted
  // result states its status on the headline, so the echo has to see past
  // that line to find the framing it goes behind.
  it('keeps the warning and the reason ahead of a rewritten command\u2019s echo when it times out on one long line', async () => {
    limitOutput();
    const text = String(
      (await runTimedOut('x'.repeat(60_000), 'echo short')).llmContent,
    );

    expect(text.startsWith(TRUNCATED)).toBe(true);
    const { head } = keptParts(text);
    expect(head).toBe(
      `${SHELL_OUTPUT_UNTRUSTED_FRAMING[0]} Command timed out after 30000ms before it could complete.`,
    );
  });

  it('puts a rewritten command\u2019s echo behind the framing of a timed-out run', async () => {
    const text = String(
      (await runTimedOut('partial', 'echo short')).llmContent,
    );

    expect(text.startsWith(SHELL_OUTPUT_UNTRUSTED_FRAMING[0])).toBe(true);
    const echoAt = text.indexOf(
      'Executed Command: "cat hostile.txt; sleep 30"',
    );
    expect(text.indexOf(SHELL_OUTPUT_UNTRUSTED_FRAMING[2])).toBeLessThan(
      echoAt,
    );
    expect(echoAt).toBeLessThan(
      text.indexOf('Below is the output before it timed out:\npartial'),
    );
  });

  it('carries the warning and the timeout reason past a rewritten command\u2019s echo into the response the model reads', async () => {
    limitOutput();
    const result = await runTimedOut('x'.repeat(60_000), 'echo short');
    const [part] = convertToFunctionErrorResponse(
      ShellTool.Name,
      'call-1',
      result.llmContent,
      'fallback',
    );
    const error = String(part.functionResponse?.response?.['error']);

    expect(error).toContain(SHELL_OUTPUT_UNTRUSTED_FRAMING[0]);
    expect(error).toContain(
      'Command timed out after 30000ms before it could complete.',
    );
    expect(error.indexOf('Command timed out after 30000ms')).toBeLessThan(
      error.indexOf('xxxxx'),
    );
  });

  it('keeps the warning and the reason ahead of a long single-line output a cancelled run leaves', async () => {
    limitOutput();
    const text = String((await runCancelled('x'.repeat(60_000))).llmContent);

    expect(text.startsWith(TRUNCATED)).toBe(true);
    const { head, tail } = keptParts(text);
    expect(head).toBe(
      `${SHELL_OUTPUT_UNTRUSTED_FRAMING[0]} Command was cancelled by user before it could complete.`,
    );
    expect(tail).toMatch(/^\.+x+$/);
  });

  it('keeps the warning and the reason ahead of a long single-line output a refused promotion leaves', async () => {
    limitOutput();
    const text = String(
      (await runPromoteRefused('x'.repeat(60_000))).llmContent,
    );

    expect(text.startsWith(TRUNCATED)).toBe(true);
    const { head, tail } = keptParts(text);
    expect(head).toBe(
      `${SHELL_OUTPUT_UNTRUSTED_FRAMING[0]} Command finished before the background-promote request could be honoured (the child had already exited).`,
    );
    expect(tail).toMatch(/^\.+x+$/);
  });

  it('keeps the whole framing ahead of a timed-out run\u2019s output when the head has room', async () => {
    limitOutput();
    // Long enough to be cut: 2,000 lines of 26 characters.
    const output = Array.from(
      { length: 2_000 },
      (_, i) => `line ${i} of a long output`,
    ).join('\n');
    const text = String((await runTimedOut(output)).llmContent);

    expect(text.startsWith(TRUNCATED)).toBe(true);

    const { head } = keptParts(text);
    for (const line of SHELL_OUTPUT_UNTRUSTED_FRAMING) {
      expect(head).toContain(line);
    }
    expect(head).toContain('Below is the output before it timed out:');
    expect(head.indexOf('line 0 of a long output')).toBeGreaterThan(
      head.indexOf('Below is the output before it timed out:'),
    );
  });

  /** A command long enough for its echo line to use up the head on its own. */
  const longCommand = `echo ${'a'.repeat(900)}`;

  it('keeps the warning headline ahead of a rewritten command\u2019s echo and its long single-line output', async () => {
    limitOutput();
    const invocation = shellTool.build({
      command: longCommand,
      is_background: false,
    }) as ShellToolInvocation;
    const promise = invocation.execute(
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { originalCommand: 'echo short' },
    );
    settle(execution({ output: 'x'.repeat(60_000) }));
    const text = String((await promise).llmContent);

    expect(text.startsWith(TRUNCATED)).toBe(true);
    const { head, tail } = keptParts(text);
    expect(head.startsWith(SHELL_OUTPUT_UNTRUSTED_FRAMING[0])).toBe(true);
    expect(head).not.toContain('a'.repeat(100));
    expect(head).not.toContain('x'.repeat(100));
    expect(tail).toContain('Exit Code: 0');
  });

  it('keeps the warning headline ahead of a legacy command echo and its long single-line output', async () => {
    limitOutput();
    const invocation = shellTool.build({
      command: longCommand,
      is_background: false,
    }) as ShellToolInvocation;
    const promise = invocation.execute(
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { legacyCommandEcho: true },
    );
    settle(execution({ output: 'x'.repeat(60_000) }));
    const text = String((await promise).llmContent);

    expect(text.startsWith(TRUNCATED)).toBe(true);
    const { head } = keptParts(text);
    expect(head.startsWith(SHELL_OUTPUT_UNTRUSTED_FRAMING[0])).toBe(true);
    expect(head).not.toContain('a'.repeat(100));
    expect(head).not.toContain('x'.repeat(100));
  });

  it('puts a command echo behind the framing when nothing is cut', async () => {
    const rewritten = shellTool.build({
      command: longCommand,
      is_background: false,
    }) as ShellToolInvocation;
    const first = rewritten.execute(
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { originalCommand: 'echo short' },
    );
    settle(execution({ output: 'done' }));
    const text = String((await first).llmContent);
    const behind = text.slice(SHELL_OUTPUT_UNTRUSTED_FRAMING_PREFIX.length);
    expect(
      behind.startsWith(
        `Executed Command: ${JSON.stringify(longCommand)}\nDirectory: `,
      ),
    ).toBe(true);

    const legacy = shellTool.build({
      command: longCommand,
      is_background: false,
    }) as ShellToolInvocation;
    const second = legacy.execute(
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { legacyCommandEcho: true },
    );
    settle(execution({ output: 'done' }));
    const legacyText = String((await second).llmContent);
    expect(
      legacyText
        .slice(SHELL_OUTPUT_UNTRUSTED_FRAMING_PREFIX.length)
        .startsWith(`Command: ${longCommand}\nDirectory: `),
    ).toBe(true);
  });
});
