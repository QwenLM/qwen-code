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

function config(query?: SubSessionQuerier, threshold = 25_000): Config {
  return {
    getSubSessionQuerier: () => query,
    getTruncateToolOutputThreshold: () => threshold,
  } as Config;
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
    // A list is bounded metadata, so its display keeps every field and the
    // scheduler's gate still owns its size.
    expect(res.returnDisplay).toBe(res.llmContent);
    expect(res.outputBudgetApplied).toBeUndefined();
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

  it('surfaces degraded tracking in the snapshot and its display', async () => {
    const snapshot = {
      timedOut: true,
      tasks: [
        {
          taskId: 'stalled',
          status: 'running',
          trackingStatus: 'no-progress',
        },
        {
          taskId: 'lost',
          status: 'running',
          trackingStatus: 'lost-contact',
        },
      ],
    };
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => snapshot)),
    )
      .build({ taskIds: ['stalled', 'lost'] })
      .execute(signal);
    expect(JSON.parse(res.llmContent as string)).toEqual(snapshot);
    expect(res.returnDisplay).toBe(
      'stalled: running (no-progress)\nlost: running (lost-contact)\n0 result(s) (timed out)',
    );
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
    const parsed = JSON.parse(text) as {
      tasks: Array<{
        result: string;
        resultTruncated?: boolean;
        workspaceCwd?: string;
      }>;
    };
    expect(parsed.tasks).toHaveLength(20);
    expect(parsed.tasks.every((t) => t.resultTruncated === true)).toBe(true);
    expect(parsed.tasks.every((t) => t.result.length > 0)).toBe(true);
    // Inside the tool's own budget, and so under the scheduler's 25,000 default.
    expect(text.length).toBeLessThanOrEqual(24_000);
    expect(parsed.tasks[0]?.workspaceCwd).toBe(tasks[0].workspaceCwd);
  });

  it('gives a long result the room the short ones do not need', async () => {
    // The body must exceed the budget for allocation to run at all, and the
    // short results must sit below their even share for water-filling to show.
    const short = 'z'.repeat(800);
    // A homogeneous body would let a head taken from anywhere pass.
    const long = `LONGHEAD-${'y'.repeat(7992)}`;
    const tasks = [
      ...Array.from({ length: 19 }, (_, i) => ({
        taskId: `short-${i}`,
        status: 'completed',
        result: short,
      })),
      { taskId: 'long', status: 'completed', result: long },
    ];
    const snapshot = { timedOut: false, tasks };
    expect(JSON.stringify(snapshot).length).toBeGreaterThan(24_000);
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => snapshot)),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    expect(String(res.llmContent).length).toBeLessThanOrEqual(24_000);
    const parsed = JSON.parse(String(res.llmContent)) as {
      tasks: Array<{ result: string; resultTruncated?: boolean }>;
    };
    // An even split would give the long result ~1,121 units; water-filling
    // leaves it the ~7,226 the short ones did not use.
    expect(parsed.tasks[19]?.result.length).toBeGreaterThan(4_000);
    expect(parsed.tasks[19]?.result.startsWith('LONGHEAD-')).toBe(true);
    expect(
      parsed.tasks
        .slice(0, 19)
        .every((t) => t.result === short && t.resultTruncated === undefined),
    ).toBe(true);
  });

  it('leaves a wait whose body already fits completely untouched', async () => {
    // Reserving the truncation marker for every result must not cut — and so
    // grow — a payload that was already inside the budget.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1${String(i).padStart(2, '0')}`,
      sessionId: `0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1${String(i).padStart(2, '0')}`,
      workspaceCwd: `/Users/dev/work/monorepo/packages/sub-project-${i}/src`,
      label: `investigate failure ${i} in the parser pipeline`,
      status: 'completed',
      startTime: 1_797_000_000_000,
      endTime: 1_797_000_060_000,
      waitingForInput: false,
      result: 'x'.repeat(855),
    }));
    const snapshot = { timedOut: false, tasks };
    // The premise: it fits, but not once 20 markers are reserved on top.
    expect(JSON.stringify(snapshot).length).toBeLessThanOrEqual(24_000);
    expect(JSON.stringify(snapshot).length + 20 * 23).toBeGreaterThan(24_000);
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => snapshot)),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    expect(res.llmContent).toBe(JSON.stringify(snapshot));
  });

  it('delivers the whole payload when truncation is disabled', async () => {
    // The setting's -1 means no gate would have fired, so the cap must not
    // discard output the caller opted out of losing.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `disabled-${i}`,
      status: 'completed',
      result: 'x'.repeat(8000),
    }));
    const snapshot = { timedOut: false, tasks };
    const res = await new WaitSubSessionsTool(
      config(
        vi.fn(async () => snapshot),
        Number.POSITIVE_INFINITY,
      ),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    expect(res.llmContent).toBe(JSON.stringify(snapshot));
    expect(String(res.llmContent).length).toBeGreaterThan(24_000);
  });

  it('keeps the end alone when the share cannot fit the separator', async () => {
    // A share below the separator's own length must fall back to the tail,
    // not spend the whole share on a head that says nothing.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `tail-${i}`,
      status: 'completed',
      result: `${'y'.repeat(7992)}TAILMARK`,
    }));
    // The metadata alone is ~1558 units, so the threshold must clear it and
    // still leave each task a share below the separator's 21 units.
    const res = await new WaitSubSessionsTool(
      config(
        vi.fn(async () => ({ timedOut: false, tasks })),
        1_800,
      ),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    const text = String(res.llmContent);
    expect(text.length).toBeLessThanOrEqual(1_800);
    const parsed = JSON.parse(text) as {
      tasks: Array<{ result: string; resultTruncated?: boolean }>;
    };
    for (const t of parsed.tasks) {
      expect(t.resultTruncated).toBe(true);
      expect(t.result.length).toBeGreaterThan(0);
      expect(t.result.endsWith('MARK')).toBe(true);
      expect(t.result).not.toContain('...[truncated]...');
      expect(tasks[0]!.result.startsWith(t.result)).toBe(false);
    }
  });

  it('sizes results in the form JSON emits them, not their raw length', async () => {
    // Escaping expands a quote or backslash 2x and a control character 6x, so
    // a raw-length budget alone lets the body past the threshold.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `escaped-${i}`,
      status: 'completed',
      result: '"\\\u0001'.repeat(2667),
    }));
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => ({ timedOut: false, tasks }))),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    const text = String(res.llmContent);
    expect(text.length).toBeLessThanOrEqual(24_000);
    const parsed = JSON.parse(text) as {
      tasks: Array<{ result: string; resultTruncated?: boolean }>;
    };
    expect(parsed.tasks.every((t) => t.resultTruncated === true)).toBe(true);
    expect(parsed.tasks.every((t) => t.result.length > 0)).toBe(true);
  });

  it('honours a configured truncation threshold below the cap', async () => {
    // Both gates that would honour the setting stand down for a marked body,
    // so the tool has to clamp to it itself.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `configured-${i}`,
      status: 'completed',
      result: 'x'.repeat(8000),
    }));
    const res = await new WaitSubSessionsTool(
      config(
        vi.fn(async () => ({ timedOut: false, tasks })),
        8_000,
      ),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    const text = String(res.llmContent);
    expect(text.length).toBeLessThanOrEqual(8_000);
    const parsed = JSON.parse(text) as { tasks: Array<{ result: string }> };
    expect(parsed.tasks).toHaveLength(20);
    expect(parsed.tasks.every((t) => t.result.length > 0)).toBe(true);
  });

  it('keeps every child conclusion when a wide wait has to cut', async () => {
    // A result is the child's final answer: cutting only the head would drop
    // the part that answers the question from all 20 tasks.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `conclusion-${i}`,
      status: 'completed',
      result: `HEAD-${i}-${'x'.repeat(7900)}\nCONCLUSION-${i}`,
    }));
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => ({ timedOut: false, tasks }))),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    const text = String(res.llmContent);
    expect(text.length).toBeLessThanOrEqual(24_000);
    const parsed = JSON.parse(text) as {
      tasks: Array<{ result: string; resultTruncated?: boolean }>;
    };
    expect(
      parsed.tasks.every((t, i) => t.result.endsWith(`CONCLUSION-${i}`)),
    ).toBe(true);
    expect(parsed.tasks.every((t) => t.resultTruncated === true)).toBe(true);
    expect(parsed.tasks[0]?.result).toContain('...[truncated]...');
    expect(parsed.tasks[0]?.result.startsWith('HEAD-0-')).toBe(true);
  });

  it('keeps the answers when metadata alone fills the budget', async () => {
    // Metadata is the daemon's to bound. Emptying every result would erase the
    // answers while the body stayed over the budget anyway, and the scheduler's
    // gate only persists above its own threshold — so nothing would keep them.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `deep-${i}`,
      status: 'completed',
      workspaceCwd: `/w/${'p'.repeat(2000)}`,
      result: 'x'.repeat(8000),
    }));
    const snapshot = { timedOut: false, tasks };
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => snapshot)),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    expect(res.llmContent).toBe(JSON.stringify(snapshot));
    // Over the budget, so it was not sized: the generic gate owns its size.
    expect(String(res.llmContent).length).toBeGreaterThan(24_000);
    expect(res.outputBudgetApplied).toBeUndefined();
  });

  it('keeps the answers when the room cannot give every result a unit', async () => {
    // A positive room below one unit per result still empties most rows, so
    // the erasure check cannot be limited to a room of zero.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `tight-${i}`,
      status: 'completed',
      result: 'x'.repeat(8000),
    }));
    const snapshot = { timedOut: false, tasks };
    const metadataOnly = {
      timedOut: false,
      tasks: tasks.map(({ taskId, status }) => ({
        taskId,
        status,
        result: '',
      })),
    };
    const overhead = JSON.stringify(metadataOnly).length + 20 * 23;
    // The premise: some room is left, but less than one unit per result.
    expect(overhead).toBeLessThan(1_585);
    expect(overhead + 20).toBeGreaterThan(1_585);
    expect(JSON.stringify(snapshot).length).toBeGreaterThan(1_585);
    const res = await new WaitSubSessionsTool(
      config(
        vi.fn(async () => snapshot),
        1_585,
      ),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    expect(res.llmContent).toBe(JSON.stringify(snapshot));
    expect(res.outputBudgetApplied).toBeUndefined();
  });

  it.each([
    [
      'keeps the answers when a share cannot afford one control character',
      '\u0001',
      6,
    ],
    ['keeps the answers when a share cannot afford one quote', '"', 2],
  ])('%s', async (_name, char, cost) => {
    // One character costs `cost` emitted units, so a share of one unit per
    // result affords nothing — and the emptied body would fit the budget,
    // get marked, and stand the persistence gate down.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `escaped-${i}`,
      status: 'completed',
      result: char.repeat(8000),
    }));
    const snapshot = { timedOut: false, tasks };
    const metadataOnly = {
      timedOut: false,
      tasks: tasks.map(({ taskId, status }) => ({
        taskId,
        status,
        result: '',
      })),
    };
    const overhead = JSON.stringify(metadataOnly).length + 20 * 23;
    const threshold = overhead + 20;
    // The premise: one unit per result, and one character costs more.
    expect(cost).toBeGreaterThan(1);
    expect(JSON.stringify(snapshot).length).toBeGreaterThan(threshold);
    const res = await new WaitSubSessionsTool(
      config(
        vi.fn(async () => snapshot),
        threshold,
      ),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    expect(res.llmContent).toBe(JSON.stringify(snapshot));
    expect(res.outputBudgetApplied).toBeUndefined();
  });

  it('keeps the answers when a share affords only the truncation marker', async () => {
    // A wider share still erases the answer when both halves of the split
    // come back empty and only the separator survives.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `marker-only-${i}`,
      status: 'completed',
      result: '\u0001'.repeat(8000),
    }));
    const snapshot = { timedOut: false, tasks };
    const metadataOnly = {
      timedOut: false,
      tasks: tasks.map(({ taskId, status }) => ({
        taskId,
        status,
        result: '',
      })),
    };
    const overhead = JSON.stringify(metadataOnly).length + 20 * 23;
    // 26 units each: room 5 after the 21-unit separator, so head 1 and tail 4
    // both fall below the six units one control character needs.
    const threshold = overhead + 20 * 26;
    // Over budget, so the whole-snapshot reply comes from the erasure check
    // rather than from the already-fits early return.
    expect(JSON.stringify(snapshot).length).toBeGreaterThan(threshold);
    const res = await new WaitSubSessionsTool(
      config(
        vi.fn(async () => snapshot),
        threshold,
      ),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    expect(res.llmContent).toBe(JSON.stringify(snapshot));
    expect(res.outputBudgetApplied).toBeUndefined();
  });

  it('bounds a wait whose rows mix results with running and unavailable ones', async () => {
    // Only rows carrying a string result can be sized; measuring a running or
    // resultUnavailable row would throw and turn the whole wait into an error.
    const tasks = [
      ...Array.from({ length: 18 }, (_, i) => ({
        taskId: `mixed-${i}`,
        status: 'completed',
        result: 'x'.repeat(8000),
      })),
      { taskId: 'still-running', status: 'running' },
      { taskId: 'cache-evicted', status: 'completed', resultUnavailable: true },
    ];
    const snapshot = { timedOut: false, tasks };
    expect(JSON.stringify(snapshot).length).toBeGreaterThan(24_000);
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => snapshot)),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    expect(res.error).toBeUndefined();
    const text = String(res.llmContent);
    expect(text.length).toBeLessThanOrEqual(24_000);
    expect(res.outputBudgetApplied).toBe(true);
    const parsed = JSON.parse(text) as {
      tasks: Array<{
        taskId: string;
        result?: string;
        resultTruncated?: boolean;
        resultUnavailable?: boolean;
      }>;
    };
    expect(parsed.tasks).toHaveLength(20);
    for (const t of parsed.tasks.slice(0, 18)) {
      expect(t.resultTruncated).toBe(true);
      expect(t.result?.length).toBeGreaterThan(0);
    }
    expect(parsed.tasks[18]).toEqual({
      taskId: 'still-running',
      status: 'running',
    });
    expect(parsed.tasks[19]).toEqual({
      taskId: 'cache-evicted',
      status: 'completed',
      resultUnavailable: true,
    });
  });

  it('hands back an over-budget wait that carries no result at all', async () => {
    // Nothing here is the tool's to cut: the daemon owns the metadata, so the
    // snapshot must survive intact and stay unmarked for the generic gate.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `no-result-${i}`,
      status: 'running',
      workspaceCwd: `/w/${'p'.repeat(2000)}`,
    }));
    const snapshot = { timedOut: true, tasks };
    expect(JSON.stringify(snapshot).length).toBeGreaterThan(24_000);
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => snapshot)),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toBe(JSON.stringify(snapshot));
    expect(res.outputBudgetApplied).toBeUndefined();
  });

  it('never ends a cut result on half a surrogate pair', async () => {
    // A control-character prefix shifts the pairs off the even offsets, so a
    // cut that fits the escaped budget can still end on the leading half of a
    // pair. The lengths differ so the water-filled shares do too.
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1${String(i).padStart(2, '0')}`,
      sessionId: `0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1${String(i).padStart(2, '0')}`,
      workspaceCwd: `/Users/dev/work/monorepo/packages/sub-project-${i}/src`,
      label: `investigate failure ${i} in the parser pipeline`,
      status: 'completed',
      startTime: 1_797_000_000_000,
      endTime: 1_797_000_060_000,
      waitingForInput: false,
      result: '\u0001'.repeat(3) + '😀'.repeat(4000 - i),
    }));
    const res = await new WaitSubSessionsTool(
      config(vi.fn(async () => ({ timedOut: false, tasks }))),
    )
      .build({ taskIds: tasks.map((t) => t.taskId) })
      .execute(signal);
    const parsed = JSON.parse(String(res.llmContent)) as {
      tasks: Array<{ result: string; resultTruncated?: boolean }>;
    };
    const loneSurrogate =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(parsed.tasks.every((t) => t.resultTruncated === true)).toBe(true);
    expect(parsed.tasks.every((t) => !loneSurrogate.test(t.result))).toBe(true);
    expect(parsed.tasks.every((t) => t.result.endsWith('😀'))).toBe(true);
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
