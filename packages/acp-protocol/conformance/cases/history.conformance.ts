/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { expect, vi } from 'vitest';
import { META_KEYS } from '../../src/child/meta-keys.js';
import {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  SESSION_LOAD_UPDATES_METHOD,
} from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';
import { reply, type FakeModel, type Step } from '../fake-model.js';

type Params = Record<string, unknown>;

const INVALID_PARAMS = { code: -32602 };
const NUMBER = expect.any(Number);
const TEXT = expect.stringMatching(/./);
const TIME = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);

const refusedAs = (errorKind: string) => ({ data: { errorKind } });

/** Runs one turn, which ends with this answer. */
async function turn(
  { daemon, model }: { daemon: Daemon; model: FakeModel },
  sessionId: string,
  answer: string,
  ...before: Step[]
) {
  const marker = model.script(...before, reply(answer));
  const text = `PING ${marker}`;
  const promptId = randomUUID();
  const { _meta } = await daemon.prompt(sessionId, text, promptId);
  return { marker, text, promptId, _meta };
}

/** What the user and the agent said. An empty chunk only carries the usage. */
const messages = (updates: SessionUpdate[]): string[] =>
  updates.flatMap((update) =>
    (update.sessionUpdate === 'user_message_chunk' ||
      update.sessionUpdate === 'agent_message_chunk') &&
    update.content.type === 'text' &&
    update.content.text !== ''
      ? [update.content.text]
      : [],
  );

const pageMessages = ({ events }: Params): string[] =>
  messages((events as Array<{ data: SessionUpdate }>).map(({ data }) => data));

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionTranscript,
  async (context) => {
    const { daemon, project } = context;
    const sessionId = await daemon.newSession();
    const read = (params: Params) =>
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId,
        cwd: project,
        ...params,
      });
    /** Follows the cursor to the end, one record at a time. */
    const readPages = async (params: Params) => {
      const pages = [await read({ ...params, limit: 1 })];
      for (let page = pages[0]!; page['hasMore']; pages.push(page)) {
        page = await read({ cursor: page['nextCursor'], limit: 1 });
      }
      return pages.map(pageMessages);
    };
    const one = await turn(context, sessionId, 'ONE');
    const two = await turn(context, sessionId, 'TWO');
    const all = [one.text, 'ONE', two.text, 'TWO'];

    expect(
      await read({ direction: 'backward', limit: 1, flushOnly: true }),
    ).toEqual({ v: 1, sessionId, events: [], hasMore: false });
    const whole = await read({});
    expect(whole).toMatchObject({
      v: 1,
      sessionId,
      hasMore: false,
      startTime: TIME,
      lastUpdated: TIME,
    });
    for (const event of whole['events'] as unknown[]) {
      expect(event).toMatchObject({ v: 1, type: 'session_update' });
    }
    expect(pageMessages(whole)).toEqual(all);

    expect((await readPages({})).flat()).toEqual(all);
    const newestFirst = await readPages({ direction: 'backward' });
    expect(newestFirst.reverse().flat()).toEqual(all);

    await expect(read({ limit: 0 })).rejects.toMatchObject(INVALID_PARAMS);
    await expect(read({ sessionId: randomUUID() })).rejects.toMatchObject({
      code: -32002,
    });
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
  async (context) => {
    const { daemon, project } = context;
    const sessionId = await daemon.newSession();
    const read = (params: Params) =>
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionTurnIndex, {
        sessionId,
        cwd: project,
        ...params,
      });
    const one = await turn(context, sessionId, 'ONE');
    const two = await turn(context, sessionId, 'TWO');

    const index = await read({});
    expect(index).toMatchObject({
      v: 1,
      sessionId,
      snapshot: TEXT,
      totalTurns: 2,
      start: 0,
      turns: [
        { ordinal: 0, turnId: TEXT, kind: 'prompt', label: one.text },
        { ordinal: 1, turnId: TEXT, kind: 'prompt', label: two.text },
      ],
    });
    const { snapshot, turns } = index as {
      snapshot: string;
      turns: Array<{ turnId: string }>;
    };
    expect(await read({ limit: 1 })).toMatchObject({
      totalTurns: 2,
      start: 1,
      turns: [{ label: two.text }],
    });
    expect(await read({ snapshot, start: 0, limit: 1 })).toMatchObject({
      snapshot,
      totalTurns: 2,
      start: 0,
      turns: [turns[0]],
    });

    // What the snapshot and the id of a turn are for.
    const { turnId } = turns[1]!;
    const page = await daemon.request(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      { sessionId, cwd: project, snapshot, atRecordId: turnId },
    );
    expect(page).toMatchObject({ targetRecordId: turnId, hasOlder: true });
    expect(pageMessages(page)).toEqual([two.text, 'TWO']);

    await expect(read({ start: 0 })).rejects.toMatchObject(INVALID_PARAMS);
    await expect(read({ sessionId: randomUUID() })).rejects.toMatchObject({
      code: -32002,
    });
  },
);

