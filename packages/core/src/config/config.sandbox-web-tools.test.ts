/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { Config } from './config.js';
import type { ConfigParameters } from './config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../core/contentGenerator.js';
import {
  AuthType,
  createContentGenerator,
  resolveContentGeneratorConfigWithSources,
} from '../core/contentGenerator.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '../qwen/oauth-config.js';
import * as sandboxPolicy from '../sandbox/runtime-shell-policy.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    existsSync: vi.fn().mockReturnValue(true),
    readdirSync: vi.fn().mockReturnValue([]),
    statSync: vi.fn().mockReturnValue({
      isDirectory: vi.fn().mockReturnValue(true),
    }),
    realpathSync: vi.fn((p) => p),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    copyFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    readFileSync: vi.fn(),
  };
});

vi.mock('../tools/tool-registry', () => {
  const ToolRegistryMock = vi.fn();
  ToolRegistryMock.prototype.registerTool = vi.fn();
  ToolRegistryMock.prototype.registerFactory = vi.fn();
  ToolRegistryMock.prototype.unregisterTool = vi.fn();
  ToolRegistryMock.prototype.registerPermissionDeferredFactory = vi.fn();
  ToolRegistryMock.prototype.isPermissionDeferred = vi.fn(() => false);
  ToolRegistryMock.prototype.ensureTool = vi.fn();
  ToolRegistryMock.prototype.warmAll = vi.fn();
  ToolRegistryMock.prototype.discoverAllTools = vi.fn();
  ToolRegistryMock.prototype.getAllTools = vi.fn(() => []);
  ToolRegistryMock.prototype.getAllToolNames = vi.fn(() => []);
  ToolRegistryMock.prototype.getTool = vi.fn();
  ToolRegistryMock.prototype.getFunctionDeclarations = vi.fn(() => []);
  ToolRegistryMock.mockImplementation(function (this: {
    __mcpManagerMock: {
      setOnBudgetEvent: Mock;
      discoverAllMcpToolsIncremental: Mock;
    };
  }) {
    this.__mcpManagerMock = {
      setOnBudgetEvent: vi.fn(),
      discoverAllMcpToolsIncremental: vi.fn().mockResolvedValue(undefined),
    };
    return this;
  });
  ToolRegistryMock.prototype.getMcpClientManager = function (this: {
    __mcpManagerMock: { setOnBudgetEvent: Mock };
  }) {
    return this.__mcpManagerMock;
  };
  return { ToolRegistry: ToolRegistryMock };
});

vi.mock('../memory/memoryDiscovery.js', () => ({
  loadServerHierarchicalMemory: vi.fn().mockResolvedValue({
    memoryContent: '',
    fileCount: 0,
    contextFilePaths: [],
    ruleCount: 0,
    conditionalRules: [],
    projectRoot: '/tmp',
  }),
}));

vi.mock('../memory/store.js', async (importActual) => ({
  ...(await importActual<typeof import('../memory/store.js')>()),
  readAutoMemoryIndexWithStats: vi.fn().mockResolvedValue(null),
  readUserAutoMemoryIndexWithStats: vi.fn().mockResolvedValue(null),
}));

vi.mock('../hooks/index.js', () => {
  const HookSystemMock = vi.fn();
  HookSystemMock.prototype.initialize = vi.fn().mockResolvedValue(undefined);
  HookSystemMock.prototype.hasHooksForEvent = vi.fn().mockReturnValue(false);
  HookSystemMock.prototype.getAllHooks = vi.fn().mockReturnValue([]);
  return {
    HookSystem: HookSystemMock,
    createHookOutput: vi.fn(),
    createInstructionsLoadedCallback: () => async () => {},
  };
});

vi.mock('../skills/skill-manager.js', () => {
  const SkillManagerMock = vi.fn();
  SkillManagerMock.prototype.refreshCache = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.startWatching = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.stopWatching = vi.fn();
  SkillManagerMock.prototype.listSkills = vi.fn().mockResolvedValue([]);
  SkillManagerMock.prototype.addChangeListener = vi.fn();
  SkillManagerMock.prototype.removeChangeListener = vi.fn();
  return { SkillManager: SkillManagerMock };
});

vi.mock('../subagents/subagent-manager.js', () => {
  const SubagentManagerMock = vi.fn();
  SubagentManagerMock.prototype.loadSessionSubagents = vi.fn();
  SubagentManagerMock.prototype.addChangeListener = vi
    .fn()
    .mockReturnValue(() => {});
  SubagentManagerMock.prototype.listSubagents = vi.fn().mockResolvedValue([]);
  return { SubagentManager: SubagentManagerMock };
});

