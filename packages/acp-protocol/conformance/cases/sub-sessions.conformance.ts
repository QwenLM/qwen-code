/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import type { MethodName } from '../../src/child/contract.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';

type Params = Record<string, unknown>;

const {
  cancelSubSessionQuery,
  createSubSession,
  querySubSessions,
  resolveSubSessionWorkspace,
  sessionReference,
  updateAutofixWatch,
} = SERVE_CONTROL_EXT_METHODS;

const prompt = 'Count the lines';

/** The next such request that this session makes. */
const nextFrom = (
  daemon: Daemon,
  callerSessionId: string,
  method: MethodName,
): Promise<Params> =>
  daemon.nextRequest(
    method,
    (params) => params['callerSessionId'] === callerSessionId,
  );

conformance.childToDaemonRequest(
  createSubSession,
  async ({ daemon, act, take }) => {
    const callerSessionId = await daemon.newSession();
    const sessionId = randomUUID();

    daemon.answer(createSubSession, () => ({
      sessionId,
      result: 'COUNTED',
      stopReason: 'end_turn',
    }));
    const name = 'Counter';
    const turn = { prompt, completion: 'first-turn', name } as const;
    const waited = await take(callerSessionId, act('createSubSession', turn));
    expect(await nextFrom(daemon, callerSessionId, createSubSession)).toEqual({
      callerSessionId,
      ...turn,
    });
    expect(waited.told).toContain('COUNTED');

    daemon.answer(createSubSession, () => ({ sessionId, taskId: 'task-1' }));
    const more = { prompt, completion: 'sent', sessionId } as const;
    const sent = await take(callerSessionId, act('createSubSession', more));
    expect(await nextFrom(daemon, callerSessionId, createSubSession)).toEqual({
      callerSessionId,
      ...more,
    });
    expect(sent.told).toContain('task-1');

    const notify = {
      prompt,
      completion: 'sent',
      notifyOnCompletion: true,
    } as const;
    await take(callerSessionId, act('createSubSession', notify));
    expect(await nextFrom(daemon, callerSessionId, createSubSession)).toEqual({
      callerSessionId,
      ...notify,
    });

    daemon.answer(createSubSession, () => {
      throw new Error('No room for it');
    });
    const refused = await take(callerSessionId, act('createSubSession', turn));
    expect(refused.told).toContain('No room for it');
  },
);

conformance.childToDaemonRequest(
  resolveSubSessionWorkspace,
  async ({ daemon, act, take }) => {
    const callerSessionId = await daemon.newSession();
    const workspaceGeneration = 'generation-1';
    daemon.answer(resolveSubSessionWorkspace, () => ({
      workspaceId: 'other',
      workspaceCwd: '/other',
      workspaceGeneration,
      sameWorkspace: false,
    }));
    daemon.answer(createSubSession, () => ({ sessionId: randomUUID() }));
    const there = { prompt, completion: 'sent', workspace: 'other' } as const;
    await take(callerSessionId, act('createSubSession', there));
    expect(
      await nextFrom(daemon, callerSessionId, resolveSubSessionWorkspace),
    ).toEqual({ callerSessionId, workspace: 'other' });
    expect(await nextFrom(daemon, callerSessionId, createSubSession)).toEqual({
      callerSessionId,
      ...there,
      workspaceGeneration,
    });

    daemon.answer(resolveSubSessionWorkspace, () => {
      throw new Error('No such workspace');
    });
    const { told } = await take(
      callerSessionId,
      act('createSubSession', there),
    );
    expect(told).toContain('No such workspace');
    await expect(
      daemon.nextRequest(createSubSession, undefined, 0),
    ).rejects.toThrow('no matching request');
  },
);

conformance.childToDaemonRequest(
  querySubSessions,
  async ({ daemon, project, act, take }) => {
    const callerSessionId = await daemon.newSession();
    const taskId = 'task-1';
    const task = {
      taskId,
      sessionId: randomUUID(),
      workspaceCwd: project,
      label: 'Counter',
      startTime: 1,
      waitingForInput: false,
    };

    daemon.answer(querySubSessions, () => ({
      tasks: [{ ...task, status: 'running' }],
      timedOut: false,
    }));
    const listed = await take(callerSessionId, act('listSubSessions', {}));
    const list = await nextFrom(daemon, callerSessionId, querySubSessions);
    expect(list).toEqual({
      callerSessionId,
      requestId: expect.stringMatching(/./),
    });
    expect(listed.told).toContain('Counter');

    daemon.answer(querySubSessions, () => ({
      tasks: [
        {
          ...task,
          status: 'completed',
          endTime: 2,
          result: 'COUNTED',
          delivery: { resultAvailable: true },
        },
      ],
      timedOut: false,
    }));
    const which = { taskIds: [taskId], timeoutMs: 5000 };
    const waited = await take(
      callerSessionId,
      act('waitForSubSessions', which),
    );
    const wait = await nextFrom(daemon, callerSessionId, querySubSessions);
    expect(wait).toEqual({
      callerSessionId,
      requestId: expect.stringMatching(/./),
      ...which,
      mode: 'all',
    });
    expect(wait['requestId']).not.toBe(list['requestId']);
    expect(waited.told).toContain('COUNTED');
  },
);

