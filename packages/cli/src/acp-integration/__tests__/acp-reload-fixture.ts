/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import './acp-agent-mocks.js';
import { vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type { CliArgs } from '../../config/config.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import {
  getCurrentLanguage,
  setLanguageAsync,
} from '@qwen-code/serve/support/i18n/index.js';

let capturedAgentFactory:
  | ((conn: { closed: Promise<void> }) => {
      initialize: (args: Record<string, unknown>) => Promise<unknown>;
      newSession: (args: Record<string, unknown>) => Promise<unknown>;
      extMethod: (
        method: string,
        args: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>;
    })
  | undefined;

let processExitSpy: MockInstance<typeof process.exit>;
let stdinDestroySpy: MockInstance<typeof process.stdin.destroy>;
let stdoutDestroySpy: MockInstance<typeof process.stdout.destroy>;

const mockArgv = {} as CliArgs;
const mockConnectionState = {
  promise: undefined as unknown as Promise<void>,
  resolve: undefined as unknown as () => void,
  reset() {
    this.promise = new Promise<void>((r) => {
      this.resolve = r;
    });
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(setLanguageAsync).mockReset().mockResolvedValue(undefined);
  vi.mocked(getCurrentLanguage).mockReturnValue('zh');
  mockConnectionState.reset();
  capturedAgentFactory = undefined;

  vi.mocked(AgentSideConnection).mockImplementation((factory: unknown) => {
    capturedAgentFactory = factory as typeof capturedAgentFactory;
    return {
      get closed() {
        return mockConnectionState.promise;
      },
    } as unknown as InstanceType<typeof AgentSideConnection>;
  });

  processExitSpy = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as unknown as typeof process.exit);
  stdinDestroySpy = vi
    .spyOn(process.stdin, 'destroy')
    .mockImplementation(() => process.stdin);
  stdoutDestroySpy = vi
    .spyOn(process.stdout, 'destroy')
    .mockImplementation(() => process.stdout);
});

afterEach(() => {
  processExitSpy.mockRestore();
  stdinDestroySpy.mockRestore();
  stdoutDestroySpy.mockRestore();
});

function makeConfig(overrides: Record<string, unknown> = {}) {
  let providers: ReturnType<Config['getModelProvidersConfig']>;
  let protocols: ReturnType<Config['getProviderProtocolConfig']> = {};
  return {
    storage: { getProjectRoot: vi.fn().mockReturnValue('/tmp') },
    setArtifactSnapshotsEnabled: vi.fn(),
    initialize: vi.fn().mockResolvedValue(undefined),
    waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    getModel: vi.fn().mockReturnValue('m'),
    getModelsConfig: vi.fn().mockReturnValue({
      getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      syncAfterAuthRefresh: vi.fn(),
    }),
    getModelProvidersConfig: vi.fn(() => providers),
    getProviderProtocolConfig: vi.fn(() => protocols),
    reloadModelProvidersConfig: vi.fn<Config['reloadModelProvidersConfig']>(
      (next, mapping) => {
        providers = next;
        protocols = mapping ?? protocols;
      },
    ),
    refreshSubscriptionModels: vi
      .fn()
      .mockResolvedValue({ models: ['qwen3.8-max'], cached: false }),
    copySubscriptionModelsFrom: vi.fn(),
    invalidateSubscriptionModels: vi.fn(),
    setSubscriptionPlan: vi.fn<Config['setSubscriptionPlan']>(),
    syncModelSelection: vi.fn<Config['syncModelSelection']>(),
    setFastModel: vi.fn(),
    setCompactionModel: vi.fn(),
    setVisionModel: vi.fn(),
    setImageModel: vi.fn(),
    refreshAuth: vi.fn().mockResolvedValue(undefined),
    switchModel: vi.fn().mockResolvedValue(undefined),
    getTargetDir: vi.fn().mockReturnValue('/tmp'),
    getContentGeneratorConfig: vi.fn().mockReturnValue({}),
    getAvailableModels: vi.fn().mockReturnValue([]),
    getModes: vi.fn().mockReturnValue([]),
    getApprovalMode: vi.fn().mockReturnValue('default'),
    getSessionId: vi.fn().mockReturnValue('sid'),
    // Messaging is on by default, so every published session registers
    // itself through these; the registry itself is mocked at module level.
    getCliVersion: vi.fn().mockReturnValue('9.9.9'),
    trackSessionRegistration: vi.fn(),
    updateSessionRegistryIpcPath: vi.fn().mockResolvedValue(undefined),
    getAuthType: vi.fn().mockReturnValue('api-key'),
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getLlmClient: vi.fn().mockReturnValue({
      isInitialized: vi.fn().mockReturnValue(true),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      refreshSystemInstruction: vi.fn().mockResolvedValue(undefined),
    }),
    getFileSystemService: vi.fn().mockReturnValue(undefined),
    setFileSystemService: vi.fn(),
    getExtensionManager: vi.fn().mockReturnValue({
      refreshCache: vi.fn().mockResolvedValue(undefined),
      refreshTools: vi.fn().mockResolvedValue(undefined),
    }),
    getSkillManager: vi.fn().mockReturnValue(undefined),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    getDisableAllHooks: vi.fn().mockReturnValue(true),
    hasHooksForEvent: vi.fn().mockReturnValue(false),
    getOutputLanguageFilePath: vi.fn().mockReturnValue(undefined),
    setOutputLanguageFilePath: vi.fn(),
    refreshHierarchicalMemory: vi.fn().mockResolvedValue(undefined),
    getWorkspaceContext: vi.fn().mockReturnValue({}),
    getDebugMode: vi.fn().mockReturnValue(false),
    isWorkflowsEnabled: vi.fn().mockReturnValue(false),
    applyWorkflowsEnabledSetting: vi.fn(),
    setWorkflowKeywordTriggerEnabled: vi.fn(),
    ...overrides,
  };
}
export { makeConfig, mockArgv, capturedAgentFactory, mockConnectionState };
