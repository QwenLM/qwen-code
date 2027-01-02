/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { isSystemOverloadedError } from '../session/httpErrors.js';
import { createDaemonWorkspaceActions } from './actions.js';
import type { DaemonScheduledTask } from './types.js';

// Assert the native REST request sent by the SDK, including auth and bodies.
function makeActions(
  token?: string,
  features: string[] = ['scheduled_task_owner_selection'],
) {
  return createDaemonWorkspaceActions({
    getClient: () => ({ capabilities: async () => ({ features }) }) as never,
    getWorkspaceCwd: () => '/ws',
    baseUrl: '',
    token,
  });
}

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});
const fail = (status: number, body: unknown) => Response.json(body, { status });

describe('scheduled-tasks workspace actions', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const initOf = (call: unknown[]) => call[1] as RequestInit;
  const headersOf = (init: RequestInit) => new Headers(init.headers);

  it('lists tasks with a GET and returns the tasks array', async () => {
    fetchMock.mockResolvedValue(
      ok({ v: 1, tasks: [{ id: 'a' }, { id: 'b' }] }),
    );
    const tasks = await makeActions('tok').listScheduledTasks();
    expect(tasks).toEqual([{ id: 'a' }, { id: 'b' }]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/scheduled-tasks');
    expect(initOf(fetchMock.mock.calls[0]).method ?? 'GET').toBe('GET');
    expect(headersOf(init).get('Authorization')).toBe('Bearer tok');
  });

  it('keeps the daemon timezone on an empty list', async () => {
    fetchMock.mockResolvedValue(
      ok({ v: 1, tasks: [], schedulerTimeZone: 'UTC' }),
    );
    const tasks = await makeActions().listScheduledTasks();
    expect(tasks).toHaveLength(0);
    expect(tasks.schedulerTimeZone).toBe('UTC');
  });

  it('returns [] when the response omits tasks', async () => {
    fetchMock.mockResolvedValue(ok({ v: 1 }));
    expect(await makeActions().listScheduledTasks()).toEqual([]);
  });

  it('creates a task with a POST + JSON body', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'x' }));
    const res = await makeActions().createScheduledTask({
      cron: '0 9 * * *',
      prompt: 'p',
    });
    expect(res).toEqual({ id: 'x' });
    const init = initOf(fetchMock.mock.calls[0]);
    expect(fetchMock.mock.calls[0][0]).toBe('/scheduled-tasks');
    expect(init.method).toBe('POST');
    expect(headersOf(init).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(init.body as string)).toMatchObject({
      cron: '0 9 * * *',
      prompt: 'p',
    });
  });

  it('updates with a PATCH and URL-encodes the id', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'a/b' }));
    await makeActions().updateScheduledTask('a/b', { enabled: false });
    const init = initOf(fetchMock.mock.calls[0]);
    expect(fetchMock.mock.calls[0][0]).toBe('/scheduled-tasks/a%2Fb');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body as string)).toEqual({ enabled: false });
  });

  it('deletes with a DELETE', async () => {
    fetchMock.mockResolvedValue(ok({ deleted: true, id: 'id1' }));
    await makeActions().deleteScheduledTask('id1');
    const init = initOf(fetchMock.mock.calls[0]);
    expect(fetchMock.mock.calls[0][0]).toBe('/scheduled-tasks/id1');
    expect(init.method).toBe('DELETE');
  });

  it('throws with the server error message on a non-ok response', async () => {
    fetchMock.mockResolvedValue(
      fail(400, { error: 'bad cron', code: 'invalid_cron' }),
    );
    await expect(
      makeActions().createScheduledTask({ cron: 'x', prompt: 'p' }),
    ).rejects.toThrow(/bad cron/);
  });

  it('preserves overload error identity for fresh task creation and a cold run', async () => {
    const body = {
      error: 'System overloaded (cpu_load)',
      code: 'system_overloaded',
    };
    for (const operation of [
      () =>
        makeActions().createScheduledTask({ cron: '0 9 * * *', prompt: 'p' }),
      () => makeActions().runScheduledTask('task-1'),
    ]) {
      fetchMock.mockResolvedValueOnce(fail(503, body));
      await expect(operation()).rejects.toSatisfy(
        (error) =>
          error instanceof DaemonHttpError && isSystemOverloadedError(error),
      );
    }
  });

  describe('workspace-qualified targeting', () => {
    it('lists a named workspace via the qualified route', async () => {
      fetchMock.mockResolvedValue(ok({ v: 1, tasks: [] }));
      await makeActions().listScheduledTasks('ws-2');
      expect(fetchMock.mock.calls[0][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks',
      );
    });

    it('creates in a named workspace via the qualified route', async () => {
      fetchMock.mockResolvedValue(ok({ id: 'x' }));
      await makeActions().createScheduledTask(
        { cron: '0 9 * * *', prompt: 'p' },
        'ws-2',
      );
      expect(fetchMock.mock.calls[0][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks',
      );
      expect(initOf(fetchMock.mock.calls[0]).method).toBe('POST');
    });

    it('patches / runs / deletes a task in a named workspace', async () => {
      fetchMock.mockResolvedValue(ok({ id: 'a' }));
      await makeActions().updateScheduledTask('a', { enabled: false }, 'ws-2');
      await makeActions().runScheduledTask('a', 'ws-2');
      await makeActions().deleteScheduledTask('a', 'ws-2');
      expect(fetchMock.mock.calls[0][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks/a',
      );
      expect(fetchMock.mock.calls[1][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks/a/run',
      );
      expect(fetchMock.mock.calls[2][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks/a',
      );
    });

    it('sends the expected session on mutation routes, including null', async () => {
      fetchMock.mockResolvedValue(ok({ id: 'a' }));
      await makeActions().updateScheduledTask(
        'a',
        { enabled: false },
        undefined,
        'session-a',
      );
      await makeActions().runScheduledTask('unbound', undefined, null);
      await makeActions().deleteScheduledTask('a', 'ws-2', 'session/b');

      const urls = fetchMock.mock.calls.map(
        ([url]) => new URL(url, 'http://local'),
      );
      expect(urls[0].searchParams.get('expectedSessionId')).toBe('session-a');
      expect(urls[1].searchParams.get('expectedSessionId')).toBe('');
      expect(urls[2].pathname).toBe('/workspaces/ws-2/scheduled-tasks/a');
      expect(urls[2].searchParams.get('expectedSessionId')).toBe('session/b');
    });

    it('url-encodes both the workspace selector and the task id', async () => {
      fetchMock.mockResolvedValue(ok({ id: 'a' }));
      await makeActions().updateScheduledTask(
        'a/b',
        { enabled: false },
        '/abs/path',
      );
      expect(fetchMock.mock.calls[0][0]).toBe(
        '/workspaces/%2Fabs%2Fpath/scheduled-tasks/a%2Fb',
      );
    });

    it('falls back to the primary (unqualified) route when omitted', async () => {
      fetchMock.mockResolvedValue(ok({ v: 1, tasks: [] }));
      await makeActions().listScheduledTasks();
      await makeActions().listScheduledTasks(undefined);
      expect(fetchMock.mock.calls[0][0]).toBe('/scheduled-tasks');
      expect(fetchMock.mock.calls[1][0]).toBe('/scheduled-tasks');
    });
  });

  it('posts a lifecycle action with its revision and keeps the 409 status on the error', async () => {
    const task = {
      id: 'watch',
      sessionId: 's1',
      lifecycle: { role: 'verify', repo: 'o/r', pr: 7, revision: 'r1' },
    } as unknown as DaemonScheduledTask;
    fetchMock.mockResolvedValue(ok({}));
    await makeActions('tok').changePrLifecycle!(task, 'pause', 'ws-2');
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/workspaces/ws-2/scheduled-tasks/watch/pr-lifecycle',
    );
    const init = initOf(fetchMock.mock.calls[0]);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      sessionId: 's1',
      revision: 'r1',
      action: 'pause',
    });

    const staleBody = {
      error: 'Watch ownership or schedule changed. Refresh the watch.',
      code: 'pr_lifecycle_stale_revision',
    };
    fetchMock.mockResolvedValue(fail(409, staleBody));
    const error = await makeActions().changePrLifecycle!(task, 'pause').catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DaemonHttpError);
    expect((error as DaemonHttpError).status).toBe(409);
    expect((error as DaemonHttpError).message).toContain('Watch ownership');
    // The route overloads 409, so the body's code is the caller's only
    // discriminator and must survive the throw.
    expect((error as DaemonHttpError).body).toEqual(staleBody);
  });
});