const groupsOf = (daemon: Daemon, sessionId: string) =>
  daemon.request(SERVE_STATUS_EXT_METHODS.sessionMessageGroups, {
    sessionId,
  }) as Promise<{ snapshot: string; groups: Array<{ id: string }> }>;

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionMessageGroups,
  async (context) => {
    const { daemon } = context;
    const sessionId = await daemon.newSession();
    const one = await turn(context, sessionId, 'ONE');
    const two = await turn(context, sessionId, 'TWO');

    expect(await groupsOf(daemon, sessionId)).toEqual({
      snapshot: TEXT,
      groups: [one, two].map(({ promptId }) => ({
        id: TEXT,
        promptId,
        promptIds: [promptId],
        recordIds: expect.arrayContaining([TEXT]),
      })),
    });
    await expect(
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionMessageGroups, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete,
  async (context) => {
    const { daemon, model } = context;
    const sessionId = await daemon.newSession();
    const remove = (snapshot: string, groupIds: string[]) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete, {
        sessionId,
        snapshot,
        groupIds,
      });
    const one = await turn(context, sessionId, 'ONE');
    const two = await turn(context, sessionId, 'TWO');
    // A child without the groups is not what this case is about.
    const { snapshot, groups } = await groupsOf(daemon, sessionId).catch(
      () => ({ snapshot: 'none', groups: [{ id: 'none' }] }),
    );
    const id = groups[0]!.id;

    expect(await remove(snapshot, [id])).toEqual({
      deletedGroupIds: [id],
      deletedPromptIds: [one.promptId],
    });
    const { marker } = await turn(context, sessionId, 'THREE');
    const sent = JSON.stringify(model.requests(marker)[0]?.messages);
    expect(sent).not.toContain(one.marker);
    expect(sent).toContain(two.marker);

    await expect(remove(snapshot, [id])).rejects.toMatchObject(
      refusedAs('message_groups_conflict'),
    );
    await expect(remove(snapshot, [])).rejects.toMatchObject(
      refusedAs('invalid_message_groups'),
    );
  },
);

