/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { TeamManager } from './TeamManager.js';
import { FakeBackend } from './test-utils/fake-backend.js';
import {
  DEFAULT_TEAMMATE_MAX_TIME_MINUTES,
  DEFAULT_TEAMMATE_MAX_TURNS,
  type TeamFile,
} from './types.js';
import { formatAgentId } from './teamHelpers.js';
import { readInbox } from './mailbox.js';
import { AgentStatus } from '../runtime/agent-types.js';
import type { AgentExternalInput } from '../runtime/agent-types.js';
import type { SubagentManager } from '../../subagents/subagent-manager.js';
import { Storage } from '../../config/storage.js';

async function createTeamFixture(
  subagentManager?: SubagentManager | null,
  options?: { shutdownForceTimeoutMs?: number },
) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-safeguards-'));
  vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tmpDir);
  const teamName = 'safeguards-team';
  await fs.mkdir(path.join(tmpDir, 'teams', teamName, 'inboxes'), {
    recursive: true,
  });
  await fs.mkdir(path.join(tmpDir, 'tasks', teamName), { recursive: true });
  const teamFile: TeamFile = {
    name: teamName,
    createdAt: Date.now(),
    leadAgentId: formatAgentId('leader', teamName),
    members: [],
  };
  await fs.writeFile(
    path.join(tmpDir, 'teams', teamName, 'config.json'),
    JSON.stringify(teamFile, null, 2),
    'utf-8',
  );
  const backend = new FakeBackend();
  await backend.init();
  const manager = new TeamManager(backend, teamFile, subagentManager, options);
  return { tmpDir, teamName, backend, manager };
}

