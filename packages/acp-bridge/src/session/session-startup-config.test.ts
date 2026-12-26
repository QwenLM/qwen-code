/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  RequestError,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { REASONING_EFFORT_TIERS } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { REQUESTED_SESSION_ID_META_KEY } from '../bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';
import {
  applySessionStartupConfig,
  assertStartupPlanModeApplied,
  isSessionStartupConfigError,
  parseSessionStartupConfig,
  parseStartupOptions,
  validateStartupPlanMode,
} from './session-startup-config.js';

const startupConfig = {
  modelServiceId: 'gpt-5.4(openai)',
  reasoningEffort: 'high' as const,
};

function options(
  effort = 'high',
  model = startupConfig.modelServiceId,
): SessionConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: model,
      options: [{ value: model, name: model }],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning',
      type: 'select',
      currentValue: effort,
      options: [{ value: effort, name: effort }],
    },
  ];
}

describe('session startup configuration', () => {
  it.each([
    null,
    [],
    {},
    { reasoningEffort: 'high' },
    { modelServiceId: 'x'.repeat(257) },
    { modelServiceId: 'x', reasoningEffort: null },
    { ...startupConfig, reasoningEffort: 'invalid' },
    { ...startupConfig, extra: true },
  ])('rejects malformed configuration %j', (value) => {
    expect(() => parseSessionStartupConfig(value)).toThrow();
  });

  it('rejects a whitespace-only modelServiceId and trims surrounding whitespace', () => {
    expect(() =>
      parseSessionStartupConfig({ modelServiceId: ' ' }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_startup_config' }));
    expect(
      parseSessionStartupConfig({ modelServiceId: ' gpt-5.4(openai) ' }),
    ).toEqual({ modelServiceId: 'gpt-5.4(openai)' });
  });

  it('rejects a modelServiceId containing control characters', () => {
    expect(() =>
      parseSessionStartupConfig({ modelServiceId: 'qwen\nmax' }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_startup_config' }));
  });

  it('preserves omission and rejects mixed selectors and attach scope', () => {
    expect(
      parseSessionStartupConfig(undefined, { modelServiceId: 'legacy' }),
    ).toBeUndefined();
    expect(() =>
      parseSessionStartupConfig(startupConfig, {
        modelServiceId: startupConfig.modelServiceId,
      }),
    ).toThrow();
    expect(() =>
      parseSessionStartupConfig(startupConfig, { sessionScope: 'single' }),
    ).toThrow();
  });

  it.each([...REASONING_EFFORT_TIERS, 'default', 'none'] as const)(
    'accepts the reasoning selection %s',
    (reasoningEffort) => {
      expect(
        parseSessionStartupConfig({ modelServiceId: 'm', reasoningEffort }),
      ).toEqual({ modelServiceId: 'm', reasoningEffort });
    },
  );

  it('uses the canonical confirmation for model-only selection instead of echoing input', async () => {
    const setSessionConfigOption = vi
      .fn()
      .mockResolvedValue({ configOptions: options() });
    expect(
      await applySessionStartupConfig({ setSessionConfigOption }, 'session', {
        modelServiceId: 'gpt-5.4',
      }),
    ).toEqual({ modelServiceId: startupConfig.modelServiceId });
  });

  it.each(
    [
      [],
      options().filter((option) => option.id !== 'model'),
      options('high', ''),
      [{ id: 'model', name: 'Model', type: 'boolean', currentValue: true }],
    ].map((configOptions) => ({ configOptions })),
  )(
    'rejects a missing or invalid model confirmation for model-only startup',
    async ({ configOptions }) => {
      const setSessionConfigOption = vi
        .fn()
        .mockResolvedValue({ configOptions });
      await expect(
        applySessionStartupConfig({ setSessionConfigOption }, 'session', {
          modelServiceId: 'gpt-5.4',
        }),
      ).rejects.toMatchObject({ code: 'startup_config_rejected' });
      expect(setSessionConfigOption).toHaveBeenCalledTimes(1);
    },
  );

  it('reports toggle-only reasoning as enabled without inventing an effort', async () => {
    const configOptions = options('default');
    configOptions[1]!._meta = { 'qwenCode/reasoning': { toggleOnly: true } };
    const setSessionConfigOption = vi.fn().mockResolvedValue({ configOptions });
    const result = await applySessionStartupConfig(
      { setSessionConfigOption },
      'session',
      { ...startupConfig, reasoningEffort: 'default' },
    );
    expect(result.effectiveReasoning).toEqual({ state: 'enabled' });
  });

  it('maps only deterministic parameter rejection to startup_config_rejected', async () => {
    const invalid = RequestError.invalidParams(undefined, 'unsupported effort');
    const setSessionConfigOption = vi.fn().mockRejectedValue(invalid);
    await expect(
      applySessionStartupConfig(
        { setSessionConfigOption },
        'session',
        startupConfig,
      ),
    ).rejects.toMatchObject({
      code: 'startup_config_rejected',
      message: invalid.message,
    });
    for (const error of [
      RequestError.authRequired(),
      new Error('transport closed'),
    ]) {
      setSessionConfigOption.mockRejectedValueOnce(error);
      await expect(
        applySessionStartupConfig(
          { setSessionConfigOption },
          'session',
          startupConfig,
        ),
      ).rejects.toBe(error);
    }
  });

  it('leaves the internal-error wire shape unmapped even with a details string', async () => {
    // -32603 is what every child-side internal fault produces — auth,
    // credential, timeout and transport failures included — so even a
    // refusal-shaped `data.details` is an uncertain outcome, not a definite
    // rejection. The child maps its caller-caused refusals to invalidParams
    // before they reach the wire.
    const setSessionConfigOption = vi.fn();
    for (const shape of [
      {
        code: -32603,
        message: 'Internal error',
        data: { details: "Model 'qwen-typo' not found for authType 'openai'" },
      },
      {
        code: -32603,
        message: 'Internal error',
        data: { details: 'Missing API key for openai auth' },
      },
      { code: -32603, message: 'Internal error' },
      { code: -32603, message: 'Internal error', data: { details: 42 } },
      { code: -32603, message: 'Internal error', data: null },
    ]) {
      setSessionConfigOption.mockRejectedValueOnce(shape);
      await expect(
        applySessionStartupConfig(
          { setSessionConfigOption },
          'session',
          startupConfig,
        ),
      ).rejects.toBe(shape);
    }
  });

  it('only selects the model when reasoning is omitted and no reasoning option exists', async () => {
    const modelServiceId = 'gpt-4.1(openai)';
    const setSessionConfigOption = vi.fn().mockResolvedValue({
      configOptions: options('high', modelServiceId).filter(
        (option) => option.id === 'model',
      ),
    });
    const config = parseSessionStartupConfig({ modelServiceId })!;
    expect(config).toEqual({ modelServiceId });
    expect(
      await applySessionStartupConfig(
        { setSessionConfigOption },
        'session',
        config,
      ),
    ).toEqual({ modelServiceId });
    expect(setSessionConfigOption).toHaveBeenCalledExactlyOnceWith('session', {
      sessionId: 'session',
      configId: 'model',
      value: modelServiceId,
    });
  });

  it.each(['high', 'none', 'default'])(
    'derives default acknowledgment from current reasoning %s',
    async (current) => {
      const setSessionConfigOption = vi
        .fn()
        .mockResolvedValue({ configOptions: options(current) });
      const result = await applySessionStartupConfig(
        { setSessionConfigOption },
        'session',
        { ...startupConfig, reasoningEffort: 'default' },
      );
      expect(result.reasoningEffort).toBe('default');
      expect(result.effectiveReasoning).toEqual(
        current === 'high'
          ? { state: 'enabled', effort: 'high' }
          : current === 'none'
            ? { state: 'disabled' }
            : { state: 'provider-default' },
      );
    },
  );

  it('applies explicit none and confirms disabled reasoning', async () => {
    const setSessionConfigOption = vi
      .fn()
      .mockResolvedValue({ configOptions: options('none') });
    const result = await applySessionStartupConfig(
      { setSessionConfigOption },
      'session',
      { ...startupConfig, reasoningEffort: 'none' },
    );
    expect(result).toEqual({
      ...startupConfig,
      reasoningEffort: 'none',
      effectiveReasoning: { state: 'disabled' },
    });
    expect(setSessionConfigOption.mock.calls[1]?.[1]).toMatchObject({
      configId: 'reasoning_effort',
      value: 'none',
    });
  });

  it('fails when reasoning is not applied or model changes between responses', async () => {
    for (const configOptions of [
      options('low'),
      options('high', 'another(openai)'),
      [],
    ]) {
      const setSessionConfigOption = vi
        .fn()
        .mockResolvedValueOnce({ configOptions: options() })
        .mockResolvedValueOnce({ configOptions });
      await expect(
        applySessionStartupConfig(
          { setSessionConfigOption },
          'session',
          startupConfig,
        ),
      ).rejects.toMatchObject({ code: 'startup_config_rejected' });
    }
  });

  it('forces a fresh thread, applies model then effort without persistence or workspace events', async () => {
    const handle = makeChannel();
    const newSession = vi
      .spyOn(handle.agent, 'newSession')
      .mockResolvedValueOnce({ sessionId: 'ordinary' })
      .mockResolvedValueOnce({ sessionId: 'configured' });
    const setter = vi
      .spyOn(handle.agent, 'setSessionConfigOption')
      .mockImplementation(async (request) => {
        if (request.configId === 'model') {
          await handle.agentConnection.extNotification(
            'qwen/notify/session/model-update',
            {
              v: 1,
              sessionId: request.sessionId,
              currentModelId: startupConfig.modelServiceId,
            },
          );
        }
        return { configOptions: options() };
      });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'single',
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const session = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        startupConfig,
      });
      expect(newSession).toHaveBeenCalledTimes(2);
      expect(session).toMatchObject({
        sessionId: 'configured',
        attached: false,
        modelApplied: true,
        startupConfigApplied: {
          ...startupConfig,
          effectiveReasoning: { state: 'enabled', effort: 'high' },
        },
      });
      expect(setter.mock.calls.map(([request]) => request)).toEqual([
        {
          sessionId: 'configured',
          configId: 'model',
          value: startupConfig.modelServiceId,
        },
        {
          sessionId: 'configured',
          configId: 'reasoning_effort',
          value: 'high',
        },
      ]);
      expect(
        bridge
          .getDaemonStatusSnapshot()
          .sessions.find((entry) => entry.sessionId === 'configured')
          ?.currentModelId,
      ).toBe(startupConfig.modelServiceId);
      const abort = new AbortController();
      const events = bridge.subscribeEvents('ordinary', {
        signal: abort.signal,
        lastEventId: 0,
      });
      const replay: string[] = [];
      const reading = (async () => {
        for await (const event of events) replay.push(event.type);
      })();
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      await reading;
      expect(replay).toContain('replay_complete');
      expect(replay).not.toContain('settings_changed');
      expect(bridge.getSessionSummary('ordinary')).toBeDefined();
    } finally {
      await bridge.shutdown();
    }
  });

  it('persists startup reasoning preference and broadcasts settings_changed when requested', async () => {
    const handle = makeChannel();
    let count = 0;
    vi.spyOn(handle.agent, 'newSession').mockImplementation(async () => ({
      sessionId: ++count === 1 ? 'ordinary' : 'configured',
    }));
    const setter = vi
      .spyOn(handle.agent, 'setSessionConfigOption')
      .mockImplementation(async (request) => ({
        configOptions: options(),
        ...(request.configId === 'reasoning_effort' &&
        request._meta?.['qwenCode/persistModelReasoningPreference'] === true
          ? {
              _meta: {
                'qwenCode/reasoningSelectionPersisted': true,
                'qwenCode/reasoningSelectionPersistedScope': 'workspace',
              },
            }
          : {}),
      }));
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'single',
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const session = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        startupConfig,
        persistReasoningPreference: true,
      });
      expect(session.startupConfigApplied).toEqual({
        ...startupConfig,
        effectiveReasoning: { state: 'enabled', effort: 'high' },
      });
      expect(setter.mock.calls.map(([request]) => request)).toEqual([
        {
          sessionId: 'configured',
          configId: 'model',
          value: startupConfig.modelServiceId,
        },
        {
          sessionId: 'configured',
          configId: 'reasoning_effort',
          value: 'high',
          _meta: { 'qwenCode/persistModelReasoningPreference': true },
        },
      ]);
      const abort = new AbortController();
      const events = bridge.subscribeEvents('ordinary', {
        signal: abort.signal,
        lastEventId: 0,
      });
      const replay: Array<{ type: string; data?: unknown }> = [];
      const reading = (async () => {
        for await (const event of events)
          replay.push({ type: event.type, data: event.data });
      })();
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      await reading;
      expect(replay).toContainEqual({
        type: 'settings_changed',
        data: {
          key: 'model.preferences',
          value: undefined,
          scope: 'workspace',
        },
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('forwards the created clientId as originatorClientId and defaults omitted scope to user', async () => {
    const handle = makeChannel();
    let count = 0;
    vi.spyOn(handle.agent, 'newSession').mockImplementation(async () => ({
      sessionId: ++count === 1 ? 'ordinary' : 'configured',
    }));
    vi.spyOn(handle.agent, 'setSessionConfigOption').mockImplementation(
      async (request) => ({
        configOptions: options(),
        ...(request.configId === 'reasoning_effort' &&
        request._meta?.['qwenCode/persistModelReasoningPreference'] === true
          ? {
              _meta: {
                'qwenCode/reasoningSelectionPersisted': true,
                'qwenCode/reasoningSelectionPersistedKey':
                  'model.reasoningEffort',
              },
            }
          : {}),
      }),
    );
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'single',
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const session = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        startupConfig,
        persistReasoningPreference: true,
      });
      expect(session.clientId).toEqual(expect.any(String));
      const abort = new AbortController();
      const events = bridge.subscribeEvents('ordinary', {
        signal: abort.signal,
        lastEventId: 0,
      });
      const replay: Array<{
        type: string;
        data?: unknown;
        originatorClientId?: string;
      }> = [];
      const reading = (async () => {
        for await (const event of events)
          replay.push({
            type: event.type,
            data: event.data,
            originatorClientId: event.originatorClientId,
          });
      })();
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      await reading;
      expect(replay).toContainEqual({
        type: 'settings_changed',
        data: { key: 'model.reasoningEffort', value: undefined, scope: 'user' },
        originatorClientId: session.clientId,
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('does not publish settings_changed when the persisted meta is absent', async () => {
    const handle = makeChannel();
    let count = 0;
    vi.spyOn(handle.agent, 'newSession').mockImplementation(async () => ({
      sessionId: ++count === 1 ? 'ordinary' : 'configured',
    }));
    vi.spyOn(handle.agent, 'setSessionConfigOption').mockImplementation(
      async () => ({ configOptions: options() }),
    );
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'single',
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        startupConfig,
        persistReasoningPreference: true,
      });
      const abort = new AbortController();
      const events = bridge.subscribeEvents('ordinary', {
        signal: abort.signal,
        lastEventId: 0,
      });
      const replay: string[] = [];
      const reading = (async () => {
        for await (const event of events) replay.push(event.type);
      })();
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      await reading;
      expect(replay).not.toContain('settings_changed');
    } finally {
      await bridge.shutdown();
    }
  });

  it('publishes settings_changed when a config_option_update reports persisted reasoning', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'thread',
    });
    try {
      const a = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const b = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const abort = new AbortController();
      const peer = bridge
        .subscribeEvents(b.sessionId, { signal: abort.signal })
        [Symbol.asyncIterator]();
      const next = peer.next();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await handle.agentConnection.sessionUpdate({
        sessionId: a.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: options('high'),
          _meta: {
            'qwenCode/reasoningSelectionPersisted': true,
            'qwenCode/reasoningSelectionPersistedScope': 'workspace',
          },
        },
      });
      const event = await next;
      expect(event.value?.type).toBe('settings_changed');
      expect(event.value?.data).toEqual({
        key: 'model.preferences',
        value: undefined,
        scope: 'workspace',
      });
      abort.abort();
    } finally {
      await bridge.shutdown();
    }
  });

  it('removes only the failed new session and leaves its sibling usable', async () => {
    const handle = makeChannel();
    vi.spyOn(handle.agent, 'newSession')
      .mockResolvedValueOnce({ sessionId: 'sibling' })
      .mockResolvedValueOnce({ sessionId: 'failed' });
    vi.spyOn(handle.agent, 'setSessionConfigOption')
      .mockResolvedValueOnce({ configOptions: options() })
      .mockRejectedValueOnce(
        RequestError.invalidParams(undefined, 'unsupported effort'),
      );
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A, startupConfig }),
      ).rejects.toMatchObject({
        code: 'startup_config_rejected',
        message: expect.stringContaining('unsupported effort'),
        // The rejection names the session it was applied to, so rollback
        // sites can name the orphaned recording even when the caller never
        // supplied an id.
        sessionId: 'failed',
      });
      expect(() => bridge.getSessionSummary('failed')).toThrow();
      expect(bridge.getSessionSummary('sibling')).toBeDefined();
      await expect(
        bridge.sendPrompt('sibling', {
          sessionId: 'sibling',
          prompt: [{ type: 'text', text: 'still works' }],
        }),
      ).resolves.toBeDefined();
    } finally {
      await bridge.shutdown();
    }
  });
});

