/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ENV_CLI_HOME,
  WORKFLOWS_DISABLE_ENV,
  getProjectWorkflowsDir,
  Storage,
  type ManagedSkillResource,
} from '@qwen-code/core';
import { SettingsService, SettingScope } from '@qwen-code/resource';
import * as flagSettings from '../config/flagSettings.js';
import type { CommandSettings } from '../config/createCliSettingsService.js';
import { discoverSkillManagementIdentities } from './skillManagementDiscovery.js';

vi.mock('@qwen-code/core/plugin-management', () => ({
  createCorePluginManager: () => ({
    loadSessionPlugins: async () => ({ plugins: [] }),
  }),
}));

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const settings = {
  isTrusted: false,
  flag: { settings: {} },
  forScope: () => ({ readOnly: true }),
  merged: { skills: {}, permissions: {} },
} as unknown as CommandSettings;

describe('management skill discovery', () => {
  it('includes built-in and project workflow definitions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-management-workflows-'));
    roots.push(root);
    const directory = getProjectWorkflowsDir(root);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'audit.js'),
      'export const meta = { name: "audit", description: "Audit the project" }; return 42;',
    );
    const trusted = {
      ...settings,
      isTrusted: true,
      forScope: (scope: SettingScope) => ({
        readOnly: scope !== SettingScope.Project,
      }),
    } as unknown as CommandSettings;
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const identities = await discoverSkillManagementIdentities(trusted);
    expect(identities.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['audit', 'deep-research']),
    );
    vi.stubEnv(WORKFLOWS_DISABLE_ENV, 'true');
    const disabled = await discoverSkillManagementIdentities(trusted);
    const names = disabled.map((entry) => entry.name);
    expect(names).not.toContain('audit');
    expect(names).not.toContain('deep-research');
    expect(names).not.toContain('workflow-authoring');
    expect(names).toContain('simplify');
  });

  it('expands a home-relative additional directory using the session path rules', async () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-management-home-'));
    roots.push(root);
    vi.stubEnv(ENV_CLI_HOME, root);
    const directory = join(
      new Storage(join(root, 'shared')).getProjectSkillsDir(),
      'review',
    );
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'SKILL.md'),
      '---\nname: review\ndescription: Review shared code\n---\nReview the code.',
    );
    const trusted = {
      ...settings,
      isTrusted: true,
      forScope: (scope: SettingScope) => ({
        readOnly: scope !== SettingScope.Project,
      }),
      merged: {
        skills: {},
        permissions: { additionalDirectories: ['~/shared'] },
      },
    } as unknown as CommandSettings;
    const fromFlag = join(
      new Storage(join(root, 'flag')).getProjectSkillsDir(),
      'flag-review',
    );
    mkdirSync(fromFlag, { recursive: true });
    writeFileSync(
      join(fromFlag, 'SKILL.md'),
      '---\nname: flag-review\ndescription: A skill from the CLI directory\ndisable-model-invocation: true\n---\nReview the code.',
    );
    const identities = await discoverSkillManagementIdentities(trusted, {
      addDirs: ['~/flag'],
    });
    expect(identities).toContainEqual(
      expect.objectContaining({
        name: 'flag-review',
        disableModelInvocation: true,
      }),
    );
    expect(identities).toContainEqual(
      expect.objectContaining({
        name: 'review',
        source: 'project',
        location: join(realpathSync(directory), 'SKILL.md'),
      }),
    );
  });

  it('discovers added roots from HOME without loading HOME as a project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-management-home-source-'));
    roots.push(root);
    const home = join(root, 'home');
    const shared = join(root, 'shared');
    const userConfigDir = join(root, 'config');
    for (const [directory, name] of [
      [home, 'home-project'],
      [shared, 'shared-locked'],
    ]) {
      const skillDir = join(new Storage(directory).getProjectSkillsDir(), name);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Test skill\ndisable-model-invocation: true\n---\nBody.`,
      );
    }
    mkdirSync(userConfigDir);
    vi.spyOn(process, 'cwd').mockReturnValue(home);
    const sources = vi.spyOn(flagSettings, 'eagerParseSettingSourcesFlag');
    const service = new SettingsService(undefined, {
      homeDir: home,
      resolveTrust: () => true,
    });
    try {
      service.initialize({ userConfigDir });
      sources.mockReturnValue(['project']);
      const project = service.resolve({
        projectPath: home,
        sources: ['project'],
      });
      const opts = { addDirs: [shared, home] };
      expect(project.forScope(SettingScope.Project).readOnly).toBe(true);
      const discovered = await discoverSkillManagementIdentities(project, opts);
      expect(discovered).toContainEqual(
        expect.objectContaining({
          name: 'shared-locked',
          disableModelInvocation: true,
        }),
      );
      expect(discovered.map((skill) => skill.name)).not.toContain(
        'home-project',
      );

      sources.mockReturnValue(['local']);
      const local = service.resolve({ projectPath: home, sources: ['local'] });
      const excluded = await discoverSkillManagementIdentities(local, opts);
      expect(excluded.map((skill) => skill.name)).not.toContain(
        'shared-locked',
      );
    } finally {
      await service.dispose();
    }
  });

  it('preserves the Provider identity of a skill symlinked into a lower precedence directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-management-symlink-'));
    roots.push(root);
    const storage = new Storage(root);
    const canonical = join(storage.getProjectSkillsDir(), 'review');
    const alternateRoot = storage.getProjectAgentSkillsDir();
    mkdirSync(canonical, { recursive: true });
    mkdirSync(alternateRoot, { recursive: true });
    writeFileSync(
      join(canonical, 'SKILL.md'),
      '---\nname: review\ndescription: Review shared code\n---\nReview the code.',
    );
    symlinkSync(canonical, join(alternateRoot, 'review-alias'), 'junction');
    const trusted = {
      ...settings,
      isTrusted: true,
      forScope: (scope: SettingScope) => ({
        readOnly: scope !== SettingScope.Project,
        settings: { skills: { loadFromAgentsDirectory: true } },
      }),
    } as unknown as CommandSettings;
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const identities = await discoverSkillManagementIdentities(trusted);
    expect(
      identities.filter((entry) => entry.name.startsWith('review')),
    ).toEqual([
      expect.objectContaining({
        name: 'review-alias',
        resolvedPath: realpathSync(join(canonical, 'SKILL.md')),
      }),
    ]);
  });

  it('retains provider-owned names for hidden and unloadable managed skills', async () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-management-'));
    roots.push(root);
    const hiddenFile = join(root, 'hidden.md');
    writeFileSync(
      hiddenFile,
      '---\nname: hidden\ndescription: hidden skill\n---\nHidden body',
    );
    const resources: ManagedSkillResource[] = [
      {
        id: 'hidden',
        sourceId: 'enterprise',
        name: 'hidden',
        filePath: hiddenFile,
        userVisible: false,
        userCanDisable: false,
        disabled: false,
      },
      {
        id: 'missing',
        sourceId: 'enterprise',
        name: 'missing',
        filePath: join(root, 'missing.md'),
        userVisible: true,
        userCanDisable: true,
        disabled: true,
      },
    ];
    const identities = await discoverSkillManagementIdentities(settings, {
      managedSkills: resources,
    });
    for (const resource of resources) {
      expect(
        identities.filter((skill) => skill.name === resource.name),
      ).toEqual([
        expect.objectContaining({
          name: resource.name,
          location: resource.filePath,
          managed: expect.objectContaining({
            id: resource.id,
            userVisible: resource.userVisible,
            disabled: resource.disabled,
          }),
        }),
      ]);
    }
  });
});
