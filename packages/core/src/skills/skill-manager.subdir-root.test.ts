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
import { SkillTool } from '../tools/skill.js';
import {
  getAutoSkillCuratorStatus,
  recordAutoSkillUsage,
} from './skill-curator.js';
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
    await writeSkill(
      fakeHome,
      '.qwen',
      'user-outside-session-glob',
      'paths:\n  - "other-dir/**/*.ts"\n',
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
    // activates workspace-scoped project `paths:` globs, but must NOT activate
    // user-level skills whose globs are scoped to the session working dir.
    expect(await manager.matchAndActivateByPath(workspaceSharedFile)).toEqual([
      'workspace-shared-glob',
    ]);
    expect(await manager.matchAndActivateByPath(workspaceSecretFile)).toEqual([
      'secret-only-glob',
    ]);

    // Project watchers anchor on the workspace root's `.qwen/skills` dir rather
    // than the session subdirectory.
    const watchedPaths: string[] = [];
    const watchingManager = new SkillManager(config, (targetPath) => {
      watchedPaths.push(targetPath);
      return { release: vi.fn() };
    });
    await watchingManager.startWatching();
    expect(watchedPaths).toContain(path.join(workspaceRoot, '.qwen', 'skills'));
    expect(watchedPaths).not.toContain(
      path.join(sessionSubdir, '.qwen', 'skills'),
    );
    watchingManager.stopWatching();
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

    // A session inside a subdirectory of a worktree anchors to the worktree
    // root (not the nested subdir and not the main checkout), on both read and
    // write paths.
    const worktreeSubdir = path.join(defaultWorktree, 'packages', 'app');
    await fs.mkdir(worktreeSubdir, { recursive: true });
    const wtSubdirConfig = new Config({
      sessionId: 'skill-wt-subdir-test',
      targetDir: worktreeSubdir,
      storageTargetDir: repoRoot,
      cwd: worktreeSubdir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      enableAutoSkill: true,
      disabledSkillLevels: ['user', 'extension', 'bundled'],
    });
    const wtSubdirManager = new SkillManager(wtSubdirConfig);
    expect(resolveSkillProjectRoot(wtSubdirConfig)).toBe(defaultWorktree);
    expect(
      (await wtSubdirManager.listSkills({ level: 'project' })).map(
        (s) => s.name,
      ),
    ).toEqual(['branch-only-skill']);
    expect(
      isConfigProjectSkillPath(
        path.join(
          defaultWorktree,
          '.qwen',
          'skills',
          'branch-only-skill',
          'SKILL.md',
        ),
        wtSubdirConfig,
      ),
    ).toBe(true);
    expect(
      isConfigProjectSkillPath(
        path.join(
          repoRoot,
          '.qwen',
          'skills',
          'main-checkout-skill',
          'SKILL.md',
        ),
        wtSubdirConfig,
      ),
    ).toBe(false);

    const wtClient = new LlmClient(wtSubdirConfig);
    vi.spyOn(wtSubdirConfig, 'getManagedAutoMemoryEnabled').mockReturnValue(
      false,
    );
    const wtScheduleSpy = vi
      .spyOn(wtSubdirConfig.getMemoryManager(), 'scheduleSkillReview')
      .mockReturnValue({ status: 'skipped', skippedReason: 'below_threshold' });
    vi.spyOn(
      wtClient as unknown as { getHistoryShallow: () => unknown[] },
      'getHistoryShallow',
    ).mockReturnValue([]);
    (
      wtClient as unknown as {
        runManagedAutoMemoryBackgroundTasks: (t: SendMessageType) => void;
      }
    ).runManagedAutoMemoryBackgroundTasks(SendMessageType.UserQuery);
    expect(wtScheduleSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectRoot: defaultWorktree }),
    );

    // A custom `worktree.root` nested inside `.qwen/worktrees` must take
    // precedence over the default root so it resolves to the actual worktree
    // rather than its parent container directory.
    const nestedCustomWorktree = path.join(
      repoRoot,
      '.qwen',
      'worktrees',
      'team',
      't3',
    );
    const nestedCustomSubdir = path.join(
      nestedCustomWorktree,
      'packages',
      'app',
    );
    await fs.mkdir(nestedCustomSubdir, { recursive: true });
    await writeSkill(nestedCustomWorktree, '.qwen', 'team-branch-skill');

    for (const targetDir of [nestedCustomWorktree, nestedCustomSubdir]) {
      const nestedCfg = new Config({
        sessionId: 'skill-nested-custom-wt-test',
        targetDir,
        storageTargetDir: repoRoot,
        cwd: targetDir,
        worktree: { root: '.qwen/worktrees/team' },
        debugMode: false,
        model: 'test-model',
        trustedFolder: true,
        disabledSkillLevels: ['user', 'extension', 'bundled'],
      });
      const nestedManager = new SkillManager(nestedCfg);
      expect(resolveSkillProjectRoot(nestedCfg)).toBe(nestedCustomWorktree);
      expect(
        (await nestedManager.listSkills({ level: 'project' })).map(
          (s) => s.name,
        ),
      ).toEqual(['team-branch-skill']);
    }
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

    // Invoking the discovered auto-skill through SkillTool records usage under
    // the workspace root rather than the session subdirectory.
    vi.spyOn(config, 'getSkillManager').mockReturnValue(manager);
    const skillTool = new SkillTool(config);
    await skillTool.refreshSkills();
    const invocation = skillTool.build({ skill: 'promoted-auto' });
    await invocation.execute(new AbortController().signal);
    await vi.waitFor(async () => {
      const workspaceStatus = await getAutoSkillCuratorStatus(workspaceRoot);
      expect(
        workspaceStatus.active.find((e) => e.skillName === 'promoted-auto')
          ?.useCount,
      ).toBe(2);
    });
    const subdirStatus = await getAutoSkillCuratorStatus(sessionSubdir);
    expect(subdirStatus.active).toEqual([]);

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

    // When storageTargetDir is the parent of a custom QWEN_HOME (distinct from
    // os.homedir()), project skills still stay scoped to the working directory
    // and global skills are not duplicated at project level.
    const otherHome = path.join(root, 'unrelated-home');
    const customGlobalParent = path.join(root, 'custom-global-parent');
    const customProjectDir = path.join(customGlobalParent, 'projects', 'bar');
    await fs.mkdir(otherHome, { recursive: true });
    await fs.mkdir(customProjectDir, { recursive: true });
    vi.mocked(os.homedir).mockReturnValue(otherHome);
    vi.stubEnv('QWEN_HOME', path.join(customGlobalParent, '.qwen'));
    await writeSkill(customGlobalParent, '.qwen', 'global-only-skill');
    await writeSkill(customProjectDir, '.qwen', 'bar-project-skill');

    const customGlobalConfig = new Config({
      sessionId: 'skill-custom-qwen-home-test',
      targetDir: customProjectDir,
      storageTargetDir: customGlobalParent,
      cwd: customProjectDir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['extension', 'bundled'],
    });
    const customGlobalManager = new SkillManager(customGlobalConfig);
    expect(resolveSkillProjectRoot(customGlobalConfig)).toBe(customProjectDir);
    expect(
      (await customGlobalManager.listSkills({ level: 'project' })).map(
        (s) => s.name,
      ),
    ).toEqual(['bar-project-skill']);
    expect(
      (await customGlobalManager.listSkills({ level: 'user' })).map(
        (s) => s.name,
      ),
    ).toEqual(['global-only-skill']);
  });

  it('keeps working-directory project skills when targetDir lies outside storageTargetDir', async () => {
    const root = await makeTempDir('qwen-skill-outside-storage-');
    const storageRoot = path.join(root, 'storage-root');
    const outsideTarget = path.join(root, 'other-project');
    await fs.mkdir(storageRoot, { recursive: true });
    await fs.mkdir(outsideTarget, { recursive: true });
    await writeSkill(storageRoot, '.qwen', 'storage-only-skill');
    await writeSkill(outsideTarget, '.qwen', 'outside-project-skill');

    const config = new Config({
      sessionId: 'skill-outside-storage-test',
      targetDir: outsideTarget,
      storageTargetDir: storageRoot,
      cwd: outsideTarget,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      disabledSkillLevels: ['user', 'extension', 'bundled'],
    });
    const manager = new SkillManager(config);
    expect(resolveSkillProjectRoot(config)).toBe(outsideTarget);
    expect(
      (await manager.listSkills({ level: 'project' })).map((s) => s.name),
    ).toEqual(['outside-project-skill']);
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