describe('validateStartupPlanMode', () => {
  it('accepts undefined planMode', () => {
    expect(() => validateStartupPlanMode({})).not.toThrow();
    expect(() =>
      validateStartupPlanMode({ planMode: undefined }),
    ).not.toThrow();
  });

  it('accepts boolean planMode with a non-plan approvalMode', () => {
    expect(() =>
      validateStartupPlanMode({ planMode: true, approvalMode: 'default' }),
    ).not.toThrow();
    expect(() =>
      validateStartupPlanMode({ planMode: false, approvalMode: 'yolo' }),
    ).not.toThrow();
  });

  it('rejects non-boolean planMode', () => {
    expect(() =>
      validateStartupPlanMode({
        planMode: 'true' as unknown as boolean,
        approvalMode: 'default',
      }),
    ).toThrow('`planMode` must be a boolean with a non-plan approvalMode');
  });

  it('rejects planMode without approvalMode', () => {
    expect(() => validateStartupPlanMode({ planMode: true })).toThrow(
      '`planMode` must be a boolean with a non-plan approvalMode',
    );
  });

  it('rejects planMode with approvalMode "plan"', () => {
    expect(() =>
      validateStartupPlanMode({ planMode: true, approvalMode: 'plan' }),
    ).toThrow('`planMode` must be a boolean with a non-plan approvalMode');
  });

  it('rejects planMode with sessionScope "single"', () => {
    expect(() =>
      validateStartupPlanMode({
        planMode: true,
        approvalMode: 'default',
        sessionScope: 'single',
      }),
    ).toThrow('`planMode` cannot be combined with sessionScope "single"');
  });

  it('accepts planMode with sessionScope "thread"', () => {
    expect(() =>
      validateStartupPlanMode({
        planMode: true,
        approvalMode: 'default',
        sessionScope: 'thread',
      }),
    ).not.toThrow();
  });

  it('assertStartupPlanModeApplied attests plan entry and the requested execution policy', () => {
    const session = { sessionId: 's-1' };
    const plan = (planExecutionMode?: string) => ({
      mode: 'plan',
      ...(planExecutionMode ? { planExecutionMode } : {}),
    });
    expect(() =>
      assertStartupPlanModeApplied(undefined, 'yolo', plan(), session),
    ).not.toThrow();
    expect(() =>
      assertStartupPlanModeApplied(false, 'yolo', plan(), session),
    ).not.toThrow();
    expect(() =>
      assertStartupPlanModeApplied(true, 'yolo', plan('yolo'), session),
    ).not.toThrow();

    // Not plan at all.
    expect(() =>
      assertStartupPlanModeApplied(true, 'yolo', { mode: 'yolo' }, session),
    ).toThrow('Agent did not confirm Plan mode.');
    // Entered plan but kept a different policy than the caller asked for.
    expect(() =>
      assertStartupPlanModeApplied(true, 'yolo', plan('default'), session),
    ).toThrow('Agent did not confirm the requested Plan execution mode.');
    // Entered plan without attesting the policy at all.
    expect(() =>
      assertStartupPlanModeApplied(true, 'yolo', plan(), session),
    ).toThrow('Agent did not confirm the requested Plan execution mode.');
  });

  it('rejects an unconfirmed plan with startup_config_rejected carrying the session id so the route can roll the recording back', () => {
    for (const applied of [
      { mode: 'yolo' },
      { mode: 'plan', planExecutionMode: 'default' },
      { mode: 'plan' },
    ]) {
      let caught: unknown;
      try {
        assertStartupPlanModeApplied(true, 'yolo', applied, {
          sessionId: 'orphan-1',
        });
      } catch (error) {
        caught = error;
      }
      expect(isSessionStartupConfigError(caught)).toBe(true);
      expect(caught).toMatchObject({
        code: 'startup_config_rejected',
        sessionId: 'orphan-1',
      });
    }
  });

  it('parseStartupOptions forces thread scope for planMode=true and treats planMode=false as a no-op', () => {
    expect(
      parseStartupOptions({ approvalMode: 'yolo', planMode: true }, 'single'),
    ).toEqual({
      startupConfig: undefined,
      effectiveScope: 'thread',
    });
    expect(
      parseStartupOptions(
        { planMode: false, sessionScope: 'single' },
        'single',
      ),
    ).toEqual({
      startupConfig: undefined,
      effectiveScope: 'single',
    });
  });

  it('sets planModeApplied only when the agent confirms plan and the policy, and tears down otherwise', async () => {
    const handle = makeChannel();
    vi.spyOn(handle.agent, 'newSession')
      .mockResolvedValueOnce({ sessionId: 'confirmed-plan' })
      .mockResolvedValueOnce({ sessionId: 'unconfirmed-plan' })
      .mockResolvedValueOnce({ sessionId: 'skewed-policy-plan' });
    vi.spyOn(handle.agent, 'extMethod').mockImplementation(
      async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
          const sid = (params as { sessionId?: string }).sessionId;
          if (sid === 'confirmed-plan') {
            return {
              previous: 'default',
              current: 'plan',
              planExecutionMode: 'yolo',
            };
          }
          if (sid === 'skewed-policy-plan') {
            return {
              previous: 'default',
              current: 'plan',
              planExecutionMode: 'default',
            };
          }
          return { previous: 'default', current: 'yolo' };
        }
        return {};
      },
    );
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const spawnPlan = () =>
      bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        approvalMode: ApprovalMode.YOLO,
        planMode: true,
      });
    try {
      const ok = await spawnPlan();
      expect(ok.sessionId).toBe('confirmed-plan');
      expect(ok.planModeApplied).toBe(true);

      // Child ignores planMode entirely.
      await expect(spawnPlan()).rejects.toMatchObject({
        code: 'startup_config_rejected',
        sessionId: 'unconfirmed-plan',
      });
      // Child enters plan but keeps a policy the caller never asked for.
      await expect(spawnPlan()).rejects.toMatchObject({
        code: 'startup_config_rejected',
        sessionId: 'skewed-policy-plan',
      });
      expect(() => bridge.getSessionSummary('unconfirmed-plan')).toThrow();
      expect(() => bridge.getSessionSummary('skewed-policy-plan')).toThrow();
      expect(bridge.getSessionSummary('confirmed-plan')).toBeDefined();
    } finally {
      await bridge.shutdown();
    }
  });

  it('suppresses workspace broadcasts for standalone startup reasoning persistence', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const handle = makeChannel({
      extMethodImpl: async (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionSource
          ? { persisted: true }
          : {},
    });
    vi.spyOn(handle.agent, 'newSession').mockImplementation(async (params) => ({
      sessionId: params._meta?.[REQUESTED_SESSION_ID_META_KEY]
        ? String(params._meta[REQUESTED_SESSION_ID_META_KEY])
        : 'ordinary',
    }));
    vi.spyOn(handle.agent, 'setSessionConfigOption').mockImplementation(
      async (request) => ({
        configOptions: options(),
        ...(request.configId === 'reasoning_effort' &&
        request._meta?.['qwenCode/persistModelReasoningPreference'] === true
          ? {
              _meta: {
                'qwenCode/reasoningSelectionPersisted': true,
                'qwenCode/reasoningSelectionPersistedScope': 'workspace',
              },
            }
          : {}),
      }),
    );
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'single',
    });
    const originalSpawn = bridge.spawnOrAttach.bind(bridge);
    vi.spyOn(bridge, 'spawnOrAttach').mockImplementation((req) => {
      if (req.sourceType === 'standalone') {
        Object.assign(req, {
          startupConfig,
          persistReasoningPreference: true,
        });
      }
      return originalSpawn(req);
    });
    try {
      const peer = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const abort = new AbortController();
      const events = bridge.subscribeEvents(peer.sessionId, {
        signal: abort.signal,
        lastEventId: 0,
      });
      const replay: string[] = [];
      const reading = (async () => {
        for await (const event of events) replay.push(event.type);
      })();
      const session = await bridge.spawnStandaloneSession({
        workspaceCwd: WS_A,
        sessionId,
      });
      expect(session.startupConfigApplied).toMatchObject({
        ...startupConfig,
        effectiveReasoning: { state: 'enabled', effort: 'high' },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      await reading;
      expect(replay).not.toContain('settings_changed');
    } finally {
      await bridge.shutdown();
    }
  });
});
