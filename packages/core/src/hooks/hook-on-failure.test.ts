/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { blockOnFailure, onFailureNoEffectReason } from './hook-on-failure.js';
import { HookEventName, HookType } from './types.js';
import type { HookConfig, HookExecutionResult } from './types.js';

const guard: HookConfig = {
  type: HookType.Command,
  command: 'guard',
  onFailure: 'block',
};

const failed = (
  overrides: Partial<HookExecutionResult> = {},
): HookExecutionResult => ({
  hookConfig: guard,
  eventName: HookEventName.UserPromptSubmit,
  success: false,
  outcome: 'non_blocking_error',
  stdout: '',
  stderr: 'guard crashed',
  exitCode: 1,
  duration: 3,
  ...overrides,
});

describe('blockOnFailure', () => {
  it('turns a failure into the exit code 2 block of its event', () => {
    const result = blockOnFailure(failed());

    expect(result).toMatchObject({
      success: false,
      outcome: 'blocking',
      exitCode: 1,
      output: {
        decision: 'deny',
        reason:
          'Command hook failed; blocking because onFailure is "block"\nguard crashed',
      },
    });
  });

  it('denies a PermissionRequest', () => {
    const result = blockOnFailure(
      failed({ eventName: HookEventName.PermissionRequest }),
    );

    expect(result.output).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'deny',
          message:
            'Command hook failed; blocking because onFailure is "block"\nguard crashed',
        },
      },
    });
  });

  it('replaces the result of a successful tool when its PostToolUse guard fails', () => {
    const result = blockOnFailure(
      failed({ eventName: HookEventName.PostToolUse }),
    );
    expect(result.output).toMatchObject({ decision: 'deny', continue: false });
  });

  it('says the hook timed out, and names it when it has a name', () => {
    const result = blockOnFailure(
      failed({
        hookConfig: { ...guard, name: 'policy' },
        outcome: 'timeout',
        stderr: '',
        exitCode: undefined,
        error: new Error('Hook timed out after 60s'),
      }),
    );

    expect(result.output?.reason).toBe(
      'Hook "policy" timed out; blocking because onFailure is "block"',
    );
  });

  it('gives only the error code of a runner error, which can quote the command', () => {
    const error = Object.assign(
      new Error('spawn /opt/synthetic-hook-credential/guard ENOENT'),
      { code: 'ENOENT' },
    );
    const result = blockOnFailure(
      failed({ stderr: '', exitCode: undefined, error }),
    );

    expect(result.output?.reason).toBe(
      'Command hook failed; blocking because onFailure is "block"\nError code ENOENT',
    );
  });

  it('falls back to the exit code when the hook printed nothing', () => {
    const result = blockOnFailure(failed({ stderr: '', exitCode: 3 }));

    expect(result.output?.reason).toBe(
      'Command hook failed; blocking because onFailure is "block"\nExit code 3',
    );
  });

  it.each([
    HookEventName.PostToolUseFailure,
    HookEventName.Notification,
    HookEventName.SessionStart,
    HookEventName.MessageDisplay,
    HookEventName.SubagentStart,
    HookEventName.PostCompact,
    HookEventName.SessionEnd,
    HookEventName.SessionDelete,
    HookEventName.PermissionDenied,
    HookEventName.StopFailure,
    HookEventName.InstructionsLoaded,
    HookEventName.FileChanged,
    HookEventName.Stop,
    HookEventName.SubagentStop,
    HookEventName.TodoCompleted,
  ])('leaves a %s failure non-blocking', (eventName) => {
    const result = failed({ eventName });

    expect(onFailureNoEffectReason(guard, eventName)).toBe(
      `${eventName} hooks`,
    );
    expect(blockOnFailure(result)).toBe(result);
  });

  it.each(['success', 'blocking', 'cancelled'] as const)(
    'leaves a %s result alone',
    (outcome) => {
      const result = failed({ outcome });

      expect(blockOnFailure(result)).toBe(result);
    },
  );

  it('leaves hooks without onFailure set to block alone', () => {
    for (const onFailure of [undefined, 'continue'] as const) {
      const result = failed({ hookConfig: { ...guard, onFailure } });

      expect(blockOnFailure(result)).toBe(result);
    }
  });

  it('leaves an async hook alone', () => {
    const result = failed({
      hookConfig: { ...guard, async: true },
      isAsync: true,
    });

    expect(blockOnFailure(result)).toBe(result);
  });

  it('leaves a prompt hook alone', () => {
    const result = failed({
      hookConfig: {
        type: HookType.Prompt,
        prompt: 'check',
        onFailure: 'block',
      } as unknown as HookConfig,
    });

    expect(blockOnFailure(result)).toBe(result);
  });
});

describe('onFailureNoEffectReason', () => {
  it('names what onFailure has no effect on', () => {
    const prompt = {
      type: HookType.Prompt,
      prompt: 'check',
    } as HookConfig;

    expect(onFailureNoEffectReason(prompt, HookEventName.PreToolUse)).toBe(
      'prompt hooks',
    );
    expect(
      onFailureNoEffectReason(
        { ...guard, async: true },
        HookEventName.PreToolUse,
      ),
    ).toBe('async hooks');
    expect(onFailureNoEffectReason(guard, HookEventName.Stop)).toBe(
      'Stop hooks',
    );
    expect(
      onFailureNoEffectReason(guard, HookEventName.PreToolUse),
    ).toBeUndefined();
  });
});
