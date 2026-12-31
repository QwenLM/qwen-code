/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  LoadSessionRequest,
  PromptRequest,
  SetSessionModelRequest,
} from '@agentclientprotocol/sdk';
import {
  LOAD_REPLAY_HIDE_INHERITED_META_KEY,
  LOAD_REPLAY_META_KEY,
  LOAD_REPLAY_MODE_META_KEY,
  LOAD_REPLAY_PAGE_SIZE_META_KEY,
  META_KEYS,
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  PERSIST_REASONING_SELECTION_META_KEY,
  REASONING_SELECTION_PERSISTED_KEY_META_KEY,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
  SEED_REASONING_DEFAULT_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer } from '@qwen-code/cli/acp';
import type { Config, Model, ModelConfig } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSessionReasoningEffortOption } from './ext/session-context.js';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const ID_1 = '11111111-1111-4111-8111-11111111111a';
const ID_2 = '22222222-2222-4222-8222-22222222222b';
const MODEL_A = 'provider-a/reasoner-a';
const MODEL_B = 'provider-b/reasoner-b';

function makeReasoningModel(
  key: string,
  source: string,
  supportedEfforts: readonly string[] = ['none', 'low', 'medium', 'high'],
  defaultEffort = 'medium',
): Model {
  return {
    source,
    key,
    displayName: key,
    enabled: true,
    capabilities: {
      vision: false,
      reasoning: {
        supported: true,
        supportedEfforts: [...supportedEfforts],
      },
      contextWindows: [],
    },
    limits: { maxContextTokens: 128_000 },
    defaultModelConfig: {
      reasoning: { effort: defaultEffort },
    },
  } as unknown as Model;
}

function makeFakeSessionConfig(
  options: {
    initialModel?: string;
    models?: Model[];
    initialConfigs?: Map<string, ModelConfig>;
    persistReturn?: boolean;
    loadedSettings?: unknown;
    liveMessages?: unknown[];
    skills?: Record<
      string,
      { source: string; isBuiltin?: boolean; context?: string }
    >;
  } = {},
) {
  const modelA = makeReasoningModel(MODEL_A, 'provider-a');
  const modelB = makeReasoningModel(MODEL_B, 'provider-b');
  const models = options.models ?? [modelA, modelB];
  let currentModel = options.initialModel ?? MODEL_A;
  const configs = options.initialConfigs ?? new Map<string, ModelConfig>();
  const setModelConfigCalls: Array<{
    key: string;
    patch: ModelConfig;
    persist?: boolean;
  }> = [];

  const config = {
    getPermissionMode: () => 'default',
    isPlanMode: () => false,
    isTrustedFolder: () => true,
    getModel: () => currentModel,
    setCurrentModelForTest: (next: string) => {
      currentModel = next;
    },
    getEffectiveContextWindow: (m?: Model) =>
      m?.limits?.maxContextTokens ?? 128_000,
    getWorkingDir: () => '/work/repo',
    getTargetDir: () => '/work/repo',
    getModelProviderManager: () => ({
      listModels: async () => models,
      getModel: async (key: string) => models.find((m) => m.key === key),
      getModelConfig: (model: Model) => configs.get(model.key),
      setModelConfig: (model: Model, patch: ModelConfig, persist?: boolean) => {
        setModelConfigCalls.push({ key: model.key, patch, persist });
        const existing = configs.get(model.key)?.reasoning;
        const nextEffort = patch.reasoning?.effort;
        const nextThinking =
          patch.reasoning && 'thinking' in patch.reasoning
            ? patch.reasoning.thinking
            : existing?.thinking;
        if (nextEffort === undefined && nextThinking === undefined) {
          configs.delete(model.key);
        } else {
          configs.set(model.key, {
            reasoning: {
              ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
              ...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
            },
          });
        }
        return options.persistReturn ?? true;
      },
    }),
    getCustomProviderManager: () => ({
      list: async () =>
        models.map((m) => ({
          providerId: m.source,
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
        })),
    }),
    getLoadedSettings: () => options.loadedSettings,
    getSkillManager: () => ({
      getSkill: (name: string) => options.skills?.[name],
    }),
  };

  return {
    config: config as unknown as Config & {
      setCurrentModelForTest: (next: string) => void;
    },
    configs,
    setModelConfigCalls,
  };
}

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  vi.restoreAllMocks();
});

