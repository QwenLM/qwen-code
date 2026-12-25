/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockStore = vi.hoisted(() => ({
  hasPersistedSwarm: vi.fn<() => Promise<boolean>>(async () => false),
}));
const mockManagerClass = vi.hoisted(() => ({
  create: vi.fn(),
  resumeLatest: vi.fn(),
}));

vi.mock('../agents/swarm/types.js', () => ({
  SWARM_COORDINATOR_NAME: 'coordinator',
  SWARM_MAX_LIVE_WORKERS: 8,
}));
vi.mock('../agents/swarm/identity.js', () => ({
  getSwarmMemberName: vi.fn(() => undefined),
  isSwarmWorker: vi.fn(() => false),
}));
vi.mock('../agents/swarm/swarm-store.js', () => ({
  hasPersistedSwarm: mockStore.hasPersistedSwarm,
}));
vi.mock('../agents/swarm/swarm-manager.js', () => ({
  SwarmManager: mockManagerClass,
}));

import {
  SwarmActivation,
  SWARM_COORDINATOR_TOOL_NAMES,
  SWARM_WORKER_TOOL_NAMES,
  registerSwarmTools,
} from './swarm-activation.js';
import type { Config } from '../config/config.js';
import type { ToolRegistry } from './tool-registry.js';

const mkManager = () => ({
  getSessionId: () => 'session-abc',
  stopAll: vi.fn(async () => {}),
  dispose: vi.fn(async () => {}),
});

function createFakeConfig(swarmEnabled = true) {
  let manager: unknown = null;
  const registeredTools = new Map<string, unknown>();
  const registry = {
    registerTool: vi.fn((tool: { name: string }) =>
      registeredTools.set(tool.name, tool),
    ),
    unregisterTool: vi.fn((name: string) => registeredTools.delete(name)),
  };
  const setTools = vi.fn(async () => {});
  const config = {
    isSwarmEnabled: vi.fn(() => swarmEnabled),
    getSessionId: vi.fn(() => 'session-abc'),
    getSwarmManager: vi.fn(() => manager),
    setSwarmManager: vi.fn((m: unknown) => {
      manager = m;
    }),
    getToolRegistry: vi.fn(() => registry as unknown as ToolRegistry),
    getLlmClient: vi.fn(() => ({ setTools })),
  } as unknown as Config;
  return { config, registry, registeredTools, setTools };
}

describe('SwarmActivation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStore.hasPersistedSwarm.mockResolvedValue(false);
  });

  it('refuses activation when experimental.swarm is false and differentiates coordinator vs worker tools', async () => {
    const disabled = createFakeConfig(false);
    expect(await SwarmActivation.activate(disabled.config)).toEqual({
      activated: false,
      reason: 'disabled',
      manager: null,
      toolsRegistered: [],
    });
    expect(disabled.registry.registerTool).not.toHaveBeenCalled();

    const enabled = createFakeConfig(true);
    expect(registerSwarmTools(enabled.config, 'coordinator')).toEqual(
      SWARM_COORDINATOR_TOOL_NAMES,
    );
    expect(enabled.registeredTools.has('swarm_plan')).toBe(true);
    enabled.registeredTools.clear();
    expect(registerSwarmTools(enabled.config, 'worker')).toEqual(
      SWARM_WORKER_TOOL_NAMES,
    );
    expect(enabled.registeredTools.has('swarm_plan')).toBe(false);
  });

  it('activates, resumes only when persisted swarm exists, and deactivates cleanly', async () => {
    const fakeManager = mkManager();
    mockManagerClass.create.mockResolvedValue(fakeManager);

    const { config, registeredTools, setTools } = createFakeConfig(true);
    const res = await SwarmActivation.activate(config, {
      title: 'Refactor auth',
    });
    expect(res).toMatchObject({ activated: true, manager: fakeManager });
    expect(registeredTools.size).toBe(5);
    expect(setTools).toHaveBeenCalledTimes(1);

    expect(await SwarmActivation.deactivate(config)).toBe(true);
    expect(fakeManager.stopAll).toHaveBeenCalledTimes(1);
    expect(fakeManager.dispose).toHaveBeenCalledTimes(1);
    expect(registeredTools.size).toBe(0);
    expect(setTools).toHaveBeenCalledTimes(2);

    const resumeCtx = createFakeConfig(true);
    mockStore.hasPersistedSwarm.mockResolvedValueOnce(false);
    expect(
      await SwarmActivation.maybeReactivateOnResume(
        resumeCtx.config,
        'session-abc',
      ),
    ).toMatchObject({ activated: false, reason: 'no_persisted_swarm' });

    const resumedManager = mkManager();
    mockStore.hasPersistedSwarm.mockResolvedValueOnce(true);
    mockManagerClass.resumeLatest.mockResolvedValueOnce(resumedManager);
    expect(
      await SwarmActivation.maybeReactivateOnResume(
        resumeCtx.config,
        'session-abc',
      ),
    ).toMatchObject({ activated: true, manager: resumedManager });
    expect(resumeCtx.setTools).toHaveBeenCalledTimes(1);
  });
});
