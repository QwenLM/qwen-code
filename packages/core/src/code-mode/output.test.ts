/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { boundCodeModeOutput, EXEC_MAX_OUTPUT_CHARS } from './output.js';
import { executeCodeMode, CodeModeExecutionError } from './host-client.js';
import { ExecTool } from '../tools/exec.js';
import { runWithToolCallRuntime } from './tool-call-runtime.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';

const plan = { bindings: [], collisions: [] };
const runtime = {
  parentCallId: 'exec-test',
  dispatch: async () => {
    throw new Error('nested failure');
  },
};

async function exec(source: string) {
  const config = makeFakeConfig();
  const registry = new ToolRegistry(config);
  config.getToolRegistry = () => registry;
  return runWithToolCallRuntime(runtime, () =>
    new ExecTool(config)
      .build({ source })
      .execute(new AbortController().signal),
  );
}

describe('CodeMode output recovery', () => {
  it('keeps prior text and media with a script failure', async () => {
    try {
      await executeCodeMode(
        "text('COMPLETED'); image('data:image/png;base64,QUJD'); throw new Error('LATER');",
        plan,
        runtime,
        new AbortController().signal,
      );
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(CodeModeExecutionError);
      const failure = error as CodeModeExecutionError;
      expect(failure.result.output).toBe('COMPLETED');
      expect(failure.result.content).toEqual([
        { type: 'image', mimeType: 'image/png', data: 'QUJD' },
      ]);
      expect(failure.message).toContain('LATER');
    }
  });

  it('keeps prior text when a nested tool rejects', async () => {
    await expect(
      executeCodeMode(
        "text('DONE'); await tools.fail({});",
        {
          bindings: [
            {
              name: 'fail',
              jsName: 'fail',
              description: '',
              parametersJsonSchema: {},
              deferred: false,
            },
          ],
          collisions: [],
        },
        runtime,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      result: { output: 'DONE' },
      message: expect.stringContaining('nested failure'),
    });
  });

  it.each([false, true])(
    'bounds complete model output inline (failure %s)',
    async (failed) => {
      const result = await exec(
        `text('BEGIN' + 'x'.repeat(110000) + 'END'); ${failed ? "throw new Error('LATER_ERROR');" : ''}`,
      );
      expect(result.persistedOutputFiles).toEqual([]);
      const text = (result.llmContent as Array<{ text: string }>)[0].text;
      expect(text.length).toBeLessThanOrEqual(EXEC_MAX_OUTPUT_CHARS);
      expect(text).toContain('BEGIN');
      expect(text).toContain('END');
      expect(text).toContain('code mode output truncated');
      if (failed) {
        expect(result.error?.message).toBe(text);
        expect(text).toContain('Script error:');
        expect(text).toContain('LATER_ERROR');
      } else expect(result.error).toBeUndefined();
      expect(text).not.toMatch(/persisted|saved to|\.output/);
    },
  );

  it('bounds large error and return values with the same output budget', async () => {
    const error = await exec(
      "text('BEFORE'); throw new Error('FIRST' + 'e'.repeat(100000) + 'LAST');",
    );
    expect(error.error?.message.length).toBeLessThanOrEqual(
      EXEC_MAX_OUTPUT_CHARS,
    );
    expect(error.error?.message).toContain('BEFORE');
    expect(error.error?.message).toContain('LAST');
    const value = await exec("text('BEFORE'); return 'v'.repeat(100000);");
    expect(value.returnDisplay).toBe('BEFORE');
    expect((value.llmContent as Array<{ text: string }>)[0].text).toBe(
      'BEFORE',
    );
  });

  it('does not expose implicit return values or success text', async () => {
    const result = await exec("'hidden return value'");
    expect(result.returnDisplay).toBe('');
    expect((result.llmContent as Array<{ text: string }>)[0].text).toBe('');
    expect(result.error).toBeUndefined();
  });

  it('respects small budgets at the marker boundary', () => {
    for (let size = 1; size < 40; size++)
      expect(
        boundCodeModeOutput('x'.repeat(100), size).length,
      ).toBeLessThanOrEqual(size);
  });
});

