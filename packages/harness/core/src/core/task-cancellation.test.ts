/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryFactRecorder as telemetry } from '../test-utils/query-fact-recorder.js';
import { EVENT_NAMES } from '../telemetry/eventNames.js';
import { TaskCancellationScope } from './task-cancellation.js';
import type { Config } from '../config/config.js';

beforeEach(() => {});
afterEach(() => vi.restoreAllMocks());

describe('任务取消范围', () => {
  it('会话切换后迟到的取消仍上报原任务的会话', () => {
    const scope = new TaskCancellationScope();
    let sessionId = 'original';
    scope.arm('task', 'prompt', { getSessionId: () => sessionId } as Config);
    sessionId = 'resumed';
    scope.cancel({ source: 'session_shutdown' });
    expect(telemetry.record).toHaveBeenCalledWith(
      EVENT_NAMES.CANCEL,
      expect.objectContaining({ session_id: 'original', task_id: 'task' }),
    );
  });

  it('多个入口只发射第一次取消，即使投递未接受', () => {
    const scope = new TaskCancellationScope();
    scope.arm('task', 'prompt');
    scope.cancel({ source: 'esc', origin: 'user' });
    scope.cancel({ source: 'sdk_interrupt' });
    expect(telemetry.record).toHaveBeenCalledExactlyOnceWith(EVENT_NAMES.CANCEL, {
      task_id: 'task',
      prompt_id: 'prompt',
      cancel_source: 'esc',
      cancel_origin: 'user',
    });
  });

  it('旧任务的迟到取消和解除操作不影响新任务', () => {
    const scope = new TaskCancellationScope();
    scope.arm('old', 'old-prompt');
    scope.arm('new', 'new-prompt');
    scope.disarm('old');
    scope.cancel({ expectedTaskId: 'old' });
    expect(telemetry.record).not.toHaveBeenCalled();
    scope.cancel({ expectedTaskId: 'new' });
    expect(vi.mocked(telemetry.record).mock.calls[0]?.[1]).toMatchObject({
      task_id: 'new',
      cancel_source: 'unknown',
      cancel_origin: 'programmatic',
    });
  });

  it('未开始或已经结束的任务不发射取消', () => {
    const scope = new TaskCancellationScope();
    scope.cancel({});
    scope.arm('task', 'prompt');
    scope.disarm('task');
    scope.cancel({});
    expect(telemetry.record).not.toHaveBeenCalled();
  });
});
