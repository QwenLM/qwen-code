/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ResourceService } from '../core/resourceService.js';
import { ProjectResource } from '../core/projectResource.js';
import { FileSystemWatcher } from '../../file-watcher/fileWatcher.js';

it('shares live resources and invalidates future acquisitions with real watchers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-resource-integration-'));
  const cwd = join(root, '中文 workspace');
  const homeDir = join(root, 'home');
  const skillsDir = join(cwd, '.qwen', 'skills', 'example');
  const agentsDir = join(cwd, '.qwen', 'agents');
  await mkdir(skillsDir, { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  const skillFile = join(skillsDir, 'SKILL.md');
  await writeFile(
    skillFile,
    '---\nname: example\ndescription: First\n---\nFirst',
  );
  const service = new ResourceService();
  const options = {
    cwd,
    homeDir,
    isTrusted: true,
  };
  const first = service.getProjectResource(options);
  const description = () =>
    first.project.skills
      .getAllDiscoveredSkills()
      .find((skill) => skill.name === 'example')?.description;
  try {
    await first.ready;
    await first.watcherReady;
    const second = service.getProjectResource(options);
    expect(second.project).toBe(first.project);
    await writeFile(
      skillFile,
      '---\nname: example\ndescription: Second\n---\nSecond',
    );
    await expect.poll(() => description(), { timeout: 10000 }).toBe('Second');
    await first.release();
    await writeFile(
      skillFile,
      '---\nname: example\ndescription: Third\n---\nThird',
    );
    await expect.poll(() => description(), { timeout: 10000 }).toBe('Third');
    await writeFile(
      join(agentsDir, 'new-agent.md'),
      '---\nname: new-agent\ndescription: New agent\n---\nInstructions',
    );
    await expect
      .poll(
        () => {
          const next = service.getProjectResource(options);
          const replaced = next.project !== second.project;
          void next.release();
          return replaced;
        },
        { timeout: 10000 },
      )
      .toBe(true);
    expect(
      second.project.agents
        .getAllDiscoveredAgents()
        .some((agent) => agent.name === 'new-agent'),
    ).toBe(false);
    await second.release();
  } finally {
    await service.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('initializes and reloads valid skills beside links with ENOTDIR targets', async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'resource-enotdir-')),
  );
  const home = join(root, 'home');
  const cwd = join(root, 'project');
  const skills = join(cwd, '.qwen', 'skills');
  const target = join(root, 'external', 'skills');
  const valid = join(root, 'valid');
  const skill = (description: string) =>
    `---\nname: valid\ndescription: ${description}\n---\nbody`;
  await mkdir(home);
  await mkdir(skills, { recursive: true });
  await mkdir(join(root, 'external'));
  await mkdir(valid);
  // The customer's intermediate "skills" component was a file, not a directory.
  await writeFile(target, 'not a directory');
  for (let i = 0; i < 12; i++) {
    await symlink(join(target, `bad-${i}`), join(skills, `bad-${i}`));
  }
  await symlink(join(root, 'missing'), join(skills, 'missing'));
  await symlink('cycle', join(skills, 'cycle'));
  await writeFile(join(valid, 'SKILL.md'), skill('version one'));
  await symlink(valid, join(skills, 'valid'));
  const watcher = new FileSystemWatcher({
    usePolling: true,
    pollingIntervalMs: 40,
    debounceMs: 10,
    awaitWriteFinish: false,
  });
  const project = new ProjectResource({
    homeDir: home,
    cwd,
    isTrusted: true,
    fileWatcher: watcher,
  });
  try {
    await expect(
      Promise.race([
        project.ready.then(() => 'ready'),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 3000)),
      ]),
    ).resolves.toBe('ready');
    const find = () =>
      project.skills
        .getAllDiscoveredSkills()
        .find((entry) => entry.name === 'valid');
    expect(find()?.description).toBe('version one');
    await project.watcherReady;

    await writeFile(join(valid, 'SKILL.md'), skill('version two'));
    await vi.waitFor(() => expect(find()?.description).toBe('version two'), {
      timeout: 5000,
    });

    // Repair the malformed target and recreate its directory entry to notify the watcher.
    await unlink(target);
    await mkdir(join(target, 'bad-0'), { recursive: true });
    await writeFile(
      join(target, 'bad-0', 'SKILL.md'),
      '---\nname: recovered\ndescription: repaired\n---\nbody',
    );
    await unlink(join(skills, 'bad-0'));
    await symlink(join(target, 'bad-0'), join(skills, 'recovered'));
    const findRecovered = () =>
      project.skills
        .getAllDiscoveredSkills()
        .find((entry) => entry.name === 'recovered');
    await vi.waitFor(
      () => expect(findRecovered()?.description).toBe('repaired'),
      { timeout: 5000 },
    );
    await writeFile(
      join(target, 'bad-0', 'SKILL.md'),
      '---\nname: recovered\ndescription: updated\n---\nbody',
    );
    await vi.waitFor(
      () => expect(findRecovered()?.description).toBe('updated'),
      { timeout: 5000 },
    );
  } finally {
    await project.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
