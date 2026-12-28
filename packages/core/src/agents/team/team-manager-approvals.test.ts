/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { Storage } from '../../config/storage.js';
import { AgentEventType } from '../runtime/agent-events.js';
import { TeamEventType } from './team-events.js';
import { TeamCoordinationHarness } from './test-utils/coordination-harness.js';

let harness: TeamCoordinationHarness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  vi.restoreAllMocks();
});

it('reports when a teammate approval no longer waits', async () => {
  harness = await TeamCoordinationHarness.create();
  vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(harness.tmpDir);
  const teammate = await harness.spawnTeammate('helper');
  const events: unknown[] = [];
  const team = harness.teamManager.getEventEmitter();
  team.on(TeamEventType.TEAMMATE_APPROVAL_REQUEST, ({ teammateName, callId }) =>
    events.push(['request', teammateName, callId]),
  );
  team.on(
    TeamEventType.TEAMMATE_APPROVAL_RESOLVED,
    ({ teammateName, callId }) =>
      events.push(['resolved', teammateName, callId]),
  );

  const event = { subagentId: 'helper', round: 1, callId: 'c1', timestamp: 0 };
  const emitter = teammate.getEventEmitter();
  emitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
    ...event,
    name: 'Shell',
    description: 'touch a',
    args: {},
    confirmationDetails: { type: 'exec', title: 'Run' },
    respond: vi.fn(),
  } as never);
  emitter.emit(AgentEventType.TOOL_APPROVAL_RESOLVED, event);

  expect(events).toEqual([
    ['request', 'helper', 'c1'],
    ['resolved', 'helper', 'c1'],
  ]);
});
