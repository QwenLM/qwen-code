/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  currentModel,
  currentAuthType,
  switchModelSpy,
  getAvailableCommandsSpy,
  mockChatRecordingService,
  setTestSession,
  setTestModel,
  setTestAuthType,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { MockInstance } from 'vitest';

import { createHash } from 'node:crypto';

import { Session } from './Session.js';

import type {
  Config,
  ContentGeneratorConfig,
  ProviderModelConfig,
} from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';

import { SettingScope } from '../../config/settings.js';

import { RequestError } from '@agentclientprotocol/sdk';
import type { LoadedSettings } from '../../config/settings.js';

import { CommandKind } from '../../ui/commands/types.js';
import { buildAcpModelOptions } from '../../utils/acpModelUtils.js';

describe('Session', () => {
  setupSessionTests();

  describe('setModel', () => {
    it('discovers an explicitly selected subscription model for a normal new session before saving it', async () => {
      const model = {
        id: 'new-session-model',
        label: 'New session model',
        authType: AuthType.QWEN_SUBSCRIPTION,
        baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
        subscriptionChatModel: true,
      };
      let discovered = false;
      let switched = false;
      vi.mocked(mockConfig.getAuthType).mockReturnValue(AuthType.USE_OPENAI);
      vi.mocked(mockConfig.getAllConfiguredModels).mockImplementation(() =>
        discovered ? [model] : [],
      );
      mockConfig.refreshSubscriptionModels = vi.fn(async () => {
        discovered = true;
        return { models: [model.id], cached: false };
      });
      vi.mocked(mockConfig.switchModel).mockImplementation(async () => {
        switched = true;
      });
      vi.mocked(mockConfig.getContentGeneratorConfig).mockImplementation(
        () =>
          ({
            authType: switched
              ? AuthType.QWEN_SUBSCRIPTION
              : AuthType.USE_OPENAI,
            model: switched ? model.id : 'previous',
          }) as ReturnType<Config['getContentGeneratorConfig']>,
      );
      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `${model.id}(${AuthType.QWEN_SUBSCRIPTION})`,
      });
      expect(mockConfig.refreshSubscriptionModels).toHaveBeenCalledOnce();
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'modelProviders.qwen-subscription',
        [expect.objectContaining({ id: model.id })],
      );
    });

    it.each(['default', 'session-only', 'managed', 'sandboxed'] as const)(
      'respects subscription model persistence rules for %s switches',
      async (mode) => {
        const model = {
          id: 'qwen-selected',
          label: 'Selected',
          authType: AuthType.QWEN_SUBSCRIPTION,
          baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
          subscriptionChatModel: true,
          modalities: { image: true },
          contextWindowSize: 1000000,
        };
        vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([model]);
        vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
          authType: AuthType.QWEN_SUBSCRIPTION,
          model: model.id,
        } as ReturnType<Config['getContentGeneratorConfig']>);
        if (mode === 'sandboxed') {
          vi.mocked(mockConfig.getShellExecutionSandbox).mockReturnValue({
            workspace: '/project',
            installation: '/usr/lib/qwen',
            state: '/tmp/qwen-state',
            filesystem: 'workspace-write',
            network: 'closed',
          });
        }
        if (mode === 'managed') {
          session.dispose();
          vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
            'standalone',
          );
          setTestSession(
            new Session(
              'test-session-id',
              mockConfig,
              mockClient,
              mockSettings,
            ),
          );
        }
        await session.setModel(
          {
            sessionId: 'test-session-id',
            modelId: `${model.id}(${AuthType.QWEN_SUBSCRIPTION})`,
          },
          { persistDefault: mode === 'default' || mode === 'sandboxed' },
        );
        if (mode === 'sandboxed') {
          expect(mockConfig.switchModel).toHaveBeenCalled();
          expect(mockSettings.setValue).not.toHaveBeenCalled();
          return;
        }
        expect(mockSettings.setValue).toHaveBeenCalledWith(
          SettingScope.User,
          'modelProviders.qwen-subscription',
          [
            expect.objectContaining({
              id: model.id,
              subscriptionChatModel: true,
              generationConfig: {
                modalities: { image: true },
                contextWindowSize: 1000000,
              },
            }),
          ],
        );
        if (mode !== 'default') {
          expect(
            vi.mocked(mockSettings.setValue).mock.calls.map(([, key]) => key),
          ).toEqual(['modelProviders.qwen-subscription']);
        }
      },
    );

    it('rejects a shadowed definition save before switching a session-only model', async () => {
      const model = {
        id: 'qwen-selected',
        label: 'Selected',
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionChatModel: true,
        baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
      };
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([model]);
      vi.mocked(mockSettings.forScope).mockImplementation((scope) =>
        scope === SettingScope.System
          ? ({
              settings: { modelProviders: { 'qwen-subscription': [] } },
              originalSettings: {},
              path: '/mock/settings.json',
            } as ReturnType<LoadedSettings['forScope']>)
          : mockSettings.user,
      );
      await expect(
        session.setModel(
          {
            sessionId: 'test-session-id',
            modelId: `${model.id}(${AuthType.QWEN_SUBSCRIPTION})`,
          },
          { persistDefault: false },
        ),
      ).rejects.toThrow('higher-precedence');
      expect(mockConfig.switchModel).not.toHaveBeenCalled();
      expect(mockSettings.setValue).not.toHaveBeenCalled();
      expect(
        mockChatRecordingService.recordSessionModel,
      ).not.toHaveBeenCalled();
    });

    it('restores the previous route if saving a session-only definition fails', async () => {
      const model = {
        id: 'qwen-selected',
        label: 'Selected',
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionChatModel: true,
      };
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([model]);
      vi.mocked(mockSettings.setValue).mockImplementation(() => {
        throw new Error('disk full');
      });
      await expect(
        session.setModel(
          {
            sessionId: 'test-session-id',
            modelId: `${model.id}(${AuthType.QWEN_SUBSCRIPTION})`,
          },
          { persistDefault: false },
        ),
      ).rejects.toThrow('disk full');
      expect(mockConfig.getAuthType()).toBe(AuthType.USE_OPENAI);
      expect(mockConfig.getModel()).toBe('qwen3-code-plus');
      expect(
        mockChatRecordingService.recordSessionModel,
      ).not.toHaveBeenCalled();
    });

    function installReasoningPreference(
      selection: 'none' | 'low' | 'max',
      options: {
        trusted?: boolean;
        thinkingMandatory?: boolean;
        defaultReasoning?: ContentGeneratorConfig['reasoning'];
      } = {},
    ) {
      type ReasoningSettingsLayer = {
        path: string;
        settings: { model: { reasoningEffort?: typeof selection } };
        originalSettings: { model: { reasoningEffort?: typeof selection } };
      };
      const user: ReasoningSettingsLayer = {
        path: (mockSettings.user as unknown as ReasoningSettingsLayer).path,
        settings: { model: { reasoningEffort: selection } },
        originalSettings: { model: { reasoningEffort: selection } },
      };
      const workspace = {
        ...structuredClone(user),
        path: (mockSettings.workspace as unknown as ReasoningSettingsLayer)
          .path,
      };
      const live: Partial<ContentGeneratorConfig> & { model: string } = {
        model: currentModel,
        ...(options.thinkingMandatory ? { thinkingMandatory: true } : {}),
        reasoning: selection === 'none' ? false : { effort: selection },
      };
      const rebuildable: Partial<ContentGeneratorConfig> =
        structuredClone(live);
      Object.assign(mockSettings, {
        isTrusted: options.trusted === true,
        user,
        workspace,
        forScope: vi.fn((scope: SettingScope) =>
          scope === SettingScope.Workspace ? workspace : user,
        ),
        merged: { model: { reasoningEffort: selection } },
        recomputeMerged: vi.fn(() => {
          const value =
            (options.trusted
              ? workspace.settings.model.reasoningEffort
              : undefined) ?? user.settings.model.reasoningEffort;
          mockSettings.merged.model =
            value === undefined ? {} : { reasoningEffort: value };
        }),
      });
      vi.mocked(mockSettings.setValue).mockImplementation(
        (scope, key, value) => {
          if (key !== 'model.reasoningEffort') return;
          const target = scope === SettingScope.Workspace ? workspace : user;
          if (value === undefined) {
            delete target.settings.model.reasoningEffort;
            delete target.originalSettings.model.reasoningEffort;
          } else {
            target.settings.model.reasoningEffort = value as typeof selection;
            target.originalSettings.model.reasoningEffort =
              value as typeof selection;
          }
          mockSettings.recomputeMerged();
        },
      );
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
        live as ReturnType<Config['getContentGeneratorConfig']>,
      );
      Object.assign(mockConfig, {
        getModelsConfig: vi.fn(() => ({
          getGenerationConfig: () => rebuildable,
        })),
        getResolvedModelConfig: vi.fn(() => ({
          generationConfig: { reasoning: options.defaultReasoning },
        })),
      });
      switchModelSpy.mockImplementation(
        async (authType: AuthType, modelId: string) => {
          setTestAuthType(authType);
          setTestModel(modelId);
          live.model = modelId;
          rebuildable.model = modelId;
          live.reasoning = options.defaultReasoning;
          rebuildable.reasoning = options.defaultReasoning;
        },
      );
      return { user, workspace, live, rebuildable };
    }

    it('sets model via config and returns current model', async () => {
      const requested = `qwen3-coder-plus(${AuthType.USE_OPENAI})`;
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
        {
          id: 'qwen3-coder-plus',
          label: 'Qwen3 Coder Plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://default.example/v1',
        },
      ]);
      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `  ${requested}  `,
      });

      expect(mockConfig.switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'qwen3-coder-plus',
        undefined,
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'model.name',
        'qwen3-coder-plus',
      );
      // Id-only switch must clear any stale baseUrl disambiguator (tombstone).
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'model.baseUrl',
        '',
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'security.auth.selectedType',
        AuthType.USE_OPENAI,
      );
      expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith({
        modelId: 'qwen3-coder-plus',
        authType: AuthType.USE_OPENAI,
        previousModelId: 'qwen3-code-plus',
      });
    });

    it.each([
      ['configured Responses', ['responses'], AuthType.USE_OPENAI],
      ['configured Chat', ['chat-completions'], AuthType.USE_OPENAI],
      ['raw', [], AuthType.USE_OPENAI_RESPONSES],
      ['runtime', ['responses'], AuthType.USE_OPENAI_RESPONSES],
      [
        'duplicate Responses',
        ['chat-completions', 'responses'],
        AuthType.USE_OPENAI_RESPONSES,
      ],
      [
        'duplicate Chat',
        ['chat-completions', 'responses'],
        AuthType.USE_OPENAI,
      ],
      ['Workspace', ['responses'], AuthType.USE_OPENAI_RESPONSES],
      ['inherited Workspace', ['responses'], AuthType.USE_OPENAI],
      [
        'invalid reload',
        ['responses', 'invalid'],
        AuthType.USE_OPENAI_RESPONSES,
      ],
    ] as const)(
      'persists the auth choice for %s',
      async (scenario, wires, expectedAuth) => {
        const modelId = 'gpt-6-astra';
        const baseUrl = 'https://api.example/v1';
        const isChat = scenario.endsWith('Chat');
        const authType = isChat
          ? AuthType.USE_OPENAI
          : AuthType.USE_OPENAI_RESPONSES;
        const scope = scenario.endsWith('Workspace')
          ? SettingScope.Workspace
          : SettingScope.User;
        const owner =
          scope === SettingScope.Workspace
            ? mockSettings.workspace
            : mockSettings.user;
        Object.assign(mockSettings, {
          isTrusted: scope === SettingScope.Workspace,
        });
        mockSettings.user.settings.security = {
          auth: { selectedType: AuthType.USE_OPENAI },
        };
        owner.settings.security = {
          auth: {
            selectedType:
              scenario === 'Workspace' || isChat
                ? AuthType.USE_OPENAI_RESPONSES
                : AuthType.USE_OPENAI,
          },
        };
        if (scenario === 'inherited Workspace') {
          delete owner.settings.security;
          mockSettings.merged.security = mockSettings.user.settings.security;
        }
        owner.settings.modelProviders = {
          openai: wires.map((wireApi) => ({
            id: wireApi === 'invalid' ? 'broken' : modelId,
            baseUrl,
            wireApi: wireApi as ProviderModelConfig['wireApi'],
          })),
        };
        mockSettings.merged.modelProviders = owner.settings.modelProviders;
        const models = wires
          .filter((wire) => wire !== 'invalid')
          .map((wire) => ({
            id: modelId,
            label: wire,
            authType:
              wire === 'responses'
                ? AuthType.USE_OPENAI_RESPONSES
                : AuthType.USE_OPENAI,
            baseUrl,
            registryBaseUrl: baseUrl,
          }));
        vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue(models);
        vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
          authType,
          model: modelId,
        } as ReturnType<Config['getContentGeneratorConfig']>);
        const snapshotId = `$runtime|${authType}|${modelId}`;
        const selectedId =
          scenario === 'runtime'
            ? `${snapshotId}(${authType})`
            : (buildAcpModelOptions(models).find(
                (option) => option.model.authType === authType,
              )?.modelId ?? `${modelId}(${authType})`);

        await session.setModel({
          sessionId: 'test-session-id',
          modelId: selectedId,
        });

        expect(
          vi
            .mocked(mockSettings.setValue)
            .mock.calls.filter(
              ([, key]) => key === 'security.auth.selectedType',
            ),
        ).toEqual([[scope, 'security.auth.selectedType', expectedAuth]]);
        expect(mockConfig.switchModel).toHaveBeenCalledWith(
          authType,
          scenario === 'runtime' ? snapshotId : modelId,
          scenario === 'raw' || scenario === 'runtime'
            ? undefined
            : { baseUrl },
        );
        expect(
          mockChatRecordingService.recordSessionModel,
        ).toHaveBeenCalledWith(expect.objectContaining({ authType }));
      },
    );

    it.each([
      {
        scenario: 'a workspace-only auth choice',
        selectedType: undefined,
        wires: ['responses'],
      },
      {
        scenario: 'the same id at endpoints with different wires',
        selectedType: AuthType.USE_OPENAI,
        wires: ['responses', 'chat-completions'],
      },
    ] as const)(
      'keeps the effective auth for $scenario',
      async ({ selectedType, wires }) => {
        const providers = wires.map((wireApi) => ({
          id: 'shared-model',
          baseUrl: `https://${wireApi}.example/v1`,
          wireApi,
        }));
        mockSettings.user.settings = {
          security: { auth: { selectedType } },
          modelProviders: { openai: providers },
        };
        mockSettings.workspace.settings = {
          security: { auth: { selectedType: AuthType.USE_OPENAI } },
        };
        Object.assign(mockSettings, {
          isTrusted: true,
          merged: {
            ...mockSettings.user.settings,
            security: mockSettings.workspace.settings.security,
          },
        });
        const models = providers.map(({ wireApi, ...model }) => ({
          ...model,
          label: wireApi,
          registryBaseUrl: model.baseUrl,
          authType:
            wireApi === 'responses'
              ? AuthType.USE_OPENAI_RESPONSES
              : AuthType.USE_OPENAI,
        }));
        vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue(models);
        const target = buildAcpModelOptions(models).find(
          (option) => option.model.authType === AuthType.USE_OPENAI_RESPONSES,
        )!;

        await session.setModel({
          sessionId: 'test-session-id',
          modelId: target.modelId,
        });

        expect(
          vi
            .mocked(mockSettings.setValue)
            .mock.calls.filter(
              ([, key]) => key === 'security.auth.selectedType',
            ),
        ).toEqual([
          [
            SettingScope.User,
            'security.auth.selectedType',
            AuthType.USE_OPENAI_RESPONSES,
          ],
        ]);
        expect(mockSettings.setValue).toHaveBeenCalledWith(
          SettingScope.User,
          'model.baseUrl',
          'https://responses.example/v1',
        );
      },
    );

    it('persists a runtime-snapshot switch with the isRuntime payload flag', async () => {
      const snapshotId = `$runtime|${AuthType.USE_OPENAI}|custom-runtime`;
      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `${snapshotId}(${AuthType.USE_OPENAI})`,
      });

      expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith({
        modelId: snapshotId,
        authType: AuthType.USE_OPENAI,
        isRuntime: true,
        previousModelId: 'qwen3-code-plus',
      });
    });

    it('emits a current_model_update extNotification after switching (A1)', async () => {
      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `qwen3-coder-plus(${AuthType.USE_OPENAI})`,
      });

      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/model-update',
        expect.objectContaining({
          v: 1,
          sessionId: 'test-session-id',
          currentModelId: `qwen3-coder-plus(${AuthType.USE_OPENAI})`,
        }),
      );
    });

    it('resolves an opaque ACP route and persists the canonical model identity', async () => {
      const models = [
        {
          id: 'shared-model',
          label: 'Provider One',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://one.example/v1',
          registryBaseUrl: 'https://one.example/v1',
        },
        {
          id: 'shared-model',
          label: 'Provider Two',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://two.example/v1',
          registryBaseUrl: 'https://two.example/v1',
        },
      ];
      let activeBaseUrl = 'https://one.example/v1';
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue(models);
      vi.mocked(mockConfig.getContentGeneratorConfig).mockImplementation(
        () =>
          ({
            authType: currentAuthType,
            model: currentModel,
            baseUrl: activeBaseUrl,
          }) as ReturnType<Config['getContentGeneratorConfig']>,
      );
      switchModelSpy.mockImplementation(
        async (
          authType: AuthType,
          modelId: string,
          options?: { baseUrl?: string },
        ) => {
          setTestAuthType(authType);
          setTestModel(modelId);
          activeBaseUrl = options?.baseUrl ?? activeBaseUrl;
        },
      );
      const routeId = buildAcpModelOptions(models)[1]!.modelId;

      const response = await session.setModel({
        sessionId: 'test-session-id',
        modelId: routeId,
      });

      expect(mockConfig.switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'shared-model',
        { baseUrl: 'https://two.example/v1' },
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'model.name',
        'shared-model',
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'model.baseUrl',
        'https://two.example/v1',
      );
      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/model-update',
        expect.objectContaining({ currentModelId: routeId }),
      );
      expect(response).toMatchObject({
        _meta: {
          qwenModelSwitch: {
            modelId: 'shared-model',
            baseUrl: 'https://two.example/v1',
          },
        },
      });
      expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith({
        modelId: 'shared-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://two.example/v1',
        previousModelId: 'qwen3-code-plus',
      });
    });

    it('switches an implicit route without using its resolved default as a registry key', async () => {
      const models = [
        {
          id: 'shared-model',
          label: 'Implicit Default',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://default.example/v1',
        },
        {
          id: 'shared-model',
          label: 'Explicit Route',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://default.example/v1',
          registryBaseUrl: 'https://default.example/v1',
        },
      ];
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue(models);
      const routeId = buildAcpModelOptions(models)[0]!.modelId;

      const response = await session.setModel({
        sessionId: 'test-session-id',
        modelId: routeId,
      });

      expect(mockConfig.switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'shared-model',
        undefined,
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'model.name',
        'shared-model',
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'model.baseUrl',
        '',
      );
      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/model-update',
        expect.objectContaining({ currentModelId: routeId }),
      );
      expect(response).toMatchObject({
        _meta: {
          qwenModelSwitch: {
            modelId: 'shared-model',
          },
        },
      });
    });

    it('does NOT emit the model-update notification when the switch fails (A1)', async () => {
      switchModelSpy.mockRejectedValueOnce(new Error('switch boom'));
      await expect(
        session.setModel({
          sessionId: 'test-session-id',
          modelId: `qwen3-coder-plus(${AuthType.USE_OPENAI})`,
        }),
      ).rejects.toThrow();
      expect(mockClient.extNotification).not.toHaveBeenCalledWith(
        'qwen/notify/session/model-update',
        expect.anything(),
      );
    });

    it.each([
      "Model 'qwen-typo' not found for authType 'openai'",
      "Model 'qwen\ntypo' not found for authType 'openai'",
      "Image-only model 'qwen-image' cannot be used as the primary model",
      "Voice-only model 'qwen-voice' cannot be used as the primary model",
      "Realtime-only model 'qwen-realtime' cannot be used as the primary model",
    ])(
      'maps the caller-caused switchModel refusal to invalid params: %s',
      async (message) => {
        switchModelSpy.mockRejectedValueOnce(new Error(message));
        const rejection: unknown = await session
          .setModel({
            sessionId: 'test-session-id',
            modelId: `qwen-typo(${AuthType.USE_OPENAI})`,
          })
          .then(
            () => {
              throw new Error('expected setModel to reject');
            },
            (error: unknown) => error,
          );
        expect(rejection).toBeInstanceOf(RequestError);
        expect((rejection as RequestError).code).toBe(-32602);
        expect((rejection as Error).message).toBe(`Invalid params: ${message}`);
        expect(mockSettings.setValue).not.toHaveBeenCalled();
      },
    );

    it('maps the refusal core actually throws, not a hand-written copy of its message', async () => {
      // The classifier matches core's human-readable switchModel messages;
      // driving the real ModelsConfig keeps that string contract honest — a
      // reworded core message turns this red instead of silently degrading
      // the definite caller rejection into an internal error.
      const realModels = new ModelsConfig({
        modelProvidersConfig: {
          openai: [
            { id: 'chat-model' },
            { id: 'image-model', imageOnly: true },
          ],
        },
      });
      switchModelSpy.mockImplementation((authType: AuthType, modelId: string) =>
        realModels.switchModel(authType, modelId),
      );

      for (const modelId of ['qwen-typo', 'image-model']) {
        const rejection: unknown = await session
          .setModel({
            sessionId: 'test-session-id',
            modelId: `${modelId}(${AuthType.USE_OPENAI})`,
          })
          .then(
            () => {
              throw new Error('expected setModel to reject');
            },
            (error: unknown) => error,
          );
        expect(rejection).toBeInstanceOf(RequestError);
        expect((rejection as RequestError).code).toBe(-32602);
      }
      expect(mockSettings.setValue).not.toHaveBeenCalled();
    });

    it('keeps daemon-side switchModel faults as internal errors', async () => {
      const fault = new Error(
        "Missing API key for openai auth. Current model: 'gpt-5.4'.",
      );
      switchModelSpy.mockRejectedValueOnce(fault);
      await expect(
        session.setModel({
          sessionId: 'test-session-id',
          modelId: `gpt-5.4(${AuthType.USE_OPENAI})`,
        }),
      ).rejects.toBe(fault);
    });

    it('rejects empty/whitespace model IDs', async () => {
      await expect(
        session.setModel({
          sessionId: 'test-session-id',
          modelId: '   ',
        }),
      ).rejects.toThrow('Invalid params');

      expect(mockConfig.switchModel).not.toHaveBeenCalled();
      expect(mockSettings.setValue).not.toHaveBeenCalled();
    });

    it('rejects an opaque route that is no longer advertised', async () => {
      await expect(
        session.setModel({
          sessionId: 'test-session-id',
          modelId: 'qwen-route:v1:abcdefghijklmnop',
        }),
      ).rejects.toThrow('Unknown or stale model route');

      expect(mockConfig.switchModel).not.toHaveBeenCalled();
      expect(mockSettings.setValue).not.toHaveBeenCalled();
    });

    it('can switch the session model without persisting a new default', async () => {
      await session.setModel(
        {
          sessionId: 'test-session-id',
          modelId: `qwen3-coder-flash(${AuthType.USE_OPENAI})`,
        },
        { persistDefault: false },
      );

      expect(mockConfig.switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'qwen3-coder-flash',
        undefined,
      );
      expect(mockSettings.setValue).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith({
        modelId: 'qwen3-coder-flash',
        authType: AuthType.USE_OPENAI,
        previousModelId: 'qwen3-code-plus',
      });
    });

    it('clears only the live override for a non-persisting ACP model switch', async () => {
      const state = installReasoningPreference('max');

      await session.setModel(
        {
          sessionId: 'test-session-id',
          modelId: `qwen3.8-max(${AuthType.USE_OPENAI})`,
        },
        { persistDefault: false },
      );

      expect(state.user.settings.model.reasoningEffort).toBe('max');
      expect(state.live.reasoning).toBeUndefined();
      expect(state.rebuildable.reasoning).toBeUndefined();
      expect(mockSettings.setValue).not.toHaveBeenCalled();
    });

    it.each(['max', 'none'] as const)(
      'preserves global GPT %s across model switches and reloads',
      async (selection) => {
        const state = installReasoningPreference(selection, { trusted: true });
        const modelId = selection === 'max' ? 'gpt-5.4' : 'gpt-6-astra';
        await session.setModel({
          sessionId: 'test-session-id',
          modelId: `${modelId}(${AuthType.USE_OPENAI})`,
        });
        session.reloadReasoningSelection();
        expect(state.user.settings.model.reasoningEffort).toBe(selection);
        expect(state.workspace.settings.model.reasoningEffort).toBe(selection);
        expect(state.live.reasoning).toEqual(
          selection === 'max' ? { effort: 'max' } : undefined,
        );
        expect(state.rebuildable.reasoning).toEqual(state.live.reasoning);
        expect(
          vi
            .mocked(mockSettings.setValue)
            .mock.calls.filter((call) => call[1] === 'model.reasoningEffort'),
        ).toEqual([]);
        await session.setModel({
          sessionId: 'test-session-id',
          modelId: `gpt-5.6-sol(${AuthType.USE_OPENAI})`,
        });
        expect(state.live.reasoning).toEqual(
          selection === 'max' ? { effort: 'max' } : false,
        );
        expect(state.rebuildable.reasoning).toEqual(state.live.reasoning);
      },
    );

    it.each([
      ['gpt-6-astra', false, undefined],
      ['gpt-6-astra', true, undefined],
      ['gpt-5', false, undefined],
      ['gpt-6-astra', false, false],
    ] as const)(
      'reconciles saved off for %s with configured toggleOnly=%s, canDisable=%s',
      async (modelId, toggleOnly, canDisable) => {
        const state = installReasoningPreference('none', { trusted: true });
        Object.assign(mockConfig, {
          getResolvedModelConfig: vi.fn(() => ({
            generationConfig: {},
            capabilities: {
              reasoning: {
                thinking: true,
                ...(toggleOnly
                  ? { toggleOnly: true }
                  : { efforts: ['low', 'high'], defaultEffort: 'high' }),
                disableField: 'reasoning_effort',
                ...(canDisable === false ? { canDisable } : {}),
              },
            },
          })),
        });
        await session.setModel({
          sessionId: 'test-session-id',
          modelId: `${modelId}(${AuthType.USE_OPENAI})`,
        });
        session.reloadReasoningSelection();
        for (const scope of [state.user, state.workspace]) {
          for (const settings of [scope.settings, scope.originalSettings]) {
            expect(settings.model).toEqual(
              canDisable === false ? {} : { reasoningEffort: 'none' },
            );
          }
        }
        expect(state.live.reasoning).toBeUndefined();
        expect(state.rebuildable.reasoning).toBeUndefined();
        expect(
          vi
            .mocked(mockSettings.setValue)
            .mock.calls.filter((call) => call[1] === 'model.reasoningEffort'),
        ).toHaveLength(canDisable === false ? 2 : 0);
      },
    );

    function installTieredCapabilities() {
      Object.assign(mockConfig, {
        getResolvedModelConfig: vi.fn(() => ({
          generationConfig: {},
          capabilities: {
            reasoning: {
              thinking: true,
              efforts: ['low', 'high'],
              defaultEffort: 'high',
              disableField: 'reasoning_effort',
            },
          },
        })),
      });
    }

    it('reconciles a GPT preference against explicit configured capabilities', async () => {
      const state = installReasoningPreference('max', { trusted: true });
      installTieredCapabilities();
      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `gpt-5.6-sol(${AuthType.USE_OPENAI})`,
      });
      expect(state.user.settings.model).not.toHaveProperty('reasoningEffort');
      expect(state.workspace.settings.model).not.toHaveProperty(
        'reasoningEffort',
      );
      expect(state.live.reasoning).toBeUndefined();
      expect(state.rebuildable.reasoning).toBeUndefined();
    });

    it('deletes an incompatible max preference from both writable scopes without downgrading it', async () => {
      const state = installReasoningPreference('max', { trusted: true });

      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `qwen3.8-max(${AuthType.USE_OPENAI})`,
      });

      expect(state.user.settings.model).not.toHaveProperty('reasoningEffort');
      expect(state.workspace.settings.model).not.toHaveProperty(
        'reasoningEffort',
      );
      expect(state.live.reasoning).toBeUndefined();
      expect(state.rebuildable.reasoning).toBeUndefined();
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'model.reasoningEffort',
        undefined,
        undefined,
        { throwOnWriteFailure: true },
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'model.reasoningEffort',
        undefined,
        undefined,
        { throwOnWriteFailure: true },
      );
      expect(mockSettings.setValue).not.toHaveBeenCalledWith(
        expect.anything(),
        'model.reasoningEffort',
        'xhigh',
        expect.anything(),
        expect.anything(),
      );

      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `claude-opus-4-6(${AuthType.USE_OPENAI})`,
      });
      expect(state.live.reasoning).toBeUndefined();
    });

    it.each([
      ['low', 'qwen3.8-max', {}, { effort: 'low' }, 'low'],
      ['none', 'qwen3.7-plus', {}, false, 'none'],
      [
        'low',
        'qwen3.8-max',
        { defaultReasoning: false },
        { effort: 'low' },
        'low',
      ],
      [
        'low',
        'qwen3.8-max',
        { defaultReasoning: { budget_tokens: 42000 } },
        { effort: 'low', budget_tokens: 42000 },
        'low',
      ],
      ['max', 'qwen3.7-plus', { defaultReasoning: false }, false, undefined],
      ['max', 'qwen3.7-plus', {}, undefined, undefined],
      ['none', 'qwen-plus', {}, undefined, undefined],
      [
        'none',
        'qwen3.8-max',
        { thinkingMandatory: true },
        undefined,
        undefined,
      ],
    ] as const)(
      'reconciles reasoning %s for %s with %j',
      async (selection, modelId, options, expected, stored) => {
        const state = installReasoningPreference(selection, {
          ...options,
          trusted: true,
        });
        await session.setModel({
          sessionId: 'test-session-id',
          modelId: `${modelId}(${AuthType.USE_OPENAI})`,
        });

        expect(state.live.reasoning).toEqual(expected);
        expect(state.rebuildable.reasoning).toEqual(expected);
        expect(state.user.settings.model).toStrictEqual(
          stored === undefined ? {} : { reasoningEffort: stored },
        );
        if (stored !== undefined) {
          expect(mockSettings.setValue).not.toHaveBeenCalledWith(
            expect.anything(),
            'model.reasoningEffort',
            undefined,
            expect.anything(),
            expect.anything(),
          );
        }
        if ('defaultReasoning' in options) {
          expect(session.getDefaultReasoningConfig()).toEqual(
            options.defaultReasoning,
          );
        }
      },
    );

    it('reconciles an explicit session default by enabling toggle-only thinking', async () => {
      const state = installReasoningPreference('none', {
        trusted: true,
        defaultReasoning: false,
      });
      session.setSessionReasoningSelection('default');
      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `qwen3.7-plus(${AuthType.USE_OPENAI})`,
      });

      expect(state.live.reasoning).toEqual({});
      expect(state.rebuildable.reasoning).toEqual({});
    });

    it('keeps explicit enabled policy defaults when reconciling', () => {
      setTestModel('qwen3.8-max');
      const state = installReasoningPreference('max', {
        trusted: true,
        defaultReasoning: false,
      });
      const route = 'openai/qwen3.8-max#policy-on';
      Object.assign(mockConfig, {
        getModelPreferenceKey: vi.fn(() => route),
      });
      Object.assign(mockSettings, {
        system: {
          path: '/tmp/system-policy-settings.json',
          settings: {
            model: {
              preferences: { [route]: { reasoning: { enabled: true } } },
            },
          },
          originalSettings: {
            model: {
              preferences: { [route]: { reasoning: { enabled: true } } },
            },
          },
        },
      });
      session.setSessionReasoningSelection('default');

      session.reloadReasoningSelection();

      expect(state.live.reasoning).toEqual({});
      expect(state.rebuildable.reasoning).toEqual({});
    });

    it('does not clear shared legacy preferences for untrusted sessions', async () => {
      const state = installReasoningPreference('max', { trusted: false });
      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `qwen3.8-max(${AuthType.USE_OPENAI})`,
      });
      session.reloadReasoningSelection();

      expect(state.user.settings.model.reasoningEffort).toBe('max');
      expect(state.workspace.settings.model.reasoningEffort).toBe('max');
      expect(mockSettings.setValue).not.toHaveBeenCalledWith(
        expect.anything(),
        'model.reasoningEffort',
        undefined,
        expect.anything(),
        expect.anything(),
      );
    });

    it.each(['low', 'none'] as const)(
      'reconciles persisted %s across official and MaaS routes of the same DeepSeek model',
      async (selection) => {
        const official = 'https://api.deepseek.com/v1';
        const maas = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
        const models = [official, maas].map((baseUrl) => ({
          id: 'deepseek-v4-pro',
          label: baseUrl,
          authType: AuthType.USE_OPENAI,
          baseUrl,
          registryBaseUrl: baseUrl,
        }));
        vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue(models);
        const state = installReasoningPreference(selection, {
          trusted: true,
        });
        Object.assign(state.live, {
          authType: AuthType.USE_OPENAI,
          baseUrl: official,
        });
        Object.assign(state.rebuildable, state.live);
        switchModelSpy.mockImplementation(async (authType, modelId, route) => {
          setTestAuthType(authType);
          setTestModel(modelId);
          Object.assign(state.live, {
            model: modelId,
            authType,
            baseUrl: route?.baseUrl,
            reasoning: undefined,
          });
          Object.assign(state.rebuildable, state.live);
        });
        const routes = buildAcpModelOptions(models);
        await session.setModel({
          sessionId: 'test-session-id',
          modelId: routes[0]!.modelId,
        });
        expect(state.live.reasoning).toEqual(
          selection === 'none' ? false : { effort: 'low' },
        );
        expect(state.user.settings.model.reasoningEffort).toBe(selection);

        await session.setModel({
          sessionId: 'test-session-id',
          modelId: routes[1]!.modelId,
        });
        const expected = selection === 'none' ? false : undefined;
        expect(state.live.reasoning).toEqual(expected);
        expect(state.rebuildable.reasoning).toEqual(expected);
        expect(state.user.settings.model.reasoningEffort).toBe(
          selection === 'none' ? 'none' : undefined,
        );
      },
    );

    it.each(['low', 'max'] as const)(
      'reconciles persisted %s against the final DeepSeek model on reload',
      (selection) => {
        const state = installReasoningPreference(selection, {
          trusted: true,
        });
        setTestModel('deepseek-v4.1-flash-1017');
        Object.assign(state.live, {
          model: currentModel,
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          extra_body: { model: 'deepseek-v4-pro' },
        });
        Object.assign(state.rebuildable, state.live);
        session.reloadReasoningSelection();
        expect(state.live.reasoning).toEqual(
          selection === 'max' ? { effort: 'max' } : undefined,
        );
        expect(state.rebuildable.reasoning).toEqual(state.live.reasoning);
        expect(state.user.settings.model.reasoningEffort).toBe(
          selection === 'max' ? 'max' : undefined,
        );
        expect(state.live.extra_body).toEqual({ model: 'deepseek-v4-pro' });
      },
    );

    it.each([{ effort: 'low' }, { enabled: false }])(
      'keeps a session tier out of a fixed route %j and restores it on return',
      async (reasoning) => {
        const state = installReasoningPreference('low');
        await session.setSessionReasoningSelection('high');
        Object.assign(state.live, {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://gateway.example/v1',
          extra_body: { reasoning },
        });
        installTieredCapabilities();
        const sessionId = 'test-session-id';
        await session.setModel({ sessionId, modelId: 'qwen3-27b(openai)' });
        expect(state.live.reasoning).toBeUndefined();
        expect(state.rebuildable.reasoning).toBeUndefined();
        expect(state.live.extra_body).toEqual({ reasoning });
        delete state.live.extra_body;
        await session.setModel({ sessionId, modelId: 'qwen3-32b(openai)' });
        expect(state.live.reasoning).toEqual({ effort: 'high' });
        expect(state.user.settings.model.reasoningEffort).toBe('low');
      },
    );

    it('falls back to a compatible persisted tier after dropping a session-only tier', async () => {
      const state = installReasoningPreference('low');
      await session.setSessionReasoningSelection('max');

      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `qwen3.8-max(${AuthType.USE_OPENAI})`,
      });

      expect(state.live.reasoning).toEqual({ effort: 'low' });
      expect(state.rebuildable.reasoning).toEqual({ effort: 'low' });
      expect(state.user.settings.model.reasoningEffort).toBe('low');
    });

    it.each([
      ['low', { effort: 'low' }, true],
      ['none', false, true],
      ['default', undefined, false],
    ] as const)(
      'reconciles session-only reasoning %s after a model rebuild',
      async (selection, expectedReasoning, clearsOverrides) => {
        const samplingParams = {
          enable_thinking: false,
          temperature: 0.2,
        };
        const live: Partial<ContentGeneratorConfig> & { model: string } = {
          model: currentModel,
          reasoning:
            selection === 'none'
              ? false
              : selection === 'default'
                ? undefined
                : { effort: selection },
        };
        const rebuildable: Partial<ContentGeneratorConfig> = {};
        vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
          live as ReturnType<Config['getContentGeneratorConfig']>,
        );
        Object.assign(mockConfig, {
          getModelsConfig: vi.fn(() => ({
            getGenerationConfig: () => rebuildable,
          })),
        });
        await session.setSessionReasoningSelection(selection);
        switchModelSpy.mockImplementation(async (authType, nextModelId) => {
          setTestAuthType(authType);
          setTestModel(nextModelId);
          Object.assign(live, {
            model: nextModelId,
            reasoning: undefined,
            samplingParams,
          });
          Object.assign(rebuildable, {
            model: nextModelId,
            reasoning: undefined,
            samplingParams,
          });
        });

        await session.setModel({
          sessionId: 'test-session-id',
          modelId: `qwen3.8-max(${AuthType.USE_OPENAI})`,
        });

        expect(live.reasoning).toEqual(expectedReasoning);
        expect(live.samplingParams).toEqual(
          clearsOverrides ? { temperature: 0.2 } : samplingParams,
        );
        expect(rebuildable.samplingParams).toEqual(samplingParams);
        expect(mockSettings.setValue).not.toHaveBeenCalledWith(
          expect.anything(),
          'model.reasoningEffort',
          expect.anything(),
          expect.anything(),
          expect.anything(),
        );
      },
    );

    it('retains a compatible preference when switching to a runtime snapshot', async () => {
      const state = installReasoningPreference('low');
      const snapshotId = `$runtime|${AuthType.USE_OPENAI}|qwen3.8-max`;
      Object.assign(mockConfig, {
        getActiveRuntimeModelSnapshot: vi.fn(() => ({
          id: snapshotId,
          modelId: 'qwen3.8-max',
          authType: AuthType.USE_OPENAI,
        })),
      });
      switchModelSpy.mockImplementationOnce(async () => {
        setTestModel('qwen3.8-max');
        state.live.model = currentModel;
        state.live.reasoning = undefined;
        state.rebuildable.reasoning = undefined;
      });
      await session.setModel({
        sessionId: 'test-session-id',
        modelId: `${snapshotId}(${AuthType.USE_OPENAI})`,
      });
      expect(state.user.settings.model.reasoningEffort).toBe('low');
      expect(state.live.reasoning).toEqual({ effort: 'low' });
      expect(state.rebuildable.reasoning).toEqual({ effort: 'low' });
    });

    it.each(['low', 'none'] as const)(
      'retains compatible %s on an opaque route using the resolved base model',
      async (selection) => {
        const state = installReasoningPreference(selection);
        const models = ['one', 'two'].map((name) => ({
          id: 'qwen3.8-max',
          label: name,
          authType: AuthType.USE_OPENAI,
          baseUrl: `https://${name}.example/v1`,
          registryBaseUrl: `https://${name}.example/v1`,
        }));
        vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue(models);
        await session.setModel({
          sessionId: 'test-session-id',
          modelId: buildAcpModelOptions(models)[1]!.modelId,
        });
        expect(mockConfig.switchModel).toHaveBeenCalledWith(
          AuthType.USE_OPENAI,
          'qwen3.8-max',
          { baseUrl: 'https://two.example/v1' },
        );
        expect(state.user.settings.model.reasoningEffort).toBe(selection);
        expect(state.live.reasoning).toEqual(
          selection === 'none' ? false : { effort: selection },
        );
      },
    );

    it('does not treat a runtime snapshot of a previous selection as the model default', () => {
      installReasoningPreference('none');
      Object.assign(mockConfig, {
        getActiveRuntimeModelSnapshot: vi.fn(() => ({
          generationConfig: { reasoning: { effort: 'max' } },
        })),
      });
      Object.assign(mockSettings.merged.model!, {
        generationConfig: { reasoning: { budget_tokens: 42000 } },
      });
      expect(session.getDefaultReasoningConfig()).toEqual({
        budget_tokens: 42000,
      });
    });

    it.each([
      ['qwen3.7-plus', 'none', false],
      ['qwen3.8-max', 'low', true],
      ['qwen3.8-max', 'max', false],
    ] as const)(
      'reloads persisted reasoning for %s with %s after a workspace model rebuild',
      (modelId, selection, clearsOverrides) => {
        const state = installReasoningPreference('low');
        const extraBody = {
          enable_thinking: false,
          reasoning_effort: 'xhigh',
          seed: 7,
        };
        const samplingParams = { thinking_budget: 1024, temperature: 0.2 };
        setTestModel(modelId);
        for (const generation of [state.live, state.rebuildable]) {
          Object.assign(generation, {
            model: modelId,
            reasoning: undefined,
            extra_body: extraBody,
            samplingParams,
          });
        }
        vi.mocked(mockSettings.reloadScopeFromDisk).mockImplementation(() => {
          state.user.settings.model.reasoningEffort = selection;
          mockSettings.recomputeMerged();
          return true;
        });
        session.reloadReasoningSelection();
        expect(mockSettings.reloadScopeFromDisk).toHaveBeenCalledWith(
          SettingScope.User,
        );
        expect(mockSettings.reloadScopeFromDisk).toHaveBeenCalledWith(
          SettingScope.Workspace,
        );
        const expected =
          selection === 'none'
            ? false
            : selection === 'low'
              ? { effort: 'low' }
              : undefined;
        expect(state.live.reasoning).toEqual(expected);
        expect(state.rebuildable.reasoning).toEqual(expected);
        expect(state.live.extra_body).toEqual(
          clearsOverrides ? { seed: 7 } : extraBody,
        );
        expect(state.live.samplingParams).toEqual(
          clearsOverrides ? { temperature: 0.2 } : samplingParams,
        );
        expect(state.rebuildable.extra_body).toEqual({
          enable_thinking: false,
          reasoning_effort: 'xhigh',
          seed: 7,
        });
        expect(state.rebuildable.samplingParams).toEqual({
          thinking_budget: 1024,
          temperature: 0.2,
        });
      },
    );

    it('keeps a model switch live when incompatible preference cleanup fails', async () => {
      const state = installReasoningPreference('max', { trusted: true });
      const setValue = vi.mocked(mockSettings.setValue);
      const write = setValue.getMockImplementation();
      setValue.mockImplementation((scope, key, value, ...rest) => {
        if (key === 'model.reasoningEffort' && value === undefined) {
          throw new Error('settings are read-only');
        }
        return write?.(scope, key, value, ...rest);
      });

      await expect(
        session.setModel({
          sessionId: 'test-session-id',
          modelId: `qwen3.7-plus(${AuthType.USE_OPENAI})`,
        }),
      ).resolves.toBeDefined();

      expect(state.live.reasoning).toBeUndefined();
      expect(setValue).toHaveBeenCalledWith(
        expect.anything(),
        'model.reasoningEffort',
        undefined,
        undefined,
        { throwOnWriteFailure: true },
      );
      expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith({
        modelId: 'qwen3.7-plus',
        authType: AuthType.USE_OPENAI,
        previousModelId: 'qwen3-code-plus',
      });
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        expect.anything(),
        'model.name',
        'qwen3.7-plus',
      );
    });

    it.each(['none', 'default'] as const)(
      'persists %s in the model scope and removes shadowing tiers',
      (selection) => {
        const state = installReasoningPreference('max', { trusted: true });
        session.persistReasoningSelection(selection);
        for (const field of ['settings', 'originalSettings'] as const) {
          expect(state.user[field].model).toStrictEqual(
            selection === 'default' ? {} : { reasoningEffort: selection },
          );
          expect(state.workspace[field].model).not.toHaveProperty(
            'reasoningEffort',
          );
        }
        expect(mockSettings.merged.model?.reasoningEffort).toBe(
          selection === 'default' ? undefined : selection,
        );
      },
    );

    it.each(['medium', 'default'] as const)(
      'preserves scope values when persisting %s fails',
      (selection) => {
        const state = installReasoningPreference(
          selection === 'medium' ? 'low' : 'max',
          { trusted: true },
        );
        if (selection === 'medium') {
          Object.assign(state.workspace.settings, { modelProviders: {} });
          Object.assign(state.workspace.originalSettings, {
            modelProviders: {},
          });
          delete state.workspace.settings.model.reasoningEffort;
          delete state.workspace.originalSettings.model.reasoningEffort;
          mockSettings.recomputeMerged();
        }
        const files = [state.user, state.workspace];
        const before = files.map((file) => ({ ...file.settings.model }));
        const setValue = vi.mocked(mockSettings.setValue);
        const write = setValue.getMockImplementation();
        setValue.mockImplementation((scope, key, value, ...rest) => {
          if (
            key === 'model.reasoningEffort' &&
            scope ===
              (selection === 'medium'
                ? SettingScope.Workspace
                : SettingScope.User) &&
            value === (selection === 'medium' ? selection : undefined)
          ) {
            throw new Error('settings are read-only');
          }
          return write?.(scope, key, value, ...rest);
        });

        expect(() => session.persistReasoningSelection(selection)).toThrow(
          'settings are read-only',
        );
        files.forEach((file, index) => {
          expect(file.settings.model).toStrictEqual(before[index]);
          expect(file.originalSettings.model).toStrictEqual(before[index]);
        });
      },
    );

    it.each([
      ['standalone', AuthType.USE_OPENAI, 'qwen3-coder-flash', false],
      ['standalone', AuthType.QWEN_SUBSCRIPTION, 'qwen3.8-max', true],
      [undefined, AuthType.QWEN_SUBSCRIPTION, 'qwen3.8-max', true],
    ] as const)(
      'switches %s session to %s using only the session config',
      async (sourceType, authType, modelId, refresh) => {
        session.dispose();
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(sourceType);
        const refreshSubscriptionModels = vi.fn().mockResolvedValue({
          models: [modelId],
          cached: false,
        });
        Object.assign(mockConfig, { refreshSubscriptionModels });
        setTestSession(
          new Session('test-session-id', mockConfig, mockClient, mockSettings),
        );

        await session.setModel(
          {
            sessionId: 'test-session-id',
            modelId: `${modelId}(${authType})`,
          },
          { persistDefault: sourceType === 'standalone' },
        );

        expect(mockConfig.switchModel).toHaveBeenCalledWith(
          authType,
          modelId,
          undefined,
        );
        expect(mockSettings.setValue).not.toHaveBeenCalled();
        if (refresh) {
          expect(refreshSubscriptionModels).toHaveBeenCalledOnce();
          expect(refreshSubscriptionModels).toHaveBeenCalledBefore(
            switchModelSpy,
          );
        } else {
          expect(refreshSubscriptionModels).not.toHaveBeenCalled();
        }
        expect(
          mockChatRecordingService.recordSessionModel,
        ).toHaveBeenCalledWith({
          modelId,
          authType,
          previousModelId: 'qwen3-code-plus',
        });
      },
    );

    it.each([
      'qwen3.8-max(qwen-subscription)',
      '$runtime|qwen-subscription|qwen3.8-max(openai)',
    ])(
      'enforces session auth policy for %s before refreshing models',
      async (modelId) => {
        session.dispose();
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
          'standalone',
        );
        const refreshSubscriptionModels = vi.fn();
        Object.assign(mockConfig, { refreshSubscriptionModels });
        mockSettings.merged.security = {
          auth: { enforcedType: AuthType.USE_OPENAI },
        };
        setTestSession(
          new Session('test-session-id', mockConfig, mockClient, mockSettings),
        );

        await expect(
          session.setModel({
            sessionId: 'test-session-id',
            modelId,
          }),
        ).rejects.toMatchObject({ data: { errorKind: 'auth_type_enforced' } });
        expect(refreshSubscriptionModels).not.toHaveBeenCalled();
        expect(switchModelSpy).not.toHaveBeenCalled();
        expect(mockSettings.setValue).not.toHaveBeenCalled();
      },
    );

    it('propagates errors from config.switchModel', async () => {
      const configError = new Error('Invalid model');
      switchModelSpy.mockRejectedValueOnce(configError);

      await expect(
        session.setModel({
          sessionId: 'test-session-id',
          modelId: `invalid-model(${AuthType.USE_OPENAI})`,
        }),
      ).rejects.toThrow('Invalid model');
      expect(mockSettings.setValue).not.toHaveBeenCalled();
    });
  });

  describe('sendAvailableCommandsUpdate', () => {
    describe('wire update deduplication', () => {
      const initialSnapshot = {
        availableCommands: [
          {
            name: 'init',
            description: 'Initialize project context',
            input: null,
          },
        ],
      };
      const changedSnapshot = {
        availableCommands: [
          { name: 'review', description: 'Review code changes', input: null },
        ],
      };
      let buildSnapshot: MockInstance<
        Session['buildAvailableCommandsSnapshot']
      >;

      beforeEach(() => {
        buildSnapshot = vi
          .spyOn(session, 'buildAvailableCommandsSnapshot')
          .mockResolvedValue(initialSnapshot);
        mockConfig.refreshWorkflowMode = vi.fn();
        mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
      });

      it('sends the first empty snapshot and refreshes Workflow mode on duplicates', async () => {
        buildSnapshot.mockResolvedValue({ availableCommands: [] });

        await session.sendAvailableCommandsUpdate();
        buildSnapshot.mockResolvedValue({ availableCommands: [] });
        await session.sendAvailableCommandsUpdate();

        expect(buildSnapshot).toHaveBeenCalledTimes(2);
        expect(mockConfig.refreshWorkflowMode).toHaveBeenCalledTimes(2);
        expect(mockClient.sessionUpdate).toHaveBeenCalledExactlyOnceWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [],
          },
        });
      });

      it('keeps successful hashes scoped to each Session', async () => {
        await session.sendAvailableCommandsUpdate();
        session.dispose();
        setTestSession(
          new Session(
            'second-session-id',
            mockConfig,
            mockClient,
            mockSettings,
          ),
        );
        vi.spyOn(session, 'buildAvailableCommandsSnapshot').mockResolvedValue(
          initialSnapshot,
        );

        await session.sendAvailableCommandsUpdate();

        expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(2);
        expect(vi.mocked(mockClient.sessionUpdate).mock.calls[1][0]).toEqual({
          sessionId: 'second-session-id',
          update: {
            sessionUpdate: 'available_commands_update',
            ...initialSnapshot,
          },
        });
      });

      it('sends changed commands and a return to an earlier successful snapshot', async () => {
        await session.sendAvailableCommandsUpdate();
        buildSnapshot.mockResolvedValue(changedSnapshot);
        await session.sendAvailableCommandsUpdate();
        await session.sendAvailableCommandsUpdate();
        buildSnapshot.mockResolvedValue(initialSnapshot);
        await session.sendAvailableCommandsUpdate();

        expect(
          vi
            .mocked(mockClient.sessionUpdate)
            .mock.calls.map(([notification]) => notification.update),
        ).toEqual(
          [initialSnapshot, changedSnapshot, initialSnapshot].map(
            (snapshot) => ({
              sessionUpdate: 'available_commands_update',
              ...snapshot,
            }),
          ),
        );
        expect(mockConfig.refreshWorkflowMode).toHaveBeenCalledTimes(4);
      });

      it('sends changes to command metadata even when names stay the same', async () => {
        await session.sendAvailableCommandsUpdate();
        const snapshot = {
          availableCommands: [
            {
              ...initialSnapshot.availableCommands[0],
              _meta: { altNames: ['initialize'] },
            },
          ],
        };
        buildSnapshot.mockResolvedValue(snapshot);
        await session.sendAvailableCommandsUpdate();
        await session.sendAvailableCommandsUpdate();

        expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(mockClient.sessionUpdate).mock.calls[1][0].update,
        ).toEqual({ sessionUpdate: 'available_commands_update', ...snapshot });
      });

      it('sends skill metadata changes and retains only a fixed-size wire hash', async () => {
        const skill = {
          name: 'review',
          description: 'Review code changes',
          filePath: '/skills/review/SKILL.md',
          level: 'user',
          modelInvocable: true,
        };
        const snapshot = {
          ...initialSnapshot,
          availableSkills: ['review'],
          availableSkillDetails: [skill],
        };
        buildSnapshot.mockResolvedValue(snapshot);
        await session.sendAvailableCommandsUpdate();
        buildSnapshot.mockResolvedValue({
          ...snapshot,
          availableSkillDetails: [
            { ...skill, description: 'Review code changes thoroughly' },
          ],
        });
        await session.sendAvailableCommandsUpdate();
        await session.sendAvailableCommandsUpdate();

        const updates = vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.map(([notification]) => notification.update);
        expect(updates).toHaveLength(2);
        expect(updates[0]).toEqual({
          sessionUpdate: 'available_commands_update',
          availableCommands: snapshot.availableCommands,
          _meta: {
            availableSkills: snapshot.availableSkills,
            availableSkillDetails: [skill],
          },
        });
        expect(updates[1]).toEqual({
          ...updates[0],
          _meta: {
            availableSkills: snapshot.availableSkills,
            availableSkillDetails: [
              { ...skill, description: 'Review code changes thoroughly' },
            ],
          },
        });
        const hash = createHash('sha256')
          .update(JSON.stringify(updates[1]))
          .digest('hex');
        expect(hash).toHaveLength(64);
        expect(session).toHaveProperty(
          'lastSuccessfulAvailableCommandsHash',
          hash,
        );
        expect(mockConfig.refreshWorkflowMode).toHaveBeenCalledTimes(3);
      });

      it('retries the same update queued behind a failed send', async () => {
        const error = new Error('client update failed');
        let rejectSend!: (error: Error) => void;
        vi.mocked(mockClient.sessionUpdate).mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectSend = reject;
            }),
        );
        const first = session.refreshSkillsFromSettings();
        const failure = first.catch((error: unknown) => error);
        const retry = session.refreshSkillsFromSettings();
        await vi.waitFor(() =>
          expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1),
        );
        expect(buildSnapshot).toHaveBeenCalledTimes(1);

        rejectSend(error);
        await expect(failure).resolves.toBe(error);
        await expect(retry).resolves.toBeUndefined();
        await session.sendAvailableCommandsUpdate();

        expect(buildSnapshot).toHaveBeenCalledTimes(3);
        expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(2);
        const calls = vi.mocked(mockClient.sessionUpdate).mock.calls;
        expect(calls[1][0].update).toEqual(calls[0][0].update);
      });

      it('recovers the queue after snapshot discovery fails', async () => {
        buildSnapshot.mockRejectedValueOnce(
          new Error('Command discovery failed'),
        );

        await expect(
          session.sendAvailableCommandsUpdate(),
        ).resolves.toBeUndefined();
        expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
        await session.sendAvailableCommandsUpdate();

        expect(buildSnapshot).toHaveBeenCalledTimes(2);
        expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
      });

      it('serializes concurrent duplicates until the first send succeeds', async () => {
        let finishSend!: () => void;
        vi.mocked(mockClient.sessionUpdate).mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishSend = resolve;
            }),
        );
        const first = session.sendAvailableCommandsUpdate();
        const duplicate = session.sendAvailableCommandsUpdate();
        await vi.waitFor(() =>
          expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1),
        );
        expect(buildSnapshot).toHaveBeenCalledTimes(1);
        expect(session).toHaveProperty(
          'lastSuccessfulAvailableCommandsHash',
          undefined,
        );

        finishSend();
        await Promise.all([first, duplicate]);

        expect(buildSnapshot).toHaveBeenCalledTimes(2);
        expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
        expect(mockConfig.refreshWorkflowMode).toHaveBeenCalledTimes(2);
      });

      it('builds and sends concurrent changes in call order', async () => {
        let finishBuild!: (snapshot: typeof initialSnapshot) => void;
        let finishSend!: () => void;
        buildSnapshot
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finishBuild = resolve;
              }),
          )
          .mockResolvedValueOnce(changedSnapshot);
        vi.mocked(mockClient.sessionUpdate).mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishSend = resolve;
            }),
        );
        const first = session.sendAvailableCommandsUpdate();
        const changed = session.sendAvailableCommandsUpdate();
        const reverted = session.sendAvailableCommandsUpdate();
        await vi.waitFor(() => expect(buildSnapshot).toHaveBeenCalledTimes(1));
        expect(mockClient.sessionUpdate).not.toHaveBeenCalled();

        finishBuild(initialSnapshot);
        await vi.waitFor(() =>
          expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1),
        );
        expect(buildSnapshot).toHaveBeenCalledTimes(1);
        finishSend();
        await Promise.all([first, changed, reverted]);

        expect(buildSnapshot).toHaveBeenCalledTimes(3);
        expect(
          vi
            .mocked(mockClient.sessionUpdate)
            .mock.calls.map(([notification]) => notification.update),
        ).toEqual(
          [initialSnapshot, changedSnapshot, initialSnapshot].map(
            (snapshot) => ({
              sessionUpdate: 'available_commands_update',
              ...snapshot,
            }),
          ),
        );
      });

      it('drops queued updates when disposed before the queue runs', async () => {
        const pending = session.sendAvailableCommandsUpdate();
        session.dispose();
        await pending;

        expect(buildSnapshot).not.toHaveBeenCalled();
        expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
      });

      it('does not send or build later queued updates when disposed during a build', async () => {
        let finishBuild!: (snapshot: typeof initialSnapshot) => void;
        buildSnapshot.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishBuild = resolve;
            }),
        );
        const first = session.sendAvailableCommandsUpdate();
        const queued = session.sendAvailableCommandsUpdate();
        await vi.waitFor(() => expect(buildSnapshot).toHaveBeenCalledTimes(1));

        session.dispose();
        finishBuild(initialSnapshot);
        await Promise.all([first, queued]);

        expect(buildSnapshot).toHaveBeenCalledTimes(1);
        expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
        expect(session).toHaveProperty(
          'lastSuccessfulAvailableCommandsHash',
          undefined,
        );
      });

      it('does not commit a hash or send queued updates when disposed during a send', async () => {
        let finishSend!: () => void;
        vi.mocked(mockClient.sessionUpdate).mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishSend = resolve;
            }),
        );
        const first = session.sendAvailableCommandsUpdate();
        const queued = session.sendAvailableCommandsUpdate();
        await vi.waitFor(() =>
          expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1),
        );

        session.dispose();
        finishSend();
        await Promise.all([first, queued]);

        expect(buildSnapshot).toHaveBeenCalledTimes(1);
        expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
        expect(session).toHaveProperty(
          'lastSuccessfulAvailableCommandsHash',
          undefined,
        );
      });
    });

    it('sends available_commands_update from getAvailableCommands()', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'init',
          description: 'Initialize project context',
          kind: 'built-in',
          argumentHint: '[path]',
          source: 'builtin-command',
          sourceLabel: 'Built-in',
          supportedModes: ['interactive', 'non_interactive', 'acp'],
          modelInvocable: false,
          subCommands: [
            {
              name: 'visible',
              description: 'Visible subcommand',
              kind: CommandKind.BUILT_IN,
            },
            {
              name: 'hidden',
              description: 'Hidden subcommand',
              kind: CommandKind.BUILT_IN,
              hidden: true,
            },
          ],
        },
      ]);

      await session.sendAvailableCommandsUpdate();

      expect(getAvailableCommandsSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.any(AbortSignal),
        'acp',
        mockSettings,
        undefined,
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: 'init',
              description: 'Initialize project context',
              input: { hint: '[path]' },
              _meta: {
                argumentHint: '[path]',
                source: 'builtin-command',
                isSkill: false,
                sourceLabel: 'Built-in',
                supportedModes: ['interactive', 'non_interactive', 'acp'],
                subcommands: ['visible'],
                modelInvocable: false,
              },
            },
          ],
        },
      });
    });

    it('applies the immutable standalone command policy after binding release', async () => {
      session.dispose();
      vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
      vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
      getAvailableCommandsSpy.mockResolvedValue([]);
      setTestSession(
        new Session('test-session-id', mockConfig, mockClient, mockSettings),
      );
      const expectation = {
        canonicalSessionId: 'test-session-id',
        root: { canonicalPath: '/managed', device: 1, inode: 2 },
        child: {
          name: 'child',
          canonicalPath: '/managed/child',
          device: 1,
          inode: 3,
        },
      };
      session.installPendingManagedConversationBinding(
        expectation,
        vi.fn().mockResolvedValue(undefined),
      );
      await session.commitManagedConversationBinding(expectation);
      await session.releaseManagedConversationBinding(expectation);

      await vi.waitFor(() =>
        expect(getAvailableCommandsSpy).toHaveBeenCalledWith(
          mockConfig,
          expect.any(AbortSignal),
          'acp',
          mockSettings,
          {
            allowSessionReset: false,
            allowWorkspaceSettingsWrite: false,
            persistModelSelection: false,
            blockedBuiltinCommandNames: [
              'cd',
              'clear',
              'directory',
              'diff',
              'dream',
              'export',
              'learn',
              'curator',
              'workflows',
            ],
          },
        ),
      );
    });

    it('forwards command descriptions from getAvailableCommands()', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'review',
          description: '审查代码变更',
          kind: CommandKind.SKILL,
          source: 'skill-dir-command',
          sourceLabel: '用户',
          sourceDetail: 'user',
          supportedModes: ['acp'],
        },
      ]);

      await session.sendAvailableCommandsUpdate();

      expect(getAvailableCommandsSpy).toHaveBeenCalledWith(
        mockConfig,
        expect.any(AbortSignal),
        'acp',
        mockSettings,
        undefined,
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: 'review',
              description: '审查代码变更',
              input: { hint: '' },
              _meta: {
                argumentHint: undefined,
                source: 'skill-dir-command',
                isSkill: true,
                sourceLabel: '用户',
                supportedModes: ['acp'],
                subcommands: [],
                modelInvocable: false,
              },
            },
          ],
        },
      });
    });

    it('forwards command aliases as _meta.altNames (and omits the key when there are none)', async () => {
      // A channel consumer only sees this wire snapshot, not the command registry,
      // so aliases must travel in _meta (ACP's extension point) for it to recognize
      // an aliased command. Omitted when absent so non-aliased entries stay
      // byte-identical.
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'compress',
          description: 'Compress context',
          altNames: ['summarize'],
          kind: CommandKind.BUILT_IN,
        },
        {
          name: 'help',
          description: 'Show help',
          kind: CommandKind.BUILT_IN,
        },
      ]);

      await session.sendAvailableCommandsUpdate();

      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              expect.objectContaining({
                name: 'compress',
                _meta: expect.objectContaining({ altNames: ['summarize'] }),
              }),
              expect.objectContaining({ name: 'help' }),
            ],
          }),
        }),
      );
      // The alias-free command carries no altNames key.
      const call = (
        mockClient.sessionUpdate as ReturnType<typeof vi.fn>
      ).mock.calls.at(-1)![0] as {
        update: {
          availableCommands: Array<{ _meta?: Record<string, unknown> }>;
        };
      };
      expect(call.update.availableCommands[1]._meta).not.toHaveProperty(
        'altNames',
      );
    });

    it('sets input for built-in commands with subCommands', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'export',
          description: 'Export conversation history',
          kind: 'built-in',
          subCommands: [
            { name: 'md', description: 'Export as markdown', kind: 'built-in' },
          ],
        },
      ]);

      await session.sendAvailableCommandsUpdate();

      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: 'export',
              description: 'Export conversation history',
              input: { hint: '' },
              _meta: {
                argumentHint: undefined,
                source: undefined,
                isSkill: false,
                sourceLabel: undefined,
                supportedModes: ['interactive'],
                subcommands: ['md'],
                modelInvocable: false,
              },
            },
          ],
        },
      });
    });

    it('honors explicit no-input override for built-in commands with subCommands', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'doctor',
          description: 'Run installation and environment diagnostics',
          kind: 'built-in',
          acceptsInput: false,
          subCommands: [
            {
              name: 'memory',
              description: 'Show current process memory diagnostics',
              kind: 'built-in',
            },
          ],
        },
      ]);

      await session.sendAvailableCommandsUpdate();

      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            sessionUpdate: 'available_commands_update',
            availableCommands: expect.arrayContaining([
              expect.objectContaining({
                name: 'doctor',
                description: 'Run installation and environment diagnostics',
                input: null,
              }),
            ]),
          }),
        }),
      );
    });

    it('honors explicit input override for built-in commands without input metadata', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'diagnostics',
          description: 'Run diagnostics',
          kind: 'built-in',
          acceptsInput: true,
        },
      ]);

      await session.sendAvailableCommandsUpdate();

      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            sessionUpdate: 'available_commands_update',
            availableCommands: expect.arrayContaining([
              expect.objectContaining({
                name: 'diagnostics',
                description: 'Run diagnostics',
                input: { hint: '' },
              }),
            ]),
          }),
        }),
      );
    });

    it('attaches available skills to available_commands_update metadata', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'init',
          description: 'Initialize project context',
          kind: 'built-in',
        },
      ]);
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([
          {
            name: 'code-review-expert',
            description: 'Review code changes',
            body: 'Review instructions',
            filePath: '/skills/code-review-expert/SKILL.md',
            level: 'user',
          },
          {
            name: 'verification-pack',
            description: 'Verify changes',
            body: 'Verification instructions',
            filePath: '/skills/verification-pack/SKILL.md',
            level: 'project',
          },
        ]),
      });

      await session.sendAvailableCommandsUpdate();

      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: 'init',
              description: 'Initialize project context',
              input: null,
              _meta: {
                argumentHint: undefined,
                source: undefined,
                isSkill: false,
                sourceLabel: undefined,
                supportedModes: ['interactive'],
                subcommands: [],
                modelInvocable: false,
              },
            },
          ],
          _meta: {
            availableSkills: ['code-review-expert', 'verification-pack'],
            availableSkillDetails: [
              {
                name: 'code-review-expert',
                description: 'Review code changes',
                filePath: '/skills/code-review-expert/SKILL.md',
                level: 'user',
                modelInvocable: true,
              },
              {
                name: 'verification-pack',
                description: 'Verify changes',
                filePath: '/skills/verification-pack/SKILL.md',
                level: 'project',
                modelInvocable: true,
              },
            ],
          },
        },
      });
    });

    it('derives compact skill details from skill slash commands', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'batch',
          description: 'Run a batch operation',
          kind: 'skill',
          argumentHint: '<operation> <file-pattern>',
          skillDetail: {
            name: 'batch',
            description: 'Run a batch operation',
            level: 'bundled',
          },
        },
      ]);
      mockConfig.getSkillManager = vi.fn().mockReturnValue(null);

      await session.sendAvailableCommandsUpdate();

      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: 'batch',
              description: 'Run a batch operation',
              input: { hint: '<operation> <file-pattern>' },
              _meta: {
                argumentHint: '<operation> <file-pattern>',
                source: undefined,
                isSkill: true,
                sourceLabel: undefined,
                supportedModes: ['interactive', 'non_interactive', 'acp'],
                subcommands: [],
                modelInvocable: false,
              },
            },
          ],
          _meta: {
            availableSkills: ['batch'],
            availableSkillDetails: [
              {
                name: 'batch',
                description: 'Run a batch operation',
                level: 'bundled',
                modelInvocable: false,
              },
            ],
          },
        },
      });
    });

    it('omits large skill bodies from skillManager and suppresses body-only changes', async () => {
      let currentBody = 'x'.repeat(250_000);
      getAvailableCommandsSpy.mockImplementation(async () => [
        {
          name: 'review',
          description: 'Review code changes',
          kind: 'skill',
          modelInvocable: true,
          skillDetail: {
            name: 'review',
            description: 'Review code changes',
            filePath: '/skills/review/SKILL.md',
            level: 'project',
          },
        },
      ]);
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockImplementation(async () => [
          {
            name: 'model-only-skill',
            description: 'Skill present only in skillManager',
            body: currentBody,
            filePath: '/skills/model-only-skill/SKILL.md',
            level: 'user',
          },
          {
            name: 'review',
            description: 'Review code changes',
            body: currentBody,
            filePath: '/skills/review/SKILL.md',
            level: 'project',
          },
        ]),
      });

      await session.sendAvailableCommandsUpdate();
      currentBody = 'y'.repeat(250_000);
      await session.sendAvailableCommandsUpdate();

      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
      const sentUpdate = vi.mocked(mockClient.sessionUpdate).mock.calls[0]![0]
        .update as {
        _meta?: { availableSkillDetails?: Array<Record<string, unknown>> };
      };
      expect(sentUpdate._meta?.availableSkillDetails).toEqual([
        {
          name: 'model-only-skill',
          description: 'Skill present only in skillManager',
          filePath: '/skills/model-only-skill/SKILL.md',
          level: 'user',
          modelInvocable: true,
        },
        {
          name: 'review',
          description: 'Review code changes',
          filePath: '/skills/review/SKILL.md',
          level: 'project',
          modelInvocable: true,
        },
      ]);
      for (const detail of sentUpdate._meta?.availableSkillDetails ?? []) {
        expect(detail).not.toHaveProperty('body');
      }
      expect(JSON.stringify(sentUpdate)).not.toContain('xxxx');
    });

    it('derives availableSkills from skillManager and skill slash commands combined', async () => {
      // Both sources contribute: a skillManager skill AND a bundled skill
      // slash-command. The unconditional derivation must list both and keep
      // availableSkills consistent with availableSkillDetails (the `??=` fix).
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'batch',
          description: 'Run a batch operation',
          kind: 'skill',
          skillDetail: {
            name: 'batch',
            description: 'Run a batch operation',
            level: 'bundled',
          },
        },
      ]);
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([
          {
            name: 'mgr-skill',
            description: 'From the skill manager',
            body: 'Manager instructions',
            filePath: '/skills/mgr-skill/SKILL.md',
            level: 'user',
          },
        ]),
      });

      await session.sendAvailableCommandsUpdate();

      const meta = (
        vi.mocked(mockClient.sessionUpdate).mock.calls.at(-1)![0] as {
          update: {
            _meta: {
              availableSkills: string[];
              availableSkillDetails: Array<{ name: string }>;
            };
          };
        }
      ).update._meta;
      expect(meta.availableSkills).toEqual(
        expect.arrayContaining(['mgr-skill', 'batch']),
      );
      expect(meta.availableSkills).toHaveLength(2);
      // Name list stays in lockstep with the details list.
      expect([...meta.availableSkills].sort()).toEqual(
        meta.availableSkillDetails.map((detail) => detail.name).sort(),
      );
    });

    it('omits skills disabled in settings from availableSkills and details', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'disabled-command',
          description: 'Disabled slash skill',
          kind: 'skill',
          skillDetail: {
            name: 'disabled-command',
            description: 'Disabled slash skill',
            level: 'project',
          },
        },
      ]);
      mockConfig.getDisabledSkillNames = vi
        .fn()
        .mockReturnValue(new Set(['disabled-skill', 'disabled-command']));
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([
          {
            name: 'enabled-skill',
            description: 'Enabled skill',
            body: 'Visible instructions',
            filePath: '/skills/enabled-skill/SKILL.md',
            level: 'project',
          },
          {
            name: 'disabled-skill',
            description: 'Disabled skill',
            body: 'Hidden instructions',
            filePath: '/skills/disabled-skill/SKILL.md',
            level: 'project',
          },
        ]),
      });

      await session.sendAvailableCommandsUpdate();

      const update = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([call]) => call)
        .find(
          (call) => call.update.sessionUpdate === 'available_commands_update',
        ) as {
        update: {
          availableCommands: Array<{ name: string }>;
          _meta: {
            availableSkills: string[];
            availableSkillDetails: Array<{ name: string }>;
          };
        };
      };
      expect(
        update.update.availableCommands.map((command) => command.name),
      ).not.toContain('disabled-command');
      const meta = update.update._meta;
      expect(meta.availableSkills).toEqual(['enabled-skill']);
      expect(meta.availableSkillDetails.map((detail) => detail.name)).toEqual([
        'enabled-skill',
      ]);
    });

    it('omits inactive extension skills from availableSkills and details', async () => {
      mockConfig.getExtensions = vi.fn().mockReturnValue([
        {
          name: 'disabled-ext',
          displayName: 'Disabled Extension',
          isActive: false,
          skills: [
            {
              name: 'disabled-extension-skill',
              description: 'Disabled extension skill',
              body: 'Hidden instructions',
              filePath: '/skills/disabled/SKILL.md',
              level: 'extension',
            },
          ],
        },
      ]);
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([
          {
            name: 'active-extension-skill',
            description: 'Active extension skill',
            body: 'Visible instructions',
            filePath: '/skills/active/SKILL.md',
            level: 'extension',
            extensionName: 'active-ext',
          },
          {
            name: 'display-name-collision-skill',
            description: 'Active extension skill with colliding name',
            body: 'Visible collision instructions',
            filePath: '/skills/collision/SKILL.md',
            level: 'extension',
            extensionName: 'active-ext',
            extensionDisplayName: 'Disabled Extension',
          },
          {
            name: 'disabled-extension-skill',
            description: 'Disabled extension skill',
            body: 'Hidden instructions',
            filePath: '/skills/disabled/SKILL.md',
            level: 'extension',
            extensionName: 'disabled-ext',
            extensionDisplayName: 'Disabled Extension',
          },
        ]),
      });

      await session.sendAvailableCommandsUpdate();

      const update = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([call]) => call)
        .find(
          (call) => call.update.sessionUpdate === 'available_commands_update',
        ) as {
        update: {
          _meta: {
            availableSkills: string[];
            availableSkillDetails: Array<{ name: string }>;
          };
        };
      };
      const meta = update.update._meta;
      expect(meta.availableSkills).toEqual([
        'active-extension-skill',
        'display-name-collision-skill',
      ]);
      expect(meta.availableSkillDetails.map((detail) => detail.name)).toEqual([
        'active-extension-skill',
        'display-name-collision-skill',
      ]);
    });

    it('does not restore inactive extension skills from skill slash commands', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'disabled-extension-skill',
          description: 'Disabled extension skill',
          kind: 'skill',
          skillDetail: {
            name: 'disabled-extension-skill',
            description: 'Disabled extension skill',
            level: 'extension',
            extensionName: 'disabled-ext',
          },
        },
      ]);
      mockConfig.getExtensions = vi.fn().mockReturnValue([
        {
          name: 'disabled-ext',
          isActive: false,
          skills: [
            {
              name: 'disabled-extension-skill',
              description: 'Disabled extension skill',
              body: 'Hidden instructions',
              filePath: '/skills/disabled/SKILL.md',
              level: 'extension',
            },
          ],
        },
      ]);
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([
          {
            name: 'disabled-extension-skill',
            description: 'Disabled extension skill',
            body: 'Hidden instructions',
            filePath: '/skills/disabled/SKILL.md',
            level: 'extension',
            extensionName: 'disabled-ext',
          },
        ]),
      });

      await session.sendAvailableCommandsUpdate();

      const update = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([call]) => call)
        .find(
          (call) => call.update.sessionUpdate === 'available_commands_update',
        ) as {
        update: {
          availableCommands: Array<{ name: string }>;
          _meta?: {
            availableSkills: string[];
            availableSkillDetails: Array<{ name: string }>;
          };
        };
      };
      expect(
        update.update.availableCommands.map((command) => command.name),
      ).not.toContain('disabled-extension-skill');
      expect(update.update._meta).toBeUndefined();
    });

    it('omits inactive extension skills whose slash command carries the qualified registry name', async () => {
      // The loader qualifies extension skill commands as `<ext>:<authored>`
      // and carries the authored spelling on skillDetail, while the
      // inactive-extension refs key on the manifest's authored spelling.
      // Dropping the authoredName propagation into
      // isInactiveExtensionSkill would miss that lookup and leak the
      // inactive skill into the snapshot.
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'disabled-ext:pdf',
          description: 'Inactive skill',
          kind: 'skill',
          skillDetail: {
            name: 'disabled-ext:pdf',
            authoredName: 'pdf',
            description: 'Inactive skill',
            level: 'extension',
            extensionName: 'disabled-ext',
          },
        },
      ]);
      mockConfig.getExtensions = vi.fn().mockReturnValue([
        {
          name: 'disabled-ext',
          isActive: false,
          skills: [
            {
              name: 'pdf',
              description: 'Inactive skill',
              body: 'Hidden instructions',
              filePath: '/skills/disabled/SKILL.md',
              level: 'extension',
            },
          ],
        },
      ]);

      await session.sendAvailableCommandsUpdate();

      const update = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([call]) => call)
        .find(
          (call) => call.update.sessionUpdate === 'available_commands_update',
        ) as { update: { availableCommands: Array<{ name: string }> } };
      expect(
        update.update.availableCommands.map((command) => command.name),
      ).not.toContain('disabled-ext:pdf');
    });

    it('keeps active extension slash commands that share a skill name with inactive extensions', async () => {
      getAvailableCommandsSpy.mockResolvedValueOnce([
        {
          name: 'review',
          description: 'Active review skill',
          kind: 'skill',
          skillDetail: {
            name: 'review',
            description: 'Active review skill',
            level: 'extension',
            extensionName: 'active-ext',
          },
        },
      ]);
      mockConfig.getExtensions = vi.fn().mockReturnValue([
        {
          name: 'disabled-ext',
          isActive: false,
          skills: [
            {
              name: 'review',
              description: 'Disabled review skill',
              body: 'Hidden instructions',
              filePath: '/skills/disabled-review/SKILL.md',
              level: 'extension',
            },
          ],
        },
      ]);
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([
          {
            name: 'review',
            description: 'Active review skill',
            body: 'Visible instructions',
            filePath: '/skills/active-review/SKILL.md',
            level: 'extension',
            extensionName: 'active-ext',
          },
        ]),
      });

      await session.sendAvailableCommandsUpdate();

      const update = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([call]) => call)
        .find(
          (call) => call.update.sessionUpdate === 'available_commands_update',
        ) as {
        update: {
          availableCommands: Array<{ name: string }>;
          _meta: {
            availableSkills: string[];
            availableSkillDetails: Array<{ name: string }>;
          };
        };
      };
      expect(
        update.update.availableCommands.map((command) => command.name),
      ).toContain('review');
      expect(update.update._meta.availableSkills).toEqual(['review']);
      expect(update.update._meta.availableSkillDetails).toEqual([
        expect.objectContaining({ name: 'review' }),
      ]);
    });

    it('swallows errors and does not throw', async () => {
      getAvailableCommandsSpy.mockRejectedValueOnce(
        new Error('Command discovery failed'),
      );

      await expect(
        session.sendAvailableCommandsUpdate(),
      ).resolves.toBeUndefined();
      expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'atomically re-reads User and Workspace skill settings (success=%s)',
      (success) => {
        vi.mocked(
          mockSettings.reloadScopesFromDiskAtomically,
        ).mockReturnValueOnce(success);
        if (success)
          expect(() => session.reloadSkillSettings(true)).not.toThrow();
        else
          expect(() => session.reloadSkillSettings(true)).toThrow(
            'Failed to reload user skill settings',
          );
        expect(
          mockSettings.reloadScopesFromDiskAtomically,
        ).toHaveBeenCalledWith([SettingScope.Workspace, SettingScope.User]);
        expect(mockSettings.reloadScopeFromDisk).not.toHaveBeenCalled();
      },
    );

    it('refreshes workspace skill settings, commands, and SkillManager consumers', async () => {
      const suppressNextSlashReload = vi.fn();
      const notifyConfigChanged = vi.fn().mockResolvedValue(undefined);
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
        suppressNextSlashReload,
        notifyConfigChanged,
      });

      await session.refreshSkillsFromSettings();

      expect(mockSettings.reloadScopeFromDisk).toHaveBeenCalledWith(
        SettingScope.Workspace,
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'available_commands_update',
          }),
        }),
      );
      expect(suppressNextSlashReload).toHaveBeenCalledTimes(1);
      expect(notifyConfigChanged).toHaveBeenCalledTimes(1);

      await session.refreshSkillsFromSettings();

      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
      expect(mockSettings.reloadScopeFromDisk).toHaveBeenCalledTimes(2);
      expect(suppressNextSlashReload).toHaveBeenCalledTimes(2);
      expect(notifyConfigChanged).toHaveBeenCalledTimes(2);
    });

    it('publishes refreshed skill content without reloading settings or notifying twice', async () => {
      const notifyConfigChanged = vi.fn().mockResolvedValue(undefined);
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
        suppressNextSlashReload: vi.fn(),
        notifyConfigChanged,
      });

      await session.refreshSkillsFromSettings({
        reloadSettings: false,
        notifyConfigChanged: false,
      });

      expect(mockSettings.reloadScopeFromDisk).not.toHaveBeenCalled();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'available_commands_update',
          }),
        }),
      );
      expect(notifyConfigChanged).not.toHaveBeenCalled();
    });

    it('does not publish refreshed skills while standalone activation is held', async () => {
      session.dispose();
      vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
      vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
      mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
      setTestSession(
        new Session('test-session-id', mockConfig, mockClient, mockSettings),
      );
      const expectation = {
        canonicalSessionId: 'test-session-id',
        root: { canonicalPath: '/managed', device: 1, inode: 2 },
        child: {
          name: 'child',
          canonicalPath: '/managed/child',
          device: 1,
          inode: 3,
        },
      };
      session.installPendingManagedConversationBinding(
        expectation,
        vi.fn().mockResolvedValue(undefined),
      );
      await session.commitManagedConversationBinding(expectation);
      getAvailableCommandsSpy.mockClear();
      vi.mocked(mockClient.sessionUpdate).mockClear();

      await session.refreshSkillsFromSettings({
        reloadSettings: false,
        notifyConfigChanged: false,
      });

      expect(getAvailableCommandsSpy).not.toHaveBeenCalled();
      expect(mockClient.sessionUpdate).not.toHaveBeenCalled();

      await session.releaseManagedConversationBinding(expectation);

      await vi.waitFor(() =>
        expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1),
      );
      expect(getAvailableCommandsSpy).toHaveBeenCalledTimes(1);

      await session.sendAvailableCommandsUpdate();

      expect(getAvailableCommandsSpy).toHaveBeenCalledTimes(2);
      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
    });

    it('drops a snapshot when standalone activation becomes held during its build', async () => {
      session.dispose();
      vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
      vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
      mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
      setTestSession(
        new Session('test-session-id', mockConfig, mockClient, mockSettings),
      );
      const expectation = {
        canonicalSessionId: 'test-session-id',
        root: { canonicalPath: '/managed', device: 1, inode: 2 },
        child: {
          name: 'child',
          canonicalPath: '/managed/child',
          device: 1,
          inode: 3,
        },
      };
      const assertIdentity = vi.fn().mockResolvedValue(undefined);
      const snapshot = { availableCommands: [] };
      let finishBuild!: (value: typeof snapshot) => void;
      const buildSnapshot = vi
        .spyOn(session, 'buildAvailableCommandsSnapshot')
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishBuild = resolve;
            }),
        )
        .mockResolvedValue(snapshot);
      session.installPendingManagedConversationBinding(
        expectation,
        assertIdentity,
      );
      await session.commitManagedConversationBinding(expectation);
      await session.releaseManagedConversationBinding(expectation);
      await vi.waitFor(() => expect(buildSnapshot).toHaveBeenCalledTimes(1));

      session.installPendingManagedConversationBinding(
        expectation,
        assertIdentity,
      );
      finishBuild(snapshot);
      await session.sendAvailableCommandsUpdate();

      expect(buildSnapshot).toHaveBeenCalledTimes(1);
      expect(mockClient.sessionUpdate).not.toHaveBeenCalled();

      await session.commitManagedConversationBinding(expectation);
      await session.releaseManagedConversationBinding(expectation);
      await session.sendAvailableCommandsUpdate();

      expect(buildSnapshot).toHaveBeenCalledTimes(3);
      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
    });

    it('notifies SkillManager when the command update fails', async () => {
      const suppressNextSlashReload = vi.fn();
      const notifyConfigChanged = vi.fn().mockResolvedValue(undefined);
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
        suppressNextSlashReload,
        notifyConfigChanged,
      });
      vi.mocked(mockClient.sessionUpdate).mockRejectedValueOnce(
        new Error('client update failed'),
      );

      await expect(session.refreshSkillsFromSettings()).rejects.toThrow(
        'client update failed',
      );

      expect(mockSettings.reloadScopeFromDisk).toHaveBeenCalledWith(
        SettingScope.Workspace,
      );
      expect(suppressNextSlashReload).toHaveBeenCalledTimes(1);
      expect(notifyConfigChanged).toHaveBeenCalledTimes(1);
    });

    it('preserves the command update error when SkillManager notification also fails', async () => {
      const notifyConfigChanged = vi
        .fn()
        .mockRejectedValue(new Error('notification failed'));
      mockConfig.getSkillManager = vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
        suppressNextSlashReload: vi.fn(),
        notifyConfigChanged,
      });
      vi.mocked(mockClient.sessionUpdate).mockRejectedValueOnce(
        new Error('client update failed'),
      );

      await expect(session.refreshSkillsFromSettings()).rejects.toThrow(
        'client update failed',
      );

      expect(notifyConfigChanged).toHaveBeenCalledTimes(1);
    });
  });
});
