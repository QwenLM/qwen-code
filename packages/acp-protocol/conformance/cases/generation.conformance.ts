/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import type { MethodName } from '../../src/child/contract.js';
import {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
} from '../../src/child/methods.js';
import type { ChildUnderTest } from '../child-under-test.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';
import {
  callTool,
  hang,
  refuse,
  reply,
  type FakeModel,
  type Step,
} from '../fake-model.js';
import { sessionFiles } from '../session-files.js';

type Params = Record<string, unknown>;
interface Context {
  daemon: Daemon;
  model: FakeModel;
  home: string;
  runtimeDir: string;
}

const INVALID_PARAMS = { code: -32602 };
const TEXT = expect.stringMatching(/./);

const refusedAs = (errorKind: string) => ({ data: { errorKind } });

/** Runs one turn, which ends with this answer, and returns the prompt. */
async function talk(
  { daemon, model }: Context,
  sessionId: string,
  answer = 'DONE',
): Promise<string> {
  const text = `PING ${model.script(reply(answer))}`;
  await daemon.prompt(sessionId, text);
  return text;
}

/** What the model was sent when it was first asked with this marker. */
const sent = (model: FakeModel, marker: string): string =>
  JSON.stringify(model.requests(marker)[0]?.messages);

const isAsked = ({ daemon, model }: Context, marker: string) =>
  vi.waitFor(() => expect(model.requests(marker)).toHaveLength(1), {
    timeout: daemon.waitMs,
  });

/** The model's title, as text for a child without a tool for it. */
const titled = ({ toolCalls }: ChildUnderTest, title: string): Step =>
  toolCalls.giveTitle ? callTool(toolCalls.giveTitle({ title })) : reply(title);

/** What the child has saved of the session. */
const saved = (context: Context, sessionId: string): Promise<string> =>
  vi.waitFor(async () => {
    const files = await sessionFiles(context, sessionId);
    expect(files, 'the files of the session').not.toEqual([]);
    const texts = files.map((file) => readFile(file, 'utf8'));
    return (await Promise.all(texts)).join('');
  });

/** The events of a generation, all of which the daemon wants before the result. */
async function expectEvents(
  daemon: Daemon,
  method: MethodName,
  ids: { requestId: string; sessionId?: string },
  text: string,
  result: Params | undefined,
): Promise<void> {
  for (const event of [
    { type: 'started', model: TEXT, modelSource: 'main' },
    { type: 'delta', seq: 0, text },
  ]) {
    const { params, sequence } = await daemon.nextMessage(
      'notification',
      method,
      ({ requestId }) => requestId === ids.requestId,
      0,
    );
    expect(params).toEqual({ v: 1, ...ids, event });
    expect(
      sequence,
      `${event.type} must arrive before the result`,
    ).toBeLessThan(daemon.sequenceOf(result!));
  }
}

