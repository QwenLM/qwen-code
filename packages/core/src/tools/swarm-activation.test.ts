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

function createFakeConfig(swarmEnabled = true) {
  let manager: unknown = null;
  const registeredTools = new Map<string, unknown>();
  const registry = {
    registerTool: vi.fn((tool: { name: string }) => {
      registeredTools.set(tool.name, tool);
    }),
    unregisterTool: vi.fn((name: string) => {
      registeredTools.delete(name);
    }),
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

  it('refuses activation when experimental.swarm is false without registering tools', async () => {
    const { config, registry, setTools } = createFakeConfig(false);
    const result = await SwarmActivation.activate(config);

    expect(result).toEqual({
      activated: false,
      reason: 'disabled',
      manager: null,
      toolsRegistered: [],
    });
    expect(registry.registerTool).not.toHaveBeenCalled();
    expect(setTools).not.toHaveBeenCalled();
  });

  it('registers 5 Coordinator tools vs 4 worker tools (excluding swarm_plan)', () => {
    const { config, registeredTools } = createFakeConfig(true);

    const coordNames = registerSwarmTools(config, 'coordinator');
    expect(coordNames).toEqual(SWARM_COORDINATOR_TOOL_NAMES);
    expect([...registeredTools.keys()].sort()).toEqual([
      'post_message',
      'read_board',
      'swarm',
      'swarm_plan',
      'swarm_wait',
    ]);

    registeredTools.clear();
    const workerNames = registerSwarmTools(config, 'worker');
    expect(workerNames).toEqual(SWARM_WORKER_TOOL_NAMES);
    expect(registeredTools.has('swarm_plan')).toBe(false);
    expect([...registeredTools.keys()].sort()).toEqual([
      'post_message',
      'read_board',
      'swarm',
      'swarm_wait',
    ]);
  });

  it('activates a new Swarm, registers Coordinator tools, and refreshes client.setTools()', async () => {
    const fakeManager = {
      getSessionId: () => 'session-abc',
      stopAll: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
    };
    mockManagerClass.create.mockResolvedValue(fakeManager);

    const { config, registeredTools, setTools } = createFakeConfig(true);
    const res = await SwarmActivation.activate(config, {
      title: 'Refactor auth',
    });

    expect(res.activated).toBe(true);
    expect(res.manager).toBe(fakeManager);
    expect(mockManagerClass.create).toHaveBeenCalledWith(config, {
      title: 'Refactor auth',
    });
    expect(registeredTools.has('swarm_plan')).toBe(true);
    expect(setTools).toHaveBeenCalledTimes(1);
  });

  it('maybeReactivateOnResume reattaches only when persisted swarm exists on disk', async () => {
    const { config, setTools } = createFakeConfig(true);

    mockStore.hasPersistedSwarm.mockResolvedValueOnce(false);
    const skipped = await SwarmActivation.maybeReactivateOnResume(
      config,
      'session-abc',
    );
    expect(skipped.activated).toBe(false);
    expect(skipped.reason).toBe('no_persisted_swarm');
    expect(setTools).not.toHaveBeenCalled();

    const resumedManager = {
      getSessionId: () => 'session-abc',
      stopAll: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
    };
    mockStore.hasPersistedSwarm.mockResolvedValueOnce(true);
    mockManagerClass.resumeLatest.mockResolvedValueOnce(resumedManager);

    const resumed = await SwarmActivation.maybeReactivateOnResume(
      config,
      'session-abc',
    );
    expect(resumed.activated).toBe(true);
    expect(resumed.manager).toBe(resumedManager);
    expect(setTools).toHaveBeenCalledTimes(1);
  });

  it('deactivate stops/disposes manager, unregisters all 5 tools, and calls setTools()', async () => {
    const fakeManager = {
      getSessionId: () => 'session-abc',
      stopAll: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
    };
    mockManagerClass.create.mockResolvedValue(fakeManager);

    const { config, registeredTools, setTools } = createFakeConfig(true);
    await SwarmActivation.activate(config);
    expect(registeredTools.size).toBe(5);

    const stopped = await SwarmActivation.deactivate(config);
    expect(stopped).toBe(true);
    expect(fakeManager.stopAll).toHaveBeenCalledTimes(1);
    expect(fakeManager.dispose).toHaveBeenCalledTimes(1);
    expect(registeredTools.size).toBe(0);
    expect(setTools).toHaveBeenCalledTimes(2);
  });
});
