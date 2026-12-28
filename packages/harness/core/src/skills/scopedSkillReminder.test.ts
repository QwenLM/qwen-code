/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillDefinition } from '@qwen-code/resource';
import type { Config } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { SkillManager } from './skillManager.js';
import { buildScopedSkillReminder, directorySkillVariants } from './scopedSkillReminder.js';
import { discoverAndRegisterDynamicSkills } from './dynamicSkillDiscovery.js';
import { execFileNoThrow } from '../utils/execFileNoThrow.js';
import { findGitRootAsync } from '../utils/gitUtils.js';

vi.mock('./dynamicSkillDiscovery.js', () => ({
  discoverAndRegisterDynamicSkills: vi.fn().mockResolvedValue(false),
}));
vi.mock('../utils/execFileNoThrow.js', () => ({ execFileNoThrow: vi.fn() }));
vi.mock('../utils/gitUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/gitUtils.js')>()),
  findGitRootAsync: vi.fn().mockResolvedValue('/repo'),
}));

const root: SkillDefinition = {
  name: 'probe', description: 'Probe', body: 'Root instructions',
  skillRoot: '/repo/.qwen/skills/probe', location: '/repo/.qwen/skills/probe/SKILL.md',
};
const options = { toolNames: ['Skill'], isMainSession: true };

