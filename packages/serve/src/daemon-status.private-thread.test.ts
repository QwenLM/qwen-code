/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildDaemonStatusResponse } from './daemon-status.js';
import {
  BASE_BRIDGE_SNAPSHOT,
  makeOptions,
} from './daemon-status.test-helpers.js';

describe('daemon status private thread accounting', () => {
  it('does not report acp_channel_down for private threads without an ACP channel', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        bridgeSnapshot: {
          ...BASE_BRIDGE_SNAPSHOT,
          channelLive: false,
          sessionCount: 1,
          privateSessionCount: 1,
        },
      }),
    );
    expect(
      response.issues?.some((issue) => issue.code === 'acp_channel_down'),
    ).toBe(false);
    expect(response.runtime.sessions.active).toBe(1);
  });

  it('still reports acp_channel_down when ordinary sessions have no live channel', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        bridgeSnapshot: {
          ...BASE_BRIDGE_SNAPSHOT,
          channelLive: false,
          sessionCount: 1,
        },
      }),
    );
    expect(response.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'acp_channel_down' }),
      ]),
    );
  });
});
