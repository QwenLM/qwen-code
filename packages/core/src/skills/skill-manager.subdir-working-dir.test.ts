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
import {
  SkillManager,
  resolveProjectSkillsAnchorRoot,
} from './skill-manager.js';
import { getProjectSkillsRoot } from './skill-paths.js';
import {
  stageSkillDirs,
  acceptPendingSkill,
} from '../memory/pending-skills.js';
import {
  getAutoSkillCuratorStatus,
  recordAutoSkillUsage,
} from './skill-curator.js';

function writeSkill(
  rootDir: string,
  providerDir: '.qwen' | '.agents',
  name: string,
  frontmatterExtra = '',
): string {
  const skillDir = path.join(rootDir, providerDir, 'skills', name);
  fs.mkdirSync(skillDir, { recursive: true });
  const filePath = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(
    filePath,
    `---\nname: ${name}\ndescription: Test skill ${name}\n${frontmatterExtra}---\n\nBody for ${name}.\n`,
    'utf8',
  );
  return filePath;
}

describe('SkillManager workspace anchor for subdirectory workingDir', () => {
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

  it('discovers workspace project skills from storageTargetDir when targetDir is a subdirectory', async () => {
    const wsRoot = createTempDir('qwen-skill-ws-');
    const subDir = path.join(wsRoot, 'sessions', 'sess-1');
    fs.mkdirSync(subDir, { recursive: true });

    writeSkill(wsRoot, '.qwen', 'workspace-qwen-skill');
    writeSkill(wsRoot, '.agents', 'workspace-agents-skill');
    writeSkill(subDir, '.qwen', 'subdir-only-skill');

    const config = new Config({
      sessionId: 'subdir-skill-discovery-test',
      targetDir: subDir,
      cwd: subDir,
      storageTargetDir: wsRoot,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });

    try {
      await config.initialize({
        skipLlmInitialization: true,
        skipMcpDiscovery: true,
        deferSkillWatching: true,
        deferBackgroundScans: true,
      });

      const skillManager = config.getSkillManager();
      expect(skillManager).not.toBeNull();

      const projectBaseDirs = skillManager!.getSkillsBaseDirs('project');
      expect(projectBaseDirs).toContain(path.join(wsRoot, '.qwen', 'skills'));
      expect(projectBaseDirs).toContain(path.join(wsRoot, '.agents', 'skills'));
      expect(projectBaseDirs).not.toContain(
        path.join(subDir, '.qwen', 'skills'),
      );

      const projectSkills = await skillManager!.listSkills({
        level: 'project',
      });
      expect(projectSkills.map((s) => s.name)).toEqual(
        expect.arrayContaining([
          'workspace-qwen-skill',
          'workspace-agents-skill',
        ]),
      );
      expect(projectSkills.map((s) => s.name)).not.toContain(
        'subdir-only-skill',
      );
    } finally {
      await config.shutdown();
    }
  });

  it('anchors SkillActivationRegistry on storageTargetDir for conditional project skills', async () => {
    const wsRoot = createTempDir('qwen-skill-act-');
    const subDir = path.join(wsRoot, 'sessions', 'sess-1');
    const srcDir = path.join(wsRoot, 'src');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    const appFile = path.join(srcDir, 'app.ts');
    fs.writeFileSync(appFile, 'export const ok = true;\n', 'utf8');

    writeSkill(wsRoot, '.qwen', 'src-ts-skill', 'paths:\n  - "src/**/*.ts"\n');

    const config = new Config({
      sessionId: 'subdir-skill-activation-test',
      targetDir: subDir,
      cwd: subDir,
      storageTargetDir: wsRoot,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });

    const skillManager = new SkillManager(config);
    await skillManager.refreshCache();

    const projectSkills = await skillManager.listSkills({ level: 'project' });
    const conditionalSkill = projectSkills.find(
      (s) => s.name === 'src-ts-skill',
    );
    expect(conditionalSkill).toBeDefined();
    expect(skillManager.isSkillActive(conditionalSkill!)).toBe(false);

    const activated = await skillManager.matchAndActivateByPath(appFile);
    expect(activated).toEqual(['src-ts-skill']);
    expect(skillManager.isSkillActive(conditionalSkill!)).toBe(true);
  });

  it('resolves relative activation inputs against the session directory, not the workspace anchor', async () => {
    const wsRoot = createTempDir('qwen-skill-rel-');
    const subDir = path.join(wsRoot, 'sessions', 'sess-1');
    fs.mkdirSync(path.join(subDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, 'src'), { recursive: true });
    const sessionFile = path.join(subDir, 'src', 'app.ts');
    const workspaceFile = path.join(wsRoot, 'src', 'app.ts');
    for (const file of [sessionFile, workspaceFile]) {
      fs.writeFileSync(file, 'export const ok = true;\n', 'utf8');
    }

    writeSkill(wsRoot, '.qwen', 'ws-src-skill', 'paths:\n  - "src/**/*.ts"\n');
    writeSkill(
      wsRoot,
      '.qwen',
      'session-src-skill',
      'paths:\n  - "sessions/**/*.ts"\n',
    );

    const config = new Config({
      sessionId: 'subdir-skill-relative-activation-test',
      targetDir: subDir,
      cwd: subDir,
      storageTargetDir: wsRoot,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });

    const skillManager = new SkillManager(config);
    await skillManager.refreshCache();

    // Tools that accept a relative path resolve it against the session
    // directory (`grep_search`); `edit` rejects relative paths outright.
    expect(await skillManager.matchAndActivateByPath('src/app.ts')).toEqual([
      'session-src-skill',
    ]);
    // The absolute spelling of a workspace file still reaches the workspace
    // skill, so the two spellings of one file cannot disagree.
    expect(await skillManager.matchAndActivateByPath(workspaceFile)).toEqual([
      'ws-src-skill',
    ]);
  });

  it('checks the home-directory guard against storageTargetDir rather than targetDir', async () => {
    const homeDir = os.homedir();
    const wsRoot = createTempDir('qwen-skill-home-guard-');
    writeSkill(wsRoot, '.qwen', 'workspace-skill');

    const homeAnchorConfig = new Config({
      sessionId: 'home-anchor-test',
      targetDir: wsRoot,
      cwd: wsRoot,
      storageTargetDir: homeDir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });
    const homeAnchorSkills = await new SkillManager(
      homeAnchorConfig,
    ).listSkills({ level: 'project' });
    expect(homeAnchorSkills).toEqual([]);

    const workspaceAnchorConfig = new Config({
      sessionId: 'workspace-anchor-from-home-test',
      targetDir: homeDir,
      cwd: homeDir,
      storageTargetDir: wsRoot,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });
    const workspaceAnchorSkills = await new SkillManager(
      workspaceAnchorConfig,
    ).listSkills({ level: 'project' });
    expect(workspaceAnchorSkills.map((s) => s.name)).toEqual([
      'workspace-skill',
    ]);
  });

  it('falls back to config.getProjectRoot() when storage is absent in partial config stubs', async () => {
    const wsRoot = createTempDir('qwen-skill-stub-');
    writeSkill(wsRoot, '.qwen', 'stub-skill');

    const partialConfig = {
      isSafeMode: () => false,
      getBareMode: () => false,
      getProjectRoot: () => wsRoot,
      getActiveExtensions: () => [],
      getDisabledSkillLevels: () => new Set(),
    } as unknown as Config;

    const skillManager = new SkillManager(partialConfig);
    expect(skillManager.getSkillsBaseDirs('project')).toContain(
      path.join(wsRoot, '.qwen', 'skills'),
    );
    const projectSkills = await skillManager.listSkills({ level: 'project' });
    expect(projectSkills.map((s) => s.name)).toEqual(['stub-skill']);
  });

  it('keeps auto-skill writers, staging, and curator aligned with SkillManager in subdirectory sessions', async () => {
    const wsRoot = createTempDir('qwen-skill-writer-consistency-');
    const sessionSubdir = path.join(wsRoot, 'sessions', 'sess-1');
    fs.mkdirSync(sessionSubdir, { recursive: true });

    const config = new Config({
      sessionId: 'writer-consistency-test',
      targetDir: sessionSubdir,
      cwd: sessionSubdir,
      storageTargetDir: wsRoot,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
    });

    const anchorRoot = resolveProjectSkillsAnchorRoot(config);
    expect(anchorRoot).toBe(wsRoot);

    // Simulate an auto-skill written under the canonical anchor root, then
    // staged for confirmation and accepted — the exact same subdirectory
    // session must discover it and track curator usage against the same root.
    const writtenDir = path.join(
      getProjectSkillsRoot(anchorRoot),
      'auto-skill-curated',
    );
    fs.mkdirSync(writtenDir, { recursive: true });
    const writtenFile = path.join(writtenDir, 'SKILL.md');
    fs.writeFileSync(
      writtenFile,
      '---\nname: auto-skill-curated\ndescription: Auto curated\nsource: auto-skill\n---\n\nBody.\n',
      'utf8',
    );

    const pending = await stageSkillDirs(
      [writtenFile],
      anchorRoot,
      new Set(),
      'task-1',
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.name).toBe('auto-skill-curated');

    await acceptPendingSkill(pending[0]!);

    const skillManager = new SkillManager(config);
    const discovered = await skillManager.listSkills({ level: 'project' });
    expect(discovered.map((s) => s.name)).toEqual(['auto-skill-curated']);

    await recordAutoSkillUsage(anchorRoot, discovered[0]!);
    const curatorStatus = await getAutoSkillCuratorStatus(anchorRoot);
    expect(curatorStatus.active.map((e) => e.directoryName)).toContain(
      'auto-skill-curated',
    );
  });
});
