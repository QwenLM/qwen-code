/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core';
import { atomicWriteFileSync as realAtomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import * as path from 'node:path';
import * as os from 'node:os';

// Mock @qwen-code/qwen-code-core to avoid the undici dependency chain.
// This is required so @qwen-code/acp-bridge/status can load (it imports
// SkillError from core).
vi.mock('@qwen-code/qwen-code-core', () => {
  class SkillError extends Error {
    code: string;
    constructor(message: string, code: string) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  }
  class FatalConfigError extends Error {}
  const noopLogger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  class Storage {
    constructor(private readonly workspace: string) {}

    static getGlobalQwenDir() {
      return process.env['QWEN_HOME'] ?? '/tmp/.qwen';
    }

    static getGlobalSettingsPath() {
      return `${Storage.getGlobalQwenDir()}/settings.json`;
    }

    getWorkspaceSettingsPath() {
      return `${this.workspace}/.qwen/settings.json`;
    }
  }

  class ModelsConfig {
    getAllConfiguredModels() {
      return [];
    }
  }

  return {
    SkillError,
    FatalConfigError,
    ApprovalMode: {
      DEFAULT: 'default',
      AUTO_EDIT: 'autoEdit',
      YOLO: 'yolo',
    },
    OutputFormat: {
      TEXT: 'text',
      JSON: 'json',
      STREAM_JSON: 'stream-json',
    },
    REASONING_EFFORT_TIERS: ['low', 'medium', 'high', 'xhigh', 'max'],
    getGptReasoningCapabilities: vi.fn(() => undefined),
    clampReasoningEffort: (effort: unknown) => effort,
    DEFAULT_STOP_HOOK_BLOCK_CAP: 5,
    DEFAULT_MAX_SUBAGENT_DEPTH: 5,
    DEFAULT_TOOL_OUTPUT_BATCH_BUDGET: 100_000,
    DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD: 100_000,
    DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES: 2000,
    DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD: 100_000,
    DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH: 1024 * 1024,
    SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT: 100 * 1024 * 1024,
    GOAL_MAX_TURNS_CAP: 10_000,
    GOAL_MAX_ACTIVE_MINUTES_CAP: 10_080,
    DEFAULT_WEB_SEARCH_TIMEOUT_MS: 120_000,
    MAX_WEB_SEARCH_TIMEOUT_MS: 600_000,
    DEFAULT_WEB_SEARCH_MAX_PER_SESSION: 200,
    MAX_WEB_SEARCH_MAX_PER_SESSION: 10_000,
    DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES: ['.agentignore', '.aiignore'],
    QWEN_DIR: '.qwen',
    Storage,
    ModelsConfig,
    atomicWriteFileSync: vi.fn(),
    createDebugLogger: () => noopLogger,
    getErrorMessage: (error: unknown) =>
      error instanceof Error ? error.message : String(error),
    ideContextStore: {
      get: () => undefined,
      getWorkspaceTrust: () => undefined,
      getWorkspaceTrustScope: () => undefined,
    },
    isWithinRoot: (location: string, root: string) =>
      location === root || location.startsWith(`${root}/`),
    stripRuntimeSnapshotPrefix: (value: string) => value,
  };
});

const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
  writeStderrLineSafe: mockWriteStderrLine,
}));

const { createDaemonWorkspaceService } = await import('../index.js');
import {
  loadSettings,
  resetHomeEnvBootstrapForTesting,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  resetTrustedFoldersForTesting,
  TRUSTED_FOLDERS_FILENAME,
} from '@qwen-code/settings/config/trustedFolders.js';
import { WorkspaceVoiceError } from '@qwen-code/serve/support/services/voice-service.js';
import { WorkspaceSettingsPartialPersistError } from '../types.js';
import type {
  DaemonWorkspaceServiceDeps,
  WorkspaceRequestContext,
  WorkspaceSettingsWrites,
} from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDeps(
  workspace: string,
  overrides: Partial<DaemonWorkspaceServiceDeps> = {},
): DaemonWorkspaceServiceDeps {
  return {
    boundWorkspace: workspace,
    isWorkspaceTrusted: () => true,
    contextFilename: 'QWEN.md',
    persistDisabledTools: vi.fn().mockResolvedValue(undefined),
    persistDisabledSkills: vi.fn().mockResolvedValue({
      changed: true,
      disabled: [],
    }),
    persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
      outcomes: [],
      settingsChanges: [],
    }),
    queryWorkspaceStatus: vi
      .fn()
      .mockImplementation((_method: string, idle: () => unknown) =>
        Promise.resolve(idle()),
      ),
    invokeWorkspaceCommand: vi.fn().mockResolvedValue({
      serverName: 'test',
      restarted: true,
      durationMs: 42,
    }),
    publishWorkspaceEvent: vi.fn(),
    ...overrides,
  };
}

