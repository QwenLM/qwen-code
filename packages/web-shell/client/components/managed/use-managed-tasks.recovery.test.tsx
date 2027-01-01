/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedTask,
} from './managed-agent-provider';
import { task, taskEvent } from './managed-task.test-fixtures';
import { useManagedTasks } from './use-managed-tasks';

const outage = Object.assign(new Error('unavailable'), { status: 503 });
const failed: ManagedTask = {
  ...task,
  state: 'failed',
  settledAt: 5,
  actionCapabilities: [],
  outputCursor: 'not-a-checkpoint',
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const tick = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });

async function selectedTask() {
  type Tasks = NonNullable<ManagedAgentProvider['tasks']>;
  const api = {
    list: vi.fn<Tasks['list']>().mockResolvedValue({
      data: [task],
      hasMore: true,
      nextCursor: 'older',
    }),
    get: vi.fn<Tasks['get']>().mockResolvedValue(task),
    listEvents: vi.fn<Tasks['listEvents']>().mockResolvedValue({
      data: [taskEvent('one')],
      nextCursor: 'one',
      hasMore: false,
    }),
  };
  const provider = { tasks: api } as unknown as ManagedAgentProvider;
  const hook = renderHook(
    ({ client, open }) =>
      useManagedTasks(provider, client, task.sessionId, open),
    { initialProps: { client: 'client', open: true } },
  );
  await act(async () => hook.result.current.select(task.taskId));
  expect(hook.result.current.task).toEqual(task);
  return { ...hook, api };
}

it('recovers a failed task and events across two list outages without losing the warning or paging', async () => {
  const { api, result } = await selectedTask();
  api.list.mockRejectedValueOnce(outage).mockRejectedValueOnce(outage);
  api.get.mockResolvedValueOnce(failed);
  api.listEvents.mockResolvedValue({
    data: [taskEvent('one'), taskEvent('two')],
    nextCursor: 'two',
    hasMore: false,
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6_200);
  });
  expect(result.current.task).toEqual(failed);
  expect(result.current.page).toEqual({
    data: [failed],
    hasMore: true,
    nextCursor: 'older',
  });
  expect(api.get).toHaveBeenCalledTimes(3);
  expect(api.listEvents).toHaveBeenNthCalledWith(
    2,
    task.sessionId,
    task.taskId,
    expect.objectContaining({ after: 'one' }),
  );
  expect(result.current.error).toBe(outage);
  expect(result.current.events.map((event) => event.cursor)).toEqual([
    'one',
    'two',
  ]);
  expect(api.listEvents).toHaveBeenLastCalledWith(
    task.sessionId,
    task.taskId,
    expect.objectContaining({ after: 'two' }),
  );
  await tick();
  expect(result.current.error).toBeUndefined();
  expect(result.current.task).toEqual(failed);
});

it('only follows a known row when its first detail poll loses the list', async () => {
  const { api, result } = await selectedTask();
  await act(async () => result.current.select());
  api.list.mockRejectedValue(outage);
  api.get.mockResolvedValueOnce(failed);
  await act(async () => result.current.select(task.taskId));
  expect(result.current.task).toEqual(failed);
  expect(result.current.error).toBe(outage);
  await act(async () => result.current.select('not-in-this-page'));
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(result.current.task).toBeUndefined();
});

it('waits for explicit pagination and resets expired event cursors during an outage', async () => {
  const { api, result } = await selectedTask();
  api.list.mockRejectedValue(outage);
  api.listEvents
    .mockResolvedValueOnce({
      data: [taskEvent('two')],
      nextCursor: 'two',
      hasMore: true,
    })
    .mockRejectedValueOnce(
      new JavaManagedAgentHttpError(409, 'cursor_expired', undefined),
    );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6_200);
  });
  expect(api.listEvents).toHaveBeenCalledTimes(2);
  expect(result.current.moreEvents).toBe(true);
  await act(async () => result.current.loadMoreEvents());
  expect(api.listEvents).toHaveBeenLastCalledWith(
    task.sessionId,
    task.taskId,
    expect.objectContaining({ after: 'two' }),
  );
  expect(result.current.historyGap).toBe(true);
  expect(result.current.events).toEqual([]);
  expect(result.current.error).toBe(outage);
  await tick();
  expect(api.listEvents).toHaveBeenLastCalledWith(
    task.sessionId,
    task.taskId,
    expect.objectContaining({ after: undefined }),
  );
});

it.each([401, 403, 404, 'wrong Session'])(
  'does not read or expose the old selection after a list response of %s',
  async (status) => {
    const { api, result } = await selectedTask();
    if (typeof status === 'number') {
      api.list.mockRejectedValueOnce(
        new JavaManagedAgentHttpError(status, 'denied', undefined),
      );
    } else {
      api.list.mockResolvedValueOnce({
        data: [{ ...task, sessionId: 'other' }],
        hasMore: false,
      });
    }
    api.list.mockRejectedValue(outage);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_200);
    });
    expect(result.current.error).toBeDefined();
    expect(result.current.task).toBeUndefined();
    expect(result.current.events).toEqual([]);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.listEvents).toHaveBeenCalledTimes(1);
  },
);

