/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import {
  CHILD_NOTIFICATIONS,
  MID_TURN_QUEUE_DRAIN_METHOD,
} from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import { reply } from '../fake-model.js';

conformance.childToDaemonRequest(
  MID_TURN_QUEUE_DRAIN_METHOD,
  async ({ daemon, model, project, act }) => {
    const file = path.join(project, 'note.txt');
    await writeFile(file, 'a note\n');
    const marker = model.script(act('readFile', { path: file }), reply('done'));
    const queued = `Also say hello ${randomUUID()}`;
    const sessionId = await daemon.newSession();
    const promptId = randomUUID();
    let pending = true;
    daemon.answer(MID_TURN_QUEUE_DRAIN_METHOD, (request) => {
      const requestedPromptId = request['promptId'];
      if (
        request['sessionId'] !== sessionId ||
        (requestedPromptId !== undefined && requestedPromptId !== promptId)
      ) {
        return { messages: [], items: [] };
      }
      if (request['waitForUserInput'] === true) {
        return { available: pending && requestedPromptId === promptId };
      }
      if (!pending) return { messages: [], items: [] };
      pending = false;
      return {
        messages: [queued],
        items: [
          {
            messageId: randomUUID(),
            displayText: queued,
            content: [{ type: 'text', text: queued }],
          },
        ],
      };
    });

    await daemon.prompt(sessionId, `Read the note ${marker}`, promptId);

    const params = await daemon.nextRequest(
      MID_TURN_QUEUE_DRAIN_METHOD,
      (request) =>
        request['sessionId'] === sessionId &&
        request['waitForUserInput'] !== true,
    );
    // The bridge answers a drain for any other prompt with an empty queue.
    expect([promptId, undefined]).toContain(params['promptId']);
    // After the tool ran, and not before, the model reads what was queued.
    const [before, after] = model
      .requests(marker)
      .map(({ messages }) => JSON.stringify(messages));
    expect(before).not.toContain(queued);
    expect(after).toContain(queued);
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.lastUserPrompt,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const marker = model.script(reply('PONG'));

    await daemon.prompt(sessionId, `PING ${marker}`);

    const params = await daemon.nextNotification(
      CHILD_NOTIFICATIONS.lastUserPrompt,
      (notification) => notification['sessionId'] === sessionId,
    );
    expect(params['v']).toBe(1);
    // As strict as the bridge, which drops any other format.
    const timestamp = params['timestamp'] as string;
    expect(new Date(timestamp).toISOString()).toBe(timestamp);
  },
);
