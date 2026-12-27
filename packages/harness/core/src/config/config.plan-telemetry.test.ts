/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryFactRecorder } from '../test-utils/query-fact-recorder.js';
import { EVENT_NAMES } from '../telemetry/eventNames.js';

const mocks = vi.hoisted(() => ({
  emitPlanStateChanged: vi.fn(),
  syncPlanState: vi.fn(),
}));

vi.mock('../utils/events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/events.js')>();
  return {
    ...actual,
    coreEvents: new Proxy(actual.coreEvents, {
      get(target, property, receiver) {
        if (property === 'emitPlanStateChanged') {
          return mocks.emitPlanStateChanged;
        }
        return Reflect.get(target, property, receiver);
      },
    }),
  };
});

import { Config } from './config.js';

describe('Config Plan 本地状态通知', () => {
  let active: boolean;
  let permissionMode: string;
  let config: Config;

  beforeEach(() => {
    vi.clearAllMocks();
    active = false;
    permissionMode = 'default';
    config = Object.assign(Object.create(Config.prototype), {
      getSessionId: () => 'plan-session',
      getPermissionMode: () => permissionMode,
      lastNotifiedPlanState: false,
      _planStateManager: {
        get isActive() {
          return active;
        },
      },
      getGoalManager: () => ({ syncPlanState: mocks.syncPlanState }),
      refreshSessionToolsIfInitialized: vi.fn().mockResolvedValue(undefined),
      updateSystemInstructionIfInitialized: vi.fn(),
    }) as Config;
    Object.defineProperty(config, 'planStateManager', {
      value: {
        get isActive() {
          return active;
        },
      },
      configurable: true,
    });
  });

  it('查询事实按切换去重，保留原有状态通知行为', () => {
    config.notifyPlanStateChanged('slash_command');

    active = true;
    config.notifyPlanStateChanged('model_tool');
    config.notifyPlanStateChanged('slash_command');

    expect(queryFactRecorder.record).toHaveBeenCalledExactlyOnceWith(
      EVENT_NAMES.PLAN_MODE_CHANGED,
      { direction: 'enter' },
    );
    expect(mocks.emitPlanStateChanged.mock.calls).toEqual([
      ['plan-session', false],
      ['plan-session', true],
      ['plan-session', true],
    ]);

    active = false;
    permissionMode = 'accept_edits';
    config.notifyPlanStateChanged('permission_mode_conflict');

    expect(queryFactRecorder.record).toHaveBeenCalledTimes(2);
    expect(queryFactRecorder.record).toHaveBeenLastCalledWith(
      EVENT_NAMES.PLAN_MODE_CHANGED,
      { direction: 'exit' },
    );
    expect(mocks.emitPlanStateChanged).toHaveBeenCalledTimes(4);
    expect(mocks.emitPlanStateChanged).toHaveBeenLastCalledWith(
      'plan-session',
      false,
    );
  });
});