function makeCtx(
  workspace: string,
  overrides: Partial<WorkspaceRequestContext> = {},
): WorkspaceRequestContext {
  return {
    route: 'TEST /test',
    workspaceCwd: workspace,
    originatorClientId: 'client-1',
    ...overrides,
  };
}

async function withIsolatedWorkspace<T>(
  fn: (paths: { home: string; workspace: string }) => Promise<T>,
): Promise<T> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'facade-ws-'));
  const home = path.join(scratch, 'home');
  const workspace = path.join(scratch, 'workspace');
  const originalQwenHome = process.env['QWEN_HOME'];
  const originalTrustedFoldersPath =
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  process.env['QWEN_HOME'] = home;
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
    home,
    TRUSTED_FOLDERS_FILENAME,
  );
  resetHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();
  try {
    vi.mocked(atomicWriteFileSync).mockImplementation(realAtomicWriteFileSync);
    return await fn({ home, workspace });
  } finally {
    vi.mocked(atomicWriteFileSync).mockReset();
    await fs.rm(scratch, { recursive: true, force: true });
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    if (originalTrustedFoldersPath === undefined) {
      delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    } else {
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] =
        originalTrustedFoldersPath;
    }
    resetHomeEnvBootstrapForTesting();
    resetTrustedFoldersForTesting();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createDaemonWorkspaceService', () => {
  beforeEach(() => {
    mockWriteStderrLine.mockClear();
  });

  describe('workspace voice', () => {
    it('reports missing voice settings persistence as a structured voice error', async () => {
      await withIsolatedWorkspace(async ({ workspace }) => {
        const svc = createDaemonWorkspaceService(makeDeps(workspace));

        let caught: unknown;
        try {
          await svc.setWorkspaceVoiceSettings(makeCtx(workspace), {
            enabled: false,
          });
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(WorkspaceVoiceError);
        expect(caught).toMatchObject({
          name: 'WorkspaceVoiceError',
          status: 501,
          code: 'not_implemented',
        });
      });
    });

    it('persists voice settings through batch persistence and publishes events', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await fs.writeFile(
          path.join(home, 'settings.json'),
          JSON.stringify({
            general: { voice: { enabled: true, mode: 'hold' } },
          }),
        );
        const plannedBatches: unknown[] = [];
        const persistSettings = vi.fn(
          async (ws: string, writes: WorkspaceSettingsWrites) => {
            const fresh = loadSettings(ws, {
              skipLoadEnvironment: true,
              workspaceTrusted: true,
            });
            const resolved =
              typeof writes === 'function' ? writes(fresh) : writes;
            plannedBatches.push(resolved);
            if (resolved.length > 0) {
              fresh.setValues(resolved);
            }
          },
        );
        const publishWorkspaceEvent = vi.fn();
        const svc = createDaemonWorkspaceService(
          makeDeps(workspace, { persistSettings, publishWorkspaceEvent }),
        );

        const before = await svc.getWorkspaceVoiceStatus(makeCtx(workspace), {
          includeModels: false,
        });
        expect(before).toMatchObject({ enabled: true, mode: 'hold' });

        const result = await svc.setWorkspaceVoiceSettings(
          makeCtx(workspace, { originatorClientId: 'voice-client' }),
          { enabled: false, mode: 'tap', language: 'english' },
        );

        expect(persistSettings).toHaveBeenCalledWith(
          workspace,
          expect.any(Function),
          undefined,
        );
        expect(plannedBatches).toEqual([
          [
            {
              scope: SettingScope.User,
              key: 'general.voice.mode',
              value: 'tap',
            },
            {
              scope: SettingScope.User,
              key: 'general.voice.language',
              value: 'english',
            },
            {
              scope: SettingScope.User,
              key: 'general.voice.enabled',
              value: false,
            },
          ],
        ]);
        expect(publishWorkspaceEvent).toHaveBeenCalledTimes(3);
        expect(publishWorkspaceEvent).toHaveBeenCalledWith({
          type: 'settings_changed',
          data: {
            key: 'general.voice.enabled',
            value: false,
            scope: 'user',
          },
          originatorClientId: 'voice-client',
        });
        expect(result).toMatchObject({
          v: 1,
          workspaceCwd: workspace,
          enabled: false,
          mode: 'tap',
          language: 'english',
        });
        const after = await svc.getWorkspaceVoiceStatus(makeCtx(workspace), {
          includeModels: false,
        });
        expect(after).toMatchObject({
          workspaceCwd: workspace,
          enabled: false,
          mode: 'tap',
          language: 'english',
        });
      });
    });

    it('forces qualified ACP Voice writes into the workspace scope', async () => {
      await withIsolatedWorkspace(async ({ workspace }) => {
        const plannedBatches: unknown[] = [];
        const persistSettings = vi.fn(
          async (ws: string, writes: WorkspaceSettingsWrites) => {
            const fresh = loadSettings(ws, {
              skipLoadEnvironment: true,
              workspaceTrusted: true,
            });
            const resolved =
              typeof writes === 'function' ? writes(fresh) : writes;
            plannedBatches.push(resolved);
            if (resolved.length > 0) {
              fresh.setValues(resolved);
            }
          },
        );
        const svc = createDaemonWorkspaceService(
          makeDeps(workspace, {
            persistSettings,
            voiceSettingsScope: SettingScope.Workspace,
            voiceEnv: {},
          }),
        );

        const result = await svc.setWorkspaceVoiceSettings(makeCtx(workspace), {
          enabled: false,
          mode: 'tap',
          language: 'english',
        });

        expect(persistSettings).toHaveBeenCalledWith(
          workspace,
          expect.any(Function),
          undefined,
        );
        expect(plannedBatches).toEqual([
          [
            {
              scope: SettingScope.Workspace,
              key: 'general.voice.mode',
              value: 'tap',
            },
            {
              scope: SettingScope.Workspace,
              key: 'general.voice.language',
              value: 'english',
            },
            {
              scope: SettingScope.Workspace,
              key: 'general.voice.enabled',
              value: false,
            },
          ],
        ]);
        expect(result).toMatchObject({
          workspaceCwd: workspace,
          enabled: false,
          mode: 'tap',
          language: 'english',
        });
        const persistedWorkspaceSettings = JSON.parse(
          await fs.readFile(
            path.join(workspace, '.qwen', 'settings.json'),
            'utf8',
          ),
        );
        expect(persistedWorkspaceSettings.general.voice).toEqual({
          enabled: false,
          mode: 'tap',
          language: 'english',
        });
      });
    });

    it('skips unchanged same-scope voice writes inside batch persistence and avoids spurious events', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        await fs.writeFile(
          path.join(home, 'settings.json'),
          JSON.stringify({
            general: { voice: { enabled: false, mode: 'tap' } },
          }),
        );
        const plannedBatches: unknown[] = [];
        const persistSettings = vi.fn(
          async (ws: string, writes: WorkspaceSettingsWrites) => {
            const fresh = loadSettings(ws, {
              skipLoadEnvironment: true,
              workspaceTrusted: true,
            });
            plannedBatches.push(
              typeof writes === 'function' ? writes(fresh) : writes,
            );
          },
        );
        const publishWorkspaceEvent = vi.fn();
        const svc = createDaemonWorkspaceService(
          makeDeps(workspace, { persistSettings, publishWorkspaceEvent }),
        );

        const result = await svc.setWorkspaceVoiceSettings(
          makeCtx(workspace, { originatorClientId: 'voice-client' }),
          { enabled: false, mode: 'tap' },
        );

        expect(plannedBatches).toEqual([[]]);
        expect(publishWorkspaceEvent).not.toHaveBeenCalled();
        expect(result).toMatchObject({ enabled: false, mode: 'tap' });
      });
    });

    it('supports getWorkspaceVoiceStatus with includeModels=false and invalidates cached status on disk edits', async () => {
      await withIsolatedWorkspace(async ({ home, workspace }) => {
        const userSettingsFile = path.join(home, 'settings.json');
        await fs.writeFile(
          userSettingsFile,
          JSON.stringify({
            general: { voice: { enabled: true, mode: 'tap' } },
            modelProviders: {
              openai: [
                {
                  id: 'qwen3-asr-flash',
                  baseUrl: 'https://dashscope.example/compatible-mode/v1',
                  envKey: 'DASHSCOPE_API_KEY',
                },
              ],
            },
          }),
        );
        const svc = createDaemonWorkspaceService(makeDeps(workspace));

        const basic = await svc.getWorkspaceVoiceStatus(makeCtx(workspace), {
          includeModels: false,
        });
        expect(basic).toMatchObject({
          enabled: true,
          mode: 'tap',
          availableVoiceModels: [],
        });

        await fs.writeFile(
          userSettingsFile,
          JSON.stringify({
            general: { voice: { enabled: false, mode: 'hold' } },
          }),
        );
        const updated = await svc.getWorkspaceVoiceStatus(makeCtx(workspace), {
          includeModels: false,
        });
        expect(updated).toMatchObject({
          enabled: false,
          mode: 'hold',
          availableVoiceModels: [],
        });
      });
    });

    it('rejects invalid voice settings before persisting', async () => {
      await withIsolatedWorkspace(async ({ workspace }) => {
        const persistSettings = vi.fn(async () => {});
        const publishWorkspaceEvent = vi.fn();
        const svc = createDaemonWorkspaceService(
          makeDeps(workspace, { persistSettings, publishWorkspaceEvent }),
        );

        await expect(
          svc.setWorkspaceVoiceSettings(makeCtx(workspace), {
            voiceModel: 'not-configured',
          }),
        ).rejects.toMatchObject({ code: 'unknown_voice_model' });
        await expect(
          svc.setWorkspaceVoiceSettings(makeCtx(workspace), {}),
        ).rejects.toMatchObject({ code: 'invalid_voice_update' });

        expect(persistSettings).not.toHaveBeenCalled();
        expect(publishWorkspaceEvent).not.toHaveBeenCalled();
      });
    });

    it('publishes committed fallback voice writes when a later write fails', async () => {
      await withIsolatedWorkspace(async ({ workspace }) => {
        const persistSetting = vi.fn(
          async (
            _workspace: string,
            _scope: SettingScope,
            key: string,
            _value: unknown,
          ) => {
            if (key === 'general.voice.language') {
              throw new Error('disk full');
            }
          },
        );
        const publishWorkspaceEvent = vi.fn();
        const svc = createDaemonWorkspaceService(
          makeDeps(workspace, { persistSetting, publishWorkspaceEvent }),
        );

        await expect(
          svc.setWorkspaceVoiceSettings(
            makeCtx(workspace, { originatorClientId: 'voice-client' }),
            { mode: 'tap', language: 'english' },
          ),
        ).rejects.toMatchObject({
          name: 'WorkspaceSettingsPartialPersistError',
          committedWrites: [
            {
              scope: SettingScope.User,
              key: 'general.voice.mode',
              value: 'tap',
            },
          ],
          cause: expect.objectContaining({ message: 'disk full' }),
        });

        expect(publishWorkspaceEvent).toHaveBeenCalledOnce();
        expect(publishWorkspaceEvent).toHaveBeenCalledWith({
          type: 'settings_changed',
          data: {
            key: 'general.voice.mode',
            value: 'tap',
            scope: 'user',
          },
          originatorClientId: 'voice-client',
        });
        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          expect.stringContaining('partial persist error'),
        );
      });
    });

    it('publishes committed batch voice writes when batch persistence partially fails', async () => {
      await withIsolatedWorkspace(async ({ workspace }) => {
        const publishWorkspaceEvent = vi.fn();
        const persistSettings = vi.fn(
          async (ws: string, writes: WorkspaceSettingsWrites) => {
            const fresh = loadSettings(ws, {
              skipLoadEnvironment: true,
              workspaceTrusted: true,
            });
            const resolved =
              typeof writes === 'function' ? writes(fresh) : writes;
            throw new WorkspaceSettingsPartialPersistError(
              'batch failed',
              [resolved[0]!],
              new Error('disk full'),
            );
          },
        );
        const svc = createDaemonWorkspaceService(
          makeDeps(workspace, { persistSettings, publishWorkspaceEvent }),
        );

        await expect(
          svc.setWorkspaceVoiceSettings(
            makeCtx(workspace, { originatorClientId: 'voice-client' }),
            { mode: 'tap', language: 'english' },
          ),
        ).rejects.toThrow(WorkspaceSettingsPartialPersistError);

        expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);
        expect(publishWorkspaceEvent).toHaveBeenCalledWith({
          type: 'settings_changed',
          data: {
            key: 'general.voice.mode',
            value: 'tap',
            scope: 'user',
          },
          originatorClientId: 'voice-client',
        });
      });
    });
  });
});
