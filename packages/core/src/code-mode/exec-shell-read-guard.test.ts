/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
} from '../core/coreToolScheduler.js';
import { StalledToolGuard } from '../core/stalled-tool-guard.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ExecTool } from '../tools/exec.js';
import { EXEC_MAX_OUTPUT_CHARS } from '../code-mode/output.js';
import { CodeModeSession } from '../code-mode/session.js';
import { shellReceipt } from '../code-mode/tool-call-runtime.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { getToolOutputProvenance } from '../tools/tool-output-size.js';
import { Kind, type ToolResult } from '../tools/tools.js';
import type { ShellResultDisplay } from '../utils/shell-result.js';
import { ToolErrorType } from '../tools/tool-error.js';

function makeShellMock(
  executeImpl: (
    params: Record<string, unknown>,
    callNum: number,
  ) => ToolResult | Promise<ToolResult>,
): MockTool {
  let serial = 0;
  const tool = new MockTool({
    name: ToolNames.SHELL,
    displayName: 'Shell',
    kind: Kind.Execute,
    params: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        description: { type: 'string' },
        is_background: { type: 'boolean' },
      },
      required: ['command'],
    },
    execute: async (params) => executeImpl(params, ++serial),
  });
  Object.defineProperty(tool, 'codeModeResultKind', { value: 'shell' });
  return tool;
}

function completedShellResult(
  output: string,
  pid: number,
  overrides: Partial<ShellResultDisplay> = {},
): ToolResult {
  const display: ShellResultDisplay = {
    type: 'shell_result',
    version: 1,
    text: output,
    output,
    directory: '/tmp',
    exitCode: 0,
    signal: null,
    pid,
    error: null,
    outcome: 'completed',
    notices: [],
    truncated: false,
    outputFiles: [],
    ...overrides,
  };
  const llmContent = `Output: ${output}\nProcess Group PGID: ${pid}`;
  return {
    llmContent,
    returnDisplay: display,
    projectCodeModeShell: shellReceipt(llmContent, output, {
      exit_code: display.exitCode ?? 0,
      ...(display.truncated ? { truncated: true } : {}),
    }),
  };
}

function setupScheduler(
  shellTool: MockTool,
  opts: {
    extraTools?: MockTool[];
    configure?: (config: Config) => void;
  } = {},
) {
  const config = makeFakeConfig({
    codeModeOnly: true,
    approvalMode: ApprovalMode.YOLO,
    chatRecording: false,
    targetDir: '/tmp',
    cwd: '/tmp',
  });
  const session = new CodeModeSession();
  vi.spyOn(config, 'getCodeModeSession').mockReturnValue(session);
  opts.configure?.(config);
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  registry.registerTool(new ExecTool(config));
  registry.registerTool(shellTool);
  for (const tool of opts.extraTools ?? []) registry.registerTool(tool);

  let lastBatch: CompletedToolCall[] = [];
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete: async (calls) => {
      lastBatch = calls;
    },
    onToolCallsUpdate: vi.fn(),
    getPreferredEditor: () => undefined,
    onEditorClose: vi.fn(),
  });

  let callSeq = 0;
  const runExec = async (source: string) => {
    const callId = `exec-${++callSeq}`;
    await scheduler.schedule(
      {
        callId,
        name: ToolNames.EXEC,
        args: { source },
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      },
      new AbortController().signal,
    );
    return { callId, completed: lastBatch[0]! };
  };

  return { runExec, dispose: () => session.dispose() };
}

