/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { SkillManager } from '../skills/skill-manager.js';
import type { SkillLevel } from '../skills/types.js';
import { partToString } from '../utils/partUtils.js';
import { SkillTool } from './skill.js';

it('withholds disabled hints for names from an unreadable skill source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qwen-skill-discovery-'));
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const qwenHome = join(home, '.qwen');
  const projectSkills = join(workspace, '.qwen', 'skills');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('QWEN_HOME', qwenHome);
  const hidden = 'hidden-project-skill';
  const visible = 'visible-user-skill';
  const disabled = new Set([hidden, visible]);
  const config = {
    getSkillManager: () => manager,
    getProjectRoot: () => workspace,
    getBareMode: () => false,
    isSafeMode: () => false,
    getCustomSkillDirs: () => [],
    getDisabledSkillLevels: () => new Set<SkillLevel>(['extension', 'bundled']),
    getDisabledSkillNames: () => disabled,
    isSkillEnabled: ({ name }: { name: string }) => !disabled.has(name),
    getModelInvocableCommandsProvider: () => undefined,
  } as unknown as Config;
  const manager = new SkillManager(config);
  let tool: SkillTool | undefined;
  try {
    for (const [source, name, authorHidden] of [
      [projectSkills, hidden, true],
      [join(qwenHome, 'skills'), visible, false],
    ] as const) {
      const dir = join(source, name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Fixture skill\ndisable-model-invocation: ${authorHidden}\n---\n\nBody\n`,
      );
    }

    await manager.refreshCache();
    const skillTool = (tool = new SkillTool(config));
    await skillTool.refreshSkills();
    const query = async (name: string) =>
      partToString(
        (
          await skillTool
            .build({ query: `select:${name}` })
            .execute(new AbortController().signal)
        ).llmContent,
      );
    const invoke = (skill: string) => skillTool.validateToolParams({ skill });
    const noMatch = `No skills matched the query "select:${hidden}".`;
    expect(manager.getCachedSkills('project')).toEqual([
      expect.objectContaining({ name: hidden, disableModelInvocation: true }),
    ]);
    expect(await query(hidden)).toBe(noMatch);
    expect(invoke(hidden)).toContain('not found');
    expect(await query(visible)).toContain('Disabled (');
    expect(invoke(visible)).toContain('is disabled');

    // Replace the directory with a file so the read fails even as root.
    await rename(projectSkills, `${projectSkills}.saved`);
    await writeFile(projectSkills, 'Not a directory');
    await manager.refreshCache();
    await skillTool.refreshSkills();

    expect(manager.hasDiscoveryReadErrors()).toBe(true);
    expect(manager.getCachedSkills('project')).toEqual([]);
    expect({ query: await query(hidden), invocation: invoke(hidden) }).toEqual({
      query: noMatch,
      invocation: expect.stringContaining('not found'),
    });
    expect(await query(visible)).toContain('Disabled (');
    expect(invoke(visible)).toContain('is disabled');
  } finally {
    tool?.dispose();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