describe('owner-selected scheduled-task mutations', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends an owner-selected mutation when the capability is advertised', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'child' }));
    await makeActions().updateScheduledTask(
      'child',
      { enabled: false },
      undefined,
      'session-a',
    );
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/scheduled-tasks/child?expectedSessionId=session-a',
    );
  });

  it('rejects owner selection before HTTP when the daemon lacks the capability', async () => {
    await expect(
      makeActions(undefined, []).deleteScheduledTask(
        'child',
        undefined,
        'session-a',
      ),
    ).rejects.toThrow('expectedSessionId');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('scheduled-task routing workspace actions', () => {
  it('uses an explicit workspace even when no current workspace is bound', async () => {
    const qualified = {
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      }),
      createSessionGroup: vi.fn().mockResolvedValue({ id: 'group-1' }),
      workspaceProviders: vi.fn().mockResolvedValue({ providers: [] }),
    };
    const client = {
      workspaceByCwd: vi.fn().mockReturnValue(qualified),
      listSessionGroups: vi.fn(),
      createSessionGroup: vi.fn(),
      workspaceProviders: vi.fn(),
    };
    const actions = createDaemonWorkspaceActions({
      getClient: () => client as never,
      getWorkspaceCwd: () => undefined,
      baseUrl: '',
    });

    await actions.listSessionGroups('/repo/secondary');
    await actions.createSessionGroup(
      { name: 'Automations', color: 'blue' },
      '/repo/secondary',
    );
    await actions.loadProviders('/repo/secondary');

    expect(client.workspaceByCwd).toHaveBeenCalledTimes(3);
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/repo/secondary');
    expect(qualified.listSessionGroups).toHaveBeenCalledOnce();
    expect(qualified.createSessionGroup).toHaveBeenCalledWith({
      name: 'Automations',
      color: 'blue',
    });
    expect(qualified.workspaceProviders).toHaveBeenCalledOnce();
    expect(client.listSessionGroups).not.toHaveBeenCalled();
    expect(client.createSessionGroup).not.toHaveBeenCalled();
    expect(client.workspaceProviders).not.toHaveBeenCalled();
  });

  it('uses an explicit workspace when a different workspace is bound', async () => {
    const qualified = {
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      }),
      createSessionGroup: vi.fn().mockResolvedValue({ id: 'group-1' }),
      workspaceProviders: vi.fn().mockResolvedValue({ providers: [] }),
    };
    const client = {
      workspaceByCwd: vi.fn().mockReturnValue(qualified),
      listSessionGroups: vi.fn(),
      createSessionGroup: vi.fn(),
      workspaceProviders: vi.fn(),
    };
    const actions = createDaemonWorkspaceActions({
      getClient: () => client as never,
      getWorkspaceCwd: () => '/repo/main',
      baseUrl: '',
    });

    await actions.listSessionGroups('/repo/secondary');
    await actions.createSessionGroup(
      { name: 'Automations', color: 'blue' },
      '/repo/secondary',
    );
    await actions.loadProviders('/repo/secondary');

    expect(client.workspaceByCwd).toHaveBeenCalledTimes(3);
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/repo/secondary');
    expect(client.listSessionGroups).not.toHaveBeenCalled();
    expect(client.createSessionGroup).not.toHaveBeenCalled();
    expect(client.workspaceProviders).not.toHaveBeenCalled();
  });

  it('uses unqualified actions when the explicit workspace is already bound', async () => {
    const client = {
      workspaceByCwd: vi.fn(),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      }),
      createSessionGroup: vi.fn().mockResolvedValue({ id: 'group-1' }),
      workspaceProviders: vi.fn().mockResolvedValue({ providers: [] }),
    };
    const actions = createDaemonWorkspaceActions({
      getClient: () => client as never,
      getWorkspaceCwd: () => '/repo/main',
      baseUrl: '',
    });

    await actions.listSessionGroups('/repo/main');
    await actions.createSessionGroup(
      { name: 'Automations', color: 'blue' },
      '/repo/main',
    );
    await actions.loadProviders('/repo/main');

    expect(client.workspaceByCwd).not.toHaveBeenCalled();
    expect(client.listSessionGroups).toHaveBeenCalledOnce();
    expect(client.createSessionGroup).toHaveBeenCalledOnce();
    expect(client.workspaceProviders).toHaveBeenCalledOnce();
  });
});