describe('boundCodeModeOutput cuts', () => {
  // The marker takes 32 units of the budget, so a budget of 100 keeps 34
  // units of the head and 34 of the tail: both cuts sit at a fixed place.
  const MARKER = '\n… code mode output truncated …\n';
  const G_CLEF = '\u{1D11E}';
  // The lowest two-unit character: its units are the first of each surrogate
  // range, which is where a guard that starts one unit late lets it through.
  const LOWEST_PAIR = '\u{10000}';
  // The highest two-unit character: its units are the last of each range,
  // which is where a guard that ends one unit early lets it through.
  const HIGHEST_PAIR = '\u{10FFFF}';
  const POWERLINE = '\uE0B0';

  it.each([
    [
      'backs the head cut off a character it lands inside',
      'a'.repeat(33) + G_CLEF + 'b'.repeat(100),
      'a'.repeat(33) + MARKER + 'b'.repeat(34),
    ],
    [
      'backs the tail cut off a character it lands inside',
      'a'.repeat(80) + G_CLEF + 'b'.repeat(33),
      'a'.repeat(34) + MARKER + 'b'.repeat(33),
    ],
    [
      'backs the head cut off the lowest two-unit character',
      'a'.repeat(33) + LOWEST_PAIR + 'b'.repeat(100),
      'a'.repeat(33) + MARKER + 'b'.repeat(34),
    ],
    [
      'backs the tail cut off the lowest two-unit character',
      'a'.repeat(80) + LOWEST_PAIR + 'b'.repeat(33),
      'a'.repeat(34) + MARKER + 'b'.repeat(33),
    ],
    [
      'backs the head cut off the highest two-unit character',
      'a'.repeat(33) + HIGHEST_PAIR + 'b'.repeat(100),
      'a'.repeat(33) + MARKER + 'b'.repeat(34),
    ],
    [
      'backs the tail cut off the highest two-unit character',
      'a'.repeat(80) + HIGHEST_PAIR + 'b'.repeat(33),
      'a'.repeat(34) + MARKER + 'b'.repeat(33),
    ],
    [
      'keeps a character that ends exactly at the head cut',
      'a'.repeat(32) + G_CLEF + 'b'.repeat(100),
      'a'.repeat(32) + G_CLEF + MARKER + 'b'.repeat(34),
    ],
    [
      'keeps a character that starts exactly at the tail cut',
      'a'.repeat(80) + G_CLEF + 'b'.repeat(32),
      'a'.repeat(34) + MARKER + G_CLEF + 'b'.repeat(32),
    ],
    [
      'keeps a private use character that sits exactly at the tail cut',
      'a'.repeat(80) + POWERLINE + 'b'.repeat(33),
      'a'.repeat(34) + MARKER + POWERLINE + 'b'.repeat(33),
    ],
    [
      'leaves the tail cut where it is when a character ends exactly at it',
      'a'.repeat(79) + G_CLEF + 'b'.repeat(34),
      'a'.repeat(34) + MARKER + 'b'.repeat(34),
    ],
  ])('%s', (_name, output, bounded) => {
    const result = boundCodeModeOutput(output, 100);
    expect(result).toBe(bounded);
    expect(result.length).toBeLessThanOrEqual(100);
  });

  it.each([
    [
      'backs the cut off a character it lands inside',
      'a'.repeat(9) + G_CLEF + 'b'.repeat(20),
      'a'.repeat(9),
    ],
    [
      'keeps a character that ends exactly at the cut',
      'a'.repeat(8) + G_CLEF + 'b'.repeat(20),
      'a'.repeat(8) + G_CLEF,
    ],
  ])('with a budget below the marker, %s', (_name, output, bounded) => {
    expect(boundCodeModeOutput(output, 10)).toBe(bounded);
  });
});