vi.mock('../core/contentGenerator.js');
vi.mock('../core/baseLlmClient.js');

vi.mock('../core/client.js', () => ({
  LlmClient: vi.fn().mockImplementation(() => ({
    initialize: vi.fn().mockResolvedValue(undefined),
    isInitialized: vi.fn().mockReturnValue(true),
    setTools: vi.fn(),
    clearBackgroundInteractionPromptIds: vi.fn(),
  })),
}));

vi.mock('../telemetry/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../telemetry/index.js')>();
  return {
    ...actual,
    initializeTelemetry: vi.fn(),
    isTelemetrySdkInitialized: vi.fn(() => false),
    shutdownTelemetry: vi.fn().mockResolvedValue(undefined),
    refreshSessionContext: vi.fn(),
    uiTelemetryService: {
      getLastPromptTokenCount: vi.fn(),
    },
  };
});

vi.mock('../telemetry/loggers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../telemetry/loggers.js')>();
  return {
    ...actual,
    logRipgrepFallback: vi.fn(),
    logGoalState: vi.fn(),
    logStartSession: vi.fn(actual.logStartSession),
    logSessionEnd: vi.fn(actual.logSessionEnd),
  };
});

vi.mock('../core/toolHookTriggers.js', () => ({
  fireNotificationHook: vi.fn().mockResolvedValue({}),
}));

vi.mock('../utils/ripgrepUtils.js', () => ({
  canUseRipgrep: vi.fn().mockResolvedValue(true),
}));

vi.mock('../utils/startupEventSink.js', () => ({
  recordStartupEvent: vi.fn(),
}));

vi.mock('../services/worktreeCleanup.js', () => ({
  cleanupStaleAgentWorktrees: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../models/model-catalog-refresh.js', () => ({
  refreshModelCatalog: vi.fn().mockResolvedValue(undefined),
}));

const MODEL = 'qwen3-coder-plus';
const TARGET_DIR = '/path/to/target';
const DASHSCOPE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

const ADMITTED_TOOLS = [
  ToolNames.SHELL,
  ToolNames.TASK_STOP,
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
  ToolNames.MONITOR,
  ToolNames.AGENT,
  ToolNames.GLOB,
  ToolNames.LS,
];

const registeredToolNames = () =>
  vi
    .mocked(ToolRegistry.prototype.registerFactory)
    .mock.calls.map(([name]) => name);

const stubContentGenerator = () =>
  vi.mocked(createContentGenerator).mockResolvedValue({
    generateContent: vi.fn(),
    generateContentStream: vi.fn(),
    embedContent: vi.fn(),
  } as unknown as ContentGenerator);

const parameters = (): ConfigParameters & {
  shellExecutionSandbox: NonNullable<ConfigParameters['shellExecutionSandbox']>;
} => ({
  cwd: TARGET_DIR,
  targetDir: TARGET_DIR,
  debugMode: false,
  model: MODEL,
  chatRecording: false,
  usageStatisticsEnabled: false,
  overrideExtensions: [],
  interactive: true,
  bareMode: false,
  enableAutoSkill: true,
  shellExecutionSandbox: {
    workspace: path.resolve(TARGET_DIR),
    installation: path.resolve('/installation'),
    state: path.resolve('/sandbox-state'),
    filesystem: 'workspace-write' as const,
    network: 'closed' as const,
  },
});

