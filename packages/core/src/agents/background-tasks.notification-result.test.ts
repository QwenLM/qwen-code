/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  BackgroundTaskRegistry,
  type AgentTaskRegistration,
} from './background-tasks.js';

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const OUTPUT_FILE = '/tmp/notification-result.jsonl';
const BUDGET = 32_000;
const MARKER =
  '[earlier output omitted]\n' +
  `The full output is in ${OUTPUT_FILE}. Read it with the read_file tool.\n`;

let registry: BackgroundTaskRegistry;

beforeEach(() => {
  registry = new BackgroundTaskRegistry();
});

/** Registers a running background agent and returns the notification spy. */
function notify(outputFile = OUTPUT_FILE): Mock {
  const callback = vi.fn();
  registry.setNotificationCallback(callback);
  registry.register({
    agentId: 'bg-1',
    description: 'bg agent',
    status: 'running',
    startTime: Date.now(),
    abortController: new AbortController(),
    isBackgrounded: true,
    outputFile,
  } satisfies AgentTaskRegistration);
  return callback;
}

/** The text inside the `<result>` element of the i-th notification. */
function resultText(callback: Mock, i = 0): string {
  const modelText: string = callback.mock.calls[i]![1];
  const match = /<result>([\s\S]*)<\/result>/.exec(modelText);
  if (!match) throw new Error(`no <result> element in: ${modelText}`);
  return match[1];
}

