/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { HookAggregator } from './hookAggregator.js';
import { blockOnFailure } from './hook-on-failure.js';
import { HookRunner } from './hookRunner.js';
import {
  HookEventName,
  HookType,
  createHookOutput,
  isBlockingHookOutput,
} from './types.js';
import type {
  DefaultHookOutput,
  HookExecutionResult,
  HookOutput,
  PermissionRequestHookOutput,
  PostToolBatchHookOutput,
  PostToolUseHookOutput,
  PreToolUseHookOutput,
  StopHookOutput,
} from './types.js';

describe('HookAggregator', () => {
  const aggregator = new HookAggregator();

  type ResultFields = Partial<
    Pick<
      HookExecutionResult,
      'success' | 'output' | 'error' | 'duration' | 'exitCode'
    >
  > & { command?: string };

  /** Aggregates `event` results; defaults: `echo test`, success, 100ms. */
  const aggregateAll = (event: HookEventName, ...fields: ResultFields[]) =>
    aggregator.aggregateResults(
      fields.map(
        ({ command = 'echo test', ...rest }): HookExecutionResult => ({
          hookConfig: { type: HookType.Command, command },
          eventName: event,
          success: true,
          duration: 100,
          ...rest,
        }),
      ),
      event,
    );

  /** Aggregates one successful `echo test` result per output. */
  const aggregate = (
    event: HookEventName,
    outputs: HookOutput[],
    duration = 100,
  ) => aggregateAll(event, ...outputs.map((output) => ({ output, duration })));

  /** The aggregate of `outputs`, read back through `event`'s output class. */
  const accessorsFor = <T extends DefaultHookOutput = DefaultHookOutput>(
    event: HookEventName,
    outputs: HookOutput[],
  ) =>
    createHookOutput(event, aggregate(event, outputs).finalOutput ?? {}) as T;

  describe('aggregateResults', () => {
    it.each([
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolUseFailure,
      HookEventName.PostToolBatch,
      HookEventName.PreCompact,
    ])(
      'ignores control decisions from a non-blocking command failure on %s',
      (event) => {
        const failed = {
          success: false,
          exitCode: 1,
          output: {
            continue: false,
            stopReason: 'partial result',
            systemMessage: 'check failed',
            suppressOutput: true,
            hookSpecificOutput: {
              additionalContext: 'partial diagnostics',
              artifacts: [{ title: 'log' }],
            },
          },
        };
        const alone = aggregateAll(event, failed).finalOutput;
        expect(alone?.continue).toBeUndefined();
        expect(alone?.systemMessage).toBe('check failed');
        expect(alone?.suppressOutput).toBe(true);
        expect(alone?.hookSpecificOutput).toEqual(
          failed.output.hookSpecificOutput,
        );

        const stop = { continue: false, stopReason: 'budget spent' };
        const combined = aggregateAll(
          event,
          { output: stop },
          {
            ...failed,
            output: {
              ...failed.output,
              decision: 'block',
              hookSpecificOutput: { permissionDecision: 'deny' },
            },
          },
        ).finalOutput;
        expect(combined).toMatchObject(stop);
        expect(isBlockingHookOutput(event, combined ?? {})).toBe(false);
      },
    );

    it('drops the updatedToolOutput of a failed PostToolUse command', () => {
      const output = aggregateAll(
        HookEventName.PostToolUse,
        {
          output: {
            hookSpecificOutput: { updatedToolOutput: { llmContent: 'a' } },
          },
        },
        {
          success: false,
          exitCode: 1,
          output: {
            hookSpecificOutput: {
              additionalContext: 'kept',
              updatedToolOutput: { llmContent: 'b' },
            },
          },
        },
      ).finalOutput;
      expect(output?.hookSpecificOutput).toEqual({
        additionalContext: 'kept',
        updatedToolOutput: { llmContent: 'a' },
      });
    });

    it.each([
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolUseFailure,
      HookEventName.PostToolBatch,
    ])(
      'preserves an exit-code-2 block when a %s hook requests a turn stop',
      (event) => {
        const stop = { continue: false, stopReason: 'Budget spent' };

        expect(
          aggregateAll(event, { success: false, exitCode: 2, output: stop })
            .finalOutput,
        ).toMatchObject({ ...stop, decision: 'deny' });
        expect(
          aggregateAll(event, { success: false, exitCode: 2 }, { output: stop })
            .finalOutput,
        ).toMatchObject({ ...stop, decision: 'deny' });
        expect(
          aggregateAll(event, { output: stop }).finalOutput,
        ).not.toMatchObject({ decision: 'deny' });
      },
    );

    it.each([
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolBatch,
      HookEventName.PreCompact,
    ])(
      'keeps the block of a failed onFailure "block" command over an allow on %s',
      (event) => {
        const blocked = blockOnFailure({
          hookConfig: {
            type: HookType.Command,
            command: 'guard',
            onFailure: 'block',
          },
          eventName: event,
          success: false,
          outcome: 'non_blocking_error',
          stderr: 'guard crashed',
          exitCode: 1,
          duration: 100,
        });
        const allowed: HookExecutionResult = {
          hookConfig: { type: HookType.Command, command: 'echo ok' },
          eventName: event,
          success: true,
          exitCode: 0,
          duration: 100,
          output: {
            decision: 'allow',
            hookSpecificOutput: {
              hookEventName: event,
              permissionDecision: 'allow',
            },
          },
        };

        for (const results of [[blocked], [allowed, blocked]]) {
          const { finalOutput } = aggregator.aggregateResults(results, event);
          expect(isBlockingHookOutput(event, finalOutput ?? {})).toBe(true);
        }
      },
    );

    it('denies a PermissionRequest when a failed onFailure "block" hook sits beside an allow', () => {
      const event = HookEventName.PermissionRequest;
      const blocked = blockOnFailure({
        hookConfig: {
          type: HookType.Command,
          command: 'guard',
          onFailure: 'block',
        },
        eventName: event,
        success: false,
        outcome: 'timeout',
        duration: 100,
      });
      const allowed: HookExecutionResult = {
        hookConfig: { type: HookType.Command, command: 'echo ok' },
        eventName: event,
        success: true,
        exitCode: 0,
        duration: 100,
        output: {
          hookSpecificOutput: {
            hookEventName: event,
            decision: { behavior: 'allow' },
          },
        },
      };

      const { finalOutput } = aggregator.aggregateResults(
        [allowed, blocked],
        event,
      );
      const output = createHookOutput(
        event,
        finalOutput ?? {},
      ) as PermissionRequestHookOutput;

      expect(output.isPermissionDenied()).toBe(true);
      expect(output.getDenyMessage()).toBe(
        'Command hook timed out; blocking because onFailure is "block"',
      );
    });

    it('keeps the successful PreToolUse input when a failed command also rewrites it', () => {
      const result = aggregateAll(
        HookEventName.PreToolUse,
        {
          output: {
            hookSpecificOutput: { updatedInput: { path: 'validated' } },
          },
        },
        {
          success: false,
          exitCode: 1,
          output: { hookSpecificOutput: { updatedInput: { path: 'partial' } } },
        },
      );

      expect(result.finalOutput?.hookSpecificOutput?.['updatedInput']).toEqual({
        path: 'validated',
      });
    });

    it('does not add a new PostToolUse decision for exit code 2 alone', () => {
      const { finalOutput } = aggregateAll(HookEventName.PostToolUse, {
        success: false,
        exitCode: 2,
        output: { reason: 'Blocking error' },
      });

      expect(finalOutput).toMatchObject({
        decision: 'allow',
        reason: 'Blocking error',
      });
    });

    it.each([HookEventName.SessionStart, HookEventName.FileChanged])(
      'ignores the session effects of a failed %s hook without mutating its other fields',
      (eventName) => {
        const failed: HookOutput = {
          reason: 'failed',
          hookSpecificOutput: {
            hookEventName: eventName,
            watchPaths: ['/failed'],
            sessionTitle: 'failed',
            reloadSkills: true,
            initialUserMessage: 'failed',
            additionalContext: 'kept',
          },
        };
        const result = aggregateAll(
          eventName,
          {
            output: {
              hookSpecificOutput: {
                hookEventName: eventName,
                watchPaths: ['/valid'],
              },
            },
          },
          { success: false, output: failed },
        );
        expect(result.allOutputs[0].hookSpecificOutput?.['watchPaths']).toEqual(
          ['/valid'],
        );
        expect(result.allOutputs[1]).toEqual({
          reason: 'failed',
          hookSpecificOutput: {
            hookEventName: eventName,
            additionalContext: 'kept',
          },
        });
        expect(failed.hookSpecificOutput?.['watchPaths']).toEqual(['/failed']);
      },
    );
    it('should return undefined finalOutput when no results', () => {
      const result = aggregator.aggregateResults([], HookEventName.PreToolUse);
      expect(result.success).toBe(true);
      expect(result.finalOutput).toBeUndefined();
      expect(result.allOutputs).toEqual([]);
      expect(result.errors).toEqual([]);
    });

    it('should aggregate successful results', () => {
      const result = aggregate(HookEventName.PreToolUse, [{ continue: true }]);
      expect(result.success).toBe(true);
      expect(result.finalOutput).toBeDefined();
    });

    it('should set success false when there are errors', () => {
      const result = aggregateAll(HookEventName.PreToolUse, {
        success: false,
        error: new Error('Hook failed'),
      });
      expect(result.success).toBe(false);
      expect(result.errors).toHaveLength(1);
    });

    it('should calculate total duration', () => {
      const result = aggregateAll(
        HookEventName.PreToolUse,
        { command: 'echo 1' },
        { command: 'echo 2', duration: 200 },
      );
      expect(result.totalDuration).toBe(300);
    });
  });

  describe('mergeWithOrLogic - PreToolUse', () => {
    it('should concatenate reasons', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { reason: 'first reason', decision: 'allow' },
        { reason: 'second reason', decision: 'allow' },
      ]);
      expect(result.finalOutput?.reason).toBe('first reason\nsecond reason');
    });

    it('should block when any hook blocks', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { reason: 'allowed', decision: 'allow' },
        { reason: 'blocked', decision: 'block' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
    });

    it('should use last stopReason', () => {
      const result = aggregate(HookEventName.Stop, [
        { continue: false, stopReason: 'first stop' },
        { continue: false, stopReason: 'second stop' },
      ]);
      expect(result.finalOutput?.stopReason).toBe('second stop');
    });

    it('ignores malformed reason fields when combining matching hooks', () => {
      const invalid = JSON.parse(
        '{"continue":false,"stopReason":44,"reason":{"toString":null}}',
      ) as HookOutput;
      const output = accessorsFor(HookEventName.PreToolUse, [
        { continue: false, stopReason: 'first stop', reason: 'Valid reason' },
        invalid,
      ]);

      expect(output.reason).toBe('Valid reason');
      expect(output.getEffectiveReason()).toBe('first stop');
    });

    it('keeps the last updatedInput in hook order as a whole object', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { hookSpecificOutput: { updatedInput: { path: 'a', extra: 1 } } },
        { hookSpecificOutput: { additionalContext: 'no rewrite' } },
        { hookSpecificOutput: { updatedInput: { path: 'b' } } },
      ]);
      expect(result.finalOutput?.hookSpecificOutput?.['updatedInput']).toEqual({
        path: 'b',
      });
    });

    it('keeps an invalid updatedInput over a later valid one', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { hookSpecificOutput: { updatedInput: ['not', 'an', 'object'] } },
        { hookSpecificOutput: { updatedInput: { path: 'b' } } },
      ]);
      expect(
        (result.finalOutput as PreToolUseHookOutput).getUpdatedInput(),
      ).toBeNull();
    });

    it('keeps the last valid updatedToolOutput, and an invalid one over it', () => {
      const replaced = (outputs: unknown[]) =>
        accessorsFor<PostToolUseHookOutput>(
          HookEventName.PostToolUse,
          outputs.map((updatedToolOutput) => ({
            hookSpecificOutput: { updatedToolOutput },
          })),
        ).getUpdatedToolOutput();
      expect(replaced([{ llmContent: 'a' }, undefined])).toBe('a');
      expect(replaced([{ llmContent: 'a' }, { llmContent: 'b' }])).toBe('b');
      expect(replaced([{ llmContent: 'a' }, 'b'])).toBeNull();
      expect(replaced(['a', { llmContent: 'b' }])).toBeNull();
    });

    it('should concatenate additionalContext', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { hookSpecificOutput: { additionalContext: 'context 1' } },
        { hookSpecificOutput: { additionalContext: 'context 2' } },
      ]);
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('context 1\ncontext 2');
    });

    it('should preserve other hookSpecificOutput fields', () => {
      const result = aggregate(HookEventName.PostToolUse, [
        {
          decision: 'allow',
          reason: 'Test reason 1',
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: 'ctx',
          },
        },
        {
          decision: 'allow',
          reason: 'Test reason 2',
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: 'ctx2',
          },
        },
      ]);
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('ctx\nctx2');
    });

    it('should concatenate artifact arrays and drop malformed artifacts fields', () => {
      const result = aggregate(HookEventName.PostToolUse, [
        {
          hookSpecificOutput: {
            artifacts: [
              { title: 'Report', workspacePath: 'report.html' },
              { workspacePath: 'missing-title.html' },
              null,
            ],
          },
        },
        {
          hookSpecificOutput: {
            artifacts: { title: 'Malformed' },
            other: 'kept',
          },
        },
      ]);

      expect(result.finalOutput?.hookSpecificOutput).toMatchObject({
        artifacts: [{ title: 'Report', workspacePath: 'report.html' }],
        other: 'kept',
      });
    });

    it('should preserve PostToolBatch stop decisions across multiple hooks', () => {
      const hookOutput = accessorsFor<PostToolBatchHookOutput>(
        HookEventName.PostToolBatch,
        [
          { continue: false, stopReason: 'first hook stopped' },
          { continue: true },
        ],
      );
      expect(hookOutput.shouldStopExecution()).toBe(true);
      expect(hookOutput.getEffectiveReason()).toBe('first hook stopped');
    });

    it('should preserve PostToolBatch deny decisions after aggregation', () => {
      const hookOutput = accessorsFor<PostToolBatchHookOutput>(
        HookEventName.PostToolBatch,
        [{ decision: 'deny', reason: 'blocked' }, { decision: 'allow' }],
      );
      expect(hookOutput.shouldStopExecution()).toBe(true);
      expect(hookOutput.getEffectiveReason()).toBe('blocked');
    });
  });

  // Verified through PermissionRequestHookOutput's accessors, which ensures
  // the merged output is consumable by that class.
  describe('mergePermissionRequestOutputs', () => {
    const permission = (...decisions: Array<Record<string, unknown>>) =>
      accessorsFor<PermissionRequestHookOutput>(
        HookEventName.PermissionRequest,
        decisions.map((decision) => ({ hookSpecificOutput: { decision } })),
      );

    it('should prioritize deny over allow', () => {
      const hookOutput = permission(
        { behavior: 'allow' },
        { behavior: 'deny' },
      );
      expect(hookOutput.isPermissionDenied()).toBe(true);
    });

    it('should concatenate messages', () => {
      const hookOutput = permission(
        { message: 'msg1', behavior: 'allow' },
        { message: 'msg2', behavior: 'allow' },
      );
      expect(hookOutput.getDenyMessage()).toBe('msg1\nmsg2');
    });

    it('should use last updatedInput', () => {
      const hookOutput = permission(
        { updatedInput: { arg: '1' }, behavior: 'allow' },
        { updatedInput: { arg: '2' }, behavior: 'allow' },
      );
      expect(hookOutput.getUpdatedToolInput()).toEqual({ arg: '2' });
    });

    it('should concatenate updatedPermissions', () => {
      const hookOutput = permission(
        { updatedPermissions: [{ type: 'read' }], behavior: 'allow' },
        { updatedPermissions: [{ type: 'write' }], behavior: 'allow' },
      );
      expect(hookOutput.getUpdatedPermissions()).toEqual([
        { type: 'read' },
        { type: 'write' },
      ]);
    });

    it('should set interrupt true if any hook sets it', () => {
      const hookOutput = permission(
        { behavior: 'deny', interrupt: false },
        { behavior: 'deny', interrupt: true },
      );
      expect(hookOutput.shouldInterrupt()).toBe(true);
    });

    it('should produce output consumable by PermissionRequestHookOutput accessors', () => {
      const hookOutput = permission(
        { behavior: 'allow', message: 'first msg', updatedInput: { arg: '1' } },
        { behavior: 'deny', message: 'second msg', updatedInput: { arg: '2' } },
      );

      expect(hookOutput.isPermissionDenied()).toBe(true);
      expect(hookOutput.getUpdatedToolInput()).toEqual({ arg: '2' });
      expect(hookOutput.getDenyMessage()).toBe('first msg\nsecond msg');
    });
  });

  describe('mergePermissionRequestOutputs updatedInput', () => {
    const decisionOf = (...updatedInputs: unknown[]) =>
      (
        aggregate(
          HookEventName.PermissionRequest,
          updatedInputs.map((updatedInput) => ({
            hookSpecificOutput: {
              decision: { behavior: 'allow', updatedInput },
            },
          })),
        ).finalOutput as PermissionRequestHookOutput
      ).getUpdatedToolInput();

    it('keeps the last replacement, including an empty one', () => {
      expect(decisionOf({ a: 1 }, {})).toEqual({});
    });

    it.each([null, false, 0, ''])(
      'keeps an invalid replacement %j over a later valid one',
      (invalid) => {
        expect(decisionOf(invalid, { a: 1 })).toBeNull();
      },
    );
  });

  describe('mergeSimple (default case)', () => {
    it('should use later values for simple fields', () => {
      const result = aggregate(HookEventName.Notification, [
        { reason: 'first', continue: true },
        { reason: 'second', continue: false },
      ]);
      expect(result.finalOutput?.reason).toBe('second');
      expect(result.finalOutput?.continue).toBe(false);
    });

    it('should concatenate additionalContext from multiple hooks', () => {
      const result = aggregate(HookEventName.Notification, [
        {
          hookSpecificOutput: {
            additionalContext: 'ctx1',
            otherField: 'value1',
          },
        },
        { hookSpecificOutput: { additionalContext: 'ctx2' } },
      ]);
      // mergeSimple concatenates additionalContext with newlines
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('ctx1\nctx2');
      // otherField is overwritten (later value wins since it's not special-cased)
      expect(
        result.finalOutput?.hookSpecificOutput?.['otherField'],
      ).toBeUndefined();
    });

    it('falls through to mergeSimple/DefaultHookOutput for MessageDisplay (no control-effect merge logic)', () => {
      // MessageDisplay is fire-and-forget with no control effects, so it has no
      // case in aggregateResults's switch nor in createSpecificHookOutput. This
      // pins it to the same default path as Notification/PostCompact, not the
      // OR-logic (mergeWithOrLogic) path of control-affecting events.
      const result = aggregate(
        HookEventName.MessageDisplay,
        [
          { hookSpecificOutput: { additionalContext: 'a' } },
          { hookSpecificOutput: { additionalContext: 'b' } },
        ],
        10,
      );

      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('a\nb');
      expect(result.finalOutput?.constructor.name).toBe('DefaultHookOutput');
    });
  });

  describe('createSpecificHookOutput', () => {
    it('should create PreToolUseHookOutput for PreToolUse', () => {
      const result = aggregate(HookEventName.PreToolUse, [{ continue: true }]);
      // The finalOutput should be an instance of PreToolUseHookOutput
      expect(result.finalOutput).toBeDefined();
      expect((result.finalOutput as { continue?: boolean }).continue).toBe(
        true,
      );
    });

    it('should create StopHookOutput for Stop', () => {
      const result = aggregate(HookEventName.Stop, [{ stopReason: 'test' }]);
      expect(result.finalOutput).toBeDefined();
      expect((result.finalOutput as { stopReason?: string }).stopReason).toBe(
        'test',
      );
    });

    it('should create PermissionRequestHookOutput for PermissionRequest', () => {
      const result = aggregate(HookEventName.PermissionRequest, [
        { hookSpecificOutput: { decision: { behavior: 'allow' } } },
      ]);
      expect(result.finalOutput).toBeDefined();
    });
  });

  describe('edge cases', () => {
    it('should handle empty outputs array', () => {
      const result = aggregate(HookEventName.PreToolUse, []);
      expect(result.finalOutput).toBeUndefined();
    });

    it('should handle single output', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { decision: 'allow', reason: 'single' },
      ]);
      expect(result.finalOutput?.decision).toBe('allow');
      expect(result.finalOutput?.reason).toBe('single');
    });

    it('should handle outputs without hookSpecificOutput', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { decision: 'allow' },
        { reason: 'test' },
      ]);
      expect(result.finalOutput?.decision).toBe('allow');
      expect(result.finalOutput?.reason).toBe('test');
    });

    it('should handle decision allow when no block', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { decision: 'allow' },
        { decision: 'allow' },
      ]);
      expect(result.finalOutput?.decision).toBe('allow');
    });
  });

  describe.each([HookEventName.Stop, HookEventName.SubagentStop])(
    '%s command feedback',
    (event) => {
      const runner = new HookRunner();
      const commandResult = (stdout: string, exitCode = 0, stderr = '') =>
        runner.commandResult(
          { type: HookType.Command, command: 'check' },
          event,
          stdout,
          stderr,
          exitCode,
          0,
        );
      const continuationFor = (...results: HookExecutionResult[]) => {
        const { finalOutput } = aggregator.aggregateResults(results, event);
        const stopOutput = finalOutput as StopHookOutput | undefined;
        return stopOutput?.getContinuationReason();
      };
      const feedback = (additionalContext: string) =>
        JSON.stringify({
          hookSpecificOutput: { hookEventName: event, additionalContext },
        });

      it('ignores a single malformed hookSpecificOutput', () => {
        const malformed = commandResult('{"hookSpecificOutput":"diagnostic"}');

        expect(continuationFor(malformed)).toBeUndefined();
      });

      it('keeps valid feedback when another hook returns a malformed hookSpecificOutput', () => {
        const malformed = commandResult('{"hookSpecificOutput":"diagnostic"}');
        const successful = commandResult(feedback('Run <tests>'));

        expect(continuationFor(malformed, successful)).toBe(
          'Run &lt;tests&gt;',
        );
      });

      it('discards feedback from a non-blocking command failure', () => {
        const failed = commandResult(feedback('Partial result'), 1);
        const successful = commandResult(feedback('Run tests'));

        expect(continuationFor(failed)).toBeUndefined();
        expect(continuationFor(failed, successful)).toBe('Run tests');
      });

      it('continues with stderr on exit code 2', () => {
        const blocked = commandResult(
          feedback('Ignored stdout'),
          2,
          'Run checks',
        );

        expect(continuationFor(blocked)).toBe('Run checks');
      });
    },
  );

  describe('SubagentStop - mergeWithOrLogic', () => {
    it('should use mergeWithOrLogic for SubagentStop event', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { reason: 'first reason', decision: 'allow' },
        { reason: 'second reason', decision: 'allow' },
      ]);
      expect(result.finalOutput?.reason).toBe('first reason\nsecond reason');
    });

    it('should block when any SubagentStop hook blocks', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { reason: 'output looks good', decision: 'allow' },
        { reason: 'output too short', decision: 'block' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
    });

    it('should concatenate additionalContext for SubagentStop', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { hookSpecificOutput: { additionalContext: 'context from hook 1' } },
        { hookSpecificOutput: { additionalContext: 'context from hook 2' } },
      ]);
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('context from hook 1\ncontext from hook 2');
    });

    it('should handle continue=false for SubagentStop', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { continue: true },
        { continue: false, stopReason: 'subagent should stop' },
      ]);
      expect(result.finalOutput?.continue).toBe(false);
      expect(result.finalOutput?.stopReason).toBe('subagent should stop');
    });
  });

  describe('createSpecificHookOutput - SubagentStop', () => {
    it('should create StopHookOutput for SubagentStop', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { decision: 'block', reason: 'Output too short' },
      ]);
      expect(result.finalOutput).toBeDefined();
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe('Output too short');
    });

    // These two verify the output is consumable by StopHookOutput accessors.
    it('should create StopHookOutput with isBlockingDecision for SubagentStop', () => {
      const hookOutput = accessorsFor(HookEventName.SubagentStop, [
        { decision: 'block', reason: 'Continue working on the task' },
      ]);
      expect(hookOutput.isBlockingDecision()).toBe(true);
      expect(hookOutput.getEffectiveReason()).toBe(
        'Continue working on the task',
      );
    });

    it('should create StopHookOutput with allow decision for SubagentStop', () => {
      const hookOutput = accessorsFor(HookEventName.SubagentStop, [
        { decision: 'allow', reason: 'Output looks complete' },
      ]);
      expect(hookOutput.isBlockingDecision()).toBe(false);
    });
  });

  describe('Todo events - mergeWithOrLogic', () => {
    it('should block TodoCreated when any hook blocks', () => {
      const result = aggregate(HookEventName.TodoCreated, [
        { reason: 'policy violation', decision: 'block' },
        { reason: 'looks fine', decision: 'allow' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe('policy violation\nlooks fine');
    });

    it('should block TodoCompleted when a later hook allows', () => {
      const result = aggregate(HookEventName.TodoCompleted, [
        { reason: 'already completed elsewhere', decision: 'block' },
        { reason: 'completion approved', decision: 'allow' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe(
        'already completed elsewhere\ncompletion approved',
      );
    });
  });

  describe('PreCompact - mergeWithOrLogic', () => {
    it('keeps a block when a later hook allows, and joins the instructions', () => {
      const result = aggregate(HookEventName.PreCompact, [
        { decision: 'block', reason: 'deploy in progress' },
        {
          decision: 'allow',
          hookSpecificOutput: { additionalContext: 'keep file list' },
        },
        { hookSpecificOutput: { additionalContext: 'keep open todos' } },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe('deploy in progress');
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('keep file list\nkeep open todos');
    });

    it('reports only the effective reasons from PreCompact vetoes', () => {
      const output = accessorsFor(HookEventName.PreCompact, [
        { decision: 'block', reason: 'archive pending' },
        { decision: 'deny', continue: false, stopReason: 'deploy pending' },
        {
          decision: 'allow',
          reason: 'preflight allowed',
          continue: false,
          stopReason: 'preflight finished',
        },
      ]);

      expect(output.isBlockingDecision()).toBe(true);
      expect(output.getEffectiveReason()).toBe(
        'archive pending\ndeploy pending',
      );
    });

    it('does not report an allowing reason for a reasonless PreCompact veto', () => {
      const output = accessorsFor(HookEventName.PreCompact, [
        { decision: 'block' },
        { decision: 'allow', reason: 'preflight allowed' },
      ]);

      expect(output.getEffectiveReason()).toBe('No reason provided');
    });
  });

  describe('StopFailure - fire-and-forget special handling', () => {
    it('should always return success true for StopFailure', () => {
      const result = aggregateAll(HookEventName.StopFailure, {
        success: false,
        error: new Error('Hook failed'),
      });
      expect(result.success).toBe(true);
    });

    it('should ignore all outputs for StopFailure', () => {
      const result = aggregate(HookEventName.StopFailure, [
        { decision: 'block', reason: 'should be ignored' },
        { continue: false, stopReason: 'also ignored' },
      ]);
      expect(result.allOutputs).toEqual([]);
      expect(result.finalOutput).toBeUndefined();
    });

    it('should ignore all errors for StopFailure', () => {
      const result = aggregateAll(
        HookEventName.StopFailure,
        {
          command: 'hook1.sh',
          success: false,
          error: new Error('First error'),
          duration: 50,
        },
        {
          command: 'hook2.sh',
          success: false,
          error: new Error('Second error'),
          duration: 75,
        },
      );
      expect(result.success).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it('should calculate total duration for StopFailure', () => {
      const result = aggregateAll(
        HookEventName.StopFailure,
        { command: 'hook1.sh' },
        { command: 'hook2.sh', duration: 200 },
      );
      expect(result.totalDuration).toBe(300);
    });

    it('should return empty result for StopFailure with no hooks', () => {
      const result = aggregator.aggregateResults([], HookEventName.StopFailure);
      expect(result.success).toBe(true);
      expect(result.allOutputs).toEqual([]);
      expect(result.errors).toEqual([]);
      expect(result.totalDuration).toBe(0);
      expect(result.finalOutput).toBeUndefined();
    });
  });

  describe('PostCompact - mergeSimple', () => {
    it('should use mergeSimple for PostCompact event', () => {
      const result = aggregate(HookEventName.PostCompact, [
        { reason: 'first', continue: true },
        { reason: 'second', continue: false },
      ]);
      // mergeSimple uses later values for simple fields
      expect(result.finalOutput?.reason).toBe('second');
      expect(result.finalOutput?.continue).toBe(false);
    });

    it('should concatenate additionalContext for PostCompact', () => {
      const result = aggregate(HookEventName.PostCompact, [
        { hookSpecificOutput: { additionalContext: 'context 1' } },
        { hookSpecificOutput: { additionalContext: 'context 2' } },
      ]);
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('context 1\ncontext 2');
    });

    it('should handle single output for PostCompact', () => {
      const result = aggregate(HookEventName.PostCompact, [
        {
          hookSpecificOutput: {
            hookEventName: 'PostCompact',
            additionalContext: 'single context',
          },
        },
      ]);
      expect(result.finalOutput).toBeDefined();
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('single context');
    });
  });

  describe('terminalSequence merging', () => {
    // One 10ms result per [command, output] pair.
    const aggregateTerminal = (
      event: HookEventName,
      ...hooks: Array<[string, HookOutput]>
    ) =>
      aggregateAll(
        event,
        ...hooks.map(([command, output]) => ({
          command,
          output,
          duration: 10,
        })),
      );

    it('preserves single terminalSequence in OR-logic events', () => {
      const result = aggregateTerminal(HookEventName.Notification, [
        'echo test',
        { terminalSequence: '\x07' },
      ]);
      expect(result.finalOutput?.terminalSequence).toBe('\x07');
    });

    it('concatenates terminalSequence from multiple outputs', () => {
      const result = aggregateTerminal(
        HookEventName.PreToolUse,
        ['hook1', { terminalSequence: '\x07' }],
        ['hook2', { terminalSequence: '\x1b]9;hello\x07' }],
      );
      expect(result.finalOutput?.terminalSequence).toBe('\x07\x1b]9;hello\x07');
    });

    it('omits terminalSequence when no outputs have it', () => {
      const result = aggregateTerminal(HookEventName.Stop, [
        'echo test',
        { continue: true },
      ]);
      expect(result.finalOutput?.terminalSequence).toBeUndefined();
    });

    it('preserves terminalSequence in simple merge events', () => {
      const result = aggregateTerminal(
        HookEventName.SessionStart,
        ['hook1', { terminalSequence: '\x1b]0;title\x07' }],
        ['hook2', { terminalSequence: '\x07' }],
      );
      expect(result.finalOutput?.terminalSequence).toBe('\x1b]0;title\x07\x07');
    });

    it('preserves terminalSequence in PermissionRequest merge', () => {
      const result = aggregateTerminal(HookEventName.PermissionRequest, [
        'hook1',
        {
          terminalSequence: '\x07',
          hookSpecificOutput: { decision: { behavior: 'allow' } },
        },
      ]);
      expect(result.finalOutput?.terminalSequence).toBe('\x07');
    });

    it('does not affect decision fields when terminalSequence is present', () => {
      const result = aggregateTerminal(HookEventName.PreToolUse, [
        'hook1',
        { decision: 'block', reason: 'blocked', terminalSequence: '\x07' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe('blocked');
      expect(result.finalOutput?.terminalSequence).toBe('\x07');
    });
  });

  describe('mergeWithOrLogic - PreToolUse permissionDecision ranking', () => {
    const aggregatePreToolUse = (outputs: HookOutput[]) => {
      const results: HookExecutionResult[] = outputs.map((output) => ({
        hookConfig: { type: HookType.Command, command: 'echo test' },
        eventName: HookEventName.PreToolUse,
        success: true,
        output,
        duration: 100,
      }));
      return aggregator.aggregateResults(results, HookEventName.PreToolUse);
    };

    const preToolUseOutput = (
      permissionDecision: 'allow' | 'deny' | 'ask',
      permissionDecisionReason: string,
    ): HookOutput => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision,
        permissionDecisionReason,
      },
    });

    it('deny wins over allow regardless of hook order (deny first)', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('deny', 'deny-hook: DENY'),
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.isDenied()).toBe(true);
    });

    it('deny wins over allow regardless of hook order (allow first)', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
        preToolUseOutput('deny', 'deny-hook: DENY'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.isDenied()).toBe(true);
    });

    const commandResult = (
      exitCode: number,
      stdout: string,
      stderr = '',
      name?: string,
    ) =>
      new HookRunner().commandResult(
        { type: HookType.Command, command: 'check', name },
        HookEventName.PreToolUse,
        stdout,
        stderr,
        exitCode,
        0,
      );

    const denialReason = (...results: HookExecutionResult[]) => {
      const { finalOutput } = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );
      const output = finalOutput as PreToolUseHookOutput;
      expect(output.isDenied()).toBe(true);
      return output.getPermissionDecisionReason();
    };

    it.each(['', 'guard blocked'])(
      'keeps a PreToolUse exit 2 over an allow in either order (stderr: "%s")',
      (stderr) => {
        const allow = JSON.stringify(preToolUseOutput('allow', 'approved'));
        const blocked = commandResult(2, allow, stderr);
        const allowed = commandResult(0, allow);

        const reason = stderr || 'Command hook blocked with exit code 2';
        expect(denialReason(blocked)).toBe(reason);
        expect(denialReason(blocked, allowed)).toBe(reason);
        expect(denialReason(allowed, blocked)).toBe(reason);
      },
    );

    it.each([
      [undefined, '', 'Command hook'],
      ['guard', '  ', 'Hook "guard"'],
      ['\x1b[31m\n\t', '', 'Command hook'],
      [
        '\x1b[31mred\n' + 'x'.repeat(120),
        '',
        'Hook "red ' + 'x'.repeat(93) + '..."',
      ],
    ])('keeps the silent exit-2 reason for hook %s', (name, stderr, label) => {
      const blocked = commandResult(2, '', stderr, name);
      const allowed = commandResult(0, 'ok');

      const reason = label + ' blocked with exit code 2';
      expect(denialReason(blocked)).toBe(reason);
      expect(denialReason(blocked, allowed)).toBe(reason);
      expect(denialReason(allowed, blocked)).toBe(reason);
    });

    it('keeps the other denial reason alongside a silent exit 2 in either order', () => {
      const silent = commandResult(2, '');
      const explicit = commandResult(2, '', 'Blocked by policy');
      const allowed = commandResult(0, 'ok');
      for (const results of [
        [silent, explicit, allowed],
        [explicit, allowed, silent],
      ]) {
        expect(
          denialReason(...results)
            ?.split('\n')
            .sort(),
        ).toEqual([
          'Blocked by policy',
          'Command hook blocked with exit code 2',
        ]);
      }
    });

    it('deny wins over ask', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('ask', 'ask-hook: ASK'),
        preToolUseOutput('deny', 'deny-hook: DENY'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
    });

    it('ask wins over allow', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('ask', 'ask-hook: ASK'),
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('ask');
      expect(finalOutput.isAsk()).toBe(true);
    });

    it('reason comes from the winning decision; same-rank reasons concatenate', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
        preToolUseOutput('deny', 'deny-hook-1: DENY'),
        preToolUseOutput('deny', 'deny-hook-2: DENY'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.getPermissionDecisionReason()).toBe(
        'deny-hook-1: DENY\ndeny-hook-2: DENY',
      );
    });

    it('single hook output is unchanged', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('allow');
      expect(finalOutput.getPermissionDecisionReason()).toBe(
        'allow-hook: ALLOW',
      );
    });

    it('keeps last-wins for unrelated hookSpecificOutput fields', () => {
      const outputs: HookOutput[] = [
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'deny-hook: DENY',
            updatedInput: { url: 'https://first.example' },
          },
        },
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            permissionDecisionReason: 'allow-hook: ALLOW',
            updatedInput: { url: 'https://second.example' },
          },
        },
      ];

      const result = aggregatePreToolUse(outputs);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.hookSpecificOutput?.['updatedInput']).toEqual({
        url: 'https://second.example',
      });
    });

    it('hooks without permissionDecision do not lower the merged rank', () => {
      const outputs: HookOutput[] = [
        preToolUseOutput('deny', 'deny-hook: DENY'),
        { hookSpecificOutput: { additionalContext: 'ctx only' } },
      ];

      const result = aggregatePreToolUse(outputs);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.hookSpecificOutput?.['additionalContext']).toBe(
        'ctx only',
      );
    });
  });
});
