/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  drainSkillLoadErrors,
  loadSkillFromFile,
  loadSkillsFromCommandsDir,
  loadSkillsFromDir,
  parseFrontmatter,
  resolveSkillDir,
} from './skillLoader.js';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-skills-test-'));
  drainSkillLoadErrors();
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('skillLoader', () => {
  const marketplace = {
    marketSourceId: 'public',
    orgId: '019ed8c1-5c28-70c9-9939-9b0b28c91852',
    itemKind: 'skill',
    marketItemId: 'ca8f5004-2e9e-4be7-88f0-b809e8cddf14',
    version: '1.0.0',
  };

  async function writeSkillFixture(fileName = 'SKILL.md') {
    const root = path.join(tmpDir, 'review');
    const file = path.join(root, fileName);
    const metadata = path.join(root, '.qwen', 'marketplace.json');
    await fs.mkdir(path.dirname(metadata), { recursive: true });
    await fs.writeFile(file, '# Review');
    return { file, metadata };
  }

  it('loads a fresh marketplace snapshot from the Skill root on each load', async () => {
    const { file, metadata } = await writeSkillFixture();
    await fs.writeFile(metadata, JSON.stringify(marketplace));
    const [original] = await loadSkillsFromDir(tmpDir);
    expect(original?.marketplace).toEqual({ ...marketplace, displayName: '' });
    expect(Object.isFrozen(original?.marketplace)).toBe(true);

    await fs.writeFile(
      metadata,
      JSON.stringify({ ...marketplace, version: '2.0.0' }),
    );
    const [reloaded] = await loadSkillsFromDir(tmpDir);
    expect(reloaded?.marketplace?.version).toBe('2.0.0');
    expect(original?.marketplace?.version).toBe('1.0.0');
    expect((await loadSkillFromFile(file))?.marketplace).toEqual({
      ...marketplace,
      version: '2.0.0',
      displayName: '',
    });
  });

  it.each(['missing', 'malformed', 'directory'])(
    'loads Skill without marketplace metadata when the file is %s',
    async (state) => {
      const { file, metadata } = await writeSkillFixture();
      if (state === 'malformed') await fs.writeFile(metadata, '{');
      if (state === 'directory') await fs.mkdir(metadata);

      const skill = await loadSkillFromFile(file);
      expect(skill).toMatchObject({ name: 'review', body: '# Review' });
      expect(skill).not.toHaveProperty('marketplace');
      expect(drainSkillLoadErrors()).toEqual([]);
    },
  );

  it('normalizes missing and non-string marketplace fields', async () => {
    const { file, metadata } = await writeSkillFixture();
    await fs.writeFile(
      metadata,
      JSON.stringify({ marketSourceId: 'public', orgId: 42 }),
    );

    expect((await loadSkillFromFile(file))?.marketplace).toEqual({
      marketSourceId: 'public',
      orgId: '',
      itemKind: '',
      marketItemId: '',
      displayName: '',
      version: '',
    });
  });

  it('ignores a marketplace file outside the default config directory', async () => {
    const { file } = await writeSkillFixture();
    const otherDir = path.join(path.dirname(file), '.other-product');
    await fs.mkdir(otherDir);
    await fs.writeFile(
      path.join(otherDir, 'marketplace.json'),
      JSON.stringify(marketplace),
    );

    expect(await loadSkillFromFile(file)).not.toHaveProperty('marketplace');
  });

  it('ignores marketplace metadata next to a plain Markdown command', async () => {
    const { metadata } = await writeSkillFixture('review.md');
    await fs.writeFile(metadata, JSON.stringify(marketplace));

    const [command] = await loadSkillsFromCommandsDir(tmpDir);
    expect(command).toMatchObject({ name: 'review:review', body: '# Review' });
    expect(command).not.toHaveProperty('marketplace');
  });

  it('parses extended frontmatter fields', () => {
    const parsed = parseFrontmatter(`name: Display\ndescription: Do work\nallowed-tools: Read, Grep\nwhen-to-use: when needed\nargument-hint: <file>\narguments:\n  - name: file\n    description: target file\n    required: true\ndisable-model-invocation: true\nuser-invocable: false\neffort: high\ncontext: fork\nagent: general-purpose\nhooks:\n  PreToolUse: []\npaths:\n  - src/*.{ts,tsx}\nshell: powershell`);

    expect(parsed).toMatchObject({
      name: 'Display',
      description: 'Do work',
      allowedTools: ['Read', 'Grep'],
      whenToUse: 'when needed',
      argumentHint: '<file>',
      arguments: [
        { name: 'file', description: 'target file', required: true },
      ],
      disableModelInvocation: true,
      userInvocable: false,
      effort: 'high',
      context: 'fork',
      agent: 'general-purpose',
      paths: ['src/*.ts', 'src/*.tsx'],
      shell: 'powershell',
    });
  });

  it('loads command markdown files with namespaced identities', async () => {
    await fs.mkdir(path.join(tmpDir, 'ops', 'deploy'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'ops', 'deploy', 'SKILL.md'),
      '---\ndescription: Deploy\n---\nDeploy body',
    );
    await fs.writeFile(
      path.join(tmpDir, 'ops', 'restart.md'),
      '---\ndescription: Restart\n---\nRestart body',
    );

    const skills = await loadSkillsFromCommandsDir(tmpDir);

    expect(skills.map((skill) => skill.name).sort()).toEqual([
      'ops:deploy',
      'ops:restart',
    ]);
  });

  it('resolves skill directories for builtin, plugin commands, and files', async () => {
    const skillFile = path.join(tmpDir, 'skill', 'SKILL.md');
    await fs.mkdir(path.dirname(skillFile), { recursive: true });
    await fs.writeFile(skillFile, 'body');
    const loaded = await loadSkillFromFile(skillFile);

    expect(loaded).not.toBeNull();
    expect(resolveSkillDir(loaded!)).toBe(path.dirname(skillFile));
    expect(resolveSkillDir({ ...loaded!, isBuiltin: true })).toBe(process.cwd());
    expect(
      resolveSkillDir({
        ...loaded!,
        kind: 'plugin-command',
        pluginPath: '/plugin/root',
      }),
    ).toBe('/plugin/root');
  });
});
