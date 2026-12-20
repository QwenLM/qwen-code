/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import express from 'express';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  registerWorkspaceQualifiedScheduledTasksRoutes,
  resetLoopWakeupSkipWarningsForTesting,
  setLoopWakeupsAggregationDeadlineForTesting,
} from './scheduled-tasks.js';

import {
  safeBody,
  addLiveSession,
  type Harness,
  makeHarness,
  teardown,
  type QualifiedHarness,
  makeQualifiedHarness,
} from './scheduled-tasks.test-fixtures.js';

const stderrLines = vi.hoisted(() => [] as string[]);

vi.mock(
  '@qwen-code/serve/support/utils/stdioHelpers.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/utils/stdioHelpers.js')
    >()),
    writeStderrLine: (line: string) => stderrLines.push(line),
  }),
);

const SECONDARY_SESSION_ID = 'secondary-wakeup';
describe('scheduled-tasks routes', () => {
  let h: Harness;

  beforeEach(async () => {
    stderrLines.length = 0;
    resetLoopWakeupSkipWarningsForTesting();
    setLoopWakeupsAggregationDeadlineForTesting(undefined);
    h = await makeHarness();
  });

  afterEach(async () => {
    await teardown(h);
  });

  // Seeds the on-disk file directly so a task can carry a real prior fire.
  const seedTask = async (task: Record<string, unknown>) => {
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify([task]), 'utf8');
  };

  it('reports pending loop wakeups of live sessions; tasks format unchanged', async () => {
    await teardown(h);
    h = await makeHarness(true);
    await seedTask({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
    });
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    addLiveSession(h.bridge, 'sess-b', h.workspace);
    h.bridge.wakeupBySession.set('sess-b', {
      id: 'lw-1',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'check the docker slot',
      todoWorkChainId: 'chain-1',
    });

    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    // tasks: the same toView array as before wakeups existed.
    expect(res.body.tasks).toHaveLength(1);
    expect(res.body.tasks[0]).toMatchObject({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      enabled: true,
    });
    // wakeups: fields 1:1 from the session-side status.
    expect(res.body.wakeups).toEqual([
      {
        sessionId: 'sess-b',
        fireAtMs: 1_700_000_060_000,
        createdAt: 1_700_000_000_000,
        prompt: 'check the docker slot',
        todoWorkChainId: 'chain-1',
      },
    ]);
  });

  it('skips a session that dies mid-aggregation (200, not 500)', async () => {
    await teardown(h);
    h = await makeHarness(true);
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    addLiveSession(h.bridge, 'sess-b', h.workspace);
    h.bridge.wakeupBySession.set('sess-a', {
      id: 'lw-a',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'still alive',
    });
    h.bridge.wakeupFailSessions.add('sess-b');

    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body.wakeups).toEqual([
      {
        sessionId: 'sess-a',
        fireAtMs: 1_700_000_060_000,
        createdAt: 1_700_000_000_000,
        prompt: 'still alive',
      },
    ]);
    // The skip count rides in the response; the daemon log keeps one
    // first-occurrence line that names the session.
    expect(res.body.wakeupsSkipped).toBe(1);
    expect(
      stderrLines.some(
        (line) =>
          line.includes('sess-b') && line.includes('wakeup status unreadable'),
      ),
    ).toBe(true);
  });

  it('logs a wedged session once and keeps counting its skips in responses', async () => {
    await teardown(h);
    h = await makeHarness(true);
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    addLiveSession(h.bridge, 'sess-b', h.workspace);
    h.bridge.wakeupFailSessions.add('sess-b');

    const first = await request(h.app).get('/scheduled-tasks?view=wakeups');
    expect(first.status).toBe(200);
    expect(first.body.wakeupsSkipped).toBe(1);
    const skippedLines = () =>
      stderrLines.filter((line) => line.includes('sess-b'));
    expect(skippedLines()).toHaveLength(1);

    // A second poll of the same wedged session: the count repeats, the line does not.
    const second = await request(h.app).get('/scheduled-tasks?view=wakeups');
    expect(second.status).toBe(200);
    expect(second.body.wakeupsSkipped).toBe(1);
    expect(skippedLines()).toHaveLength(1);

    // A different wedged session earns its own first-occurrence line.
    addLiveSession(h.bridge, 'sess-c', h.workspace);
    h.bridge.wakeupFailSessions.add('sess-c');
    const third = await request(h.app).get('/scheduled-tasks?view=wakeups');
    expect(third.status).toBe(200);
    expect(third.body.wakeupsSkipped).toBe(2);
    expect(stderrLines.filter((line) => line.includes('sess-c'))).toHaveLength(
      1,
    );
  });

  it('a wedged sibling loses only itself when the deadline cuts the sweep', async () => {
    // The last session needs a real round trip. A serial chunk barrier
    // would spend the whole deadline on the first session.
    await teardown(h);
    h = await makeHarness(true);
    addLiveSession(h.bridge, 'wedged', h.workspace);
    for (let i = 1; i <= 8; i += 1) {
      addLiveSession(h.bridge, `clean-${i}`, h.workspace);
    }
    addLiveSession(h.bridge, 'armed', h.workspace);
    h.bridge.wakeupBySession.set('armed', {
      id: 'wake-armed',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'loop tick',
    });
    const realStatus = h.bridge.getSessionWakeupStatus.bind(h.bridge);
    h.bridge.getSessionWakeupStatus = (sessionId) =>
      sessionId === 'wedged'
        ? new Promise<never>(() => {
            /* wedged forever */
          })
        : new Promise<void>((resolve) => setTimeout(resolve, 5)).then(() =>
            realStatus(sessionId),
          );
    // Shrink the aggregation deadline so the wedged read expires in real
    // time; faking the clock would race the route's own HTTP round-trip.
    setLoopWakeupsAggregationDeadlineForTesting(300);
    try {
      const res = await request(h.app).get('/scheduled-tasks?view=wakeups');
      expect(res.status).toBe(200);
      expect(res.body.wakeups).toEqual([
        {
          sessionId: 'armed',
          fireAtMs: 1_700_000_060_000,
          createdAt: 1_700_000_000_000,
          prompt: 'loop tick',
        },
      ]);
      expect(res.body.wakeupsSkipped).toBe(1);
      const skipLines = stderrLines.filter((line) =>
        line.includes('wakeup status unreadable'),
      );
      expect(skipLines).toHaveLength(1);
      expect(skipLines[0]).toContain('wedged');
    } finally {
      setLoopWakeupsAggregationDeadlineForTesting(undefined);
    }
  });

  it('reports wakeups: [] when no live sessions exist', async () => {
    await teardown(h);
    h = await makeHarness(true);
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body.wakeups).toEqual([]);
  });

  it('reports wakeups: [] for a target without a wakeups bridge', async () => {
    // The default harness has no runtime -> wakeupsBridge is undefined.
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    h.bridge.wakeupBySession.set('sess-a', {
      id: 'lw-a',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'never queried',
    });
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body.wakeups).toEqual([]);
  });

  it('serves ?view=wakeups even when the tasks file is corrupt', async () => {
    await teardown(h);
    h = await makeHarness(true);
    await seedTask({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
    });
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    h.bridge.wakeupBySession.set('sess-a', {
      id: 'lw-a',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'still here',
    });
    await fsp.writeFile(getCronFilePath(h.workspace), 'CORRUPT {{{', 'utf8');

    const res = await request(h.app)
      .get('/scheduled-tasks')
      .query({ view: 'wakeups' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      v: 1,
      wakeups: [
        {
          sessionId: 'sess-a',
          fireAtMs: 1_700_000_060_000,
          createdAt: 1_700_000_000_000,
          prompt: 'still here',
        },
      ],
    });
  });

  it('serves ?view=tasks without asking the bridge for wakeup statuses', async () => {
    await teardown(h);
    h = await makeHarness(true);
    await seedTask({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
    });
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    h.bridge.wakeupBySession.set('sess-a', {
      id: 'lw-a',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'never queried',
    });

    const res = await request(h.app)
      .get('/scheduled-tasks')
      .query({ view: 'tasks' });
    expect(res.status).toBe(200);
    expect(res.body.tasks).toHaveLength(1);
    expect(res.body).not.toHaveProperty('wakeups');
    expect(h.bridge.wakeupStatusCalls).toEqual([]);
  });

  it('rejects an unknown ?view with 400', async () => {
    const res = await request(h.app)
      .get('/scheduled-tasks')
      .query({ view: 'bogus' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_view');
  });

  it('answers 200 with wakeups: [] when the aggregation itself fails', async () => {
    await teardown(h);
    h = await makeHarness(true);
    await seedTask({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
    });
    h.bridge.listSessionsError = new Error('ACP child wedged');

    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    // The tasks half of the response is untouched by the aggregation fault.
    expect(res.body.tasks).toHaveLength(1);
    expect(res.body.wakeups).toEqual([]);
    // The daemon log names the aggregation — not the tasks file. Assert on
    // the message the tasks-half catch actually writes to stderr (the
    // "may be corrupt" wording lives only in the JSON body).
    expect(
      stderrLines.some(
        (line) =>
          line.includes('wakeup aggregation failed') &&
          line.includes('ACP child wedged'),
      ),
    ).toBe(true);
    expect(
      stderrLines.some((line) =>
        line.includes('failed to read the tasks file'),
      ),
    ).toBe(false);
  });
});
describe('workspace-qualified scheduled-tasks routes', () => {
  let h: QualifiedHarness;

  beforeEach(async () => {
    h = await makeQualifiedHarness();
  });
  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(h.scratch, { recursive: true, force: true });
  });

  const qualified = (id: string) => `/workspaces/${id}/scheduled-tasks`;
  it('serves the targeted workspace pending loop wakeups over the qualified route', async () => {
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );
    h.secondary.bridge.wakeupBySession.set(SECONDARY_SESSION_ID, {
      id: 'lw-1',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'check the docker slot',
    });

    const res = await request(h.app)
      .get(qualified(h.secondary.workspaceId))
      .query({ view: 'wakeups' });

    expect(res.status).toBe(200);
    expect(res.body.wakeups).toEqual([
      {
        sessionId: SECONDARY_SESSION_ID,
        fireAtMs: 1_700_000_060_000,
        createdAt: 1_700_000_000_000,
        prompt: 'check the docker slot',
      },
    ]);
    // The wakeup read went to the SECONDARY runtime's bridge only.
    expect(h.secondary.bridge.wakeupStatusCalls).toEqual([
      SECONDARY_SESSION_ID,
    ]);
    expect(h.primary.bridge.wakeupStatusCalls).toEqual([]);
  });

  it('serves wakeups over the qualified route without session management enabled', async () => {
    // wakeupsBridge is runtime.bridge on the qualified surface regardless of
    // manageScheduledTaskSessions — pin that: a deployment that leaves task
    // session management off still surfaces pending loop wakeups.
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedScheduledTasksRoutes(app, {
      workspaceRegistry: h.workspaceRegistry,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      manageScheduledTaskSessions: false,
      conversationRuntimeActivity: h.activity,
    });
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );
    h.secondary.bridge.wakeupBySession.set(SECONDARY_SESSION_ID, {
      id: 'lw-1',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'check the docker slot',
    });

    const res = await request(app)
      .get(qualified(h.secondary.workspaceId))
      .query({ view: 'wakeups' });

    expect(res.status).toBe(200);
    expect(res.body.wakeups).toHaveLength(1);
    expect(res.body.wakeups[0].sessionId).toBe(SECONDARY_SESSION_ID);
  });
});