conformance.childToDaemonRequest(
  cancelSubSessionQuery,
  async ({ daemon, act, take }) => {
    const callerSessionId = await daemon.newSession();
    let end = () => {};
    daemon.answer(
      querySubSessions,
      () =>
        new Promise((_, reject) => {
          end = () => reject(new Error('Cancelled'));
        }),
    );
    daemon.answer(cancelSubSessionQuery, () => {
      end();
      return {};
    });
    const which = { taskIds: ['task-1'], timeoutMs: 60_000 };
    const turn = take(callerSessionId, act('waitForSubSessions', which));
    turn.catch(() => {});
    const { requestId } = await nextFrom(
      daemon,
      callerSessionId,
      querySubSessions,
    );
    await daemon.cancel(callerSessionId);
    expect(
      await nextFrom(daemon, callerSessionId, cancelSubSessionQuery),
    ).toEqual({ callerSessionId, requestId });
    await turn;
  },
);

conformance.childToDaemonRequest(
  sessionReference,
  async ({ daemon, act, take }) => {
    const callerSessionId = await daemon.newSession();
    const sessionId = randomUUID();
    const workspaceGeneration = 'generation-1';
    const cursor = 'before-this';
    daemon.answer(sessionReference, (params) => {
      if (params['workspaceGeneration'] === undefined) {
        return { workspaceGeneration };
      }
      return params['cursor'] === undefined
        ? { text: 'THE END', truncated: false, nextCursor: cursor }
        : { text: 'THE START', truncated: false };
    });
    const { promptId, told } = await take(
      callerSessionId,
      [
        act('readSession', { sessionId }),
        act('readSession', { sessionId, cursor }),
      ],
      `Sum up @session:${sessionId} for me.`,
    );
    const params = { callerSessionId, promptId, sessionId };
    for (const more of [
      {},
      { workspaceGeneration },
      { workspaceGeneration, cursor },
    ]) {
      expect(await nextFrom(daemon, callerSessionId, sessionReference)).toEqual(
        { ...params, ...more },
      );
    }
    expect(told).toContain('THE END');
    expect(told).toContain('THE START');
  },
);

conformance.childToDaemonRequest(
  updateAutofixWatch,
  async ({ daemon, project, act, take }) => {
    const callerSessionId = await daemon.newSession();
    const pr = 7;
    const task = '0123456789ab';
    const sha = 'a'.repeat(40);
    // What a child keeps of a watch that it started. Only a real pull request
    // could start one here.
    const dir = path.join(project, '.qwen', 'tmp');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, `autofix-pr-${pr}-state.json`),
      JSON.stringify({
        version: 1,
        sessionId: callerSessionId,
        host: 'example.com',
        owner: 'owner',
        repo: 'repo',
        prNumber: pr,
        remote: 'origin',
        pushTarget: 'origin',
        headRefName: 'feature',
        baseRefName: 'main',
        branch: 'feature',
        worktreePath: project,
        inPlace: true,
        inPlaceWatch: true,
        viewer: 'someone',
        prAuthor: 'someone',
        lastKnownHeadSha: sha,
        pushedShas: [],
        handledCommentIds: [],
        postedCommentIds: [],
        watch: { every: 10, reply: true, instructions: '', task },
      }),
    );
    daemon.answer(updateAutofixWatch, () => ({ ok: true, task }));
    const { promptId } = await take(
      callerSessionId,
      act('endWatch', { pr }),
      `Run /autofix-pr stop ${pr}`,
    );
    expect(await nextFrom(daemon, callerSessionId, updateAutofixWatch)).toEqual(
      {
        callerSessionId,
        promptId,
        action: 'disable',
        prUrl: `https://example.com/owner/repo/pull/${pr}`,
        task,
        autonomous: false,
      },
    );
  },
);