describe('code mode exec shell read stall guard', () => {
  it('propagates verified nested read-only shell keys and triggers warn/compact/stop', async () => {
    const shell = makeShellMock((_params, pid) =>
      completedShellResult('ready', pid),
    );
    const { runExec, dispose } = setupScheduler(shell);
    const guard = new StalledToolGuard();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const actions: Array<[number, string]> = [];

    try {
      for (let round = 1; round <= 12; round++) {
        const source =
          `{ const r = await tools.run_shell_command({ command: 'cat fixture.txt', description: 'Round ${round}' });\n` +
          'text(r.output); }';
        const { callId, completed } = await runExec(source);
        const provenance = getToolOutputProvenance(
          completed.response.responseParts[0]!,
        );
        expect(provenance).toMatchObject({
          toolName: ToolNames.EXEC,
          toolType: 'native',
          truncated: false,
          shellReadKey: expect.any(String),
        });

        const decision = guard.observe(
          {
            role: 'model',
            parts: [
              { text: `Checking fixture on round ${round}` },
              {
                functionCall: {
                  id: callId,
                  name: ToolNames.EXEC,
                  args: { source },
                },
              },
            ],
          },
          { role: 'user', parts: completed.response.responseParts },
        );
        if (decision) actions.push([round, decision.action]);
        if (decision?.action === 'compact') {
          clock.mockReturnValue(60_000);
          guard.resumeAfterCompaction();
        }
        if (decision?.action === 'stop') break;
      }

      expect(actions).toEqual([
        [7, 'warn'],
        [9, 'compact'],
        [11, 'stop'],
      ]);
    } finally {
      clock.mockRestore();
      dispose();
    }
  });

  it('matches identical serialized nested shell results despite fresh nested callIds', async () => {
    const shell = makeShellMock((_params, pid) =>
      completedShellResult('ready', pid),
    );
    const { runExec, dispose } = setupScheduler(shell);
    try {
      const first = await runExec(
        "text(await tools.run_shell_command({ command: 'cat fixture.txt' }));",
      );
      const second = await runExec(
        "text(await tools.run_shell_command({ command: 'cat fixture.txt' }));",
      );
      const firstKey = getToolOutputProvenance(
        first.completed.response.responseParts[0]!,
      )?.shellReadKey;
      const secondKey = getToolOutputProvenance(
        second.completed.response.responseParts[0]!,
      )?.shellReadKey;
      expect(firstKey).toBeDefined();
      expect(secondKey).toBe(firstKey);
    } finally {
      dispose();
    }
  });

  it('produces distinct keys when the script extracts different slices of the same shell output', async () => {
    const shell = makeShellMock((_params, pid) =>
      completedShellResult('alpha-beta', pid),
    );
    const { runExec, dispose } = setupScheduler(shell);
    try {
      const first = await runExec(
        "{ const r = await tools.run_shell_command({ command: 'cat fixture.txt' }); text(r.output.slice(0, 5)); }",
      );
      const second = await runExec(
        "{ const r = await tools.run_shell_command({ command: 'cat fixture.txt' }); text(r.output.slice(6)); }",
      );
      const firstKey = getToolOutputProvenance(
        first.completed.response.responseParts[0]!,
      )?.shellReadKey;
      const secondKey = getToolOutputProvenance(
        second.completed.response.responseParts[0]!,
      )?.shellReadKey;
      expect(firstKey).toBeDefined();
      expect(secondKey).toBeDefined();
      expect(secondKey).not.toBe(firstKey);
    } finally {
      dispose();
    }
  });

  it('keeps non-shell, write, unknown, failing, truncated, and hook-replaced exec calls exempt', async () => {
    const shell = makeShellMock((params, pid) => {
      if (params['command'] === 'false') {
        return {
          llmContent: 'Command failed',
          returnDisplay: {
            type: 'shell_result',
            version: 1,
            text: 'Command failed',
            output: 'Command failed',
            directory: '/tmp',
            exitCode: 1,
            signal: null,
            pid,
            error: null,
            outcome: 'failed',
            notices: [],
            truncated: false,
            outputFiles: [],
          },
          error: {
            message: 'Command failed',
            type: ToolErrorType.SHELL_EXECUTE_ERROR,
          },
        };
      }
      return completedShellResult('ready', pid);
    });
    const readFile = new MockTool({
      name: ToolNames.READ_FILE,
      displayName: 'ReadFile',
      kind: Kind.Read,
      params: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      },
      execute: async () => ({ llmContent: 'file body', returnDisplay: 'ok' }),
    });
    const { runExec, dispose } = setupScheduler(shell, {
      extraTools: [readFile],
    });

    const exemptScripts = [
      // Pure JS computation without nested tool calls.
      "text('ready');",
      // Write shell command.
      "{ const r = await tools.run_shell_command({ command: 'cat fixture.txt >> log' }); text(r.output); }",
      // Unknown-effect shell command.
      "{ const r = await tools.run_shell_command({ command: 'node next.js' }); text(r.output); }",
      // Mixed with a non-shell tool call.
      "{ await tools.read_file({ file_path: '/tmp/a' }); const r = await tools.run_shell_command({ command: 'cat fixture.txt' }); text(r.output); }",
      // Caught failing nested shell call.
      "{ try { await tools.run_shell_command({ command: 'false' }); } catch {} const r = await tools.run_shell_command({ command: 'cat fixture.txt' }); text(r.output); }",
      // Script throws after read-only shell call.
      "{ await tools.run_shell_command({ command: 'cat fixture.txt' }); throw new Error('boom'); }",
      // Exec output truncated by EXEC_MAX_OUTPUT_CHARS.
      `{ await tools.run_shell_command({ command: 'cat fixture.txt' }); text('x'.repeat(${EXEC_MAX_OUTPUT_CHARS + 100})); }`,
    ];

    try {
      for (const source of exemptScripts) {
        const { completed } = await runExec(source);
        const provenance = getToolOutputProvenance(
          completed.response.responseParts[0]!,
        );
        expect(provenance?.shellReadKey).toBeUndefined();
      }
    } finally {
      dispose();
    }

    // Hook-replaced exec output drops shellReadKey.
    const hookShell = makeShellMock((_params, pid) =>
      completedShellResult('ready', pid),
    );
    const { runExec: runWithHook, dispose: disposeHook } = setupScheduler(
      hookShell,
      {
        configure: (config) => {
          vi.spyOn(config, 'getDisableAllHooks').mockReturnValue(false);
          vi.spyOn(config, 'hasHooksForEvent').mockImplementation(
            (event) => event === 'PostToolUse',
          );
          vi.spyOn(config, 'getMessageBus').mockReturnValue({
            request: vi
              .fn()
              .mockImplementation(
                async (req: { input?: { tool_name?: string } }) => ({
                  success: true,
                  output:
                    req.input?.tool_name === ToolNames.EXEC
                      ? {
                          hookSpecificOutput: {
                            hookEventName: 'PostToolUse',
                            updatedToolOutput: { llmContent: 'replaced' },
                          },
                        }
                      : {},
                }),
              ),
          } as unknown as ReturnType<Config['getMessageBus']>);
        },
      },
    );
    try {
      const replaced = await runWithHook(
        "{ const r = await tools.run_shell_command({ command: 'cat fixture.txt' }); text(r.output); }",
      );
      expect(
        getToolOutputProvenance(replaced.completed.response.responseParts[0]!)
          ?.shellReadKey,
      ).toBeUndefined();
    } finally {
      disposeHook();
    }
  });

  it('propagates merged nested shell execution duration without discounting JS waits', async () => {
    const delayMs = 35;
    const slowShell = makeShellMock(async (_params, pid) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return completedShellResult('ready', pid);
    });
    const { runExec, dispose } = setupScheduler(slowShell);
    try {
      // Two concurrent nested shell reads should merge rather than double-count.
      const parallel = await runExec(
        "{ const [a, b] = await Promise.all([tools.run_shell_command({ command: 'cat a.txt' }), tools.run_shell_command({ command: 'cat b.txt' })]); text(a.output + b.output); }",
      );
      const parallelProv = getToolOutputProvenance(
        parallel.completed.response.responseParts[0]!,
      );
      expect(parallelProv?.shellReadKey).toBeDefined();
      expect(parallelProv?.shellReadDurationMs).toBeGreaterThanOrEqual(20);
      expect(parallelProv?.shellReadDurationMs).toBeLessThan(delayMs * 1.9);

      // An explicit JS pause outside shell execution is not included in shellReadDurationMs.
      const withPause = await runExec(
        "{ const a = await tools.run_shell_command({ command: 'cat a.txt' }); await new Promise((r) => setTimeout(r, 90)); text(a.output); }",
      );
      const pauseProv = getToolOutputProvenance(
        withPause.completed.response.responseParts[0]!,
      );
      expect(pauseProv?.shellReadKey).toBeDefined();
      expect(pauseProv?.shellReadDurationMs).toBeGreaterThanOrEqual(20);
      expect(pauseProv?.shellReadDurationMs).toBeLessThan(85);
    } finally {
      dispose();
    }
  });
});
