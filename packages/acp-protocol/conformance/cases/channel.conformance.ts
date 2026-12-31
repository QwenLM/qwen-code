/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { DAEMON_CHANNEL_DELIVERY_META_KEY } from '../../src/child/meta-keys.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import { hang, reply } from '../fake-model.js';

const { channelDelivery } = SERVE_CONTROL_EXT_METHODS;

const WAIT = { timeout: 30_000 };
const target = { channelName: 'team', type: 'chat', id: 'room-1' };
const otherTarget = { channelName: 'mail', type: 'user', id: 'someone' };

conformance.childToDaemonRequest(
  channelDelivery,
  async ({ daemon, model, project, runtimeDir, act }) => {
    daemon.answer(channelDelivery, () => ({ status: 'delivered' }));

    // Prompts. The first does not ask for it and the second is cancelled, so
    // the child sends only the answer to the last one.
    const sessionId = await daemon.newSession();
    const deliver = (deliveryId: string) => ({
      [DAEMON_CHANNEL_DELIVERY_META_KEY]: { deliveryId, target },
    });
    await daemon.prompt(sessionId, `PING ${model.script(reply('Not this'))}`);
    const waiting = model.script(hang());
    const cancelled = randomUUID();
    const turn = daemon.prompt(
      sessionId,
      `Wait ${waiting}`,
      cancelled,
      deliver(cancelled),
    );
    await vi.waitFor(
      () => expect(model.requests(waiting)).toHaveLength(1),
      WAIT,
    );
    await daemon.cancel(sessionId);
    await turn;
    const promptId = randomUUID();
    const marker = model.script(
      act('readFile', { path: path.join(project, 'none') }),
      reply('PONG'),
    );
    await daemon.prompt(
      sessionId,
      `PING ${marker}`,
      promptId,
      deliver(promptId),
    );
    expect(await daemon.nextRequest(channelDelivery)).toEqual({
      sessionId,
      source: 'prompt',
      deliveryId: promptId,
      promptId,
      target,
      text: 'PONG',
    });

    // Two scheduled tasks that the daemon keeps. Both should have run half an
    // hour ago, and run next in half an hour. The second starts work that
    // outlasts its first answer.
    const owners = { atOnce: randomUUID(), inTwoParts: randomUUID() };
    const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;
    const task = (id: string, sessionId: string, prompt: string) => ({
      id,
      sessionId,
      prompt,
      cron: `${new Date(minutesAgo(30)).getMinutes()} * * * *`,
      recurring: true,
      createdAt: minutesAgo(80),
      lastFiredAt: minutesAgo(80),
    });
    const hash = createHash('sha256').update(project).digest('hex');
    const tasksDir = path.join(runtimeDir, 'cron', hash);
    await mkdir(tasksDir, { recursive: true });
    await writeFile(
      path.join(tasksDir, 'scheduled_tasks.json'),
      JSON.stringify([
        {
          ...task('task0001', owners.atOnce, model.script(reply('PONG'))),
          deliveries: [target, otherTarget].map((target) => ({
            kind: 'channel',
            target,
          })),
        },
        {
          ...task(
            'task0002',
            owners.inTwoParts,
            model.script(
              act('runInBackground', { command: 'sleep 1' }),
              reply('Started'),
            ),
          ),
          delivery: { kind: 'channel', target },
        },
      ]),
    );

    await daemon.newSession(owners.atOnce);
    const atOnce = await daemon.nextRequest(
      channelDelivery,
      (params) => params['sessionId'] === owners.atOnce,
    );
    expect(atOnce).toEqual({
      sessionId: owners.atOnce,
      source: 'scheduled',
      deliveryId: `task0001:${atOnce['firedAt']}`,
      taskId: 'task0001',
      firedAt: expect.any(Number),
      targets: [target, otherTarget],
      text: 'PONG',
    });

    await daemon.newSession(owners.inTwoParts);
    const next = () =>
      daemon.nextRequest(
        channelDelivery,
        (params) => params['sessionId'] === owners.inTwoParts,
      );
    const first = await next();
    const { firedAt } = first;
    const common = {
      sessionId: owners.inTwoParts,
      source: 'scheduled',
      taskId: 'task0002',
      firedAt,
      target,
    };
    expect(first).toEqual({
      ...common,
      deliveryId: `task0002:${firedAt}`,
      stage: 'interim',
      text: 'Started',
    });
    expect(await next()).toEqual({
      ...common,
      deliveryId: `task0002:${firedAt}:final`,
      stage: 'final',
      // The model's answer to the news that the command has ended.
      text: 'ok',
    });
  },
);