/** Changes the user's settings for the rest of the case. */
async function changeSettings(
  home: string,
  change: (settings: Params) => Params,
): Promise<void> {
  const file = path.join(home, '.qwen', 'settings.json');
  const before = await readFile(file, 'utf8');
  onTestFinished(() => writeFile(file, before));
  await writeFile(file, JSON.stringify(change(JSON.parse(before))));
}

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionTitle,
  async (context) => {
    const { daemon } = context;
    const sessionId = await daemon.newSession();
    const rename = (params: Params) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionTitle, {
        sessionId,
        ...params,
      });
    await talk(context, sessionId);

    expect(await rename({ initialDisplayName: 'Title one' })).toEqual({
      sessionId,
      displayName: 'Title one',
      titleSource: 'auto',
      persisted: true,
    });
    expect(await saved(context, sessionId)).toContain('Title one');
    // The session has a title now.
    expect(await rename({ initialDisplayName: 'Title two' })).toEqual({
      sessionId,
      displayName: 'Title two',
      titleSource: 'auto',
      persisted: false,
    });
    expect(await saved(context, sessionId)).not.toContain('Title two');

    for (const [displayName, titleSource] of [
      ['Title three', 'manual'],
      ['Title four', 'auto'],
    ]) {
      expect(await rename({ displayName, titleSource })).toEqual({
        sessionId,
        displayName,
        titleSource,
        persisted: true,
      });
      expect(await saved(context, sessionId)).toContain(displayName);
    }

    const titleSource = 'manual';
    await expect(
      rename({ displayName: 'a'.repeat(201), titleSource }),
    ).rejects.toMatchObject(INVALID_PARAMS);
    await expect(rename({ titleSource })).rejects.toMatchObject(INVALID_PARAMS);
    await expect(
      rename({ sessionId: randomUUID(), displayName: 'Title', titleSource }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.titleUpdate,
  async ({ daemon }) => {
    const sessionId = await daemon.newSession();
    const rename = (displayName: string, titleSource: string) =>
      daemon
        .request(SERVE_CONTROL_EXT_METHODS.sessionTitle, {
          sessionId,
          displayName,
          titleSource,
        })
        // A child without the request is not what this case is about.
        .catch(() => {});
    const next = () =>
      daemon.nextNotification(
        CHILD_NOTIFICATIONS.titleUpdate,
        (params) => params['sessionId'] === sessionId,
      );

    await rename('Title one', 'manual');
    expect(await next()).toEqual({
      v: 1,
      sessionId,
      title: 'Title one',
      titleSource: 'manual',
    });
    await rename('Title two', 'auto');
    expect(await next()).toMatchObject({
      v: 1,
      sessionId,
      title: 'Title two',
      titleSource: 'auto',
    });
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest,
  async (context) => {
    const { daemon, model, child } = context;
    const sessionId = await daemon.newSession();
    const suggest = (params: Params = {}) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest, {
        sessionId,
        ...params,
      });

    expect(await suggest()).toEqual({
      sessionId,
      title: null,
      reason: 'empty_history',
    });
    const marker = model.scriptQuoted(
      titled(child, 'Live title'),
      titled(child, 'Saved title'),
    );
    await talk(context, sessionId, marker);
    expect(await suggest()).toEqual({ sessionId, title: 'Live title' });
    expect(await saved(context, sessionId)).not.toContain('Live title');

    await daemon
      .request(SERVE_CONTROL_EXT_METHODS.sessionClose, { sessionId })
      // A child without it is not what this case is about.
      .catch(() => {});
    expect(await suggest({ archiveState: 'active' })).toEqual({
      sessionId,
      title: 'Saved title',
    });

    await expect(suggest({ sessionId: randomUUID() })).rejects.toMatchObject({
      code: -32002,
    });
    await expect(suggest({ sessionId: undefined })).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionTitleSuggestCancel,
  async (context) => {
    const { daemon, model } = context;
    const requestId = randomUUID();
    const cancel = (params: Params = { requestId }) =>
      daemon.request(
        SERVE_CONTROL_EXT_METHODS.sessionTitleSuggestCancel,
        params,
      );
    expect(await cancel()).toEqual({ requestId, cancelled: false });

    const sessionId = await daemon.newSession();
    const marker = model.scriptQuoted(hang());
    await talk(context, sessionId, marker);
    const suggestion = daemon.request(
      SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest,
      { sessionId, requestId },
    );
    suggestion.catch(() => {});
    await isAsked(context, marker);

    expect(await cancel()).toEqual({ requestId, cancelled: true });
    expect(await suggestion).toEqual({
      sessionId,
      title: null,
      reason: 'aborted',
    });
    expect(await cancel()).toEqual({ requestId, cancelled: false });
    await expect(cancel({})).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionChapterTitle,
  async (context) => {
    const { daemon, model, home, child } = context;
    let sessionId = await daemon.newSession();
    const suggest = (dialogue: string, params: Params = {}) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionChapterTitle, {
        sessionId,
        dialogue,
        ...params,
      });

    // The child may want a fast model for it, which it has only later on.
    expect(await suggest('PING')).toEqual({
      title: expect.toBeOneOf([null, TEXT]),
    });
    await changeSettings(home, (settings) => ({
      ...settings,
      fastModel: 'other-fake-model',
    }));
    sessionId = await daemon.newSession();
    const answered = model.script(titled(child, 'Chapter one'));
    expect(await suggest(`PING ${answered}`)).toEqual({ title: 'Chapter one' });
    expect(await suggest(`PING ${model.script(refuse())}`)).toEqual({
      title: null,
    });

    await expect(suggest('')).rejects.toMatchObject(INVALID_PARAMS);
    await expect(suggest('a'.repeat(48 * 1024 + 1))).rejects.toMatchObject(
      INVALID_PARAMS,
    );
    await expect(
      suggest('PING', { sessionId: randomUUID() }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionRecap,
  async (context) => {
    const { daemon, model } = context;
    const sessionId = await daemon.newSession();
    const recap = (params: Params = {}) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionRecap, {
        sessionId,
        ...params,
      });
    let text = 'Recap one';
    const marker = model.scriptPlain(() => reply(`<recap>${text}</recap>`));

    expect(await recap()).toEqual({
      sessionId,
      recap: null,
      outcome: 'insufficient_context',
    });
    await talk(context, sessionId, marker);
    const first = await recap();
    expect(first).toEqual({
      sessionId,
      recap: 'Recap one',
      outcome: 'success',
      contentVersion: TEXT,
    });

    text = 'Recap two';
    expect(await recap({ trigger: 'automatic' })).toEqual(first);
    expect(await recap()).toEqual({ ...first, recap: 'Recap two' });
    await talk(context, sessionId);
    const { contentVersion } = await recap({ trigger: 'automatic' });
    expect(contentVersion).toEqual(TEXT);
    expect(contentVersion).not.toBe(first['contentVersion']);

    await expect(recap({ sessionId: randomUUID() })).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionBtw,
  async (context) => {
    const { daemon, model } = context;
    const sessionId = await daemon.newSession();
    const ask = (question: string, params: Params = {}) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionBtw, {
        sessionId,
        question,
        ...params,
      });
    const prompt = await talk(context, sessionId);

    const one = model.script(reply('Aside one'));
    expect(await ask(`PING ${one}`)).toEqual({
      sessionId,
      answer: 'Aside one',
    });
    expect(sent(model, one)).toContain(prompt);
    const two = model.script(reply('Aside two'));
    await ask(`PING ${two}`);
    expect(sent(model, two)).toContain('Aside one');

    const next = model.script(reply('DONE'));
    await daemon.prompt(sessionId, `PING ${next}`);
    expect(sent(model, next)).toContain(prompt);
    expect(sent(model, next)).not.toContain('Aside one');

    await expect(ask(' ')).rejects.toMatchObject(INVALID_PARAMS);
    await expect(ask('a'.repeat(4097))).rejects.toMatchObject(INVALID_PARAMS);
    await expect(
      ask('PING', { sessionId: randomUUID() }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
  async (context) => {
    const { daemon, model } = context;
    const sessionId = await daemon.newSession();
    const generate = (params: Params) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionGenerationStart, {
        sessionId,
        ...params,
      });
    const generated = (requestId: string) => ({
      sessionId,
      requestId,
      model: TEXT,
      modelSource: 'main',
    });
    const prompt = await talk(context, sessionId);

    const purpose = 'btw';
    const aside = model.script(reply('ASIDE'));
    let requestId = randomUUID();
    expect(
      await generate({ requestId, prompt: `PING ${aside}`, purpose }),
    ).toMatchObject(generated(requestId));
    expect(sent(model, aside)).toContain(prompt);

    const running = model.script(hang());
    requestId = randomUUID();
    generate({ requestId, prompt: `Wait ${running}`, purpose }).catch(() => {});
    await isAsked(context, running);
    await expect(
      generate({ requestId, prompt: 'PING', purpose }),
    ).rejects.toMatchObject(INVALID_PARAMS);
    await daemon
      .request(SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel, {
        sessionId,
        requestId,
      })
      // A child without it is not what this case is about.
      .catch(() => {});

    const plain = model.scriptPlain(() => reply('TEXT'));
    requestId = randomUUID();
    const result = await generate({ requestId, prompt: `PING ${plain}` });
    expect(result).toMatchObject(generated(requestId));
    expect(sent(model, plain)).not.toContain(prompt);
    await expectEvents(
      daemon,
      CHILD_NOTIFICATIONS.sessionGenerationEvent,
      { sessionId, requestId },
      'TEXT',
      result,
    );

    requestId = randomUUID();
    await expect(generate({ prompt: 'PING' })).rejects.toMatchObject(
      INVALID_PARAMS,
    );
    await expect(generate({ requestId, prompt: ' ' })).rejects.toMatchObject(
      INVALID_PARAMS,
    );
    await expect(
      generate({ requestId, prompt: 'a'.repeat(4097), purpose }),
    ).rejects.toMatchObject(INVALID_PARAMS);
    await expect(
      generate({ requestId, prompt: 'a'.repeat(32 * 1024 + 1) }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
  async (context) => {
    const { daemon, model } = context;
    const sessionId = await daemon.newSession();
    const requestId = randomUUID();
    const cancel = (params: Params = {}) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel, {
        sessionId,
        requestId,
        ...params,
      });
    const cancelled = { sessionId, requestId, cancelled: true };
    expect(await cancel()).toEqual({ ...cancelled, cancelled: false });

    await talk(context, sessionId);
    const marker = model.script(hang());
    const generation = daemon.request(
      SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
      { sessionId, requestId, prompt: `Wait ${marker}`, purpose: 'btw' },
    );
    generation.catch(() => {});
    await isAsked(context, marker);

    const other = randomUUID();
    expect(await cancel({ sessionId: other })).toEqual({
      sessionId: other,
      requestId,
      cancelled: false,
    });
    expect(await cancel()).toEqual(cancelled);
    expect(await generation).toEqual(cancelled);
    expect(await cancel()).toEqual({ ...cancelled, cancelled: false });
    await expect(cancel({ requestId: undefined })).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.sessionGenerationEvent,
  async (context) => {
    const { daemon, model } = context;
    const sessionId = await daemon.newSession();
    const requestId = randomUUID();
    await talk(context, sessionId);
    const result = await daemon
      .request(SERVE_CONTROL_EXT_METHODS.sessionGenerationStart, {
        sessionId,
        requestId,
        prompt: `PING ${model.script(reply('ASIDE'))}`,
        purpose: 'btw',
      })
      // A child without the request is not what this case is about.
      .catch(() => undefined);
    await expectEvents(
      daemon,
      CHILD_NOTIFICATIONS.sessionGenerationEvent,
      { sessionId, requestId },
      'ASIDE',
      result,
    );
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart,
  async (context) => {
    const { daemon, model } = context;
    const requestId = randomUUID();
    const generate = (params: Params) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart, {
        requestId,
        prompt: 'PING',
        purpose: 'text',
        ...params,
      });

    const marker = model.scriptPlain(() => reply('TEXT'));
    expect(await generate({ prompt: `PING ${marker}` })).toMatchObject({
      requestId,
      model: TEXT,
      modelSource: 'main',
    });
    expect(model.requests(marker)).toHaveLength(1);

    await expect(generate({ modelPolicy: 'fast-only' })).rejects.toMatchObject(
      refusedAs('fast_model_unavailable'),
    );

    const running = model.scriptPlain(() => hang());
    generate({ prompt: `Wait ${running}` }).catch(() => {});
    await isAsked(context, running);
    await expect(generate({})).rejects.toMatchObject(INVALID_PARAMS);
    await daemon
      .request(SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel, {
        requestId,
      })
      // A child without it is not what this case is about.
      .catch(() => {});

    for (const params of [
      { requestId: undefined },
      { requestId: randomUUID(), prompt: ' ' },
      { requestId: randomUUID(), prompt: 'a'.repeat(32 * 1024 + 1) },
      { requestId: randomUUID(), modelPolicy: 'other' },
      { requestId: randomUUID(), reasoningEffort: 'other' },
    ]) {
      await expect(generate(params)).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel,
  async (context) => {
    const { daemon, model } = context;
    const requestId = randomUUID();
    const cancel = (params: Params = { requestId }) =>
      daemon.request(
        SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel,
        params,
      );
    expect(await cancel()).toEqual({ requestId, cancelled: false });

    const marker = model.scriptPlain(() => hang());
    const generation = daemon.request(
      SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart,
      { requestId, prompt: `Wait ${marker}`, purpose: 'text' },
    );
    generation.catch(() => {});
    await isAsked(context, marker);

    expect(await cancel()).toEqual({ requestId, cancelled: true });
    // It ends. The daemon does not look at the result any more.
    expect(await generation).toMatchObject({ requestId });
    expect(await cancel()).toEqual({ requestId, cancelled: false });
    await expect(cancel({})).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.workspaceGenerationEvent,
  async ({ daemon, model }) => {
    const requestId = randomUUID();
    const marker = model.scriptPlain(() => reply('TEXT'));
    const result = await daemon
      .request(SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart, {
        requestId,
        prompt: `PING ${marker}`,
        purpose: 'text',
      })
      // A child without the request is not what this case is about.
      .catch(() => undefined);
    await expectEvents(
      daemon,
      CHILD_NOTIFICATIONS.workspaceGenerationEvent,
      { requestId },
      'TEXT',
      result,
    );
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionSideTask,
  async (context) => {
    const { daemon, model, project } = context;
    const sessionId = await daemon.newSession();
    const start = (params: Params = {}) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionSideTask, {
        sessionId,
        cwd: project,
        ...params,
      });
    const prompt = await talk(context, sessionId);

    // The session is busy.
    const running = model.script(hang());
    const turn = daemon.prompt(sessionId, `Wait ${running}`);
    await isAsked(context, running);
    const task = await start({ name: 'Task' });
    const NAME = expect.stringMatching(/^Task/);
    expect(task).toEqual({
      newSessionId: TEXT,
      title: NAME,
      displayName: NAME,
    });
    await daemon.cancel(sessionId);
    await turn;

    const taskId = task['newSessionId'] as string;
    await daemon.loadSession(taskId);
    const marker = model.script(reply('DONE'));
    await daemon.prompt(taskId, `PING ${marker}`);
    expect(sent(model, marker)).toContain(prompt);

    const unnamed = await start();
    expect(unnamed).toEqual({
      newSessionId: TEXT,
      title: TEXT,
      displayName: TEXT,
    });
    expect([sessionId, taskId]).not.toContain(unnamed['newSessionId']);
    await expect(start({ sessionId: randomUUID() })).rejects.toMatchObject(
      refusedAs('session_not_found'),
    );
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionFeedback,
  async ({ daemon, model, home }) => {
    const sessionId = await daemon.newSession();
    const promptId = randomUUID();
    const rate = (params: Params = {}) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionFeedback, {
        sessionId,
        promptId,
        rating: 'up',
        ...params,
      });
    await daemon.prompt(
      sessionId,
      `PING ${model.script(reply('DONE'))}`,
      promptId,
    );

    expect(await rate()).toEqual({ recorded: true });
    expect(await rate({ rating: 'down' })).toEqual({ recorded: true });
    for (const params of [
      { rating: 'other' },
      { promptId: undefined },
      { sessionId: randomUUID() },
    ]) {
      await expect(rate(params)).rejects.toMatchObject(INVALID_PARAMS);
    }

    await changeSettings(home, (settings) => ({
      ...settings,
      ui: { enableUserFeedback: false },
    }));
    expect(await rate()).toEqual({ recorded: false });
  },
);