describe('TeamManager safeguards (#20991)', () => {
  const cleanupDirs: string[] = [];
  const managers: TeamManager[] = [];

  beforeEach(() => {
    cleanupDirs.length = 0;
    managers.length = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const m of managers) {
      await m.cleanup();
    }
    for (const dir of cleanupDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('applies default turn and time budgets when subagent definition omits them', async () => {
    const fakeSubagentManager = {
      loadSubagent: vi.fn().mockResolvedValue({
        name: 'Explore',
        description: 'Explore',
        systemPrompt: 'Explore system prompt',
        level: 'builtin',
        filePath: '<builtin:Explore>',
      }),
      convertToRuntimeConfig: vi.fn().mockResolvedValue({
        promptConfig: { systemPrompt: 'Explore system prompt' },
        modelConfig: {},
        runConfig: {},
        toolConfig: { tools: ['read_file'] },
      }),
      resolveSubagentModelRoute: vi.fn().mockReturnValue(undefined),
    } as unknown as SubagentManager;

    const { tmpDir, backend, manager } =
      await createTeamFixture(fakeSubagentManager);
    cleanupDirs.push(tmpDir);
    managers.push(manager);

    await manager.spawnTeammate({
      name: 'explore-ro',
      agentType: 'Explore',
      readOnly: true,
      cwd: tmpDir,
    });
    await manager.spawnTeammate({
      name: 'plain-worker',
      cwd: tmpDir,
    });

    const members = manager.getTeamFile().members;
    const exploreSpawn = backend.getSpawnConfig(members[0]!.agentId);
    const plainSpawn = backend.getSpawnConfig(members[1]!.agentId);

    expect(exploreSpawn?.inProcess?.runtimeConfig.runConfig).toEqual({
      max_turns: DEFAULT_TEAMMATE_MAX_TURNS,
      max_time_minutes: DEFAULT_TEAMMATE_MAX_TIME_MINUTES,
    });
    expect(plainSpawn?.inProcess?.runtimeConfig.runConfig).toEqual({
      max_turns: DEFAULT_TEAMMATE_MAX_TURNS,
      max_time_minutes: DEFAULT_TEAMMATE_MAX_TIME_MINUTES,
    });
    // Read-only fallback initialTask must not instruct polling task_list.
    expect(exploreSpawn?.inProcess?.initialTask).toContain(
      'do not poll task_list looking for work',
    );
    expect(exploreSpawn?.inProcess?.initialTask).not.toContain(
      'Call task_list now',
    );
  });

  it('uses the definition of its caller instead of loading one', async () => {
    const loadSubagent = vi.fn();
    const { tmpDir, manager } = await createTeamFixture({
      loadSubagent,
    } as unknown as SubagentManager);
    cleanupDirs.push(tmpDir);
    managers.push(manager);

    await expect(
      manager.spawnTeammate({
        name: 'gone',
        agentType: 'gone',
        agentDefinition: null,
        cwd: tmpDir,
      }),
    ).rejects.toThrow('"gone" not found');
    expect(loadSubagent).not.toHaveBeenCalled();
  });

  it('preserves explicit subagent definition max_turns and max_time_minutes (including 0)', async () => {
    const fakeSubagentManager = {
      loadSubagent: vi.fn().mockImplementation(async (name: string) => ({
        name,
        description: name,
        systemPrompt: 'custom',
        level: 'project',
        filePath: `/tmp/${name}.md`,
      })),
      convertToRuntimeConfig: vi
        .fn()
        .mockResolvedValueOnce({
          promptConfig: { systemPrompt: 'custom' },
          modelConfig: {},
          runConfig: { max_turns: 25, max_time_minutes: 3 },
          toolConfig: { tools: ['read_file'] },
        })
        .mockResolvedValueOnce({
          promptConfig: { systemPrompt: 'custom' },
          modelConfig: {},
          runConfig: { max_turns: 0 },
          toolConfig: { tools: ['read_file'] },
        }),
      resolveSubagentModelRoute: vi.fn().mockReturnValue(undefined),
    } as unknown as SubagentManager;

    const { tmpDir, backend, manager } =
      await createTeamFixture(fakeSubagentManager);
    cleanupDirs.push(tmpDir);
    managers.push(manager);

    await manager.spawnTeammate({
      name: 'bounded',
      agentType: 'custom-bounded',
      cwd: tmpDir,
    });
    await manager.spawnTeammate({
      name: 'explicit-zero',
      agentType: 'custom-unlimited',
      cwd: tmpDir,
    });

    const members = manager.getTeamFile().members;
    expect(
      backend.getSpawnConfig(members[0]!.agentId)?.inProcess?.runtimeConfig
        .runConfig,
    ).toEqual({
      max_turns: 25,
      max_time_minutes: 3,
    });
    expect(
      backend.getSpawnConfig(members[1]!.agentId)?.inProcess?.runtimeConfig
        .runConfig,
    ).toEqual({
      max_turns: 0,
      max_time_minutes: DEFAULT_TEAMMATE_MAX_TIME_MINUTES,
    });
  });

  it('delivers requestShutdown immediately mid-round to a RUNNING teammate and marks inbox read', async () => {
    const { tmpDir, teamName, backend, manager } = await createTeamFixture();
    cleanupDirs.push(tmpDir);
    managers.push(manager);

    const agentId = formatAgentId('spinner', teamName);
    backend.setScript(agentId, {
      onMessage: () => 'stay_running',
    });
    await manager.spawnTeammate({ name: 'spinner', cwd: tmpDir });

    const agent = backend.getAgent(agentId)!;
    agent.enqueueMessage('start looping');
    expect(agent.getStatus()).toBe(AgentStatus.RUNNING);

    const injected: AgentExternalInput[] = [];
    (
      agent as unknown as {
        injectExternalMessage: (input: AgentExternalInput) => boolean;
      }
    ).injectExternalMessage = (input) => {
      injected.push(input);
      return true;
    };

    await manager.requestShutdown('spinner');

    expect(injected).toHaveLength(1);
    const first = injected[0]!;
    expect(typeof first === 'string' ? first : first.text).toContain(
      'requested that you shut down',
    );
    const inbox = await readInbox(teamName, 'spinner');
    expect(inbox.length).toBeGreaterThan(0);
    expect(inbox.every((m) => m.read)).toBe(true);
  });

  it('falls back to enqueueMessage if injectExternalMessage returns false across a RUNNING->IDLE race', async () => {
    const { tmpDir, teamName, backend, manager } = await createTeamFixture();
    cleanupDirs.push(tmpDir);
    managers.push(manager);

    const agentId = formatAgentId('racer', teamName);
    backend.setScript(agentId, {
      onMessage: () => 'stay_running',
    });
    await manager.spawnTeammate({ name: 'racer', cwd: tmpDir });

    const agent = backend.getAgent(agentId)!;
    agent.enqueueMessage('busy');
    expect(agent.getStatus()).toBe(AgentStatus.RUNNING);

    (
      agent as unknown as {
        injectExternalMessage: (input: AgentExternalInput) => boolean;
      }
    ).injectExternalMessage = () => {
      agent.goIdle();
      return false;
    };

    await manager.requestShutdown('racer');

    expect(
      agent
        .getReceivedMessages()
        .some((m) => m.includes('requested that you shut down')),
    ).toBe(true);
  });

  it('force-stops an unresponsive teammate after the shutdown grace timeout', async () => {
    const { tmpDir, teamName, backend, manager } = await createTeamFixture(
      null,
      { shutdownForceTimeoutMs: 40 },
    );
    cleanupDirs.push(tmpDir);
    managers.push(manager);

    const agentId = formatAgentId('stuck', teamName);
    backend.setScript(agentId, {
      onMessage: () => 'stay_running',
    });
    await manager.spawnTeammate({ name: 'stuck', cwd: tmpDir });

    const agent = backend.getAgent(agentId)!;
    agent.enqueueMessage('loop forever');
    expect(agent.getStatus()).toBe(AgentStatus.RUNNING);

    await manager.requestShutdown('stuck');

    await vi.waitFor(
      () => {
        expect(agent.getStatus()).toBe(AgentStatus.CANCELLED);
      },
      { timeout: 500 },
    );
  });

  it('does not force-stop a teammate that responds with shutdown_rejected before the timeout', async () => {
    const { tmpDir, teamName, backend, manager } = await createTeamFixture(
      null,
      { shutdownForceTimeoutMs: 80 },
    );
    cleanupDirs.push(tmpDir);
    managers.push(manager);

    const agentId = formatAgentId('busy-ok', teamName);
    backend.setScript(agentId, {
      onMessage: () => 'stay_running',
    });
    await manager.spawnTeammate({ name: 'busy-ok', cwd: tmpDir });

    const agent = backend.getAgent(agentId)!;
    agent.enqueueMessage('working');

    await manager.requestShutdown('busy-ok');
    await manager.sendMessage(
      'leader',
      'shutdown_rejected: finishing final write',
      'busy-ok',
    );

    await new Promise((r) => setTimeout(r, 140));
    expect(agent.getStatus()).toBe(AgentStatus.RUNNING);
  });
});
