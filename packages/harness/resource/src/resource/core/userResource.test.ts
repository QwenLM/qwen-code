/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserResource } from './userResource.js';
import { UserSkillProvider } from '../kinds/skills/providers/userSkillProvider.js';
import { UserAgentProvider } from '../kinds/agents/providers/userAgentProvider.js';
import { OutputStyleProvider } from '../kinds/outputStyles/providers/outputStyleProvider.js';
import { ResourceWatchBridge } from '../watch/resourceWatchBridge.js';

const roots: string[] = [];
async function createRoot() {
  const root = await mkdtemp(join(tmpdir(), 'user-resource-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function skill(home: string, name: string, description: string) {
  const dir = join(home, '.qwen', 'skills', name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\nBody`,
  );
}

async function markdown(
  home: string,
  domain: string,
  name: string,
  body: string,
) {
  const dir = join(home, '.qwen', domain);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${name}.md`);
  await writeFile(
    file,
    `---\nname: ${name}\ndescription: ${name}\n---\n${body}`,
  );
  return file;
}

describe('UserResource', () => {
  it('activates user compatibility once and filters it per session', async () => {
    const home = await createRoot();
    await skill(home, 'standard', 'Standard skill');
    const compatibility = join(home, '.agents', 'skills', 'legacy');
    await mkdir(compatibility, { recursive: true });
    await writeFile(
      join(compatibility, 'SKILL.md'),
      '---\ndescription: Legacy skill\n---\nBody',
    );
    const loads = vi.spyOn(UserSkillProvider.prototype, 'load');
    const setTargets = vi.spyOn(ResourceWatchBridge.prototype, 'setTargets');
    const user = new UserResource({
      homeDir: home,
      loadFromAgentsDirectory: false,
    });
    try {
      const disabled = user.getSkills({ loadFromAgentsDirectory: false });
      await disabled.ready;
      expect(
        disabled.getAllDiscoveredSkills().map((item) => item.name),
      ).toEqual(['standard']);

      const enabled = user.getSkills({ loadFromAgentsDirectory: true });
      await enabled.ready;
      expect(loads.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(enabled.getAllDiscoveredSkills().map((item) => item.name)).toEqual(
        ['legacy', 'standard'],
      );
      expect(
        disabled.getAllDiscoveredSkills().map((item) => item.name),
      ).toEqual(['standard']);

      const anotherEnabled = user.getSkills({ loadFromAgentsDirectory: true });
      await anotherEnabled.ready;
      expect(setTargets).toHaveBeenCalledTimes(1);
      const disabledChanged = vi.fn();
      const enabledChanged = vi.fn();
      disabled.onDidChange(disabledChanged);
      enabled.onDidChange(enabledChanged);
      await user.reloadSkills();
      expect(
        disabledChanged.mock.calls[0]?.[1].discoveredSkills.map(
          (item: { name: string }) => item.name,
        ),
      ).toEqual(['standard']);
      expect(
        enabledChanged.mock.calls[0]?.[1].discoveredSkills.map(
          (item: { name: string }) => item.name,
        ),
      ).toEqual(['legacy', 'standard']);
    } finally {
      await user.dispose();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'keeps a regular skill visible when compatibility points to the same file',
    async () => {
      const home = await createRoot();
      await skill(home, 'standard', 'Standard skill');
      const compatibility = join(home, '.agents', 'skills');
      await mkdir(compatibility, { recursive: true });
      await symlink(
        join(home, '.qwen', 'skills', 'standard'),
        join(compatibility, 'alias'),
        'dir',
      );
      const user = new UserResource({
        homeDir: home,
        loadFromAgentsDirectory: true,
      });
      try {
        const disabled = user.getSkills({ loadFromAgentsDirectory: false });
        await disabled.ready;
        expect(
          disabled.getAllDiscoveredSkills().map((item) => item.name),
        ).toEqual(['standard']);
      } finally {
        await user.dispose();
      }
    },
  );

  it('keeps the shared Skill view when one subscriber leaves', async () => {
    const home = await createRoot();
    await skill(home, 'shared', 'Before');
    const user = new UserResource({ homeDir: home });
    const first = user.skills;
    const second = user.skills;
    expect(second).toBe(first);
    await first.ready;
    const departed = vi.fn();
    const active = vi.fn();
    first.onDidChange(departed)();
    second.onDidChange(active);
    await user.reloadSkills();
    expect(departed).not.toHaveBeenCalled();
    expect(active).toHaveBeenCalledOnce();
    expect(user.skills).toBe(first);
    await user.dispose();
  });

  it('notifies skill subscribers with file events and candidate snapshots', async () => {
    const home = await createRoot();
    await skill(home, 'shared', 'Before');
    const user = new UserResource({ homeDir: home });
    const view = user.skills;
    await Promise.all([user.initialize(), view.ready, view.watcherReady]);
    const changed = vi.fn();
    view.onDidChange(changed);

    await skill(home, 'shared', 'After');
    // The store watcher re-reads before notifying the view.
    await vi.waitFor(
      () =>
        expect(
          view.getAllDiscoveredSkills().map((item) => item.description),
        ).toEqual(['After']),
      { timeout: 9000, interval: 100 },
    );
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    // Native signals can also invalidate a missing commands target anchored
    // at the same parent. The batch must include the changed Skill, but need
    // not contain exactly one target-level event.
    expect(changed.mock.calls[0][0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'skill',
          source: 'user',
          operation: 'change',
        }),
      ]),
    );
    expect(typeof changed.mock.calls[0][0][0]?.path).toBe('string');
    expect(changed.mock.calls[0][1]).toMatchObject({
      discoveredSkills: expect.any(Array),
    });
    await user.dispose();
  });

  it('rejects user Agent and OutputStyle reload after disposal', async () => {
    const home = await createRoot();
    await markdown(home, 'agents', 'shared', 'Before');
    await markdown(home, 'output-styles', 'shared', 'Before');
    const user = new UserResource({ homeDir: home });
    await user.initialize();
    let finishAgentRead!: (value: Awaited<ReturnType<UserAgentProvider['load']>>) => void;
    let finishStyleRead!: (value: Awaited<ReturnType<OutputStyleProvider['load']>>) => void;
    vi.spyOn(UserAgentProvider.prototype, 'load').mockImplementationOnce(
      () => new Promise((resolve) => { finishAgentRead = resolve; }),
    );
    vi.spyOn(OutputStyleProvider.prototype, 'load').mockImplementationOnce(
      () => new Promise((resolve) => { finishStyleRead = resolve; }),
    );
    const agentReload = user.reloadAgents();
    const styleReload = user.reloadOutputStyles();
    const disposal = user.dispose();
    finishAgentRead({ source: 'user', agents: [], loadErrors: [] });
    finishStyleRead({ outputStyles: [], loadErrors: [] });
    await expect(agentReload).rejects.toThrow('disposed');
    await expect(styleReload).rejects.toThrow('disposed');
    await disposal;
    expect(user.agents.getAllDiscoveredAgents()[0].prompt).toBe('Before');
    expect(user.outputStyles.getAllDiscoveredOutputStyles()[0].prompt).toBe('Before');
    await expect(user.reloadAgents()).rejects.toThrow('disposed');
    await expect(user.reloadOutputStyles()).rejects.toThrow('disposed');
  });

  it('copies returned candidates so consumers cannot mutate shared snapshots', async () => {
    const home = await createRoot();
    await markdown(home, 'agents', 'shared', 'Body');
    const user = new UserResource({ homeDir: home });
    await user.initialize();
    const returned = user.agents.getAllDiscoveredAgents()[0];
    returned.prompt = 'mutated';
    returned.metadata.source = 'project';
    expect(user.agents.getAllDiscoveredAgents()[0]).toMatchObject({
      prompt: 'Body',
      metadata: { source: 'user' },
    });
    await user.dispose();
  });
});
