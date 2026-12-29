/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  requestSetIdContext,
  sessionIdContext,
} from '../utils/sessionIdContext.js';
import {
  onQueryFact,
  publishQueryFact,
  type QueryFact,
} from './query-facts.js';
import { TaskCancellationScope } from './task-cancellation.js';

import { EVENT_NAMES } from '../telemetry/eventNames.js';
import {
  reportPermissionDecisionResult,
  reportHookDenial,
} from '../permissions/permission-decision-telemetry.js';
import type { PermissionDecision } from '../permissions/manager/decision/index.js';

const releases: Array<() => void> = [];
const observe = () => {
  const observer = vi.fn<(fact: QueryFact) => void>();
  releases.push(onQueryFact(observer));
  return observer;
};
const owner = { getSessionId: () => 'session' } as Config;

afterEach(() => {
  releases.splice(0).forEach((release) => release());
  vi.restoreAllMocks();
});

describe('查询业务事实', () => {
  it('按明确的会话和任务归属交付，不修改原属性', () => {
    const observer = observe();
    const attributes = { task_id: 'task', count: 1 };
    sessionIdContext.run('other', () =>
      publishQueryFact('query.started', attributes, owner),
    );
    expect(observer).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'session', eventName: 'query.started', attributes, config: owner,
    });
    expect(observer.mock.calls[0][0].attributes).not.toBe(attributes);
  });

  it('读取异步调用链中的归属，不使用其他会话的最后状态', () => {
    const observer = observe();
    sessionIdContext.run('session', () =>
      requestSetIdContext.run('task', () => publishQueryFact('fact', {})),
    );
    publishQueryFact('fact', {});
    expect(observer).toHaveBeenCalledTimes(1);
    expect(observer.mock.calls[0][0]).toMatchObject({
      sessionId: 'session', attributes: { task_id: 'task' },
    });
  });

  it('隔离观察器失败，并在卸载后停止交付', () => {
    releases.push(onQueryFact(() => { throw new Error('observer failed'); }));
    const observer = observe();
    expect(() => publishQueryFact('fact', { task_id: 'task' }, owner)).not.toThrow();
    expect(observer).toHaveBeenCalledOnce();
    releases.splice(0).forEach((release) => release());
    publishQueryFact('fact', { task_id: 'task' }, owner);
    expect(observer).toHaveBeenCalledOnce();
  });

  it('取消事实在 OTel 拒绝投递时仍交付一次，保留真实取消来源', () => {
    const observer = observe();

    const scope = new TaskCancellationScope();
    scope.arm('task', 'prompt', owner);
    scope.cancel({ source: 'esc', origin: 'user' });
    scope.cancel({ source: 'sdk_interrupt' });

    expect(observer).toHaveBeenCalledOnce();
    expect(observer.mock.calls[0][0]).toMatchObject({
      eventName: EVENT_NAMES.CANCEL,
      attributes: { task_id: 'task', cancel_origin: 'user', cancel_source: 'esc' },
    });
  });

  it('权限组件决策与 Hook 拒绝都交付业务事实', () => {
    const observer = observe();

    const config = {
      ...owner,
      permissionTelemetry: {
        askMetrics: { consume: () => ({ promptChannel: 'tui', winnerParty: 'prompt', decisionOption: 'allow', hasFeedback: true }) },
      },
    } as unknown as Config;
    const identity = { taskId: 'task', toolCallId: 'call', toolName: 'Edit', toolOrigin: 'builtin', checkSeq: 1 };
    reportPermissionDecisionResult(config, {
      kind: 'allow', decidedBy: 'ask', stages: [{ stage: 'ask', verdict: 'allow' }], history: [],
    } as unknown as PermissionDecision<unknown>, identity, 5);
    reportHookDenial(config, { ...identity, toolCallId: 'denied' }, 1);

    expect(observer).toHaveBeenCalledTimes(2);
    expect(observer.mock.calls[0][0].attributes).toMatchObject({
      task_id: 'task', tool_call_id: 'call', ask_prompt_channel: 'tui', ask_winner_party: 'prompt', ask_decision_option: 'allow', ask_has_feedback: true,
    });
    expect(observer.mock.calls[1][0].attributes).toMatchObject({
      task_id: 'task', tool_call_id: 'denied', permission_final_verdict: 'deny',
    });
  });
});