it('pauses fallback reads while hidden or closed and ignores a stale owner even if get ignores abort', async () => {
  const { api, result, rerender } = await selectedTask();
  const hidden = vi.spyOn(document, 'hidden', 'get');
  const visibility = async (value: boolean) => {
    hidden.mockReturnValue(value);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };
  api.list.mockRejectedValue(new TypeError('Failed to fetch'));
  await visibility(true);
  await tick();
  expect(api.get).toHaveBeenCalledTimes(1);
  await visibility(false);
  expect(api.get).toHaveBeenCalledTimes(2);
  rerender({ client: 'client', open: false });
  await tick();
  expect(api.get).toHaveBeenCalledTimes(2);
  const pending = Promise.withResolvers<ManagedTask>();
  api.get.mockReturnValueOnce(pending.promise);
  await act(async () => rerender({ client: 'client', open: true }));
  expect(api.get).toHaveBeenCalledTimes(3);
  const signal = api.get.mock.lastCall![2].signal;
  await act(async () => rerender({ client: 'other', open: true }));
  expect(signal?.aborted).toBe(true);
  await act(async () => pending.resolve(failed));
  expect(result.current.task).toBeUndefined();
  expect(result.current.events).toEqual([]);
  expect(api.listEvents).toHaveBeenCalledTimes(2);
});

it('retains a cancellation even if recovery returns an older running snapshot', async () => {
  const { api, result } = await selectedTask();
  const pending = Promise.withResolvers<ManagedTask>();
  api.list.mockRejectedValue(
    new JavaManagedAgentHttpError(503, 'unavailable', undefined),
  );
  api.get.mockReturnValueOnce(pending.promise);
  await tick();
  expect(api.get).toHaveBeenCalledTimes(2);
  const cancelled = { ...failed, state: 'cancelled' as const };
  act(() => result.current.apply(cancelled));
  await act(async () => pending.resolve(task));
  expect(result.current.task).toEqual(cancelled);
  expect(result.current.page.data).toEqual([cancelled]);
  expect(result.current.error).toMatchObject({ status: 503 });
});

it('retries the selected read after both list and get are temporarily down', async () => {
  const { api, result } = await selectedTask();
  api.list.mockRejectedValue(outage);
  api.get
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(failed);
  await tick();
  expect(result.current.task).toEqual(task);
  expect(api.listEvents).toHaveBeenCalledTimes(1);
  await tick();
  expect(result.current.task).toEqual(failed);
  expect(api.listEvents.mock.lastCall![2].after).toBe('one');
  expect(result.current.error).toBe(outage);
});

it('keeps a terminal row when a stale get spans a list outage', async () => {
  const { api, result } = await selectedTask();
  api.list
    .mockResolvedValueOnce({ data: [failed], hasMore: false })
    .mockRejectedValueOnce(outage);
  await tick();
  expect(result.current.page.data[0]).toEqual(failed);
  expect(result.current.task).toEqual(failed);
  act(() => result.current.apply(task));
  await tick();
  expect(result.current.task).toEqual(failed);
  expect(result.current.page.data[0]).toEqual(failed);
});

it.each(['get', 'listEvents'] as const)(
  'drops the selection if %s denies access during fallback',
  async (method) => {
    const { api, result } = await selectedTask();
    api.list.mockRejectedValue(outage);
    const denied = Object.assign(new Error('denied'), { status: 403 });
    api[method].mockRejectedValueOnce(denied);
    await tick();
    expect(result.current.error).toBe(denied);
    expect(result.current.selectedId).toBeUndefined();
    expect(result.current.task).toBeUndefined();
    expect(result.current.events).toEqual([]);
    await tick();
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.listEvents).toHaveBeenCalledTimes(method === 'get' ? 1 : 2);
  },
);

it('treats a 403 as denial even if its error code says cursor_expired', async () => {
  const { api, result } = await selectedTask();
  const denied = new JavaManagedAgentHttpError(
    403,
    'cursor_expired',
    undefined,
  );
  api.listEvents.mockRejectedValueOnce(denied);
  await tick();
  expect(result.current.error).toBe(denied);
  expect(result.current.selectedId).toBeUndefined();
  expect(result.current.events).toEqual([]);
  expect(result.current.historyGap).toBe(false);
});

it('does not mix another task’s events into cached history during recovery', async () => {
  const { api, result } = await selectedTask();
  api.list.mockRejectedValue(outage);
  api.listEvents.mockResolvedValueOnce({
    data: [{ ...taskEvent('wrong'), taskId: 'other' }],
    hasMore: false,
    nextCursor: 'wrong',
  });
  await tick();
  expect(result.current.error).toEqual(
    new Error('Task event identity mismatch'),
  );
  expect(result.current.events).toEqual([]);
  expect(result.current.task).toBeUndefined();
});

it('does not follow a mismatched detail into events during a list outage', async () => {
  const { api, result } = await selectedTask();
  api.list.mockRejectedValue(outage);
  api.get.mockResolvedValueOnce({ ...failed, taskId: 'other' });
  await tick();
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(api.listEvents).toHaveBeenCalledTimes(1);
  expect(result.current.task).toBeUndefined();
  expect(result.current.events).toEqual([]);
  expect(result.current.error).toEqual(new Error('Task identity mismatch'));
});