describe('tool sandbox web tool registration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (fs.existsSync as Mock).mockReturnValue(true);
    (fs.readdirSync as Mock).mockReturnValue([]);
    (fs.statSync as Mock).mockReturnValue({
      isDirectory: vi.fn().mockReturnValue(true),
    });
    vi.mocked(fs.realpathSync).mockImplementation((p) => p.toString());
    vi.mocked(resolveContentGeneratorConfigWithSources).mockImplementation(
      (_config, authType, generationConfig) => ({
        config: {
          ...generationConfig,
          authType,
          model: generationConfig?.model || MODEL,
          apiKey: 'test-key',
        } as ContentGeneratorConfig,
        sources: {},
      }),
    );
  });

  it('admits web_fetch without interaction tools in a non-bare headless registry', async () => {
    const probe = vi
      .spyOn(sandboxPolicy, 'probeShellSandbox')
      .mockResolvedValue({
        ...parameters().shellExecutionSandbox,
        effectiveBackend: 'bwrap',
        enforcement: 'full',
      });
    try {
      const config = new Config({
        ...parameters(),
        interactive: false,
        bareMode: false,
      });
      await config.initialize();
      expect(registeredToolNames()).toEqual([
        ...ADMITTED_TOOLS,
        ToolNames.WEB_FETCH,
      ]);
    } finally {
      probe.mockRestore();
    }
  });

  it('admits host-side web tools and keeps the web search gate in charge', async () => {
    const probe = vi
      .spyOn(sandboxPolicy, 'probeShellSandbox')
      .mockResolvedValue({
        ...parameters().shellExecutionSandbox,
        effectiveBackend: 'bwrap',
        enforcement: 'full',
      });
    const dashscopeProvider = {
      authType: AuthType.USE_OPENAI,
      model: 'qwen3.6-plus',
      modelProvidersConfig: {
        openai: [
          {
            id: 'qwen3.6-plus',
            baseUrl: DASHSCOPE_URL,
            envKey: 'DASHSCOPE_API_KEY',
          },
        ],
      },
    };
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-test');
    try {
      const config = new Config({ ...parameters(), ...dashscopeProvider });
      await config.initialize();
      expect(registeredToolNames()).toContain(ToolNames.WEB_FETCH);
      expect(registeredToolNames()).toContain(ToolNames.WEB_SEARCH);

      vi.mocked(ToolRegistry.prototype.registerFactory).mockClear();
      const offConfig = new Config({
        ...parameters(),
        ...dashscopeProvider,
        webSearch: { enabled: false },
      });
      await offConfig.initialize();
      expect(registeredToolNames()).toContain(ToolNames.WEB_FETCH);
      expect(registeredToolNames()).not.toContain(ToolNames.WEB_SEARCH);
    } finally {
      vi.unstubAllEnvs();
      probe.mockRestore();
    }
  });

  it('re-syncs web_search across provider switches in a sandboxed session', async () => {
    const probe = vi
      .spyOn(sandboxPolicy, 'probeShellSandbox')
      .mockResolvedValue({
        ...parameters().shellExecutionSandbox,
        effectiveBackend: 'bwrap',
        enforcement: 'full',
      });
    vi.stubEnv('DEV', true);
    process.env['DEV'] = 'true';
    try {
      const config = new Config({
        ...parameters(),
        authType: AuthType.USE_GEMINI,
        model: 'qwen3.8-max',
        modelProvidersConfig: {
          'qwen-subscription': [
            {
              id: 'qwen3.8-max',
              baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
              subscriptionChatModel: true,
            },
          ],
        },
      });
      await config.initialize();
      expect(registeredToolNames()).not.toContain(ToolNames.WEB_SEARCH);

      stubContentGenerator();
      await config.refreshAuth(AuthType.QWEN_SUBSCRIPTION);
      expect(registeredToolNames()).toContain(ToolNames.WEB_SEARCH);

      vi.mocked(ToolRegistry.prototype.registerFactory).mockClear();
      vi.mocked(ToolRegistry.prototype.unregisterTool).mockClear();
      await config.refreshAuth(AuthType.USE_GEMINI);
      expect(ToolRegistry.prototype.unregisterTool).toHaveBeenCalledWith(
        ToolNames.WEB_SEARCH,
      );
      expect(registeredToolNames()).not.toContain(ToolNames.WEB_SEARCH);
    } finally {
      vi.unstubAllEnvs();
      probe.mockRestore();
    }
  });

  it('keeps web tools in sandboxed subagent registries', async () => {
    const probe = vi
      .spyOn(sandboxPolicy, 'probeShellSandbox')
      .mockResolvedValue({
        ...parameters().shellExecutionSandbox,
        effectiveBackend: 'bwrap',
        enforcement: 'full',
      });
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-test');
    try {
      const config = new Config({
        ...parameters(),
        authType: AuthType.USE_OPENAI,
        model: 'qwen3.6-plus',
        modelProvidersConfig: {
          openai: [
            {
              id: 'qwen3.6-plus',
              baseUrl: DASHSCOPE_URL,
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
      });
      await config.initialize();
      vi.mocked(ToolRegistry.prototype.registerFactory).mockClear();
      await config.createToolRegistry(undefined, {
        skipDiscovery: true,
        forSubAgent: true,
      });
      expect(registeredToolNames()).toContain(ToolNames.WEB_FETCH);
      expect(registeredToolNames()).toContain(ToolNames.WEB_SEARCH);
    } finally {
      vi.unstubAllEnvs();
      probe.mockRestore();
    }
  });
});
