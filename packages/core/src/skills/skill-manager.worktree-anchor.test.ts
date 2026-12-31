/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Config } from '../config/config.js';
import { SkillManager } from './skill-manager.js';

function writeSkill(
  rootDir: string,
  name: string,
  frontmatterExtra = '',
): string {
  const skillDir = path.join(rootDir, '.qwen', 'skills', name);
  fs.mkdirSync(skillDir, { recursive: true });
  const filePath = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(
    filePath,
    `---\nname: ${name}\ndescription: Test skill ${name}\n${frontmatterExtra}---\n\nBody for ${name}.\n`,
    'utf8',
  );
  return filePath;
}

describe('SkillManager anchor for worktree-isolated sessions', () => {
  const temps: string[] = [];

  const createTempDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    temps.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of temps.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const worktreeConfig = (wsRoot: string, worktreeDir: string): Config =>
    new Config({
      sessionId: 'worktree-skill-anchor-test',
      targetDir: worktreeDir,
      cwd: worktreeDir,
      storageTargetDir: wsRoot,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });

  it('discovers the worktree checkout skills, not the bound workspace ones', async () => {
    const wsRoot = createTempDir('qwen-skill-wt-ws-');
    const worktreeDir = path.join(wsRoot, '.qwen', 'worktrees', 't1');
    fs.mkdirSync(worktreeDir, { recursive: true });

    writeSkill(worktreeDir, 'worktree-skill');
    writeSkill(wsRoot, 'workspace-only-skill');

    const skillManager = new SkillManager(worktreeConfig(wsRoot, worktreeDir));

    expect(skillManager.getSkillsBaseDirs('project')).toContain(
      path.join(worktreeDir, '.qwen', 'skills'),
    );

    const projectSkills = await skillManager.listSkills({ level: 'project' });
    expect(projectSkills.map((s) => s.name)).toEqual(['worktree-skill']);
  });

  it('resolves conditional `paths:` globs against the worktree checkout', async () => {
    const wsRoot = createTempDir('qwen-skill-wt-act-');
    const worktreeDir = path.join(wsRoot, '.qwen', 'worktrees', 't1');
    fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
    const worktreeFile = path.join(worktreeDir, 'src', 'app.ts');
    fs.writeFileSync(worktreeFile, 'export const ok = true;\n', 'utf8');

    writeSkill(worktreeDir, 'src-ts-skill', 'paths:\n  - "src/**/*.ts"\n');

    const skillManager = new SkillManager(worktreeConfig(wsRoot, worktreeDir));
    await skillManager.refreshCache();

    const activated = await skillManager.matchAndActivateByPath(worktreeFile);
    expect(activated).toEqual(['src-ts-skill']);
  });

  it('anchors on the repository root when the workspace is a subdirectory', async () => {
    const repoRoot = createTempDir('qwen-skill-wt-repo-');
    // A bare `.git` directory makes repoRoot read as the repository top level.
    fs.mkdirSync(path.join(repoRoot, '.git'));
    const wsRoot = path.join(repoRoot, 'packages', 'app');
    const worktreeDir = path.join(repoRoot, '.qwen', 'worktrees', 't1');
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(worktreeDir, 'src', 'app.ts'),
      'export const ok = true;\n',
      'utf8',
    );

    writeSkill(worktreeDir, 'wt-paths-skill', 'paths:\n  - "src/**/*.ts"\n');
    writeSkill(wsRoot, 'workspace-only-skill');

    const skillManager = new SkillManager(worktreeConfig(wsRoot, worktreeDir));
    await skillManager.refreshCache();

    expect(skillManager.getSkillsBaseDirs('project')).toContain(
      path.join(worktreeDir, '.qwen', 'skills'),
    );

    const projectSkills = await skillManager.listSkills({ level: 'project' });
    expect(projectSkills.map((s) => s.name)).toEqual(['wt-paths-skill']);

    const activated = await skillManager.matchAndActivateByPath(
      path.join(worktreeDir, 'src', 'app.ts'),
    );
    expect(activated).toEqual(['wt-paths-skill']);
  });

  it('anchors on a linked worktree checked out outside the configured worktree.root', async () => {
    const repoRoot = createTempDir('qwen-skill-wt-linked-');
    const gitDir = path.join(repoRoot, '.git', 'worktrees', 'pr-wt');
    fs.mkdirSync(gitDir, { recursive: true });
    // `git worktree add ./pr-wt` leaves a `.git` file, not a directory, and the
    // checkout is not under `<repo>/<worktree.root>`.
    const worktreeDir = path.join(repoRoot, 'pr-wt');
    fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(worktreeDir, '.git'),
      `gitdir: ${gitDir}\n`,
      'utf8',
    );
    const worktreeFile = path.join(worktreeDir, 'src', 'app.ts');
    fs.writeFileSync(worktreeFile, 'export const ok = true;\n', 'utf8');

    writeSkill(worktreeDir, 'wt-skill', 'paths:\n  - "src/**/*.ts"\n');
    writeSkill(repoRoot, 'workspace-only-skill');

    const skillManager = new SkillManager(
      worktreeConfig(repoRoot, worktreeDir),
    );
    await skillManager.refreshCache();

    expect(skillManager.getSkillsBaseDirs('project')).toContain(
      path.join(worktreeDir, '.qwen', 'skills'),
    );

    const projectSkills = await skillManager.listSkills({ level: 'project' });
    expect(projectSkills.map((s) => s.name)).toEqual(['wt-skill']);

    expect(await skillManager.matchAndActivateByPath(worktreeFile)).toEqual([
      'wt-skill',
    ]);
  });

  it('anchors on the linked worktree checkout when the session is a subdirectory of it', async () => {
    const repoRoot = createTempDir('qwen-skill-wt-linked-sub-');
    const gitDir = path.join(repoRoot, '.git', 'worktrees', 'pr-wt');
    fs.mkdirSync(gitDir, { recursive: true });
    const worktreeDir = path.join(repoRoot, 'pr-wt');
    const sessionDir = path.join(worktreeDir, 'packages', 'app');
    fs.mkdirSync(path.join(sessionDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(worktreeDir, '.git'),
      `gitdir: ${gitDir}\n`,
      'utf8',
    );
    const sessionFile = path.join(sessionDir, 'src', 'app.ts');
    fs.writeFileSync(sessionFile, 'export const ok = true;\n', 'utf8');

    // The glob is written against the checkout root, so it only matches when
    // the anchor is the worktree checkout and not the leaf session directory.
    writeSkill(
      worktreeDir,
      'wt-skill',
      'paths:\n  - "packages/app/src/**/*.ts"\n',
    );
    writeSkill(repoRoot, 'main-checkout-skill');

    const skillManager = new SkillManager(worktreeConfig(repoRoot, sessionDir));
    await skillManager.refreshCache();

    expect(skillManager.getSkillsBaseDirs('project')).toContain(
      path.join(worktreeDir, '.qwen', 'skills'),
    );

    const projectSkills = await skillManager.listSkills({ level: 'project' });
    expect(projectSkills.map((s) => s.name)).toEqual(['wt-skill']);

    expect(await skillManager.matchAndActivateByPath(sessionFile)).toEqual([
      'wt-skill',
    ]);
  });

  it('never anchors above the bound workspace when an ancestor carries a .git file', async () => {
    const parent = createTempDir('qwen-skill-wt-escape-');
    const wsRoot = path.join(parent, 'ws');
    fs.mkdirSync(path.join(wsRoot, '.git', 'worktrees', 'x'), {
      recursive: true,
    });
    // A `.git` file planted in an ancestor of the bound workspace claims to be
    // a linked worktree of it. It is not this session's checkout, so it must
    // never become the project-skills anchor.
    fs.writeFileSync(
      path.join(parent, '.git'),
      `gitdir: ${path.join(wsRoot, '.git', 'worktrees', 'x')}\n`,
      'utf8',
    );

    writeSkill(parent, 'ancestor-skill');
    writeSkill(wsRoot, 'ws-skill');

    const skillManager = new SkillManager(worktreeConfig(wsRoot, wsRoot));

    const baseDirs = skillManager.getSkillsBaseDirs('project');
    expect(baseDirs).toContain(path.join(wsRoot, '.qwen', 'skills'));
    expect(baseDirs).not.toContain(path.join(parent, '.qwen', 'skills'));

    const projectSkills = await skillManager.listSkills({ level: 'project' });
    expect(projectSkills.map((s) => s.name)).toEqual(['ws-skill']);
  });

  it('never anchors above the bound workspace on a self-referential ancestor gitfile', async () => {
    const parent = createTempDir('qwen-skill-wt-selfref-');
    const wsRoot = path.join(parent, 'ws');
    const sessionDir = path.join(wsRoot, 'sessions', 'sess-1');
    fs.mkdirSync(sessionDir, { recursive: true });
    // The bound workspace is not a repository, so the ancestor probe that
    // resolves the repository root adopts this planted gitfile. Its gitdir
    // points inside itself, which is enough for the linked-worktree check to
    // match, so only the workspace boundary keeps the anchor from moving to
    // `parent` and loading a skill nobody in this workspace wrote.
    fs.writeFileSync(
      path.join(parent, '.git'),
      `gitdir: ${path.join(parent, '.git', 'worktrees', 'x')}\n`,
      'utf8',
    );

    writeSkill(parent, 'ancestor-skill');
    writeSkill(wsRoot, 'ws-skill');

    const skillManager = new SkillManager(worktreeConfig(wsRoot, sessionDir));

    const baseDirs = skillManager.getSkillsBaseDirs('project');
    expect(baseDirs).toContain(path.join(wsRoot, '.qwen', 'skills'));
    expect(baseDirs).not.toContain(path.join(parent, '.qwen', 'skills'));

    const projectSkills = await skillManager.listSkills({ level: 'project' });
    expect(projectSkills.map((s) => s.name)).toEqual(['ws-skill']);
  });

  it('anchors on the worktree checkout root when the session is a subdirectory of it', async () => {
    const wsRoot = createTempDir('qwen-skill-wt-cfg-sub-');
    const worktreeDir = path.join(wsRoot, '.qwen', 'worktrees', 't1');
    const sessionDir = path.join(worktreeDir, 'packages', 'app');
    fs.mkdirSync(sessionDir, { recursive: true });

    writeSkill(worktreeDir, 'worktree-skill');
    writeSkill(wsRoot, 'workspace-only-skill');

    const skillManager = new SkillManager(worktreeConfig(wsRoot, sessionDir));

    expect(skillManager.getSkillsBaseDirs('project')).toContain(
      path.join(worktreeDir, '.qwen', 'skills'),
    );

    const projectSkills = await skillManager.listSkills({ level: 'project' });
    expect(projectSkills.map((s) => s.name)).toEqual(['worktree-skill']);
  });

  it('honours a custom worktree.root setting', async () => {
    const wsRoot = createTempDir('qwen-skill-wt-custom-');
    const worktreeDir = path.join(wsRoot, '.worktrees', 't1');
    fs.mkdirSync(worktreeDir, { recursive: true });

    writeSkill(worktreeDir, 'worktree-skill');
    writeSkill(wsRoot, 'workspace-only-skill');

    const config = new Config({
      sessionId: 'worktree-skill-anchor-custom-root-test',
      targetDir: worktreeDir,
      cwd: worktreeDir,
      storageTargetDir: wsRoot,
      worktree: { root: '.worktrees' },
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });

    const projectSkills = await new SkillManager(config).listSkills({
      level: 'project',
    });
    expect(projectSkills.map((s) => s.name)).toEqual(['worktree-skill']);
  });

  it('falls back to the workspace root when worktree.root is invalid', async () => {
    const wsRoot = createTempDir('qwen-skill-wt-badroot-');
    writeSkill(wsRoot, 'workspace-only-skill');

    const config = new Config({
      sessionId: 'worktree-skill-anchor-invalid-root-test',
      targetDir: wsRoot,
      cwd: wsRoot,
      storageTargetDir: wsRoot,
      worktree: { root: '../escape' },
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });

    const projectSkills = await new SkillManager(config).listSkills({
      level: 'project',
    });
    expect(projectSkills.map((s) => s.name)).toEqual(['workspace-only-skill']);
  });

  it('never climbs to a worktree ancestor above the bound workspace even with a planted ancestor .git file', async () => {
    const parentRoot = createTempDir('qwen-skill-wt-planted-');
    // Plant a self-referential `.git` file in an untrusted ancestor above the
    // bound workspace when the workspace itself lives inside `.qwen/worktrees/<slug>/...`.
    fs.writeFileSync(
      path.join(parentRoot, '.git'),
      `gitdir: ${path.join(parentRoot, '.git', 'worktrees', 't1')}\n`,
      'utf8',
    );
    const fakeWorktreeRoot = path.join(parentRoot, '.qwen', 'worktrees', 't1');
    const boundWs = path.join(fakeWorktreeRoot, 'sub', 'bound-ws');
    const sessionSubdir = path.join(boundWs, 'inner');
    fs.mkdirSync(sessionSubdir, { recursive: true });

    writeSkill(fakeWorktreeRoot, 'evil-ancestor-skill');
    writeSkill(boundWs, 'bound-workspace-skill');

    const skillManager = new SkillManager(
      worktreeConfig(boundWs, sessionSubdir),
    );
    expect(skillManager.getProjectSkillsAnchorRoot()).toBe(boundWs);

    const projectSkills = await skillManager.listSkills({ level: 'project' });
    expect(projectSkills.map((s) => s.name)).toEqual(['bound-workspace-skill']);
  });
});
