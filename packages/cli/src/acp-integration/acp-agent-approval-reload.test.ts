/**
 * @license
 * Copyright 2025 Qwen Team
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
import { APPROVAL_MODES, type Config } from '@qwen-code/qwen-code-core';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { Session, buildAvailableCommandsSnapshot } from './session/Session.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('sessionLanguage multi-session propagation', () => {
  it('retries the approval-mode apply for sessions a reload skipped or failed', async () => {
    // The baseline advances only when every live session actually converged
    // on the file value. A session that was busy during the flip (or whose
    // setApprovalMode threw) never received it; if the baseline still
    // advanced, every later no-edit reload would compute no change and the
    // session would stay on the stale mode until the file changes again or
    // the daemon restarts.
    let mergedSettings: Record<string, unknown> = {
      tools: { approvalMode: 'default' },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    let approvalMode = 'default';
    let idle = true;
    let failSetApprovalMode = false;
    const setApprovalMode = vi.fn((mode: string) => {
      if (failSetApprovalMode) throw new Error('trust gate probe');
      approvalMode = mode;
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-reload-retry'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });
    const clearActiveTodoPlanRevision = vi.fn();

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-reload-retry'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn(() => idle),
          clearActiveTodoPlanRevision,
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

    // The disk flips default->plan while the session is busy: the reload
    // skips it, reports it, and must not advance the baseline.
    mergedSettings = { tools: { approvalMode: 'plan' } };
    idle = false;
    const skippedResult = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      {},
    );
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(skippedResult).toMatchObject({
      sessionsSkipped: ['s-reload-retry'],
    });

    // Once idle, a no-edit reload re-attempts and converges the session —
    // impossible if the skipped reload had advanced the baseline.
    idle = true;
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).toHaveBeenCalledWith('plan');
    expect(approvalMode).toBe('plan');
    expect(clearActiveTodoPlanRevision).toHaveBeenCalledTimes(1);

    // The disk flips plan->auto, but the apply throws (e.g. TrustGateError):
    // the live mode stays and the baseline must not advance either.
    mergedSettings = { tools: { approvalMode: 'auto' } };
    failSetApprovalMode = true;
    setApprovalMode.mockClear();
    clearActiveTodoPlanRevision.mockClear();
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).toHaveBeenCalledWith('auto');
    expect(approvalMode).toBe('plan');
    expect(clearActiveTodoPlanRevision).not.toHaveBeenCalled();

    // Once the apply can succeed, a no-edit reload delivers the file value.
    failSetApprovalMode = false;
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).toHaveBeenCalledWith('auto');
    expect(approvalMode).toBe('auto');
    // Leaving plan (the mode before this apply) clears the bound revision.
    expect(clearActiveTodoPlanRevision).toHaveBeenCalledTimes(1);

    // Every session converged, so the baseline advanced: another no-edit
    // reload is a per-session no-op again.
    setApprovalMode.mockClear();
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps an argv-chosen mode when the settings file has no approvalMode pin', async () => {
    // A session booted with --approval-mode auto (no settings pin) must not be
    // converged down to DEFAULT by an unrelated settings reload: the file has
    // no opinion, and the operator's explicit argv choice is still in force
    // (R1-3). Only the no-explicit-choice case folds a missing key to DEFAULT.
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
      getSessionId: vi.fn().mockReturnValue('s-argv-auto'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-argv-auto'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision: vi.fn(),
          clearTodoStopGuardTrust: vi.fn(),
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
      { ...mockArgv, approvalMode: 'auto' } as typeof mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await agent.newSession({ cwd: '/reload', mcpServers: [] });
    const approvalModes = APPROVAL_MODES as unknown as string[];
    const originalApprovalModes = [...approvalModes];
    approvalModes.splice(0, approvalModes.length, 'default', 'plan', 'auto');
    try {
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe('auto');

      // Repeat reload stays a no-op too (the undefined fold is never recorded
      // as a converged value, so there is no baseline to advance).
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe('auto');
    } finally {
      approvalModes.splice(0, approvalModes.length, ...originalApprovalModes);
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('restores an argv-chosen mode after a temporary settings pin is deleted', async () => {
    let mergedSettings: Record<string, unknown> = {};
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
      getSessionId: vi.fn().mockReturnValue('s-argv-restore'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-argv-restore'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision: vi.fn(),
          clearTodoStopGuardTrust: vi.fn(),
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
      { ...mockArgv, approvalMode: 'auto' } as typeof mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await agent.newSession({ cwd: '/reload', mcpServers: [] });
    mergedSettings = { tools: { approvalMode: 'yolo' } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(approvalMode).toBe('yolo');

    mergedSettings = {};
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(approvalMode).toBe('auto');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('folds a removed or falsy approvalMode key to DEFAULT for live sessions on reload', async () => {
    // Deleting tools.approvalMode from the settings file must reach live
    // sessions: the reload folds a missing/falsy value to DEFAULT — the same
    // default a fresh ACP session derives — instead of skipping it and pinning
    // a stale privileged mode until daemon restart.
    let mergedSettings: Record<string, unknown> = {
      tools: { approvalMode: 'plan' },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    let approvalMode = 'plan';
    const setApprovalMode = vi.fn((mode: string) => {
      approvalMode = mode;
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-mode-removal'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });
    const clearActiveTodoPlanRevision = vi.fn();

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-mode-removal'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision,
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
    const approvalModes = APPROVAL_MODES as unknown as string[];
    const originalApprovalModes = [...approvalModes];
    approvalModes.splice(0, approvalModes.length, 'default', 'plan', 'auto');
    try {
      // The operator deletes the key (hand edit / dotfile sync): the live
      // session leaves plan for DEFAULT on the next reload.
      mergedSettings = {};
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(setApprovalMode).toHaveBeenCalledWith('default');
      expect(approvalMode).toBe('default');
      expect(clearActiveTodoPlanRevision).toHaveBeenCalledTimes(1);

      // The baseline advanced with the fold: a repeat reload is a no-op...
      setApprovalMode.mockClear();
      clearActiveTodoPlanRevision.mockClear();
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(setApprovalMode).not.toHaveBeenCalled();
      expect(clearActiveTodoPlanRevision).not.toHaveBeenCalled();

      mergedSettings = { tools: { approvalMode: 'plan' } };
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(approvalMode).toBe('plan');
      setApprovalMode.mockClear();

      mergedSettings = { tools: { approvalMode: null } };
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(setApprovalMode).toHaveBeenCalledWith('default');
      expect(approvalMode).toBe('default');
      setApprovalMode.mockClear();

      // ...and an invalid value is never converged at all: boot rejects an
      // unparseable tools.approvalMode outright, so reload keeps live
      // sessions on their current modes (a no-op here as well, but for the
      // stronger reason — see the dedicated invalid-value test below).
      mergedSettings = { tools: { approvalMode: 'bogus' } };
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(setApprovalMode).not.toHaveBeenCalled();
    } finally {
      approvalModes.splice(0, approvalModes.length, ...originalApprovalModes);
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps live sessions on their modes when the file holds an approval mode boot would reject', async () => {
    // Boot rejects an unparseable tools.approvalMode outright (loadCliConfig
    // has no catch around parseApprovalModeValue), so reload must not
    // converge live sessions on it either: folding the invalid value to AUTO
    // silently escalated the approval gate for every session not already on
    // AUTO. The session here sits on DEFAULT, where the old fold would have
    // called setApprovalMode('auto').
    let mergedSettings: Record<string, unknown> = {
      tools: { approvalMode: 'default' },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    let approvalMode = 'default';
    const setApprovalMode = vi.fn((mode: string) => {
      approvalMode = mode;
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-mode-invalid'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });
    const clearActiveTodoPlanRevision = vi.fn();

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-mode-invalid'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision,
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

    // The file holds a value boot would reject: the reload keeps the live
    // session on DEFAULT (no escalation to AUTO) and leaves the plan guards
    // untouched.
    mergedSettings = { tools: { approvalMode: 'bogus' } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(approvalMode).toBe('default');
    expect(clearActiveTodoPlanRevision).not.toHaveBeenCalled();

    // Once the file is corrected, the very next reload converges the
    // session — the invalid value did not pin or advance the baseline.
    mergedSettings = { tools: { approvalMode: 'plan' } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).toHaveBeenCalledWith('plan');
    expect(approvalMode).toBe('plan');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps an approved plan exit intact when an invalid value round-trips the file', async () => {
    // The file pins plan; an approved exit_plan_mode legitimately drops the
    // live session to default without persisting. A hand edit / dotfile
    // sync then briefly writes a value boot would reject: the reload must
    // neither apply it nor record it as converged. Recording the undefined
    // fold corrupted the convergence record, so restoring the file to
    // exactly 'plan' afterwards computed a change and snapped the session
    // back into PLAN between turns — destroying the approved exit via an
    // edit cycle that left the file byte-identical.
    let mergedSettings: Record<string, unknown> = {
      tools: { approvalMode: 'plan' },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    let approvalMode = 'plan';
    const setApprovalMode = vi.fn((mode: string) => {
      approvalMode = mode;
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-invalid-roundtrip'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });
    const clearActiveTodoPlanRevision = vi.fn();

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-invalid-roundtrip'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision,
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

    // Runtime-only transition: an approved plan exit drops the session to
    // default between turns while the file still says plan.
    approvalMode = 'default';

    // A transient invalid value (typo, mid-save dotfile sync) applies
    // nothing...
    mergedSettings = { tools: { approvalMode: 'bogus' } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();

    // ...and restoring the file byte-identical to 'plan' must not snap the
    // session back into PLAN: the invalid value never poisoned the
    // convergence record.
    mergedSettings = { tools: { approvalMode: 'plan' } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(approvalMode).toBe('default');
    expect(clearActiveTodoPlanRevision).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('re-converges flipped sessions when the file round-trips before a retry completes', async () => {
    // A partially applied convergence retries until every session holds the
    // file value. If the file round-trips back to the old value before the
    // retry completes, the sessions that already flipped must flip back:
    // one daemon-wide baseline still equal to the round-tripped value
    // computed "no change" and stranded them on the intermediate mode until
    // an unrelated file edit or daemon restart.
    let mergedSettings: Record<string, unknown> = {
      tools: { approvalMode: 'plan' },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    const approvalModes = new Map<string, string>([
      ['s-roundtrip-a', 'plan'],
      ['s-roundtrip-b', 'plan'],
    ]);
    const busySessionIds = new Set<string>();
    const setApprovalModeCalls: Array<[string, string]> = [];
    function makeReloadSession(id: string) {
      const clearActiveTodoPlanRevision = vi.fn();
      const cfg = makeConfig({
        getSessionId: vi.fn().mockReturnValue(id),
        getApprovalMode: vi.fn(() => approvalModes.get(id)),
        setApprovalMode: vi.fn((mode: string) => {
          setApprovalModeCalls.push([id, mode]);
          approvalModes.set(id, mode);
        }),
        setDisabledTools: vi.fn(),
        isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
      });
      const session = {
        getDefaultReasoningConfig: vi.fn(),
        getId: vi.fn().mockReturnValue(id),
        getConfig: vi.fn().mockReturnValue(cfg),
        isIdle: vi.fn(() => !busySessionIds.has(id)),
        clearActiveTodoPlanRevision,
        sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
        installMods: vi.fn(),
        startCronScheduler: vi.fn(),
        dispose: vi.fn(),
        takeQueuedPeerDeliveries: () => [],
      } as unknown as InstanceType<typeof Session>;
      return { cfg, session, clearActiveTodoPlanRevision };
    }
    const reloadSessions = new Map(
      ['s-roundtrip-a', 's-roundtrip-b'].map((id) => [
        id,
        makeReloadSession(id),
      ]),
    );

    vi.mocked(loadSettings).mockReturnValue(settings);
    let configsServed = 0;
    vi.mocked(loadCliConfig).mockImplementation(async (...args) => {
      const argv = args[1] as { sessionId?: string } | undefined;
      if (argv?.sessionId === 'workspace-mcp-discovery') {
        return reloadSessions.get('s-roundtrip-a')!.cfg as unknown as Config;
      }
      const id = configsServed++ === 0 ? 's-roundtrip-a' : 's-roundtrip-b';
      return reloadSessions.get(id)!.cfg as unknown as Config;
    });
    let sessionsSpawned = 0;
    vi.mocked(Session).mockImplementation(() => {
      const id = sessionsSpawned++ === 0 ? 's-roundtrip-a' : 's-roundtrip-b';
      return reloadSessions.get(id)!.session;
    });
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
    await agent.newSession({ cwd: '/reload', mcpServers: [] });

    // The file flips plan->auto while s-roundtrip-b is mid-turn: only A
    // converges and the reload reports B as skipped.
    mergedSettings = { tools: { approvalMode: 'auto' } };
    busySessionIds.add('s-roundtrip-b');
    const partial = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      {},
    );
    expect(setApprovalModeCalls).toEqual([['s-roundtrip-a', 'auto']]);
    expect(partial).toMatchObject({ sessionsSkipped: ['s-roundtrip-b'] });

    // Before B's retry can run, the file round-trips back to plan. A must
    // flip back; B still holds plan and stays untouched.
    mergedSettings = { tools: { approvalMode: 'plan' } };
    busySessionIds.clear();
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalModeCalls).toEqual([
      ['s-roundtrip-a', 'auto'],
      ['s-roundtrip-a', 'plan'],
    ]);
    expect(approvalModes.get('s-roundtrip-a')).toBe('plan');
    expect(approvalModes.get('s-roundtrip-b')).toBe('plan');
    expect(
      reloadSessions.get('s-roundtrip-a')!.clearActiveTodoPlanRevision,
    ).toHaveBeenCalledTimes(2);
    expect(
      reloadSessions.get('s-roundtrip-b')!.clearActiveTodoPlanRevision,
    ).not.toHaveBeenCalled();

    // Every session converged again: a no-edit reload is a per-session
    // no-op.
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalModeCalls).toEqual([
      ['s-roundtrip-a', 'auto'],
      ['s-roundtrip-a', 'plan'],
    ]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('converges reload with the boot parser for aliased approval-mode spellings', async () => {
    // Boot accepts legacy alias spellings (parseApprovalModeValue trims,
    // lowercases, and maps auto_edit/autoedit to AUTO_EDIT), so reload
    // convergence must too: a strict canonical fold seeded the baseline with
    // AUTO for an 'autoedit' file, which hid a genuine autoedit→auto change
    // from every live session. Deliberately no APPROVAL_MODES splice here —
    // the fold must stand on the boot parser alone.
    let mergedSettings: Record<string, unknown> = {
      tools: { approvalMode: 'autoedit' },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    let approvalMode = 'auto-edit';
    const setApprovalMode = vi.fn((mode: string) => {
      approvalMode = mode;
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-mode-alias'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });
    const clearActiveTodoPlanRevision = vi.fn();

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-mode-alias'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision,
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

    // An unchanged file stays a no-op even though the spelling is an alias.
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();

    // A genuine AUTO_EDIT→AUTO file change reaches the live session.
    mergedSettings = { tools: { approvalMode: 'auto' } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).toHaveBeenCalledWith('auto');
    expect(approvalMode).toBe('auto');
    expect(clearActiveTodoPlanRevision).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not treat case-only approval-mode edits as a mode change on reload', async () => {
    // Boot treats 'Plan' and 'plan' as the same mode (parseApprovalModeValue
    // lowercases), so a hand edit or dotfile sync that changes only the case
    // must not snap live sessions out of PLAN and destroy the bound plan
    // revision: the strict fold mapped 'Plan' to AUTO. No APPROVAL_MODES
    // splice — the fold must stand on the boot parser alone.
    let mergedSettings: Record<string, unknown> = {
      tools: { approvalMode: 'plan' },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    let approvalMode = 'plan';
    const setApprovalMode = vi.fn((mode: string) => {
      approvalMode = mode;
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-mode-case'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });
    const clearActiveTodoPlanRevision = vi.fn();

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-mode-case'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision,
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

    mergedSettings = { tools: { approvalMode: 'Plan' } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(clearActiveTodoPlanRevision).not.toHaveBeenCalled();
    expect(approvalMode).toBe('plan');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps safe-mode sessions pinned to DEFAULT through approval-mode reloads', async () => {
    // Safe/bare sessions ignore tools.approvalMode at boot (loadCliConfig
    // pins them to DEFAULT), so reload must never push the file value — or
    // the AUTO fold of a deleted/corrupted key — into them; the pre-fix fold
    // flipped a safe-mode session into auto-approval when the key was
    // deleted after boot.
    let mergedSettings: Record<string, unknown> = {
      tools: { approvalMode: 'plan' },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    let approvalMode = 'default';
    const setApprovalMode = vi.fn((mode: string) => {
      approvalMode = mode;
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-safe-mode'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSafeMode: vi.fn().mockReturnValue(true),
      getBareMode: vi.fn().mockReturnValue(false),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });
    const clearActiveTodoPlanRevision = vi.fn();

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-safe-mode'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision,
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
      makeConfig({
        isSafeMode: vi.fn().mockReturnValue(true),
        getBareMode: vi.fn().mockReturnValue(false),
      }) as unknown as Config,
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

    // Neither an unchanged file...
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();

    // ...nor a genuine file flip...
    mergedSettings = { tools: { approvalMode: 'auto' } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();

    // ...nor a deleted key (which folds to DEFAULT for unrestricted ACP
    // sessions) may move the safe-mode session off DEFAULT.
    mergedSettings = {};
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(approvalMode).toBe('default');
    expect(clearActiveTodoPlanRevision).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps bare-mode sessions pinned to DEFAULT when the approval key appears later', async () => {
    let mergedSettings: Record<string, unknown> = {};
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    let approvalMode = 'default';
    const setApprovalMode = vi.fn((mode: string) => {
      approvalMode = mode;
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-bare-mode'),
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode,
      setDisabledTools: vi.fn(),
      isSafeMode: vi.fn().mockReturnValue(false),
      getBareMode: vi.fn().mockReturnValue(true),
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(false),
    });
    const clearActiveTodoPlanRevision = vi.fn();

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-bare-mode'),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle: vi.fn().mockReturnValue(true),
          clearActiveTodoPlanRevision,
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
      makeConfig({
        isSafeMode: vi.fn().mockReturnValue(false),
        getBareMode: vi.fn().mockReturnValue(true),
      }) as unknown as Config,
      settings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    // Boot without the key: a bare session derives DEFAULT anyway.
    await agent.newSession({ cwd: '/reload', mcpServers: [] });

    // The key appears later (shared settings sync): the bare session stays
    // DEFAULT instead of adopting the file value.
    mergedSettings = { tools: { approvalMode: 'plan' } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(approvalMode).toBe('default');
    expect(clearActiveTodoPlanRevision).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('propagates tools.workflowsEnabled to idle and busy sessions on reload', async () => {
    // R11-2: /capabilities reads the flag live from the reloaded
    // settings, but a session alive before the reload was constructed
    // with the old value. Without propagation its control surfaces kept
    // answering canUseWorkflowControls with the stale value while the
    // capabilities advertisement said the opposite.
    let mergedSettings: Record<string, unknown> = {
      tools: { workflowsEnabled: true },
      ui: { disableWorkflowKeywordTrigger: false },
    };
    let reloadedSettings: Record<string, unknown> = {
      tools: { workflowsEnabled: false },
      ui: { disableWorkflowKeywordTrigger: true },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(() => {
        mergedSettings = reloadedSettings;
      }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    let workflowsEnabled: boolean | undefined = true;
    const registryCancel = vi.fn();
    const cancelBackgroundRuns = vi.fn(() => ['wf_bg']);
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-wf-reload'),
      isWorkflowsEnabled: vi.fn(() => workflowsEnabled ?? false),
      applyWorkflowsEnabledSetting: vi.fn((enabled: boolean | undefined) => {
        workflowsEnabled = enabled;
      }),
      setDisabledTools: vi.fn(),
      getBareMode: vi.fn().mockReturnValue(false),
      getFolderTrustFeature: vi.fn().mockReturnValue(false),
      getFolderTrust: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({ runId: 'wf_1', status: 'running' }),
        getHandle: vi.fn().mockReturnValue(undefined),
        cancel: registryCancel,
        cancelBackgroundRuns,
      }),
    });
    const sendAvailableCommandsUpdate = vi.fn().mockResolvedValue(undefined);
    const isIdle = vi.fn().mockReturnValue(true);

    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-wf-reload'),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(cfg),
          isIdle,
          sendAvailableCommandsUpdate,
          clearActiveTodoPlanRevision: vi.fn(),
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
    const cancelWorkflow = () =>
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, {
        sessionId: 's-wf-reload',
        taskId: 'wf_1',
        taskKind: 'workflow',
      });
    await expect(cancelWorkflow()).resolves.toMatchObject({ cancelled: true });
    expect(registryCancel).toHaveBeenCalledOnce();

    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      {},
    );

    expect(result).toMatchObject({ sessionsRefreshed: ['s-wf-reload'] });
    expect(
      (
        cfg as typeof cfg & {
          applyWorkflowsEnabledSetting: ReturnType<typeof vi.fn>;
        }
      ).applyWorkflowsEnabledSetting,
    ).toHaveBeenCalledWith(false);
    // The `workflows` command left with the flag: the client is told.
    expect(sendAvailableCommandsUpdate).toHaveBeenCalledOnce();
    // A background run admitted before the reload could no longer be seen
    // or stopped, so turning workflows off ends it.
    expect(cancelBackgroundRuns).toHaveBeenCalledOnce();
    // The existing session now answers with the reloaded value.
    await expect(cancelWorkflow()).resolves.toEqual({
      cancelled: false,
      reason: 'disabled',
    });
    expect(registryCancel).toHaveBeenCalledOnce();

    reloadedSettings = {};
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(
      (
        cfg as typeof cfg & {
          applyWorkflowsEnabledSetting: ReturnType<typeof vi.fn>;
        }
      ).applyWorkflowsEnabledSetting,
    ).toHaveBeenLastCalledWith(undefined);
    expect(workflowsEnabled).toBeUndefined();
    expect(cfg.setWorkflowKeywordTriggerEnabled.mock.calls).toEqual([
      [false],
      [true],
    ]);

    reloadedSettings = { tools: { workflowsEnabled: true } };
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
    expect(workflowsEnabled).toBe(true);
    // Turning workflows on (or leaving them off) cancels nothing.
    expect(cancelBackgroundRuns).toHaveBeenCalledOnce();
    cfg.setImageModel.mockClear();
    sendAvailableCommandsUpdate.mockClear();
    cancelBackgroundRuns.mockClear();

    isIdle.mockReturnValue(false);
    reloadedSettings = { tools: { workflowsEnabled: false } };
    const busyReload = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      {},
    );
    expect(busyReload).toMatchObject({
      sessionsRefreshed: [],
      sessionsSkipped: ['s-wf-reload'],
    });
    expect(workflowsEnabled).toBe(false);
    expect(sendAvailableCommandsUpdate).toHaveBeenCalledOnce();
    // A busy session is the one most likely to hold such a run.
    expect(cancelBackgroundRuns).toHaveBeenCalledOnce();
    expect(cfg.setImageModel).not.toHaveBeenCalled();
    await expect(cancelWorkflow()).resolves.toEqual({
      cancelled: false,
      reason: 'disabled',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['settings', 'all', 'content'] as const)(
    'keeps workspace skill status paired with its settings after a session loads (%s)',
    async (reason) => {
      const skillName = 'workspace-skill';
      let diskDisabled = false;
      const workspaceSettings = {
        merged: { skills: { disabled: [] as string[] } },
        forScope: vi.fn().mockReturnValue({ settings: {} }),
        reloadScopeFromDisk: vi.fn(() => {
          workspaceSettings.merged = {
            skills: { disabled: diskDisabled ? [skillName] : [] },
          };
          return true;
        }),
      };
      const sessionSettings = {
        getSystemHooks: () => undefined,
        getUserHooks: () => ({}),
        getProjectHooks: () => ({}),
        merged: { skills: { disabled: [skillName] } },
        forScope: vi.fn().mockReturnValue({
          settings: { skills: { disabled: [skillName] } },
        }),
        reloadScopeFromDisk: vi.fn().mockReturnValue(true),
      } as unknown as LoadedSettings;
      const refreshCache = vi.fn().mockResolvedValue(undefined);
      const bootstrapConfig = makeConfig({
        getDisabledSkillNames: () =>
          new Set(workspaceSettings.merged.skills.disabled),
        isSkillEnabled: () =>
          !workspaceSettings.merged.skills.disabled.includes(skillName),
        getExtensions: () => [],
        getSkillManager: () => ({
          refreshCache,
          getCachedSkills: () => [
            {
              name: skillName,
              description: 'Workspace skill',
              level: 'project',
              filePath: '/skills/.qwen/skills/workspace-skill/SKILL.md',
            },
          ],
        }),
      });
      const sessionConfig = makeConfig({
        getSessionId: () => 'skill-session',
      });
      const reloadSkillSettings = vi.fn();
      const refreshSkillsFromSettings = vi.fn().mockResolvedValue(undefined);
      vi.mocked(loadSettings).mockReturnValue(sessionSettings);
      vi.mocked(loadCliConfig).mockResolvedValue(
        sessionConfig as unknown as Config,
      );
      vi.mocked(Session).mockImplementation(
        () =>
          ({
            getDefaultReasoningConfig: vi.fn(),
            getId: () => 'skill-session',
            shouldHintAskUserQuestionRestore: () => false,
            getConfig: () => sessionConfig,
            reloadSkillSettings,
            refreshSkillsFromSettings,
            sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
            installMods: vi.fn(),
            startCronScheduler: vi.fn(),
            dispose: vi.fn(),
            takeQueuedPeerDeliveries: () => [],
          }) as unknown as InstanceType<typeof Session>,
      );
      const agentPromise = runAcpAgent(
        bootstrapConfig as unknown as Config,
        workspaceSettings as unknown as LoadedSettings,
        mockArgv,
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      });
      try {
        await agent.newSession({ cwd: '/skills', mcpServers: [] });
        for (const disabled of [true, false, true]) {
          diskDisabled = disabled;
          if (reason === 'content') {
            workspaceSettings.merged.skills.disabled = disabled
              ? [skillName]
              : [];
          }
          await agent.extMethod(
            SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
            {
              reason,
            },
          );
          const status = await agent.extMethod(
            SERVE_STATUS_EXT_METHODS.workspaceSkills,
            {},
          );
          expect(status).toMatchObject({
            initialized: true,
            skills: [
              expect.objectContaining({
                name: skillName,
                status: disabled ? 'disabled' : 'ok',
              }),
            ],
          });
          const skills = status['skills'] as Array<Record<string, unknown>>;
          expect(skills[0]).not.toHaveProperty('lockedScope');
          expect(skills[0]?.['disabledReason']).toBe(
            disabled ? 'hard' : undefined,
          );
        }
        expect(workspaceSettings.reloadScopeFromDisk).toHaveBeenCalledTimes(
          reason === 'content' ? 0 : 3,
        );
        expect(sessionSettings.reloadScopeFromDisk).not.toHaveBeenCalled();
        expect(reloadSkillSettings).toHaveBeenCalledTimes(
          reason === 'content' ? 0 : 3,
        );
        expect(refreshCache).toHaveBeenCalledTimes(
          reason === 'settings' ? 0 : 3,
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ])(
    'checks settings reload without sessions (success=%s, user=%s)',
    async (success, includeUserSettings) => {
      const settings = {
        merged: {},
        reloadScopeFromDisk: vi.fn().mockReturnValue(success),
        reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(success),
      } as unknown as LoadedSettings;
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
      try {
        const result = agent.extMethod(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          {
            reason: 'settings',
            ...(includeUserSettings ? { includeUserSettings } : {}),
          },
        );
        if (success) {
          await expect(result).resolves.toEqual({
            sessionsRefreshed: 0,
            sessionsFailed: 0,
            configsRefreshed: 0,
            configsFailed: 0,
            reason: 'settings',
          });
        } else {
          await expect(result).rejects.toThrow(
            'Failed to reload workspace skill settings',
          );
        }
        if (includeUserSettings) {
          expect(
            settings.reloadScopesFromDiskAtomically,
          ).toHaveBeenCalledExactlyOnceWith([
            SettingScope.Workspace,
            SettingScope.User,
          ]);
          expect(settings.reloadScopeFromDisk).not.toHaveBeenCalled();
        } else {
          expect(settings.reloadScopeFromDisk).toHaveBeenCalledExactlyOnceWith(
            SettingScope.Workspace,
          );
          expect(
            settings.reloadScopesFromDiskAtomically,
          ).not.toHaveBeenCalled();
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('syncs fastModel, compactionModel, visionModel, and imageModel on workspaceModelProvidersReload and workspaceReload', async () => {
    const hostConfig = makeConfig();
    const sessionConfig = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-aux-sync'),
      setDisabledTools: vi.fn(),
      getBareMode: vi.fn().mockReturnValue(false),
      getFolderTrustFeature: vi.fn().mockReturnValue(false),
      getFolderTrust: vi.fn().mockReturnValue(true),
    });
    const reloadModelProvidersFromDisk = vi.fn().mockResolvedValue(undefined);
    let currentMerged: Record<string, unknown> = {
      fastModel: 'openai:qwen-turbo',
      compactionModel: 'openai:qwen-plus',
      visionModel: 'openai:qwen-vl',
      imageModel: 'openai:qwen-image',
    };
    const settings = {
      get merged() {
        return currentMerged;
      },
      getSystemHooks: () => undefined,
      getUserHooks: () => ({}),
      getProjectHooks: () => ({}),
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
      reloadScopeFromDisk: vi.fn().mockReturnValue(true),
      reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
    } as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(
      sessionConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-aux-sync'),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(sessionConfig),
          isIdle: vi.fn().mockReturnValue(true),
          reloadModelProvidersFromDisk,
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          clearActiveTodoPlanRevision: vi.fn(),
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
      hostConfig as unknown as Config,
      settings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });
    try {
      await agent.newSession({ cwd: '/reload', mcpServers: [] });
      hostConfig.setFastModel.mockClear();
      hostConfig.setCompactionModel.mockClear();
      hostConfig.setVisionModel.mockClear();
      hostConfig.setImageModel.mockClear();
      sessionConfig.setFastModel.mockClear();
      sessionConfig.setCompactionModel.mockClear();
      sessionConfig.setVisionModel.mockClear();
      sessionConfig.setImageModel.mockClear();

      await agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
        {},
      );
      expect(hostConfig.setFastModel).toHaveBeenCalledWith('openai:qwen-turbo');
      expect(hostConfig.setCompactionModel).toHaveBeenCalledWith(
        'openai:qwen-plus',
      );
      expect(hostConfig.setVisionModel).toHaveBeenCalledWith('openai:qwen-vl');
      expect(hostConfig.setImageModel).toHaveBeenCalledWith(
        'openai:qwen-image',
      );
      expect(reloadModelProvidersFromDisk).toHaveBeenCalledOnce();

      currentMerged = {};
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(sessionConfig.setFastModel).toHaveBeenCalledWith(undefined);
      expect(sessionConfig.setCompactionModel).toHaveBeenCalledWith(undefined);
      expect(sessionConfig.setVisionModel).toHaveBeenCalledWith(undefined);
      expect(sessionConfig.setImageModel).toHaveBeenCalledWith(undefined);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
