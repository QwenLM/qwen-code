/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DAEMON_SCHEDULED_TASKS_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  createChannelInitializeRequest,
  negotiateChannelCapabilities,
} from './channel-handshake.js';

describe('channel handshake daemonScheduledTasks capability', () => {
  it('offers qwen.daemon.scheduledTasks in initialize._meta and negotiates true only when echoed', () => {
    const req = createChannelInitializeRequest('secret', {
      readTextFile: true,
      writeTextFile: true,
    });
    expect(req._meta?.[DAEMON_SCHEDULED_TASKS_META_KEY]).toBe(1);

    const negotiatedNew = negotiateChannelCapabilities(
      {
        protocolVersion: 1,
        _meta: { [DAEMON_SCHEDULED_TASKS_META_KEY]: 1 },
      },
      false,
    );
    expect(negotiatedNew.daemonScheduledTasks).toBe(true);

    const negotiatedLegacy = negotiateChannelCapabilities(
      {
        protocolVersion: 1,
        _meta: {},
      },
      false,
    );
    expect(negotiatedLegacy.daemonScheduledTasks).toBe(false);
  });

  it('defines all scheduled-task control ext methods in protocol constants', () => {
    expect(SERVE_CONTROL_EXT_METHODS.createScheduledTask).toBe(
      'qwen/control/scheduled-task/create',
    );
    expect(SERVE_CONTROL_EXT_METHODS.listScheduledTasks).toBe(
      'qwen/control/scheduled-task/list',
    );
    expect(SERVE_CONTROL_EXT_METHODS.deleteScheduledTask).toBe(
      'qwen/control/scheduled-task/delete',
    );
    vi.restoreAllMocks();
  });
});
