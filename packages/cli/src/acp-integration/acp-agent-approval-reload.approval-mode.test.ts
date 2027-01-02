/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import './__tests__/acp-agent-mocks.js';
import {
  makeConfig,
  mockArgv,
  capturedAgentFactory,
  mockConnectionState,
} from './__tests__/acp-reload-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { Session, buildAvailableCommandsSnapshot } from './session/Session.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('workspaceReload recorded approval-mode choice', () => {
  it('keeps a session-recorded auto mode when the settings file has no pin', async () => {
    const mergedSettings: Record<string, unknown> = {};
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    let approvalMode = 'auto';
    const setApprovalMode = vi.fn((mode: string) => {
      approvalMode = mode;
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-recorded-auto'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      isApprovalModeExplicitlyChosen: vi.fn().mockReturnValue(true),
      setDisabledTools: vi.fn(),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-recorded-auto'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision: vi.fn(),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );
    vi.mocked(buildAvailableCommandsSnapshot).mockResolvedValue({
      availableCommands: [],
      availableSkills: [],
    });

    const agentPromise = runAcpAgent(
      makeConfig() as unknown as Config,
      settings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await agent.newSession({ cwd: '/reload', mcpServers: [] });
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(approvalMode).toBe('auto');

    mockConnectionState.resolve();
    await agentPromise;
  });
});