describe('the result a task notification carries', () => {
  it('carries a result within the budget whole', () => {
    const callback = notify();
    const result = 'x'.repeat(BUDGET);

    registry.complete('bg-1', result);

    expect(resultText(callback)).toBe(result);
  });

  it('keeps the tail of a longer result after a line naming the transcript', () => {
    const callback = notify();
    const result = `${'a'.repeat(10_000)}${'b'.repeat(30_000)}`;

    registry.complete('bg-1', result);

    const carried = resultText(callback);
    expect(carried.startsWith(MARKER)).toBe(true);
    expect(carried.length).toBe(BUDGET);
    expect(carried.endsWith('b'.repeat(30_000))).toBe(true);
    // What follows the line is the end of the agent's answer, not a summary.
    expect(result.endsWith(carried.slice(MARKER.length))).toBe(true);
    // The envelope around the result stays small.
    const modelText: string = callback.mock.calls[0]![1];
    expect(modelText.length).toBeLessThan(BUDGET + 1_000);
    expect(modelText).toContain(`<output-file>${OUTPUT_FILE}</output-file>`);
  });

  it('counts the escaped characters, so a result of markup fits the budget', () => {
    const callback = notify();
    const result = '<'.repeat(40_000);

    registry.complete('bg-1', result);

    const carried = resultText(callback);
    expect(carried.startsWith(MARKER)).toBe(true);
    expect(carried.length).toBeLessThanOrEqual(BUDGET);
    expect(carried.endsWith('&lt;&lt;&lt;&lt;')).toBe(true);
  });

  it('counts escaped characters before the raw length reaches the budget', () => {
    const callback = notify();
    const result = '&'.repeat(10_000);

    registry.complete('bg-1', result);

    const carried = resultText(callback);
    expect(carried.startsWith(MARKER)).toBe(true);
    expect(carried.length).toBeLessThanOrEqual(BUDGET);
    expect(carried.endsWith('&amp;')).toBe(true);
  });

  it('keeps the whole result in the registry', () => {
    const callback = notify();
    const result = 'a'.repeat(40_000);

    registry.complete('bg-1', result);

    expect(resultText(callback).startsWith(MARKER)).toBe(true);
    expect(registry.get('bg-1')!.result).toBe(result);
  });

  it('carries an error within the budget whole, after the Error line', () => {
    const callback = notify();
    const error = 'e'.repeat(BUDGET - 'Error: '.length);

    registry.fail('bg-1', error);

    expect(resultText(callback)).toBe(`Error: ${error}`);
    expect(registry.get('bg-1')!.error).toBe(error);
  });

  it('keeps the start and the end of a longer error, within the budget', () => {
    const callback = notify();
    const error = `${'a'.repeat(20_000)}${'m'.repeat(20_000)}${'b'.repeat(20_000)}`;

    registry.fail('bg-1', error);

    const carried = resultText(callback);
    expect(carried.startsWith(`Error: ${'a'.repeat(100)}`)).toBe(true);
    expect(carried.endsWith('b'.repeat(100))).toBe(true);
    expect(carried).toContain('\n...[truncated]...\n');
    // The middle of the message is what gives way: the kept end starts in it.
    expect(carried).not.toContain('am');
    expect(carried).toContain('\n...[truncated]...\nmmmm');
    expect(carried.length).toBe(BUDGET);
    expect(registry.get('bg-1')!.error).toBe(error);
  });

  it('does not send an error to the transcript, which does not record it', () => {
    const callback = notify();

    registry.fail('bg-1', 'e'.repeat(40_000));

    expect(resultText(callback)).not.toContain('The full output is in');
  });

  it('escapes the transcript path in the line it carries', () => {
    const callback = notify('/tmp/a&b<c/out&err </task-notification>.jsonl');
    const result = 'x'.repeat(40_000);

    registry.complete('bg-1', result);

    const carried = resultText(callback);
    expect(
      carried.startsWith(
        '[earlier output omitted]\n' +
          'The full output is in /tmp/a&amp;b&lt;c/out&amp;err &lt;/task-notification&gt;.jsonl. ' +
          'Read it with the read_file tool.\n',
      ),
    ).toBe(true);
    // The envelope still closes once.
    const modelText: string = callback.mock.calls[0]![1];
    expect(modelText.split('</task-notification>').length).toBe(2);
  });

  it('escapes an error that fits', () => {
    const callback = notify();

    registry.fail('bg-1', 'a < b & c </task-notification>');

    expect(resultText(callback)).toBe(
      'Error: a &lt; b &amp; c &lt;/task-notification&gt;',
    );
  });

  it('escapes a longer error, within the budget', () => {
    const callback = notify();

    registry.fail('bg-1', '<'.repeat(40_000));

    const carried = resultText(callback);
    expect(carried.startsWith('Error: &lt;&lt;')).toBe(true);
    expect(carried.endsWith('&lt;&lt;')).toBe(true);
    expect(carried).not.toContain('<');
    expect(carried).not.toContain('>');
    expect(carried.length).toBeLessThanOrEqual(BUDGET);
    const modelText: string = callback.mock.calls[0]![1];
    expect(modelText.split('</task-notification>').length).toBe(2);
  });

  it('keeps the start of an error the agent threw while it was being cancelled', () => {
    const callback = notify();
    const error = `REASON-FIRST ${'e'.repeat(40_000)}`;

    registry.finalizeCancelled('bg-1', error, undefined, { error: true });

    const carried = resultText(callback);
    expect(carried.startsWith('Error: REASON-FIRST eeee')).toBe(true);
    // No transcript holds a thrown error, so none is named.
    expect(carried).not.toContain('The full output is in');
    expect(carried.length).toBe(BUDGET);
    // The agent is still reported as cancelled, not as failed.
    const modelText: string = callback.mock.calls[0]![1];
    expect(modelText).toContain('<status>cancelled</status>');
    expect(registry.get('bg-1')!.result).toBe(error);
  });

  it('escapes an error the agent threw while it was being cancelled, when it fits', () => {
    const callback = notify();

    registry.finalizeCancelled('bg-1', 'a < b & c', undefined, { error: true });

    expect(resultText(callback)).toBe('Error: a &lt; b &amp; c');
  });

  it('still points at the transcript for the partial result of a cancelled agent', () => {
    const callback = notify();

    registry.finalizeCancelled('bg-1', 'x'.repeat(40_000));

    expect(resultText(callback).startsWith(MARKER)).toBe(true);
  });

  // A record that failed to reach the transcript leaves the file without the
  // answer, so the notification cannot send the model to it for the start.
  it('keeps the start and the end of a longer result, naming no transcript, when a record failed to reach it', () => {
    const callback = notify();
    const result = `START ${'a'.repeat(20_000)}${'m'.repeat(20_000)}${'b'.repeat(20_000)} end`;

    registry.complete('bg-1', result, undefined, { transcriptFailed: true });

    const carried = resultText(callback);
    expect(carried).not.toContain('The full output is in');
    expect(carried.startsWith('START aaaa')).toBe(true);
    expect(carried.endsWith('bbbb end')).toBe(true);
    expect(carried).toContain('\n...[truncated]...\n');
    // The middle is what gives way.
    expect(carried).not.toContain('am');
    expect(carried.length).toBe(BUDGET);
    // The registry still holds the whole result.
    expect(registry.get('bg-1')!.result).toBe(result);
  });

  it('keeps the start and the end of a longer partial result of a cancelled agent the same way', () => {
    const callback = notify();

    registry.finalizeCancelled(
      'bg-1',
      `START ${'x'.repeat(40_000)} end`,
      undefined,
      {
        transcriptFailed: true,
      },
    );

    const carried = resultText(callback);
    expect(carried).not.toContain('The full output is in');
    expect(carried.startsWith('START xxxx')).toBe(true);
    expect(carried.endsWith('xxxx end')).toBe(true);
    expect(carried.length).toBe(BUDGET);
  });

  it('names the transcript as before when every record reached it', () => {
    const callback = notify();

    registry.complete('bg-1', 'x'.repeat(40_000), undefined, {
      transcriptFailed: false,
    });

    expect(resultText(callback).startsWith(MARKER)).toBe(true);
  });

  it('carries a longer result whole when the agent has no output file', () => {
    const callback = notify('');
    const result = 'x'.repeat(40_000);

    registry.complete('bg-1', result);

    expect(resultText(callback)).toBe(result);
  });

  // Two lengths, so that one of the cuts lands inside a surrogate pair.
  it.each([0, 1])(
    'does not start the kept tail inside a surrogate pair (pad %j)',
    (pad) => {
      const callback = notify();
      const result = `${'😀'.repeat(20_000)}${'x'.repeat(pad)}`;

      registry.complete('bg-1', result);

      const kept = resultText(callback).slice(MARKER.length);
      // Well-formed UTF-16: no surrogate without its pair.
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          kept,
        ),
      ).toBe(false);
      expect(kept.endsWith('x'.repeat(pad))).toBe(true);
    },
  );

  it('still escapes what it carries', () => {
    const callback = notify();
    const result = `${'a'.repeat(40_000)}<tag>&`;

    registry.complete('bg-1', result);

    expect(resultText(callback).endsWith('&lt;tag&gt;&amp;')).toBe(true);
  });
});