describe('QwenAcpServer Drift-3: dividers, skill metadata, and reasoning effort persistence', () => {
  it('persists per-model reasoning effort with PERSIST_MODEL_REASONING_PREFERENCE_META_KEY, notifies sibling sessions, and returns persisted _meta', async () => {
    const { server, live, manager, sessionUpdate } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const session1 = makeFakeSessionConfig();
    const session2 = makeFakeSessionConfig();
    const refreshRuntimeContext = vi.fn();
    const siblingRefreshRuntimeContext = vi.fn();

    live.add(ID_1);
    live.add(ID_2);
    manager['get'] = (id: string) => {
      if (id === ID_1) {
        return {
          requireConfig: () => session1.config,
          peekQueryRunner: () => ({ refreshRuntimeContext }),
        };
      }
      if (id === ID_2) {
        return {
          requireConfig: () => session2.config,
          peekQueryRunner: () => ({
            refreshRuntimeContext: siblingRefreshRuntimeContext,
          }),
        };
      }
      return undefined;
    };
    manager['getActiveSessionIds'] = () => [ID_1, ID_2];

    const response = await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'high',
      _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
    });

    expect(session1.setModelConfigCalls).toEqual([
      {
        key: MODEL_A,
        patch: { reasoning: { effort: 'high' } },
        persist: true,
      },
    ]);
    expect(refreshRuntimeContext).toHaveBeenCalledWith({
      resetModelRouting: true,
    });
    expect(response._meta).toEqual({
      [REASONING_SELECTION_PERSISTED_META_KEY]: true,
      [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: 'user',
      [REASONING_SELECTION_PERSISTED_KEY_META_KEY]: 'model.preferences',
    });
    const effortOpt = response.configOptions.find(
      (o) => o.id === 'reasoning_effort',
    );
    expect(effortOpt?.currentValue).toBe('high');

    // Sibling live session without a local override receives synced preference, runtime refresh, and config_option_update.
    await new Promise((r) => setTimeout(r, 20));
    expect(session2.setModelConfigCalls).toEqual([
      {
        key: MODEL_A,
        patch: { reasoning: { effort: 'high' } },
        persist: false,
      },
    ]);
    expect(siblingRefreshRuntimeContext).toHaveBeenCalledWith({
      resetModelRouting: true,
    });
    expect(sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: ID_2,
        update: expect.objectContaining({
          sessionUpdate: 'config_option_update',
          configOptions: expect.arrayContaining([
            expect.objectContaining({
              id: 'reasoning_effort',
              currentValue: 'high',
            }),
          ]),
        }),
      }),
    );
  });

  it('preserves per-model effort across model switches and protects session-only overrides from sibling syncs', async () => {
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const session1 = makeFakeSessionConfig();
    const session2 = makeFakeSessionConfig();
    live.add(ID_1);
    live.add(ID_2);
    manager['get'] = (id: string) =>
      id === ID_1
        ? { requireConfig: () => session1.config }
        : id === ID_2
          ? { requireConfig: () => session2.config }
          : undefined;
    manager['getActiveSessionIds'] = () => [ID_1, ID_2];

    // Session 2 sets a session-only (unpersisted) override for MODEL_A = 'low'.
    const unpersisted = await server.setSessionConfigOption({
      sessionId: ID_2,
      configId: 'reasoning_effort',
      value: 'low',
    });
    expect(unpersisted._meta).toBeUndefined();
    expect(session2.setModelConfigCalls.at(-1)?.persist).toBe(false);

    // Session 1 persists MODEL_A = 'high': must NOT clobber Session 2's local override.
    await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'high',
      _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(session2.configs.get(MODEL_A)).toEqual({
      reasoning: { effort: 'low' },
    });

    // Switch Session 1 to MODEL_B, set 'low', then switch back to MODEL_A -> remembers 'high'.
    session1.config.setCurrentModelForTest(MODEL_B);
    const onModelB = await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'low',
      _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
    });
    expect(
      onModelB.configOptions.find((o) => o.id === 'reasoning_effort')
        ?.currentValue,
    ).toBe('low');

    session1.config.setCurrentModelForTest(MODEL_A);
    // Switching back to MODEL_A must remember its persisted 'high' effort before any reset.
    expect(session1.configs.get(MODEL_A)).toEqual({
      reasoning: { effort: 'high' },
    });
    const restoredOption = await buildSessionReasoningEffortOption(
      session1.config,
      MODEL_A,
    );
    expect(restoredOption?.currentValue).toBe('high');

    // Legacy thinking: disabled override is also cleared when resetting to 'default'.
    session1.configs.set(MODEL_A, {
      reasoning: { thinking: { type: 'disabled' } },
    });
    const backOnModelA = await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'default',
    });
    expect(session1.setModelConfigCalls.at(-1)?.patch).toEqual({
      reasoning: { effort: undefined, thinking: undefined },
    });
    expect(
      backOnModelA.configOptions.find((o) => o.id === 'reasoning_effort')
        ?.currentValue,
    ).toBe('medium');
  });

  it('honors SEED_REASONING_DEFAULT_META_KEY from real LoadedSettings workspace scope and rolls back failed explicit persist', async () => {
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const session1 = makeFakeSessionConfig({
      loadedSettings: {
        project: {
          settings: {
            providers: {
              'provider-a': { baseUrl: 'https://project.example' },
            },
          },
        },
      },
    });
    live.add(ID_1);
    manager['get'] = () => ({ requireConfig: () => session1.config });
    manager['getActiveSessionIds'] = () => [ID_1];

    // Unset -> seeds and reports workspace scope from LoadedSettings.project.settings.providers.
    const seeded = await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'high',
      _meta: { [SEED_REASONING_DEFAULT_META_KEY]: true },
    });
    expect(seeded._meta).toEqual({
      [REASONING_SELECTION_PERSISTED_META_KEY]: true,
      [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: 'workspace',
      [REASONING_SELECTION_PERSISTED_KEY_META_KEY]: 'model.preferences',
    });

    // Local workspace settings (.qwen/settings.local.json) also resolve to 'workspace', while user-only resolves to 'user'.
    const localSession = makeFakeSessionConfig({
      loadedSettings: {
        local: {
          settings: {
            providers: { 'provider-a': { baseUrl: 'https://local.example' } },
          },
        },
      },
    });
    manager['get'] = () => ({ requireConfig: () => localSession.config });
    const localSeeded = await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'high',
      _meta: { [SEED_REASONING_DEFAULT_META_KEY]: true },
    });
    expect(localSeeded._meta).toEqual({
      [REASONING_SELECTION_PERSISTED_META_KEY]: true,
      [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: 'workspace',
      [REASONING_SELECTION_PERSISTED_KEY_META_KEY]: 'model.preferences',
    });

    const userOnlySession = makeFakeSessionConfig({
      loadedSettings: {
        user: {
          settings: {
            providers: { 'provider-a': { baseUrl: 'https://user.example' } },
          },
        },
      },
    });
    manager['get'] = () => ({ requireConfig: () => userOnlySession.config });
    const userSeeded = await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'high',
      _meta: { [SEED_REASONING_DEFAULT_META_KEY]: true },
    });
    expect(userSeeded._meta).toEqual({
      [REASONING_SELECTION_PERSISTED_META_KEY]: true,
      [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: 'user',
      [REASONING_SELECTION_PERSISTED_KEY_META_KEY]: 'model.preferences',
    });

    // Already set -> seed request does not persist again.
    manager['get'] = () => ({ requireConfig: () => session1.config });
    const secondSeed = await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'low',
      _meta: { [SEED_REASONING_DEFAULT_META_KEY]: true },
    });
    expect(secondSeed._meta).toBeUndefined();
    expect(session1.setModelConfigCalls.at(-1)?.persist).toBe(false);

    // Explicit persist failure throws invalidParams AND rolls back in-memory effort to previous value ('low').
    const failing = makeFakeSessionConfig({
      persistReturn: false,
      initialConfigs: new Map([[MODEL_A, { reasoning: { effort: 'low' } }]]),
    });
    manager['get'] = () => ({ requireConfig: () => failing.config });
    await expect(
      server.setSessionConfigOption({
        sessionId: ID_1,
        configId: 'reasoning_effort',
        value: 'high',
        _meta: { [PERSIST_REASONING_SELECTION_META_KEY]: true },
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(failing.configs.get(MODEL_A)).toEqual({
      reasoning: { effort: 'low' },
    });
  });

  it('returns qwenModelSwitch _meta with previousModelId and honors persistDefault=false on unstable_setSessionModel', async () => {
    const { server, live, manager, sessionUpdate } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const session1 = makeFakeSessionConfig({ initialModel: MODEL_A });
    live.add(ID_1);
    manager['get'] = () => ({ requireConfig: () => session1.config });
    const setModelSpy = vi.fn(
      async (_ctx: unknown, _id: string, req: { model: string }) => {
        session1.config.setCurrentModelForTest(req.model);
      },
    );
    manager['setModel'] = setModelSpy;
    vi.spyOn(
      server as unknown as { getCallContext: (id: string) => unknown },
      'getCallContext',
    ).mockReturnValue({ signal: new AbortController().signal });

    const nonPersisted = await server.unstable_setSessionModel({
      sessionId: ID_1,
      modelId: MODEL_B,
      _meta: { [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false },
    } as SetSessionModelRequest);

    expect(setModelSpy).toHaveBeenCalledWith(expect.anything(), ID_1, {
      model: MODEL_B,
      persisted: false,
    });
    expect(nonPersisted._meta).toEqual({
      [META_KEYS.modelSwitch]: {
        modelId: MODEL_B,
        previousModelId: MODEL_A,
      },
    });
    expect(sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: ID_1,
        update: expect.objectContaining({
          sessionUpdate: 'config_option_update',
        }),
      }),
    );

    vi.spyOn(
      AcpServer.prototype,
      'unstable_setSessionModel',
    ).mockImplementation(async (req) => {
      session1.config.setCurrentModelForTest(req.modelId);
      return {};
    });
    const persistedSwitch = await server.unstable_setSessionModel({
      sessionId: ID_1,
      modelId: MODEL_A,
    });
    expect(persistedSwitch._meta).toEqual({
      [META_KEYS.modelSwitch]: {
        modelId: MODEL_A,
        previousModelId: MODEL_B,
      },
    });
  });

  it('returns manual skillActivation metadata on prompt response for initial, dedup-elided repeat, and space-scoped slash skills', async () => {
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const session1 = makeFakeSessionConfig({
      skills: {
        probe: { source: 'project' },
        'My Skills:probe': { source: 'user', context: 'fork' },
      },
    });
    let messages: Array<Record<string, unknown>> = [
      {
        type: 'user',
        uuid: 'prompt-1',
        message: { role: 'user', content: '/probe sample' },
      },
      {
        type: 'attachment',
        uuid: 'att-1',
        parentUuid: 'prompt-1',
        attachment: { type: 'system_context' },
      },
      {
        type: 'user',
        uuid: 'meta-1',
        parentUuid: 'att-1',
        isMeta: true,
        invokedSkill: {
          name: 'probe',
          path: '/repo/.qwen/skills/probe/SKILL.md',
        },
        message: { role: 'user', content: 'skill body' },
      },
    ];
    live.add(ID_1);
    manager['get'] = () => ({
      requireConfig: () => session1.config,
      peekQueryRunner: () => ({ getMessages: () => messages }),
    });
    const promptSpy = vi.spyOn(AcpServer.prototype, 'prompt');
    promptSpy.mockResolvedValueOnce({
      stopReason: 'end_turn',
      userMessageId: 'prompt-1',
    });

    const response = await server.prompt({
      sessionId: ID_1,
      messageId: 'prompt-1',
      prompt: [{ type: 'text', text: '/probe sample' }],
    } as PromptRequest);

    expect(response._meta).toEqual({
      skillActivation: { trigger: 'manual', source: 'project' },
      promptId: 'prompt-1',
    });

    // Repeated inline skill: Harness omits invokedSkill on dedup-elided meta entry.
    messages = [
      ...messages,
      {
        type: 'user',
        uuid: 'prompt-2',
        message: {
          role: 'user',
          content:
            '<command-message>probe</command-message>\n<command-name>/probe</command-name>',
        },
      },
      {
        type: 'user',
        uuid: 'meta-2',
        parentUuid: 'prompt-2',
        isMeta: true,
        message: { role: 'user', content: 'Skill body already loaded above.' },
      },
    ];
    promptSpy.mockResolvedValueOnce({
      stopReason: 'end_turn',
      userMessageId: 'prompt-2',
    });
    const repeatResp = await server.prompt({
      sessionId: ID_1,
      messageId: 'prompt-2',
      prompt: [{ type: 'text', text: '/probe again' }],
    } as PromptRequest);
    expect(repeatResp._meta).toEqual({
      skillActivation: { trigger: 'manual', source: 'project' },
      promptId: 'prompt-2',
    });

    // Space-containing directory-scoped forked skill resolves to the qualified name.
    promptSpy.mockResolvedValueOnce({
      stopReason: 'end_turn',
      userMessageId: 'prompt-3',
    });
    const scopedResp = await server.prompt({
      sessionId: ID_1,
      messageId: 'prompt-3',
      prompt: [{ type: 'text', text: '/My Skills:probe run' }],
    } as PromptRequest);
    expect(scopedResp._meta).toEqual({
      skillActivation: { trigger: 'manual', source: 'user' },
      promptId: 'prompt-3',
    });

    // Prompt that merely quotes <command-name> in prose must NOT fabricate skillActivation.
    messages = [
      ...messages,
      {
        type: 'user',
        uuid: 'prompt-4',
        message: {
          role: 'user',
          content:
            '/etc/hosts mentions <command-name>/My Skills:probe</command-name> — why?',
        },
      },
    ];
    promptSpy.mockResolvedValueOnce({
      stopReason: 'end_turn',
      userMessageId: 'prompt-4',
    });
    const quotedResp = await server.prompt({
      sessionId: ID_1,
      messageId: 'prompt-4',
      prompt: [
        {
          type: 'text',
          text: '/etc/hosts mentions <command-name>/My Skills:probe</command-name> — why?',
        },
      ],
    } as PromptRequest);
    expect(quotedResp._meta).toBeUndefined();
  });

  it('returns structured loadReplay envelope on daemon loadSession when loadReplayMode=bulk', async () => {
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const session1 = makeFakeSessionConfig({ initialModel: MODEL_A });
    const liveMessages = [
      {
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        sessionId: ID_1,
        cwd: '/work/repo',
        timestamp: '2026-04-01T10:00:01.000Z',
        message: { role: 'user', content: 'hello' },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'u-1',
        sessionId: ID_1,
        cwd: '/work/repo',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          id: 'm-1',
          role: 'assistant',
          model: MODEL_A,
          content: [
            {
              type: 'tool_use',
              id: 'call-1',
              name: 'Skill',
              input: { skill: 'probe' },
            },
          ],
        },
      },
    ];
    live.add(ID_1);
    manager['get'] = () => ({
      requireConfig: () => session1.config,
      peekQueryRunner: () => ({ getMessages: () => liveMessages }),
    });
    const resumeSpy = vi
      .spyOn(AcpServer.prototype, 'resumeSession')
      .mockResolvedValue({
        modes: { currentModeId: 'default', availableModes: [] },
      });
    const loadSpy = vi.spyOn(AcpServer.prototype, 'loadSession');

    const response = await server.loadSession({
      sessionId: ID_1,
      cwd: '/work/repo',
      mcpServers: [],
      _meta: { [LOAD_REPLAY_MODE_META_KEY]: 'bulk' },
    } as LoadSessionRequest);

    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).not.toHaveBeenCalled();
    const replay = response._meta?.[LOAD_REPLAY_META_KEY] as {
      v: number;
      updates: Array<{
        sessionUpdate: string;
        _meta?: Record<string, unknown>;
      }>;
    };
    expect(replay.v).toBe(1);
    expect(
      replay.updates.find((u) => u.sessionUpdate === 'tool_call')?._meta,
    ).toMatchObject({
      toolName: 'Skill',
      skillActivation: { trigger: 'auto' },
    });
  });

  function setupSiblingSyncPair(pauseOn: 'getModel' | 'listModels') {
    const ctx = setupQwenAcpServer({ parentCapability: 'secret' });
    const session1 = makeFakeSessionConfig();
    const session2 = makeFakeSessionConfig();
    const origPm = session2.config.getModelProviderManager!();
    const setModelConfigSpy = vi.fn(origPm.setModelConfig!.bind(origPm));
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      let calls = 0;
      const pauseFirst = async () => {
        calls += 1;
        if (calls === 1) {
          resolve();
          await new Promise<void>((r) => {
            release = r;
          });
        }
      };
      const wrappedPm = {
        ...origPm,
        setModelConfig: setModelConfigSpy,
        getModel: async (key: string) => {
          if (pauseOn === 'getModel') await pauseFirst();
          return origPm.getModel!(key);
        },
        listModels: async () => {
          if (pauseOn === 'listModels') await pauseFirst();
          return origPm.listModels!();
        },
      };
      (
        session2.config as unknown as {
          getModelProviderManager: () => typeof wrappedPm;
        }
      ).getModelProviderManager = () => wrappedPm;
    });
    ctx.live.add(ID_1);
    ctx.live.add(ID_2);
    ctx.manager['get'] = (id: string) =>
      id === ID_1
        ? { requireConfig: () => session1.config }
        : id === ID_2
          ? { requireConfig: () => session2.config }
          : undefined;
    ctx.manager['getActiveSessionIds'] = () => [ID_1, ID_2];
    const siblingUpdates = () =>
      ctx.sessionUpdate.mock.calls.filter(
        ([n]) => (n as { sessionId?: string }).sessionId === ID_2,
      );
    return {
      ...ctx,
      session1,
      session2,
      setModelConfigSpy,
      paused,
      release: () => release(),
      siblingUpdates,
    };
  }

  it('does not overwrite or broadcast to a sibling session local override set while async model lookup or rebuild is in flight', async () => {
    const { server, session2, paused, release, siblingUpdates } =
      setupSiblingSyncPair('getModel');

    await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'high',
      _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
    });
    await paused;

    const localResp = await server.setSessionConfigOption({
      sessionId: ID_2,
      configId: 'reasoning_effort',
      value: 'low',
    });
    expect(
      localResp.configOptions.find((o) => o.id === 'reasoning_effort')
        ?.currentValue,
    ).toBe('low');

    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(session2.configs.get(MODEL_A)).toEqual({
      reasoning: { effort: 'low' },
    });
    expect(siblingUpdates()).toEqual([]);
  });

  it('drops superseded sibling sync before mutating sibling when generation advances during lookup', async () => {
    const {
      server,
      session2,
      setModelConfigSpy,
      paused,
      release,
      siblingUpdates,
    } = setupSiblingSyncPair('getModel');

    await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'high',
      _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
    });
    await paused;
    await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'low',
      _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(setModelConfigSpy).toHaveBeenCalledTimes(1);

    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(setModelConfigSpy).toHaveBeenCalledTimes(1);
    expect(session2.configs.get(MODEL_A)).toEqual({
      reasoning: { effort: 'low' },
    });
    expect(siblingUpdates()).toHaveLength(1);
  });

  it('drops superseded sibling sync and suppresses stale broadcast when a newer persisted effort completes first', async () => {
    const { server, session2, paused, release, siblingUpdates } =
      setupSiblingSyncPair('listModels');

    await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'high',
      _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
    });
    await paused;
    await server.setSessionConfigOption({
      sessionId: ID_1,
      configId: 'reasoning_effort',
      value: 'low',
      _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(session2.configs.get(MODEL_A)).toEqual({
      reasoning: { effort: 'low' },
    });
    expect(siblingUpdates()).toHaveLength(1);

    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(session2.configs.get(MODEL_A)).toEqual({
      reasoning: { effort: 'low' },
    });
    expect(siblingUpdates()).toHaveLength(1);
  });

  it('forwards LOAD_REPLAY_HIDE_INHERITED_META_KEY and pageSize, enforces hide policy on transcript paging, and only closes newly opened sessions on failure', async () => {
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const session1 = makeFakeSessionConfig({ initialModel: MODEL_A });
    const forkedFrom = { sessionId: ID_2, messageUuid: 'parent-leaf' };
    const liveMessages = [
      {
        type: 'user',
        uuid: 'p-u1',
        parentUuid: null,
        sessionId: ID_1,
        cwd: '/work/repo',
        timestamp: '2026-04-01T10:00:01.000Z',
        forkedFrom,
        message: { role: 'user', content: 'inherited' },
      },
      {
        type: 'user',
        uuid: 'c-u1',
        parentUuid: 'p-u1',
        sessionId: ID_1,
        cwd: '/work/repo',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: { role: 'user', content: 'child-1' },
      },
      {
        type: 'user',
        uuid: 'c-u2',
        parentUuid: 'c-u1',
        sessionId: ID_1,
        cwd: '/work/repo',
        timestamp: '2026-04-01T10:00:03.000Z',
        message: { role: 'user', content: 'child-2' },
      },
    ];
    live.add(ID_1);
    manager['get'] = () => ({
      requireConfig: () => session1.config,
      peekQueryRunner: () => ({ getMessages: () => liveMessages }),
    });
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockResolvedValue({
      modes: { currentModeId: 'default', availableModes: [] },
    });

    const hiddenResp = await server.loadSession({
      sessionId: ID_1,
      cwd: '/work/repo',
      mcpServers: [],
      _meta: {
        [LOAD_REPLAY_MODE_META_KEY]: 'bulk',
        [LOAD_REPLAY_HIDE_INHERITED_META_KEY]: true,
        [LOAD_REPLAY_PAGE_SIZE_META_KEY]: 1,
      },
    } as LoadSessionRequest);
    const hiddenReplay = hiddenResp._meta?.[LOAD_REPLAY_META_KEY] as {
      anchorRecordId?: string;
      hasMore?: boolean;
      updates: Array<{ _meta?: Record<string, unknown> }>;
    };
    expect(
      hiddenReplay.updates.map((u) => u._meta?.[META_KEYS.recordId]),
    ).toEqual(['c-u2']);
    expect(hiddenReplay.anchorRecordId).toBe('c-u2');
    expect(hiddenReplay.hasMore).toBe(true);

    // Subsequent transcript pagination via extMethod honors the session's hideInheritedHistory policy.
    const olderTranscript = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      {
        sessionId: ID_1,
        beforeRecordId: hiddenReplay.anchorRecordId,
        limit: 10,
      },
    );
    const olderIds = (
      olderTranscript['events'] as Array<{
        data: { _meta?: Record<string, unknown> };
      }>
    ).map((e) => e.data._meta?.[META_KEYS.recordId]);
    expect(olderIds).toEqual(['c-u1']);
    expect(olderTranscript['hasMore']).toBe(false);

    // Already-live session (ID_1) must NOT be closed if bulk replay fails.
    const closeSpy = vi.fn(async (id: string) => {
      live.delete(id);
    });
    manager['close'] = closeSpy;
    manager['get'] = (id: string) =>
      id === ID_1 || id === ID_2
        ? {
            requireConfig: () => session1.config,
            peekQueryRunner: () => {
              throw new Error('transcript_snapshot_unavailable');
            },
          }
        : undefined;
    await expect(
      server.loadSession({
        sessionId: ID_1,
        cwd: '/work/repo',
        mcpServers: [],
        _meta: { [LOAD_REPLAY_MODE_META_KEY]: 'bulk' },
      } as LoadSessionRequest),
    ).rejects.toThrow('transcript_snapshot_unavailable');
    expect(closeSpy).not.toHaveBeenCalled();
    expect(live.has(ID_1)).toBe(true);

    // Fresh load where resumeSession opens ID_2, then replay fails -> MUST close ID_2.
    live.delete(ID_2);
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockImplementationOnce(
      async (req) => {
        live.add(req.sessionId);
        return { modes: { currentModeId: 'default', availableModes: [] } };
      },
    );

    await expect(
      server.loadSession({
        sessionId: ID_2,
        cwd: '/work/repo',
        mcpServers: [],
        _meta: { [LOAD_REPLAY_MODE_META_KEY]: 'bulk' },
      } as LoadSessionRequest),
    ).rejects.toThrow('transcript_snapshot_unavailable');

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith(ID_2);
    expect(live.has(ID_2)).toBe(false);
  });
});
