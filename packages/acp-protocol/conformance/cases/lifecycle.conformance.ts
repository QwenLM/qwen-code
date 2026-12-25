/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
} from '../../src/child/meta-keys.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../src/child/methods.js';
import type { OptionalCapability } from '../child-under-test.js';
import { conformance } from '../conformance.js';
import { hang, reply } from '../fake-model.js';
import initializeRequest from '../initialize-request.json' with { type: 'json' };

const OFFERED = initializeRequest._meta;

// The answers that make the bridge use what it offered.
const ACCEPTED: Record<OptionalCapability, unknown> = {
  [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
    v: OFFERED[ACTIVE_WORK_HEARTBEAT_META_KEY].v,
    // Both may differ from the offer.
    intervalMs: expect.any(Number),
    categories: expect.any(Array),
  },
  [CHANNEL_LIVENESS_META_KEY]: OFFERED[CHANNEL_LIVENESS_META_KEY],
  [CHANNEL_STARTUP_PROFILE_META_KEY]: expect.objectContaining(
    OFFERED[CHANNEL_STARTUP_PROFILE_META_KEY],
  ),
  [SESSION_RETIREMENT_RECEIPT_META_KEY]:
    OFFERED[SESSION_RETIREMENT_RECEIPT_META_KEY],
};

conformance.scenario(
  'answers the handshake',
  async ({ daemon, child: { unsupported } }) => {
    const { protocolVersion, _meta } = await daemon.handshake;
    expect(protocolVersion).toBe(initializeRequest.protocolVersion);
    // The daemon refuses a child without the guard.
    expect(_meta?.[EXTERNAL_TOOL_GUARD_READY_META_KEY]).toBe('required-v1');
    for (const [key, accepted] of Object.entries(ACCEPTED)) {
      const lacking =
        unsupported.capabilities?.[key as OptionalCapability] !== undefined;
      expect(_meta?.[key], key).toEqual(lacking ? undefined : accepted);
    }
  },
);

conformance.scenario(
  'opens a session under the id the daemon asks for',
  async ({ daemon }) => {
    const sessionId = randomUUID();
    expect(await daemon.newSession(sessionId)).toBe(sessionId);
  },
);

conformance.scenario(
  "answers a prompt with the model's reply",
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const marker = model.script(reply('PONG'));

    const { stopReason } = await daemon.prompt(sessionId, `PING ${marker}`);

    expect(stopReason).toBe('end_turn');
    expect(daemon.answerText(sessionId)).toBe('PONG');
  },
);

conformance.scenario(
  'ends a cancelled prompt and takes the next one',
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const waiting = model.script(hang());
    const turn = daemon.prompt(sessionId, `Wait ${waiting}`);
    await vi.waitFor(() => expect(model.requests(waiting)).toHaveLength(1), {
      timeout: 30_000,
    });

    await daemon.cancel(sessionId);

    expect((await turn).stopReason).toBe('cancelled');
    const next = model.script(reply('PONG'));
    expect(await daemon.prompt(sessionId, `PING ${next}`)).toMatchObject({
      stopReason: 'end_turn',
    });
    expect(daemon.answerText(sessionId)).toMatch(/PONG$/);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionClose,
  async ({ daemon, model }) => {
    const { sessionClose } = SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    const otherSessionId = await daemon.newSession();

    expect(
      await daemon.request(sessionClose, { sessionId, drainTimeoutMs: 5000 }),
    ).toEqual({ sessionId, closed: true });
    await expect(daemon.request(sessionClose, {})).rejects.toMatchObject({
      code: -32602,
    });

    const marker = model.script(reply('PONG'));
    await expect(
      daemon.prompt(sessionId, `PING ${marker}`),
    ).rejects.toBeDefined();
    expect(model.requests(marker)).toEqual([]);

    const next = model.script(reply('PONG'));
    expect(await daemon.prompt(otherSessionId, `PING ${next}`)).toMatchObject({
      stopReason: 'end_turn',
    });
    expect(daemon.answerText(otherSessionId)).toBe('PONG');
  },
);