describe('scoped Skill reminder', () => {
  let manager: SkillManager;
  let config: Config;

  function add(scope: string, extra: Partial<SkillDefinition> = {}) {
    manager.addDynamicSkills(`/repo/${scope}/.qwen/skills`, [{
      ...root, directoryScope: scope,
      location: `/repo/${scope}/.qwen/skills/probe/SKILL.md`,
      skillRoot: `/repo/${scope}/.qwen/skills/probe`, ...extra,
    }]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new SkillManager();
    manager.addSkills([root], 'project');
    config = Object.assign(makeFakeConfig(), {
      getSkillManager: () => manager,
      isTrustedFolder: () => true,
      isAgentSourceAllowed: () => true,
      getTargetDir: () => '/repo',
      getWorktreeSettings: () => undefined,
      shouldLoadSkillsFromAgentsDirectory: () => false,
      notifySkillsChanged: vi.fn(),
    } satisfies Partial<Config>);
    vi.mocked(execFileNoThrow).mockResolvedValue({ code: 0, stdout: '', stderr: '' });
  });

  it('keeps visibility and main-session filters when suggesting variants', async () => {
    add('visible');
    add('disabled', { disableModelInvocation: true });
    add('conditional', { paths: ['src/**'] });
    add('off');
    add('user-only');
    manager.setSkillOverrideLayers({ local: {
      'off:probe': 'off', 'user-only:probe': 'user-invocable-only',
    } });
    vi.spyOn(manager, 'isSkillAllowedForMainSession').mockReturnValue(false);
    expect(await buildScopedSkillReminder(config, root, options)).toBeUndefined();
    const child = await buildScopedSkillReminder(config, root, { ...options, isMainSession: false });
    expect(child).toContain('`visible:probe`');
    for (const scope of ['disabled', 'conditional', 'off', 'user-only']) {
      expect(child).not.toContain(`\`${scope}:probe\``);
    }
    manager.activateConditionalSkillsForPaths(['src/file.ts']);
    expect(await buildScopedSkillReminder(config, root, { ...options, isMainSession: false })).toContain('`conditional:probe`');
  });

  it('does not hint a qualified invocation or a context without Skill declared', async () => {
    add('web');
    expect(await buildScopedSkillReminder(config, manager.getSkill('web:probe')!, options)).toBeUndefined();
    expect(await buildScopedSkillReminder(config, root, { ...options, toolNames: ['Read'] })).toBeUndefined();
    expect(execFileNoThrow).not.toHaveBeenCalled();
  });

  it('excludes only same-base fork variants inside their own fork', async () => {
    add('inline');
    add('fork', { context: 'fork' });
    const self = await buildScopedSkillReminder(config, root, { ...options, spawnedBySkill: 'probe' });
    expect(self).toContain('`inline:probe`');
    expect(self).not.toContain('`fork:probe`');
    expect(await buildScopedSkillReminder(config, root, { ...options, spawnedBySkill: 'other' })).toContain('`fork:probe`');
    expect(directorySkillVariants(manager.getModelVisibleSkills(), 'probe', 'probe').map((s) => s.name)).toEqual(['inline:probe']);
  });

  it.each(['verify', 'code-review'])('discovers changed directories before reminding for %s', async (name) => {
    vi.mocked(execFileNoThrow)
      .mockResolvedValueOnce({ code: 0, stdout: 'core.repositoryformatversion\0', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: ' M web/new.ts\0R  api/new.ts\0old/old.ts\0?? web/extra.ts\0', stderr: '' });
    vi.mocked(discoverAndRegisterDynamicSkills).mockImplementationOnce(async () => {
      add('web', { name });
      return true;
    });
    const reminder = await buildScopedSkillReminder(config, { ...root, name }, options);
    expect(reminder).toContain(`\`web:${name}\``);
    expect(discoverAndRegisterDynamicSkills).toHaveBeenCalledWith(expect.objectContaining({
      accessedPaths: ['/repo/web/extra.ts', '/repo/api/new.ts', '/repo/old/old.ts'],
      cwd: '/repo', loadFromAgentsDirectory: false, skillManager: manager,
    }));
    expect(config.notifySkillsChanged).toHaveBeenCalledOnce();
  });

  it('matches changed files for conditional verification without activating unrelated skills', async () => {
    add('web', { name: 'verify', paths: ['web/**/*.ts'] });
    add('api', { name: 'verify', paths: ['api/**/*.ts'] });
    add('docs', { name: 'other', paths: ['**/*.ts'] });
    vi.mocked(execFileNoThrow)
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({
        code: 0,
        stdout: ' M web/a.ts\0 M web/z.md\0 M api/z.md\0',
        stderr: '',
      });
    const reminder = await buildScopedSkillReminder(
      config,
      { ...root, name: 'verify' },
      options,
    );
    expect(reminder).toContain('`web:verify`');
    expect(reminder).not.toContain('api:verify');
    expect(manager.getActiveSkillsWithTimestamp()).toEqual([]);
    expect(manager.getModelVisibleSkills().map((skill) => skill.name)).toEqual([
      'probe',
    ]);
  });

  it('uses only previously discovered variants for ordinary skills and missing names', async () => {
    add('web');
    expect(await buildScopedSkillReminder(config, root, options)).toContain(
      '`web:probe`',
    );
    expect(
      directorySkillVariants(manager.getModelVisibleSkills(), 'probe'),
    ).toHaveLength(1);
    expect(findGitRootAsync).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'untracked directory trailing slashes',
      status: '?? web/new-dir/\0?? api/new-dir/\0',
      expected: ['/repo/web/new-dir', '/repo/api/new-dir'],
    },
    {
      name: '100 distinct parent directories',
      status: Array.from({ length: 105 }, (_, i) => ` M dir${i}/file.ts\0`).join(''),
      expected: Array.from({ length: 100 }, (_, i) => `/repo/dir${i}/file.ts`),
    },
  ])('matches changed-path collection for $name', async ({ status, expected }) => {
    vi.mocked(execFileNoThrow)
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: status, stderr: '' });
    await buildScopedSkillReminder(config, { ...root, name: 'verify' }, options);
    expect(discoverAndRegisterDynamicSkills).toHaveBeenCalledWith(
      expect.objectContaining({ accessedPaths: expected }),
    );
  });

  it('propagates cancellation instead of completing supplementary discovery', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    controller.abort(reason);
    await expect(buildScopedSkillReminder(config, { ...root, name: 'verify' }, {
      ...options, signal: controller.signal,
    })).rejects.toBe(reason);
    expect(discoverAndRegisterDynamicSkills).not.toHaveBeenCalled();
  });

  it.each(['untrusted', 'source-disabled', 'filters', 'git-error'])('skips supplementary discovery when %s', async (reason) => {
    if (reason === 'untrusted') config.isTrustedFolder = () => false;
    if (reason === 'source-disabled') config.isAgentSourceAllowed = () => false;
    if (reason === 'filters') vi.mocked(execFileNoThrow).mockResolvedValue({ code: 0, stdout: 'filter.custom.clean\0', stderr: '' });
    if (reason === 'git-error') vi.mocked(execFileNoThrow).mockResolvedValue({ code: 1, stdout: '', stderr: 'failed' });
    await expect(buildScopedSkillReminder(config, { ...root, name: 'verify' }, options)).resolves.toBeUndefined();
    expect(discoverAndRegisterDynamicSkills).not.toHaveBeenCalled();
  });
});