const rewindSnapshotsOf = async (daemon: Daemon, sessionId: string) => {
  const { snapshots } = await daemon.request(
    SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
    { sessionId },
  );
  return snapshots as Array<{ promptId: string }>;
};

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
  async (context) => {
    const { daemon, project, act } = context;
    const file = path.join(project, 'rewind-snapshots.txt');
    const sessionId = await daemon.newSession();
    const one = await turn(context, sessionId, 'ONE');
    const two = await turn(
      context,
      sessionId,
      'TWO',
      act('createFile', { path: file, content: 'content\n' }),
    );

    // The file came with the second turn, so it is new since before both.
    expect(await rewindSnapshotsOf(daemon, sessionId)).toEqual(
      [one, two].map(({ promptId }, turnIndex) => ({
        promptId: TEXT,
        daemonPromptId: promptId,
        turnIndex,
        timestamp: TIME,
        diffStats: { filesChanged: 1, insertions: NUMBER, deletions: NUMBER },
      })),
    );
    await expect(
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionRewind,
  async (context) => {
    const { daemon, model, project, act } = context;
    const sessionId = await daemon.newSession();
    const rewind = (promptId: string, rewindFiles: boolean) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionRewind, {
        sessionId,
        promptId,
        rewindFiles,
      });
    /** A second turn, which makes this file, and the child's id of it. */
    const secondTurn = async (file: string) => {
      const create = act('createFile', { path: file, content: 'content\n' });
      const { marker } = await turn(context, sessionId, 'TWO', create);
      // A child without the snapshots is not what this case is about.
      const snapshots = await rewindSnapshotsOf(daemon, sessionId).catch(
        () => [],
      );
      return { marker, target: snapshots.at(-1)?.promptId ?? 'none' };
    };
    const kept = path.join(project, 'rewind-kept.txt');
    const removed = path.join(project, 'rewind-removed.txt');
    const one = await turn(context, sessionId, 'ONE');

    const first = await secondTurn(kept);
    expect(await rewind(first.target, false)).toMatchObject({
      targetTurnIndex: 1,
      filesChanged: [],
      filesFailed: [],
    });
    expect(await readFile(kept, 'utf8')).toBe('content\n');

    const second = await secondTurn(removed);
    const sent = JSON.stringify(model.requests(second.marker)[0]?.messages);
    expect(sent).toContain(one.marker);
    expect(sent).not.toContain(first.marker);
    expect(await rewind(second.target, true)).toMatchObject({
      targetTurnIndex: 1,
      filesChanged: [expect.stringContaining('rewind-removed.txt')],
      filesFailed: [],
    });
    await expect(readFile(removed)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(rewind(`${sessionId}########99`, false)).rejects.toMatchObject(
      refusedAs('invalid_rewind_target'),
    );
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionBranch,
  async (context) => {
    const { daemon, model, project } = context;
    const sessionId = await daemon.newSession();
    const branch = (params: Params) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
        sessionId,
        cwd: project,
        ...params,
      });
    const NAME = expect.stringMatching(/^Copy/);
    const one = await turn(context, sessionId, 'ONE');
    const two = await turn(context, sessionId, 'TWO');

    const targetSessionId = randomUUID();
    const copy = await branch({ name: 'Copy', targetSessionId });
    expect(copy).toEqual({
      newSessionId: targetSessionId,
      title: NAME,
      displayName: NAME,
    });
    await daemon.loadSession(targetSessionId);
    expect(messages(daemon.updates(targetSessionId))).toEqual([
      one.text,
      'ONE',
      two.text,
      'TWO',
    ]);
    const { marker } = await turn(context, targetSessionId, 'THREE');
    const sent = JSON.stringify(model.requests(marker)[0]?.messages);
    expect(sent).toContain(one.marker);
    expect(sent).toContain(two.marker);

    // Without an id the child makes one. No two copies have the same name.
    const again = await branch({ name: 'Copy' });
    expect(again).toEqual({
      newSessionId: TEXT,
      title: NAME,
      displayName: NAME,
    });
    expect([sessionId, targetSessionId]).not.toContain(again['newSessionId']);
    expect(again['displayName']).not.toBe(copy['displayName']);

    const point = one._meta?.[META_KEYS.branchPoint] as Params | undefined;
    const atRecordId = point?.['checkpointUuid'];
    expect(atRecordId).toEqual(TEXT);
    const { newSessionId } = await branch({ atRecordId });
    await daemon.loadSession(newSessionId as string);
    expect(messages(daemon.updates(newSessionId as string))).toEqual([
      one.text,
      'ONE',
    ]);

    await expect(branch({ atRecordId: randomUUID() })).rejects.toMatchObject(
      refusedAs('branch_point_invalid'),
    );
    await expect(branch({ sessionId: randomUUID() })).rejects.toMatchObject(
      refusedAs('session_not_found'),
    );
  },
);

conformance.daemonToChildRequest(
  SESSION_LOAD_UPDATES_METHOD,
  async (context) => {
    const { daemon } = context;
    const sessionId = await daemon.newSession();
    const one = await turn(context, sessionId, 'ONE');
    const two = await turn(context, sessionId, 'TWO');

    const history = await daemon.request(SESSION_LOAD_UPDATES_METHOD, {
      sessionId,
    });
    expect(history).toMatchObject({ startTime: TIME, lastUpdated: TIME });
    expect(history['partial']).toBeUndefined();
    expect(messages(history['updates'] as SessionUpdate[])).toEqual([
      one.text,
      'ONE',
      two.text,
      'TWO',
    ]);

    expect(
      await daemon.request(SESSION_LOAD_UPDATES_METHOD, {
        sessionId: randomUUID(),
      }),
    ).toEqual({ updates: [] });
    await expect(
      daemon.request(SESSION_LOAD_UPDATES_METHOD, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.recordingDegraded,
  async (context) => {
    const { daemon, runtimeDir } = context;
    const sessionId = await daemon.newSession();
    await turn(context, sessionId, 'ONE');

    // This fails when the child removes a directory meanwhile.
    const files = await vi.waitFor(() =>
      readdir(runtimeDir, { recursive: true }),
    );
    // No child can write to a directory.
    for (const file of files) {
      if (path.basename(file) !== `${sessionId}.jsonl`) continue;
      await rm(path.join(runtimeDir, file));
      await mkdir(path.join(runtimeDir, file));
    }
    await turn(context, sessionId, 'TWO').catch(() => {});

    expect(
      await daemon.nextNotification(
        CHILD_NOTIFICATIONS.recordingDegraded,
        (params) => params['sessionId'] === sessionId,
      ),
    ).toEqual({ v: 1, sessionId, reason: 'write_failed' });
  },
);
