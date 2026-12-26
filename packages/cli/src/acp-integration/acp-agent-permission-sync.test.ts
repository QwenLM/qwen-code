/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  bootCoreSettingsAgent,
  makeCoreSettings,
  mockConfig,
  type AgentLike,
} from './__tests__/acp-agent-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

const ROOT_A = '/workspaces/alpha';
const ROOT_B = '/workspaces/beta';
const RULE = 'write_file';

function makeManager() {
  return {
    addPersistentRule: vi.fn(),
    removePersistentRule: vi.fn(),
  };
}

// User settings are one file shared by every workspace; mutating the layer
// through A must be visible when a session in B is checked.
function linkUserScope(settingsA: LoadedSettings, settingsB: LoadedSettings) {
  const writeSettingsA = settingsA.setValue.bind(settingsA);
  settingsA.setValue = ((...args: Parameters<LoadedSettings['setValue']>) => {
    writeSettingsA(...args);
    if (args[0] === SettingScope.User) {
      settingsB.setValue(...args);
    }
  }) as LoadedSettings['setValue'];
}

function mockWorkspaceLoads(
  settingsA: LoadedSettings,
  settingsB: LoadedSettings,
) {
  vi.mocked(loadSettings).mockImplementation((cwd?: string) =>
    cwd === ROOT_B ? settingsB : settingsA,
  );
}

function addLiveSessions(agent: AgentLike) {
  const sessions = (agent as unknown as { sessions: Map<string, unknown> })
    .sessions;
  const managerA = makeManager();
  const managerB = makeManager();
  const liveSession = (
    id: string,
    root: string,
    manager: ReturnType<typeof makeManager>,
  ) => ({
    getId: () => id,
    isIdle: () => true,
    cancelPendingPrompt: vi.fn(),
    getConfig: () => ({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue(root),
      storage: { getProjectRoot: () => root },
      getPermissionManager: () => manager,
    }),
  });
  sessions.set('session-a', liveSession('session-a', ROOT_A, managerA));
  sessions.set('session-b', liveSession('session-b', ROOT_B, managerB));
  return { managerA, managerB };
}

describe('ACP live permission sync across workspaces', () => {
  it('keeps another workspace’s deny when user-scope setRules drops the same rule', async () => {
    const settingsA = makeCoreSettings();
    const settingsB = makeCoreSettings();
    linkUserScope(settingsA, settingsB);
    settingsA.setValue(SettingScope.User, 'permissions.deny', [RULE]);
    settingsB.setValue(SettingScope.Workspace, 'permissions.deny', [RULE]);

    const { agent, agentPromise } = await bootCoreSettingsAgent(settingsA);
    mockWorkspaceLoads(settingsA, settingsB);
    const { managerA, managerB } = addLiveSessions(agent);

    await agent.extMethod('qwen/permissions/setRules', {
      sessionId: 'session-a',
      scope: 'user',
      ruleType: 'deny',
      rules: [],
    });

    // A no longer denies the tool anywhere, so its live manager drops the
    // rule. B's workspace file still denies it, so B's live manager must keep
    // it instead of deleting the merged copy the user-scope rule shares.
    expect(managerA.removePersistentRule).toHaveBeenCalledWith(RULE, 'deny');
    expect(managerB.removePersistentRule).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('propagates a user-scope removal even when the requesting workspace also declares the rule', async () => {
    const settingsA = makeCoreSettings();
    const settingsB = makeCoreSettings();
    linkUserScope(settingsA, settingsB);
    settingsA.setValue(SettingScope.User, 'permissions.deny', [RULE]);
    // A's own workspace file also carries the rule, which the old merged
    // diff used to hide the user-scope removal behind.
    settingsA.setValue(SettingScope.Workspace, 'permissions.deny', [RULE]);

    const { agent, agentPromise } = await bootCoreSettingsAgent(settingsA);
    mockWorkspaceLoads(settingsA, settingsB);
    const { managerA, managerB } = addLiveSessions(agent);

    await agent.extMethod('qwen/permissions/setRules', {
      sessionId: 'session-a',
      scope: 'user',
      ruleType: 'deny',
      rules: [],
    });

    expect(managerA.removePersistentRule).not.toHaveBeenCalled();
    expect(managerB.removePersistentRule).toHaveBeenCalledWith(RULE, 'deny');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps a workspace deny when a fan-out user-scope removal reaches another workspace', async () => {
    const settingsA = makeCoreSettings();
    const settingsB = makeCoreSettings();
    linkUserScope(settingsA, settingsB);
    settingsA.setValue(SettingScope.User, 'permissions.deny', [RULE]);
    settingsB.setValue(SettingScope.Workspace, 'permissions.deny', [RULE]);
    settingsA.reloadScopesFromDiskAtomically = vi.fn(() => {
      settingsA.setValue(SettingScope.User, 'permissions.deny', []);
      return true;
    });

    const { agent, agentPromise } = await bootCoreSettingsAgent(settingsA);
    mockWorkspaceLoads(settingsA, settingsB);
    const { managerA, managerB } = addLiveSessions(agent);

    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
      v: 1,
      revision: 1,
      kind: 'permissions',
      tightening: true,
      cwd: ROOT_A,
      scope: 'user',
    });

    expect(managerA.removePersistentRule).toHaveBeenCalledWith(RULE, 'deny');
    expect(managerB.removePersistentRule).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('propagates a fan-out user-scope removal through the requesting workspace’s own deny', async () => {
    const settingsA = makeCoreSettings();
    const settingsB = makeCoreSettings();
    linkUserScope(settingsA, settingsB);
    settingsA.setValue(SettingScope.User, 'permissions.deny', [RULE]);
    settingsA.setValue(SettingScope.Workspace, 'permissions.deny', [RULE]);
    settingsA.reloadScopesFromDiskAtomically = vi.fn(() => {
      settingsA.setValue(SettingScope.User, 'permissions.deny', []);
      return true;
    });

    const { agent, agentPromise } = await bootCoreSettingsAgent(settingsA);
    mockWorkspaceLoads(settingsA, settingsB);
    const { managerA, managerB } = addLiveSessions(agent);

    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
      v: 1,
      revision: 1,
      kind: 'permissions',
      tightening: true,
      cwd: ROOT_A,
      scope: 'user',
    });

    expect(managerA.removePersistentRule).not.toHaveBeenCalled();
    expect(managerB.removePersistentRule).toHaveBeenCalledWith(RULE, 'deny');

    mockConnectionState.resolve();
    await agentPromise;
  });
});
