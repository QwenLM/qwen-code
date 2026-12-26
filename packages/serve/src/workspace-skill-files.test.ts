/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_EDITABLE_SKILL_FILE_BYTES,
  createWorkspaceSkill,
  deleteWorkspaceSkillFile,
  listWorkspaceSkillFiles,
  normalizeSkillFilePath,
  readWorkspaceSkillFile,
  refreshWorkspaceSkillFromSource,
  writeWorkspaceSkillFile,
} from './workspace-skill-files.js';
import {
  SKILL_SOURCE_METADATA_FILE,
  WorkspaceSkillManagementError,
  installWorkspaceSkill,
  readSkillSourceMetadata,
} from './workspace-skill-management.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('workspace-skill-files', () => {
  it('rejects traversal, absolute, reserved, and metadata relative paths', () => {
    for (const bad of [
      '',
      '   ',
      '/etc/passwd',
      'C:/Windows/win.ini',
      '../secret.txt',
      'scripts/../../outside.sh',
      'scripts\\win.sh',
      './SKILL.md',
      '.git/config',
      '__MACOSX/foo',
      '.DS_Store',
      SKILL_SOURCE_METADATA_FILE,
      '.QWEN-SKILL-SOURCE.JSON',
      '.GIT/config',
      'bad\x00name.md',
    ]) {
      expect(() => normalizeSkillFilePath(bad)).toThrow(
        WorkspaceSkillManagementError,
      );
    }
    expect(normalizeSkillFilePath('scripts/check.sh')).toBe('scripts/check.sh');
    expect(normalizeSkillFilePath('SKILL.md')).toBe('SKILL.md');
  });

  it('creates a project skill, validates conflicts, and safely escapes YAML description', async () => {
    const workspace = await makeTempDir('qwen-skill-create-');
    const created = await createWorkspaceSkill(workspace, {
      name: 'review-bot',
      description: 'Reviews PRs: handles "quotes" and #hashes',
      scope: 'workspace',
      body: 'Follow the checklist carefully.',
    });

    expect(created.skillName).toBe('review-bot');
    expect(created.scope).toBe('workspace');
    expect(created.installedPath).toBe(
      path.join(workspace, '.qwen', 'skills', 'review-bot', 'SKILL.md'),
    );

    const manifest = await fs.readFile(created.installedPath!, 'utf8');
    expect(manifest).toContain('name: review-bot');
    expect(manifest).toContain('Follow the checklist carefully.');

    await expect(
      createWorkspaceSkill(workspace, {
        name: 'Review-Bot',
        description: 'Duplicate case-insensitive name',
        scope: 'workspace',
      }),
    ).rejects.toMatchObject({
      code: 'skill_already_exists',
      statusCode: 409,
    });
  });

  it('lists, reads, writes, validates SKILL.md frontmatter, and deletes companion files', async () => {
    const workspace = await makeTempDir('qwen-skill-edit-');
    const created = await createWorkspaceSkill(workspace, {
      name: 'docs-helper',
      description: 'Helps write docs',
      scope: 'workspace',
    });
    const descriptor = {
      name: 'docs-helper',
      level: 'project' as const,
      installedPath: created.installedPath,
    };

    const written = await writeWorkspaceSkillFile(
      workspace,
      descriptor,
      'workspace',
      'references/style/guide.md',
      '# Style Guide\n',
    );
    expect(written).toMatchObject({
      skillName: 'docs-helper',
      path: 'references/style/guide.md',
      created: true,
    });

    const list = await listWorkspaceSkillFiles(workspace, descriptor);
    expect(list.writable).toBe(true);
    expect(list.files.map((entry) => entry.path)).toEqual([
      'SKILL.md',
      'references/style/guide.md',
    ]);

    const readBack = await readWorkspaceSkillFile(
      workspace,
      descriptor,
      'references/style/guide.md',
    );
    expect(readBack.content).toBe('# Style Guide\n');

    await expect(
      writeWorkspaceSkillFile(
        workspace,
        descriptor,
        'workspace',
        'SKILL.md',
        'missing frontmatter',
      ),
    ).rejects.toMatchObject({
      code: 'invalid_skill_manifest',
      statusCode: 400,
    });

    await expect(
      writeWorkspaceSkillFile(
        workspace,
        descriptor,
        'workspace',
        'SKILL.md',
        '---\nname: renamed-skill\ndescription: Wrong name\n---\n\nBody\n',
      ),
    ).rejects.toMatchObject({
      code: 'skill_name_mismatch',
      statusCode: 400,
    });

    await expect(
      writeWorkspaceSkillFile(
        workspace,
        descriptor,
        'workspace',
        'skill.md',
        'case variant bypass attempt',
      ),
    ).rejects.toMatchObject({
      code: 'invalid_skill_file_path',
      statusCode: 400,
    });

    await expect(
      deleteWorkspaceSkillFile(workspace, descriptor, 'workspace', 'SKILL.md'),
    ).rejects.toMatchObject({
      code: 'cannot_delete_skill_manifest',
      statusCode: 400,
    });

    await expect(
      deleteWorkspaceSkillFile(workspace, descriptor, 'workspace', 'skill.md'),
    ).rejects.toMatchObject({
      code: 'cannot_delete_skill_manifest',
      statusCode: 400,
    });

    const deleted = await deleteWorkspaceSkillFile(
      workspace,
      descriptor,
      'workspace',
      'references/style/guide.md',
    );
    expect(deleted.deleted).toBe(true);
    await expect(
      fs.access(
        path.join(workspace, '.qwen', 'skills', 'docs-helper', 'references'),
      ),
    ).rejects.toThrow();
  });

  it('allows reading bundled/extension skills but rejects writes with 403 skill_read_only', async () => {
    const workspace = await makeTempDir('qwen-skill-readonly-');
    const bundledDir = path.join(workspace, 'bundled', 'builtin-demo');
    await fs.mkdir(bundledDir, { recursive: true });
    const manifestPath = path.join(bundledDir, 'SKILL.md');
    await fs.writeFile(
      manifestPath,
      '---\nname: builtin-demo\ndescription: Builtin\n---\n\nRead only.\n',
      'utf8',
    );

    const descriptor = {
      name: 'builtin-demo',
      level: 'bundled' as const,
      installedPath: manifestPath,
    };

    const list = await listWorkspaceSkillFiles(workspace, descriptor);
    expect(list.writable).toBe(false);
    expect(list.files.map((entry) => entry.path)).toEqual(['SKILL.md']);

    const content = await readWorkspaceSkillFile(
      workspace,
      descriptor,
      'SKILL.md',
    );
    expect(content.writable).toBe(false);
    expect(content.content).toContain('Read only.');

    await expect(
      writeWorkspaceSkillFile(
        workspace,
        descriptor,
        'workspace',
        'notes.md',
        'hack',
      ),
    ).rejects.toMatchObject({
      code: 'skill_read_only',
      statusCode: 403,
    });
  });

  it('blocks symlink escapes and refuses writing into symlinked skill directories', async () => {
    const workspace = await makeTempDir('qwen-skill-symlink-');
    const outsideDir = await makeTempDir('qwen-skill-outside-');
    const secretFile = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(secretFile, 'top-secret', 'utf8');

    const created = await createWorkspaceSkill(workspace, {
      name: 'safe-skill',
      description: 'Symlink test',
      scope: 'workspace',
    });
    const skillDir = path.dirname(created.installedPath!);
    await fs.symlink(secretFile, path.join(skillDir, 'leak.txt'));
    await fs.symlink(outsideDir, path.join(skillDir, 'escape-dir'));

    const descriptor = {
      name: 'safe-skill',
      level: 'project' as const,
      installedPath: created.installedPath,
    };

    const list = await listWorkspaceSkillFiles(workspace, descriptor);
    expect(list.files.map((entry) => entry.path)).toEqual(['SKILL.md']);

    await expect(
      readWorkspaceSkillFile(workspace, descriptor, 'leak.txt'),
    ).rejects.toMatchObject({ code: 'unsafe_skill_path' });
    await expect(
      writeWorkspaceSkillFile(
        workspace,
        descriptor,
        'workspace',
        'escape-dir/pwn.txt',
        'nope',
      ),
    ).rejects.toMatchObject({ code: 'unsafe_skill_path' });

    const linkedSkillTarget = path.join(outsideDir, 'external-skill');
    await fs.mkdir(linkedSkillTarget, { recursive: true });
    await fs.writeFile(
      path.join(linkedSkillTarget, 'SKILL.md'),
      '---\nname: linked-skill\ndescription: Linked\n---\n\nBody\n',
      'utf8',
    );
    const linkedSkillDir = path.join(
      workspace,
      '.qwen',
      'skills',
      'linked-skill',
    );
    await fs.symlink(linkedSkillTarget, linkedSkillDir);

    const linkedDescriptor = {
      name: 'linked-skill',
      level: 'project' as const,
      installedPath: path.join(linkedSkillDir, 'SKILL.md'),
    };
    const linkedList = await listWorkspaceSkillFiles(
      workspace,
      linkedDescriptor,
    );
    expect(linkedList.writable).toBe(false);
    await expect(
      writeWorkspaceSkillFile(
        workspace,
        linkedDescriptor,
        'workspace',
        'extra.md',
        'nope',
      ),
    ).rejects.toMatchObject({ code: 'unsafe_skill_path', statusCode: 403 });
  });

  it('rejects binary files and files exceeding 1 MiB', async () => {
    const workspace = await makeTempDir('qwen-skill-limits-');
    const created = await createWorkspaceSkill(workspace, {
      name: 'limit-skill',
      description: 'Limits test',
      scope: 'workspace',
    });
    const skillDir = path.dirname(created.installedPath!);
    await fs.writeFile(
      path.join(skillDir, 'asset.bin'),
      Buffer.from([0x89, 0x50, 0x00, 0x47]),
    );
    await fs.writeFile(
      path.join(skillDir, 'huge.txt'),
      'x'.repeat(MAX_EDITABLE_SKILL_FILE_BYTES + 16),
      'utf8',
    );
    const descriptor = {
      name: 'limit-skill',
      level: 'project' as const,
      installedPath: created.installedPath,
    };

    const list = await listWorkspaceSkillFiles(workspace, descriptor);
    expect(list.files.find((entry) => entry.path === 'asset.bin')?.binary).toBe(
      true,
    );
    await expect(
      readWorkspaceSkillFile(workspace, descriptor, 'asset.bin'),
    ).rejects.toMatchObject({ code: 'skill_file_binary', statusCode: 415 });
    await expect(
      readWorkspaceSkillFile(workspace, descriptor, 'huge.txt'),
    ).rejects.toMatchObject({ code: 'skill_file_too_large', statusCode: 413 });
    await expect(
      writeWorkspaceSkillFile(
        workspace,
        descriptor,
        'workspace',
        'big-write.md',
        'y'.repeat(MAX_EDITABLE_SKILL_FILE_BYTES + 1),
      ),
    ).rejects.toMatchObject({ code: 'skill_file_too_large', statusCode: 413 });
  });

  it('records GitHub source metadata on install and computes diff summary on refresh', async () => {
    const workspace = await makeTempDir('qwen-skill-refresh-');
    const rawUrl =
      'https://raw.githubusercontent.com/example/skills/main/demo/SKILL.md';
    const v1Manifest =
      '---\nname: remote-demo\ndescription: Version 1\n---\n\nV1\n';
    const v2Manifest =
      '---\nname: remote-demo\ndescription: Version 2\n---\n\nV2\n';

    let currentManifest = v1Manifest;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(currentManifest, { status: 200 }),
    );

    const installed = await installWorkspaceSkill(workspace, {
      name: 'remote-demo',
      scope: 'workspace',
      source: { type: 'github', url: rawUrl },
    });
    const skillDir = path.dirname(installed.installedPath!);
    const meta = await readSkillSourceMetadata(skillDir);
    expect(meta?.type).toBe('github');
    expect(meta?.url).toBe(rawUrl);
    expect(meta?.installedAt).toBeTruthy();

    const descriptor = {
      name: 'remote-demo',
      level: 'project' as const,
      installedPath: installed.installedPath,
    };
    const beforeList = await listWorkspaceSkillFiles(workspace, descriptor);
    expect(beforeList.source?.url).toBe(rawUrl);
    expect(beforeList.files.map((entry) => entry.path)).toEqual(['SKILL.md']);

    await writeWorkspaceSkillFile(
      workspace,
      descriptor,
      'workspace',
      'local-only.md',
      'will be removed on raw refresh',
    );

    currentManifest = v2Manifest;
    const refreshed = await refreshWorkspaceSkillFromSource(
      workspace,
      descriptor,
      'workspace',
      (req) => installWorkspaceSkill(workspace, req),
    );
    expect(refreshed.changes).toEqual({
      added: [],
      updated: ['SKILL.md'],
      removed: ['local-only.md'],
      unchanged: 0,
    });
    expect(refreshed.source.installedAt).toBe(meta?.installedAt);
    expect(refreshed.source.refreshedAt).toBeTruthy();
  });
});
