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
import { LlmClient, SendMessageType } from '../core/client.js';
import {
  acceptPendingSkill,
  stageSkillDirs,
} from '../memory/pending-skills.js';
import { recordAutoSkillUsage } from './skill-curator.js';
import { SkillManager } from './skill-manager.js';
import {
  getPendingSkillsRoot,
  getProjectSkillsRoot,
  isConfigProjectSkillPath,
  resolveSkillProjectRoot,
} from './skill-paths.js';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: vi.fn(actual.homedir),
  };
});

describe('SkillManager workspace project root anchoring', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    const actualOs = await vi.importActual<typeof import('node:os')>('node:os');
    vi.mocked(os.homedir).mockImplementation(actualOs.homedir);
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
    );
    tempDirs.push(dir);
    return dir;
  }

  async function writeSkill(
    root: string,
    providerDir: string,
    name: string,
    extraFrontmatter = '',
    dirName = name,
  ): Promise<string> {
    const skillDir = path.join(root, providerDir, 'skills', dirName);
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(
      filePath,
      `---\nname: ${name}\ndescription: Skill ${name}\n${extraFrontmatter}---\nBody for ${name}\n`,
      'utf8',
    );
    return filePath;
  }

  it('discovers workspace project skills and activates both working-dir and workspace-relative paths when targetDir is a subdirectory of storageTargetDir', async () => {
    const root = await makeTempDir('qwen-skill-subdir-root-');
    const fakeHome = path.join(root, 'home');
    vi.mocked(os.homedir).mockReturnValue(fakeHome);
    vi.stubEnv('QWEN_HOME', path.join(fakeHome, '.qwen'));

    const workspaceRoot = path.join(root, 'workspace');
    const sessionSubdir = path.join(workspaceRoot, 'sessions', 'session-1');
    const sessionSrcFile = path.join(sessionSubdir, 'src', 'a.ts');
    const workspaceSharedFile = path.join(workspaceRoot, 'shared', 'util.ts');
    const workspaceSecretFile = path.join(
      workspaceRoot,
      'other-dir',
      'secret.ts',
    );
    const sessionLinkFile = path.join(sessionSubdir, 'link.ts');
    const workspaceLinkFile = path.join(workspaceRoot, 'link.ts');
    await fs.mkdir(path.dirname(sessionSrcFile), { recursive: true });
    await fs.mkdir(path.dirname(workspaceSharedFile), { recursive: true });
    await fs.mkdir(path.dirname(workspaceSecretFile), { recursive: true });
    await fs.writeFile(sessionSrcFile, 'export const a = 1;\n', 'utf8');
    await fs.writeFile(
      workspaceSharedFile,
      'export const shared = 1;\n',
      'utf8',
    );
    await fs.writeFile(
      workspaceSecretFile,
      'export const secret = 1;\n',
      'utf8',
    );
    await fs.writeFile(sessionLinkFile, 'export const plain = 1;\n', 'utf8');
    await fs.symlink(workspaceSecretFile, workspaceLinkFile);

    await writeSkill(workspaceRoot, '.qwen', 'workspace-qwen-skill');
    await writeSkill(workspaceRoot, '.agents', 'workspace-agent-skill');
    await writeSkill(
      workspaceRoot,
      '.qwen',
      'cwd-relative-glob',
      'paths:\n  - "src/**/*.ts"\n',
    );
    await writeSkill(
      workspaceRoot,
      '.qwen',
      'workspace-shared-glob',
      'paths:\n  - "shared/**/*.ts"\n',
    );
    await writeSkill(
      workspaceRoot,
      '.qwen',
      'session-prefixed-glob',
      'paths:\n  - "sessions/session-1/target.ts"\n',
    );
    await writeSkill(
      workspaceRoot,
      '.qwen',
      'secret-only-glob',
      'paths:\n  - "other-dir/**/*.ts"\n',
    );
    await writeSkill(
      fakeHome,
      '.qwen',
      'user-cwd-glob',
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
      disabledSkillLevels: ['extension', 'bundled'],
    });
    const manager = new SkillManager(config);

    expect(manager.getSkillsBaseDirs('project')).toEqual([
      path.join(workspaceRoot, '.qwen', 'skills'),
      path.join(workspaceRoot, '.agents', 'skills'),
    ]);

    const projectSkills = await manager.listSkills({ level: 'project' });
    const projectNames = projectSkills.map((s) => s.name).sort();
    expect(projectNames).toEqual([
      'cwd-relative-glob',
      'secret-only-glob',
      'session-prefixed-glob',
      'workspace-agent-skill',
      'workspace-qwen-skill',
      'workspace-shared-glob',
    ]);
    expect(projectNames).not.toContain('subdir-only-skill');

    await manager.refreshCache();

    // Touching a file under the session working directory activates BOTH
    // project-level and user-level `src/**/*.ts` skills.
    const activatedInSession =
      await manager.matchAndActivateByPath(sessionSrcFile);
    expect(activatedInSession.sort()).toEqual([
      'cwd-relative-glob',
      'user-cwd-glob',
    ]);

    // Relative paths resolve against the session working directory, never the
    // workspace root: `link.ts` resolves to `<sessionSubdir>/link.ts` (not the
    // `<workspaceRoot>/link.ts` symlink to `other-dir/secret.ts`), and
    // `target.ts` resolves to `<sessionSubdir>/target.ts`.
    expect(await manager.matchAndActivateByPath('link.ts')).toEqual([]);
    expect(await manager.matchAndActivateByPath('target.ts')).toEqual([
      'session-prefixed-glob',
    ]);

    // Touching a workspace-level file outside the session subdirectory still
    // activates workspace-scoped `paths:` globs.
    expect(await manager.matchAndActivateByPath(workspaceSharedFile)).toEqual([
      'workspace-shared-glob',
    ]);
  });

  it('keeps git worktree sessions anchored to their own worktree root for both default and custom worktree.root', async () => {
    const root = await makeTempDir('qwen-skill-worktree-root-');
    const repoRoot = path.join(root, 'repo');
    const defaultWorktree = path.join(repoRoot, '.qwen', 'worktrees', 't1');
    const customWorktree = path.join(repoRoot, 'custom-wt', 't2');
    await fs.mkdir(defaultWorktree, { recursive: true });
    await fs.mkdir(customWorktree, { recursive: true });

    await writeSkill(repoRoot, '.qwen', 'main-checkout-skill');
    await writeSkill(defaultWorktree, '.qwen', 'branch-only-skill');
    await writeSkill(customWorktree, '.qwen', 'custom-branch-skill');

    const defaultWtConfig = new Config({
      sessionId: 'skill-default-wt-test',
      targetDir: defaultWorktree,
      storageTargetDir: repoRoot,
      cwd: defaultWorktree,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['user', 'extension', 'bundled'],
    });
    const defaultWtManager = new SkillManager(defaultWtConfig);
    expect(resolveSkillProjectRoot(defaultWtConfig)).toBe(defaultWorktree);
    expect(defaultWtManager.getSkillsBaseDirs('project')).toEqual([
      path.join(defaultWorktree, '.qwen', 'skills'),
      path.join(defaultWorktree, '.agents', 'skills'),
    ]);
    expect(
      (await defaultWtManager.listSkills({ level: 'project' })).map(
        (s) => s.name,
      ),
    ).toEqual(['branch-only-skill']);

    const customWtConfig = new Config({
      sessionId: 'skill-custom-wt-test',
      targetDir: customWorktree,
      storageTargetDir: repoRoot,
      cwd: customWorktree,
      worktree: { root: 'custom-wt' },
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['user', 'extension', 'bundled'],
    });
    const customWtManager = new SkillManager(customWtConfig);
    expect(resolveSkillProjectRoot(customWtConfig)).toBe(customWorktree);
    expect(customWtManager.getSkillsBaseDirs('project')).toEqual([
      path.join(customWorktree, '.qwen', 'skills'),
      path.join(customWorktree, '.agents', 'skills'),
    ]);
    expect(
      (await customWtManager.listSkills({ level: 'project' })).map(
        (s) => s.name,
      ),
    ).toEqual(['custom-branch-skill']);
  });

  it('unifies write-side auto-skill staging, acceptance, usage recording, and path detection with SkillManager discovery', async () => {
    const root = await makeTempDir('qwen-skill-write-parity-');
    const workspaceRoot = path.join(root, 'workspace');
    const sessionSubdir = path.join(workspaceRoot, 'sessions', 'session-1');
    await fs.mkdir(sessionSubdir, { recursive: true });

    const config = new Config({
      sessionId: 'skill-write-parity-test',
      targetDir: sessionSubdir,
      storageTargetDir: workspaceRoot,
      cwd: sessionSubdir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['user', 'extension', 'bundled'],
    });
    const manager = new SkillManager(config);
    const skillProjectRoot = resolveSkillProjectRoot(config);
    const skillsRoot = getProjectSkillsRoot(skillProjectRoot);
    const pendingRoot = getPendingSkillsRoot(skillProjectRoot);

    expect(manager.getSkillsBaseDirs('project')).toContain(skillsRoot);
    expect(path.dirname(pendingRoot)).toBe(path.dirname(skillsRoot));
    expect(pendingRoot.startsWith(skillsRoot + path.sep)).toBe(false);

    const writtenSkillPath = await writeSkill(
      skillProjectRoot,
      '.qwen',
      'promoted-auto',
      'source: auto-skill\n',
      'auto-skill-promoted-auto',
    );
    expect(isConfigProjectSkillPath(writtenSkillPath, config)).toBe(true);
    expect(
      isConfigProjectSkillPath(
        path.join(sessionSubdir, '.qwen', 'skills', 'x', 'SKILL.md'),
        config,
      ),
    ).toBe(false);
    expect(
      isConfigProjectSkillPath(
        path.join('.qwen', 'skills', 'x', 'SKILL.md'),
        config,
      ),
    ).toBe(false);

    const staged = await stageSkillDirs(
      [writtenSkillPath],
      skillProjectRoot,
      new Set(),
      'task-1',
    );
    expect(staged).toHaveLength(1);
    expect(
      staged[0].stagedManifestPath.startsWith(pendingRoot + path.sep),
    ).toBe(true);
    await manager.refreshCache();
    expect(await manager.listSkills({ level: 'project' })).toEqual([]);

    await acceptPendingSkill(staged[0]);
    await manager.refreshCache();
    const listed = await manager.listSkills({ level: 'project' });
    expect(listed.map((s) => s.name)).toEqual(['promoted-auto']);

    expect(await recordAutoSkillUsage(skillProjectRoot, listed[0])).toBe(true);

    // LlmClient skill-review scheduling and modified-skill detection must also
    // resolve against the workspace skill project root.
    const autoSkillConfig = new Config({
      sessionId: 'skill-client-parity-test',
      targetDir: sessionSubdir,
      storageTargetDir: workspaceRoot,
      cwd: sessionSubdir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      enableAutoSkill: true,
    });
    const client = new LlmClient(autoSkillConfig);
    vi.spyOn(autoSkillConfig, 'getManagedAutoMemoryEnabled').mockReturnValue(
      false,
    );
    const scheduleSpy = vi
      .spyOn(autoSkillConfig.getMemoryManager(), 'scheduleSkillReview')
      .mockReturnValue({ status: 'skipped', skippedReason: 'below_threshold' });
    vi.spyOn(
      client as unknown as { getHistoryShallow: () => unknown[] },
      'getHistoryShallow',
    ).mockReturnValue([]);

    client.recordCompletedToolCall('write_file', {
      file_path: path.join(
        sessionSubdir,
        '.qwen',
        'skills',
        'ignored',
        'SKILL.md',
      ),
    });
    (
      client as unknown as {
        runManagedAutoMemoryBackgroundTasks: (t: SendMessageType) => void;
      }
    ).runManagedAutoMemoryBackgroundTasks(SendMessageType.UserQuery);
    expect(scheduleSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectRoot: workspaceRoot,
        skillsModified: false,
      }),
    );

    client.recordCompletedToolCall('write_file', {
      file_path: writtenSkillPath,
    });
    (
      client as unknown as {
        runManagedAutoMemoryBackgroundTasks: (t: SendMessageType) => void;
      }
    ).runManagedAutoMemoryBackgroundTasks(SendMessageType.UserQuery);
    expect(scheduleSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectRoot: workspaceRoot,
        skillsModified: true,
      }),
    );
  });

  it('preserves working-directory project skills when storageTargetDir is the user home directory without duplicating user skills', async () => {
    const root = await makeTempDir('qwen-skill-home-anchor-');
    const fakeHome = path.join(root, 'home');
    const projectDir = path.join(fakeHome, 'projects', 'foo');
    await fs.mkdir(projectDir, { recursive: true });
    vi.mocked(os.homedir).mockReturnValue(fakeHome);
    vi.stubEnv('QWEN_HOME', path.join(fakeHome, '.qwen'));

    await writeSkill(fakeHome, '.qwen', 'user-level-skill');
    await writeSkill(projectDir, '.qwen', 'project-own-skill');

    const config = new Config({
      sessionId: 'skill-home-storage-root-test',
      targetDir: projectDir,
      storageTargetDir: fakeHome,
      cwd: projectDir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['extension', 'bundled'],
    });
    const manager = new SkillManager(config);

    expect(manager.getSkillsBaseDirs('project')).toEqual([
      path.join(projectDir, '.qwen', 'skills'),
      path.join(projectDir, '.agents', 'skills'),
    ]);
    expect(
      (await manager.listSkills({ level: 'project' })).map((s) => s.name),
    ).toEqual(['project-own-skill']);
    expect(
      (await manager.listSkills({ level: 'user' })).map((s) => s.name),
    ).toEqual(['user-level-skill']);

    // When the session itself is rooted at $HOME, project-level skills remain
    // skipped to avoid duplicating ~/.qwen/skills.
    const homeSessionConfig = new Config({
      sessionId: 'skill-home-direct-test',
      targetDir: fakeHome,
      storageTargetDir: fakeHome,
      cwd: fakeHome,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['user', 'extension', 'bundled'],
    });
    const homeManager = new SkillManager(homeSessionConfig);
    const loadSpy = vi.spyOn(homeManager, 'loadSkillsFromDir');
    expect(await homeManager.listSkills({ level: 'project' })).toEqual([]);
    expect(loadSpy).not.toHaveBeenCalled();
  });

  it('continues using targetDir when storageTargetDir is not set', async () => {
    const root = await makeTempDir('qwen-skill-direct-root-');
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
    expect(
      (await manager.listSkills({ level: 'project' })).map((s) => s.name),
    ).toEqual(['direct-project-skill']);
  });
});
