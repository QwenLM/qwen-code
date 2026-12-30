/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { SkillManager } from './skill-manager.js';

describe('SkillManager workspace project root anchoring', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function writeSkill(
    root: string,
    providerDir: string,
    name: string,
    extraFrontmatter = '',
  ): Promise<string> {
    const skillDir = path.join(root, providerDir, 'skills', name);
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(
      filePath,
      `---\nname: ${name}\ndescription: Skill ${name}\n${extraFrontmatter}---\nBody for ${name}\n`,
      'utf8',
    );
    return filePath;
  }

  it('discovers workspace project skills and activates path-scoped skills when targetDir is a subdirectory of storageTargetDir', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-subdir-root-')),
    );
    tempDirs.push(root);
    const workspaceRoot = path.join(root, 'workspace');
    const sessionSubdir = path.join(workspaceRoot, 'sessions', 'session-1');
    const srcFile = path.join(workspaceRoot, 'src', 'index.ts');
    await fs.mkdir(sessionSubdir, { recursive: true });
    await fs.mkdir(path.dirname(srcFile), { recursive: true });
    await fs.writeFile(srcFile, 'export const ok = true;\n', 'utf8');

    await writeSkill(workspaceRoot, '.qwen', 'workspace-qwen-skill');
    await writeSkill(workspaceRoot, '.agents', 'workspace-agent-skill');
    await writeSkill(
      workspaceRoot,
      '.qwen',
      'workspace-conditional-skill',
      'paths:\n  - "src/**/*.ts"\n',
    );
    await writeSkill(sessionSubdir, '.qwen', 'subdir-only-skill');

    const config = new Config({
      sessionId: 'skill-subdir-root-test',
      targetDir: sessionSubdir,
      storageTargetDir: workspaceRoot,
      cwd: sessionSubdir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['user', 'extension', 'bundled'],
    });
    const manager = new SkillManager(config);

    expect(manager.getSkillsBaseDirs('project')).toEqual([
      path.join(workspaceRoot, '.qwen', 'skills'),
      path.join(workspaceRoot, '.agents', 'skills'),
    ]);

    const skills = await manager.listSkills({ level: 'project' });
    const names = skills.map((s) => s.name).sort();
    expect(names).toEqual([
      'workspace-agent-skill',
      'workspace-conditional-skill',
      'workspace-qwen-skill',
    ]);
    expect(names).not.toContain('subdir-only-skill');

    const conditionalSkill = skills.find(
      (s) => s.name === 'workspace-conditional-skill',
    )!;
    expect(manager.isSkillActive(conditionalSkill)).toBe(false);
    const activated = await manager.matchAndActivateByPath(srcFile);
    expect(activated).toEqual(['workspace-conditional-skill']);
    expect(manager.isSkillActive(conditionalSkill)).toBe(true);
  });

  it('skips project-level skills when storageTargetDir is the user home directory even if targetDir is a subdirectory', async () => {
    const homeDir = os.homedir();
    const subdir = path.join(homeDir, 'sessions', 'home-subdir');
    const config = new Config({
      sessionId: 'skill-home-storage-root-test',
      targetDir: subdir,
      storageTargetDir: homeDir,
      cwd: subdir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['user', 'extension', 'bundled'],
    });
    const manager = new SkillManager(config);
    const loadSpy = vi.spyOn(manager, 'loadSkillsFromDir');

    const skills = await manager.listSkills({ level: 'project' });
    expect(skills).toEqual([]);
    expect(loadSpy).not.toHaveBeenCalled();
  });

  it('continues using targetDir when storageTargetDir is not set', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-direct-root-')),
    );
    tempDirs.push(root);
    await writeSkill(root, '.qwen', 'direct-project-skill');

    const config = new Config({
      sessionId: 'skill-direct-root-test',
      targetDir: root,
      cwd: root,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['user', 'extension', 'bundled'],
    });
    const manager = new SkillManager(config);

    expect(manager.getSkillsBaseDirs('project')).toEqual([
      path.join(root, '.qwen', 'skills'),
      path.join(root, '.agents', 'skills'),
    ]);
    const skills = await manager.listSkills({ level: 'project' });
    expect(skills.map((s) => s.name)).toEqual(['direct-project-skill']);
  });
});
