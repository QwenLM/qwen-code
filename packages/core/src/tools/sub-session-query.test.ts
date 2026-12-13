/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config, SubSessionQuerier } from '../config/config.js';
import {
  ListSubSessionsTool,
  WaitSubSessionsTool,
} from './sub-session-query.js';
import { ToolErrorType } from './tool-error.js';

function config(query?: SubSessionQuerier): Config {
  return { getSubSessionQuerier: () => query } as Config;
}

describe('sub-session queries', () => {
  const signal = new AbortController().signal;

  it('lists only the caller’s tasks and defers both schemas', async () => {
    const query = vi.fn(async () => ({ tasks: [{ taskId: 'a' }] }));
    const list = new ListSubSessionsTool(config(query));
    for (const tool of [list, new WaitSubSessionsTool(config(query))]) {
      expect(tool.shouldDefer).toBe(true);
      expect(tool.alwaysLoad).toBe(false);
    }
    expect(() => list.build({ caller: 'other' } as never)).toThrow();
    const res = await list.build({}).execute(signal);
    expect(query).toHaveBeenCalledWith({}, signal);
    expect(res.llmContent).toBe('{"tasks":[{"taskId":"a"}]}');
    // A list is bounded metadata, so its display keeps every field.
    expect(res.returnDisplay).toBe(res.llmContent);
  });

  it('forwards wait defaults, snapshot mode and cancellation signal', async () => {
    const query = vi.fn(async () => ({ timedOut: true }));
    const wait = new WaitSubSessionsTool(config(query));
    const taskIds = ['a', 'b'];
    const res = await wait.build({ taskIds }).execute(signal);
    expect(query).toHaveBeenCalledWith(
      { taskIds, mode: 'all', timeoutMs: 30000 },
      signal,
    );
    expect(res.llmContent).toBe('{"timedOut":true}');
    const snapshot = { taskIds, mode: 'any' as const, timeoutMs: 0 };
    await wait.build(snapshot).execute(signal);
    expect(query).toHaveBeenLastCalledWith(snapshot, signal);
  });

  it('keeps the display compact while the model still gets the full payload', async () => {
    const big = 'x'.repeat(8000);
    const snapshot = {
      timedOut: false,
      tasks: [
        { taskId: 'a', status: 'completed', result: big },
        { taskId: 'b', status: 'running' },
        { taskId: 'c', status: 'unavailable' },
      ],
    };
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => snapshot)),
    )
      .build({ taskIds: ['a', 'b', 'c'] })
      .execute(signal);
    expect(res.llmContent).toBe(JSON.stringify(snapshot));
    expect(res.returnDisplay).toBe(
      'a: completed\nb: running\nc: unavailable\n1 result(s)',
    );
    expect(String(res.returnDisplay)).not.toContain(big);
  });

  it('counts an empty-string reply as a result', async () => {
    // A sub-session that finished with no text still reported a result; only
    // an absent `result` (running, or resultUnavailable) is not one.
    const res = await new WaitSubSessionsTool(
      config(
        vi.fn(async () => ({
          tasks: [
            { taskId: 'quiet', status: 'completed', result: '' },
            { taskId: 'evicted', status: 'completed', resultUnavailable: true },
          ],
        })),
      ),
    )
      .build({ taskIds: ['quiet', 'evicted'] })
      .execute(signal);
    expect(res.returnDisplay).toBe(
      'quiet: completed\nevicted: completed\n1 result(s)',
    );
  });

  it('marks a timed-out display and handles an empty task list', async () => {
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => ({ timedOut: true, tasks: [] }))),
    )
      .build({ taskIds: ['a'] })
      .execute(signal);
    expect(res.returnDisplay).toBe('0 result(s) (timed out)');
  });

  it('keeps a 20-task wait parseable and under the truncation threshold', async () => {
    // Include the metadata the daemon really sends: it is what pushed an
    // earlier, results-only fixture under the threshold while production was
    // over it.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1${String(i).padStart(2, '0')}`,
      sessionId: `0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1${String(i).padStart(2, '0')}`,
      workspaceCwd: `/Users/dev/work/monorepo/packages/sub-project-${i}/src`,
      label: `investigate failure ${i} in the parser pipeline`,
      status: 'completed',
      startTime: 1_797_000_000_000,
      endTime: 1_797_000_060_000,
      waitingForInput: false,
      result: 'x'.repeat(8000),
    }));
    const tool = new WaitSubSessionsTool(
      config(vi.fn(async () => ({ timedOut: false, tasks }))),
    );
    // Self-managed size, so the scheduler must not replace the JSON.
    expect(tool.maxOutputChars).toBe(Infinity);
    const res = await tool
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    // The generic gate stands down only for a marked body.
    expect(res.outputBudgetApplied).toBe(true);
    const text = String(res.llmContent);
    expect(text.length).toBeLessThan(25_000);
    const parsed = JSON.parse(text) as {
      tasks: Array<{
        result: string;
        resultTruncated?: boolean;
        workspaceCwd?: string;
      }>;
    };
    expect(parsed.tasks).toHaveLength(20);
    expect(parsed.tasks.every((t) => t.resultTruncated === true)).toBe(true);
    expect(parsed.tasks.every((t) => t.result.length <= 700)).toBe(true);
    expect(parsed.tasks[0]?.workspaceCwd).toBe(tasks[0].workspaceCwd);
  });

  it('leaves a small wait result untouched', async () => {
    const res = await new WaitSubSessionsTool(
      config(
        vi.fn(async () => ({
          tasks: [{ taskId: 'a', status: 'completed', result: 'short' }],
        })),
      ),
    )
      .build({ taskIds: ['a'] })
      .execute(signal);
    expect(JSON.parse(String(res.llmContent))).toEqual({
      tasks: [{ taskId: 'a', status: 'completed', result: 'short' }],
    });
  });

  it('accepts inclusive upper bounds', () => {
    const taskIds = Array.from({ length: 20 }, (_, i) =>
      String(i).padStart(256, 'x'),
    );
    expect(
      new WaitSubSessionsTool(config()).validateToolParams({
        taskIds,
        timeoutMs: 300000,
      }),
    ).toBeNull();
  });

  it.each([
    {},
    { taskIds: [] },
    { taskIds: ['a', 'a'] },
    { taskIds: Array.from({ length: 21 }, (_, i) => String(i)) },
    { taskIds: [''] },
    { taskIds: ['a b'] },
    { taskIds: ['x'.repeat(257)] },
    { taskIds: [1] },
    { taskIds: ['a'], mode: 'one' },
    { taskIds: ['a'], timeoutMs: -1 },
    { taskIds: ['a'], timeoutMs: 1.5 },
    { taskIds: ['a'], timeoutMs: 300001 },
    { taskIds: ['a'], caller: 'other' },
  ])('rejects invalid waits: %j', (params) => {
    expect(() =>
      new WaitSubSessionsTool(config()).build(params as never),
    ).toThrow();
  });

  it('fails as JSON when the daemon is no longer wired', async () => {
    const res = await new ListSubSessionsTool(config())
      .build({})
      .execute(signal);
    expect(res.error?.message).toContain('qwen serve');
    expect(res.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(res.llmContent).toBe(JSON.stringify({ error: res.error?.message }));
  });

  it('rethrows abort errors instead of reporting a tool execution failure', async () => {
    const controller = new AbortController();
    const query = vi.fn(async (_q, sig: AbortSignal) => {
      controller.abort(new Error('cancelled'));
      sig.throwIfAborted();
      return {};
    });
    await expect(
      new WaitSubSessionsTool(config(query))
        .build({ taskIds: ['a'] })
        .execute(controller.signal),
    ).rejects.toThrow('cancelled');
  });

  it('rejects non-object params on list_sub_sessions strictly', () => {
    expect(
      new ListSubSessionsTool(config()).validateToolParams(
        null as unknown as Record<string, never>,
      ),
    ).not.toBeNull();
  });
});
