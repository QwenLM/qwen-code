/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import { SESSION_SOURCE_META_KEY } from '../../src/child/meta-keys.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';

type Params = Record<string, unknown>;

const {
  liveCaptureScreenContext,
  liveSpeakToUser,
  liveTaskTool,
  sessionClose,
  sessionLiveConversation,
  sessionLiveTranscript,
  sessionSource,
} = SERVE_CONTROL_EXT_METHODS;

const INVALID_PARAMS = { code: -32602 };

/** Opens a session that the user can talk to. */
const newLiveSession = async (daemon: Daemon): Promise<string> => {
  const source = {
    sourceType: 'default',
    sourceId: `realtime_voice:${randomUUID()}`,
  };
  const sessionId = await daemon.newSession(undefined, undefined, {
    [SESSION_SOURCE_META_KEY]: source,
  });
  // The daemon always sends this too. A child may do without it.
  await daemon.request(sessionSource, { sessionId, ...source }).catch(() => {});
  return sessionId;
};

/** A child without this request is not what the calling case is about. */
const setTalking = (daemon: Daemon, sessionId: string, active: boolean) =>
  daemon
    .request(sessionLiveConversation, { sessionId, active })
    .catch(() => {});

const from = (callerSessionId: string) => (params: Params) =>
  params['callerSessionId'] === callerSessionId;

/** What the model got from its last tool call. */
const toolResultIn = (told: string): string => {
  const messages = JSON.parse(told) as Array<{ role: string }>;
  return JSON.stringify(messages.findLast(({ role }) => role === 'tool'));
};

conformance.daemonToChildRequest(
  sessionLiveConversation,
  async ({ daemon, take }) => {
    const sessionId = await daemon.newSession();
    const set = (params: Params) =>
      daemon.request(sessionLiveConversation, params);
    const hungUp = { sessionId, active: false };
    expect(await set(hungUp)).toEqual(hungUp);
    /** What the model is told with a prompt besides the history. */
    const told = async () => {
      const turn = await take(sessionId, []);
      const messages = JSON.parse(turn.told) as unknown[];
      return JSON.stringify([messages[0], messages.at(-1)]).replace(
        /\[case [\w-]+\]/,
        '',
      );
    };
    await told();
    const before = await told();
    expect(await told()).toBe(before);

    const talks = { sessionId, active: true };
    expect(await set(talks)).toEqual(talks);
    const talking = await told();
    expect(talking).not.toBe(before);
    await set(hungUp);
    expect(await told()).not.toBe(talking);

    for (const invalid of [{ active: true }, { sessionId }]) {
      await expect(set(invalid), JSON.stringify(invalid)).rejects.toMatchObject(
        INVALID_PARAMS,
      );
    }
  },
);

conformance.daemonToChildRequest(sessionLiveTranscript, async ({ daemon }) => {
  const sessionId = await daemon.newSession();
  const add = (params: Params) =>
    daemon.request(sessionLiveTranscript, { sessionId, ...params });
  const said = {
    entries: [
      { role: 'user', text: 'PING' },
      { role: 'assistant', text: 'PONG' },
    ],
    model: 'fake-voice-model',
  };
  await setTalking(daemon, sessionId, true);
  expect(await add(said)).toEqual({ sessionId, persisted: 2 });

  const chunk = (sessionUpdate: string, text: string) =>
    expect.objectContaining({
      sessionUpdate,
      content: { type: 'text', text },
      _meta: expect.objectContaining({ source: 'realtime_voice' }),
    });
  const history = [
    chunk('user_message_chunk', 'PING'),
    chunk('agent_message_chunk', 'PONG'),
  ];
  const chunks = () =>
    daemon
      .updates(sessionId)
      .filter(({ sessionUpdate }) => sessionUpdate.endsWith('_chunk'));
  expect(chunks()).toEqual(history);

  const [entry] = said.entries;
  for (const invalid of [
    { ...said, entries: undefined },
    { ...said, entries: Array(129).fill(entry) },
    { ...said, entries: [{ ...entry, role: 'system' }] },
    { ...said, entries: [{ ...entry, text: '' }] },
    { ...said, entries: [{ ...entry, text: 'x'.repeat(32_769) }] },
    { ...said, entries: Array(5).fill({ ...entry, text: 'x'.repeat(30_000) }) },
    { ...said, model: '' },
  ]) {
    await expect(
      add(invalid),
      JSON.stringify(invalid).slice(0, 200),
    ).rejects.toMatchObject(INVALID_PARAMS);
  }
  await setTalking(daemon, sessionId, false);
  await expect(add(said)).rejects.toMatchObject(INVALID_PARAMS);

  // The child sends them with the rest of the history when it loads that.
  await daemon.request(sessionClose, { sessionId, drainTimeoutMs: 5000 });
  await daemon.loadSession(sessionId);
  expect(chunks()).toEqual([...history, ...history]);
});

conformance.childToDaemonRequest(
  liveCaptureScreenContext,
  async ({ daemon, tmp, act, take }) => {
    const sessionId = await newLiveSession(daemon);
    // The child takes a file from no other directory.
    const dir = path.join(tmp, 'qwen-live-appshot');
    const screenshotPath = path.join(dir, 'screen.png');
    await mkdir(dir, { recursive: true });
    await writeFile(
      screenshotPath,
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
    );
    daemon.answer(liveCaptureScreenContext, () => ({
      appName: 'Browser',
      windowTitle: 'PING',
      accessibilityText: 'PONG',
      screenshotPath,
    }));

    const { told } = await take(sessionId, act('captureScreen', {}));

    expect(
      await daemon.nextRequest(liveCaptureScreenContext, from(sessionId)),
    ).toEqual({ callerSessionId: sessionId });
    const result = toolResultIn(told);
    for (const text of ['Browser', 'PING', 'PONG']) {
      expect(result).toContain(text);
    }
    await expect(access(screenshotPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  },
);

conformance.childToDaemonRequest(
  liveTaskTool,
  async ({ daemon, act, take }) => {
    const sessionId = await newLiveSession(daemon);
    daemon.answer(liveTaskTool, () => ({ threads: [{ title: 'PONG' }] }));

    const { told } = await take(sessionId, act('listThreads', { limit: 3 }));

    expect(await daemon.nextRequest(liveTaskTool, from(sessionId))).toEqual({
      callerSessionId: sessionId,
      name: 'list_threads',
      arguments: { limit: 3 },
    });
    expect(toolResultIn(told)).toContain('PONG');
  },
);

conformance.childToDaemonRequest(
  liveSpeakToUser,
  async ({ daemon, act, take }) => {
    const sessionId = await newLiveSession(daemon);
    const speak = async (message: string) => {
      const { told } = await take(sessionId, act('speak', { message }));
      return toolResultIn(told).replace(/call_[\w-]+/g, '');
    };
    // Nobody would hear this one.
    await speak('Too early');

    await setTalking(daemon, sessionId, true);
    daemon.answer(liveSpeakToUser, () => ({ accepted: true }));
    const spoken = await speak('PING');
    expect(await daemon.nextRequest(liveSpeakToUser, from(sessionId))).toEqual({
      callerSessionId: sessionId,
      message: 'PING',
    });

    daemon.answer(liveSpeakToUser, () => ({ accepted: false }));
    expect(await speak('PONG')).not.toBe(spoken);
    expect(
      await daemon.nextRequest(liveSpeakToUser, from(sessionId)),
    ).toMatchObject({ message: 'PONG' });
  },
);
