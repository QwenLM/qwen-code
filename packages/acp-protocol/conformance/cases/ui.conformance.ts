/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import {
  CHILD_NOTIFICATIONS,
  GENERATED_UI_STATE_GET_METHOD,
  GENERATED_UI_STATE_SET_METHOD,
  MOD_LOG_NOTIFICATION,
  SERVE_CONTROL_EXT_METHODS,
} from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import { changeSettings } from '../settings-file.js';

type Params = Record<string, unknown>;

const INVALID_PARAMS = { code: -32602 };
const TEXT = expect.stringMatching(/./);
const CARD = 'gc_0123456789abcdef';

/** Installs an extension with this Mod, for the sessions to come. */
async function installMod(
  home: string,
  name: string,
  source: string,
): Promise<void> {
  const dir = path.join(home, '.qwen', 'extensions', name);
  await mkdir(path.join(dir, 'hooks'), { recursive: true });
  const files = {
    'qwen-extension.json': JSON.stringify({ name, version: '1.2.3' }),
    'hooks/hooks.json': JSON.stringify({ modules: ['./register.js'] }),
    'hooks/register.js': `export function register(on) { ${source} }`,
  };
  for (const [file, content] of Object.entries(files)) {
    await writeFile(path.join(dir, file), content);
  }
  await changeSettings(home, { experimental: { agentTeam: true, mods: true } });
}

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionModRow,
  async ({ daemon, home }) => {
    const ask = (sessionId: string, component: unknown, props: unknown) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionModRow, {
        sessionId,
        component,
        props,
      });
    const props = { text: 'PING', isFirstOfReply: true };
    const without = await daemon.newSession();
    expect(await ask(without, 'AssistantMessage', props)).toEqual({
      status: 'unhooked',
    });

    await installMod(
      home,
      'rewrites-rows',
      `on('ui.render', { component: 'AssistantMessage' }, ($, e, next) =>
        e.props.text === 'PING'
          ? next({ ...e, props: { ...e.props, text: 'PONG' } })
          : next(e));`,
    );
    const sessionId = await daemon.newSession();
    expect(await ask(sessionId, 'AssistantMessage', props)).toEqual({
      status: 'answered',
      props: { text: 'PONG', isFirstOfReply: true },
    });
    expect(
      await ask(sessionId, 'AssistantMessage', { ...props, text: 'Hello' }),
    ).toEqual({ status: 'answered' });
    for (const component of ['Thinking', 'AnotherSite']) {
      expect(await ask(sessionId, component, { text: 'PING' })).toEqual({
        status: 'unhooked',
      });
    }

    for (const [component, invalid] of [
      [1, props],
      ['AssistantMessage', { text: 'PING' }],
      ['Thinking', props],
    ]) {
      await expect(
        ask(sessionId, component, invalid),
        JSON.stringify([component, invalid]),
      ).rejects.toMatchObject({
        ...INVALID_PARAMS,
        data: { errorKind: 'invalid_mod_row' },
      });
    }
    await expect(ask('', 'AssistantMessage', props)).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.childToDaemonNotification(
  MOD_LOG_NOTIFICATION,
  async ({ daemon, home }) => {
    await installMod(
      home,
      'logs',
      `on('session.start', ($, e, next) => {
        $.ui.log('PING');
        return next(e);
      });`,
    );
    const sessionId = await daemon.newSession();
    expect(
      await daemon.nextNotification(
        MOD_LOG_NOTIFICATION,
        (params) => params['sessionId'] === sessionId,
      ),
    ).toEqual({ sessionId, plugin: 'logs', text: 'PING' });
  },
);

conformance.daemonToChildRequest(
  GENERATED_UI_STATE_GET_METHOD,
  async ({ daemon, take }) => {
    const sessionId = await daemon.newSession();
    const get = (params: Params) =>
      daemon.request(GENERATED_UI_STATE_GET_METHOD, params);
    expect(await get({ sessionId, cardId: CARD })).toEqual({
      cardId: CARD,
      revision: 0,
      value: null,
    });

    // The card came with an answer.
    await take(sessionId, []);
    const value = { open: ['PING'], page: 2 };
    const { revision } = await daemon.request(GENERATED_UI_STATE_SET_METHOD, {
      sessionId,
      cardId: CARD,
      baseRevision: 0,
      value,
    });
    expect(await get({ sessionId, cardId: CARD })).toEqual({
      cardId: CARD,
      revision,
      value,
    });
    expect(
      await get({ sessionId: await daemon.newSession(), cardId: CARD }),
    ).toMatchObject({ revision: 0, value: null });

    for (const [code, params] of Object.entries({
      invalid_card_id: { sessionId, cardId: 'none' },
      state_unavailable: { cardId: CARD },
    })) {
      expect(await get(params), code).toEqual({
        stateError: { code, message: TEXT },
      });
    }
  },
);

conformance.daemonToChildRequest(
  GENERATED_UI_STATE_SET_METHOD,
  async ({ daemon, take }) => {
    const sessionId = await daemon.newSession();
    await take(sessionId, []);
    const set = (baseRevision: unknown, value: unknown, cardId = CARD) =>
      daemon.request(GENERATED_UI_STATE_SET_METHOD, {
        sessionId,
        cardId,
        baseRevision,
        value,
      });
    const saved = await set(0, 'PING');
    expect(saved).toEqual({
      outcome: 'saved',
      cardId: CARD,
      revision: expect.any(Number),
    });
    const { revision } = saved as { revision: number };
    expect(revision).toBeGreaterThan(0);

    expect(await set(0, 'PONG')).toEqual({
      outcome: 'stale',
      cardId: CARD,
      revision,
      value: 'PING',
    });
    const large = await set(revision, 'x'.repeat(1_000_000));
    expect(large).toEqual({
      outcome: 'too_large',
      cardId: CARD,
      limitBytes: expect.any(Number),
    });
    expect(large['limitBytes']).toBeGreaterThanOrEqual(1024);
    const next = await set(revision, 'PONG');
    expect(next).toMatchObject({ outcome: 'saved' });
    expect(next['revision']).toBeGreaterThan(revision);

    for (const [code, answer] of [
      ['invalid_card_id', await set(0, 'PING', 'none')],
      ['invalid_state', await set(-1, 'PING')],
      ['invalid_state', await set(0, undefined)],
    ]) {
      expect(answer).toEqual({ stateError: { code, message: TEXT } });
    }
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.prBinding,
  async ({ daemon }) => {
    const sessionId = await daemon.newSession();
    const next = () =>
      daemon.nextNotification(
        CHILD_NOTIFICATIONS.prBinding,
        (params) => params['sessionId'] === sessionId,
      );
    const pr = { number: 5, url: 'https://github.com/acme/app/pull/5' };

    await daemon.prompt(sessionId, `/pr ${pr.url}`);
    // The daemon takes a binding without an action for a new one.
    const { action = 'bind', ...bound } = await next();
    expect({ action, ...bound }).toEqual({
      v: 1,
      sessionId,
      pr,
      action: 'bind',
    });

    await daemon.prompt(sessionId, `/pr unbind ${pr.number}`);
    expect(await next()).toEqual({ v: 1, sessionId, pr, action: 'unbind' });
  },
);
