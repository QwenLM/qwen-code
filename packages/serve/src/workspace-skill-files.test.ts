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
type SkillDescriptor = Parameters<typeof listWorkspaceSkillFiles>[1];
function descriptorFor(
  name: string,
  installedPath: string | undefined,
  level: 'project' | 'bundled' = 'project',
): SkillDescriptor {
  return { name, level, installedPath };
}
function mkSkill(workspace: string, name: string, description: string) {
  return createWorkspaceSkill(workspace, {
    name,
    description,
    scope: 'workspace',
  });
}
function writeSkillFile(
  workspace: string,
  descriptor: SkillDescriptor,
  filePath: string,
  content: string,
  options?: { createOnly?: boolean },
) {
  return writeWorkspaceSkillFile(
    workspace,
    descriptor,
    'workspace',
    filePath,
    content,
    undefined,
    options,
  );
}
function deleteSkillFile(
  workspace: string,
  descriptor: SkillDescriptor,
  filePath: string,
) {
  return deleteWorkspaceSkillFile(workspace, descriptor, 'workspace', filePath);
}
function refreshSkill(
  workspace: string,
  descriptor: SkillDescriptor,
  install: Parameters<typeof refreshWorkspaceSkillFromSource>[3],
  assertGenerationOpen?: () => void,
) {
  return refreshWorkspaceSkillFromSource(
    workspace,
    descriptor,
    'workspace',
    install,
    assertGenerationOpen,
  );
}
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
      'references/.qwen-skill-source.json',
      'notes.md ',
      'notes.md.',
      'CON.txt',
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
    expect(manifest).toContain('name: "review-bot"');
    expect(manifest).toContain(
      'description: "Reviews PRs: handles \\"quotes\\" and #hashes"',
    );
    expect(manifest).toContain('Follow the checklist carefully.');
    const numericName = await mkSkill(workspace, '123', 'Numeric name');
    expect(numericName.skillName).toBe('123');
    await expect(
      createWorkspaceSkill(workspace, {
        name: 'nul-body',
        description: 'Binary body is rejected',
        body: 'hello\0world',
        scope: 'workspace',
      }),
    ).rejects.toMatchObject({ code: 'skill_file_binary', statusCode: 415 });
    await expect(
      mkSkill(workspace, 'Review-Bot', 'Duplicate case-insensitive name'),
    ).rejects.toMatchObject({
      code: 'skill_already_exists',
      statusCode: 409,
    });
  });
  it('lists, reads, writes, validates SKILL.md frontmatter, and deletes companion files', async () => {
    const workspace = await makeTempDir('qwen-skill-edit-');
    const created = await mkSkill(workspace, 'docs-helper', 'Helps write docs');
    const descriptor = descriptorFor('docs-helper', created.installedPath);
    const written = await writeSkillFile(
      workspace,
      descriptor,
      'references/style/guide.md',
      '# Style Guide\n',
    );
    expect(written).toMatchObject({
      skillName: 'docs-helper',
      path: 'references/style/guide.md',
      created: true,
    });
    await fs.writeFile(
      path.join(
        path.dirname(created.installedPath!),
        '.QWEN-SKILL-SOURCE.JSON',
      ),
      '{}',
      'utf8',
    );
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
      writeSkillFile(workspace, descriptor, 'SKILL.md', 'missing frontmatter'),
    ).rejects.toMatchObject({
      code: 'invalid_skill_manifest',
      statusCode: 400,
    });
    await expect(
      writeSkillFile(
        workspace,
        descriptor,
        'SKILL.md',
        '---\nname: renamed-skill\ndescription: Wrong name\n---\n\nBody\n',
      ),
    ).rejects.toMatchObject({
      code: 'skill_name_mismatch',
      statusCode: 400,
    });
    await expect(
      writeSkillFile(
        workspace,
        descriptor,
        'skill.md',
        'case variant bypass attempt',
      ),
    ).rejects.toMatchObject({
      code: 'invalid_skill_file_path',
      statusCode: 400,
    });
    await expect(
      deleteSkillFile(workspace, descriptor, 'SKILL.md'),
    ).rejects.toMatchObject({
      code: 'cannot_delete_skill_manifest',
      statusCode: 400,
    });
    await expect(
      deleteSkillFile(workspace, descriptor, 'skill.md'),
    ).rejects.toMatchObject({
      code: 'cannot_delete_skill_manifest',
      statusCode: 400,
    });
    const deleted = await deleteSkillFile(
      workspace,
      descriptor,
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
    const descriptor = descriptorFor('builtin-demo', manifestPath, 'bundled');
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
      writeSkillFile(workspace, descriptor, 'notes.md', 'hack'),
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
    const created = await mkSkill(workspace, 'safe-skill', 'Symlink test');
    const skillDir = path.dirname(created.installedPath!);
    await fs.symlink(secretFile, path.join(skillDir, 'leak.txt'));
    await fs.symlink(outsideDir, path.join(skillDir, 'escape-dir'));
    const descriptor = descriptorFor('safe-skill', created.installedPath);
    const list = await listWorkspaceSkillFiles(workspace, descriptor);
    expect(list.files.map((entry) => entry.path)).toEqual(['SKILL.md']);
    await expect(
      readWorkspaceSkillFile(workspace, descriptor, 'leak.txt'),
    ).rejects.toMatchObject({ code: 'unsafe_skill_path' });
    await expect(
      writeSkillFile(workspace, descriptor, 'escape-dir/pwn.txt', 'nope'),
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
    const linkedDescriptor = descriptorFor(
      'linked-skill',
      path.join(linkedSkillDir, 'SKILL.md'),
    );
    const linkedList = await listWorkspaceSkillFiles(
      workspace,
      linkedDescriptor,
    );
    expect(linkedList.writable).toBe(false);
    await expect(
      writeSkillFile(workspace, linkedDescriptor, 'extra.md', 'nope'),
    ).rejects.toMatchObject({ code: 'unsafe_skill_path', statusCode: 403 });
    const externalWorkspace = await makeTempDir('qwen-skill-external-');
    const externalSkillDir = path.join(externalWorkspace, 'skills', 'escaped');
    await fs.mkdir(externalSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(externalSkillDir, 'SKILL.md'),
      '---\nname: escaped\ndescription: External\n---\n\nExternal\n',
      'utf8',
    );
    const symlinkWorkspace = await makeTempDir('qwen-skill-base-link-');
    await fs.mkdir(path.join(symlinkWorkspace, '.qwen'), { recursive: true });
    await fs.symlink(
      path.join(externalWorkspace, 'skills'),
      path.join(symlinkWorkspace, '.qwen', 'skills'),
    );
    const escapedDescriptor = descriptorFor(
      'escaped',
      path.join(symlinkWorkspace, '.qwen', 'skills', 'escaped', 'SKILL.md'),
    );
    expect(
      (await listWorkspaceSkillFiles(symlinkWorkspace, escapedDescriptor))
        .writable,
    ).toBe(false);
    await expect(
      writeSkillFile(symlinkWorkspace, escapedDescriptor, 'extra.md', 'nope'),
    ).rejects.toMatchObject({ code: 'unsafe_skill_path', statusCode: 403 });
  });
  it('rejects non-UTF-8 files and hard-linked files outside the skill', async () => {
    const workspace = await makeTempDir('qwen-skill-encoding-');
    const created = await mkSkill(workspace, 'encoding-skill', 'Encoding test');
    const skillDir = path.dirname(created.installedPath!);
    const descriptor = descriptorFor('encoding-skill', created.installedPath);
    await fs.writeFile(
      path.join(skillDir, 'gbk.txt'),
      Buffer.from([0xc3, 0x28, 0x0a]),
    );
    await expect(
      readWorkspaceSkillFile(workspace, descriptor, 'gbk.txt'),
    ).rejects.toMatchObject({ code: 'skill_file_binary', statusCode: 415 });
    await fs.writeFile(
      path.join(skillDir, 'nul-utf8.txt'),
      Buffer.concat([Buffer.alloc(600, 0x41), Buffer.from([0x00])]),
    );
    await expect(
      readWorkspaceSkillFile(workspace, descriptor, 'nul-utf8.txt'),
    ).rejects.toMatchObject({ code: 'skill_file_binary', statusCode: 415 });
    if (process.platform !== 'win32') {
      const outside = await makeTempDir('qwen-skill-hardlink-');
      const secret = path.join(outside, 'secret.txt');
      await fs.writeFile(secret, 'outside secret', 'utf8');
      await fs.link(secret, path.join(skillDir, 'linked.txt'));
      await expect(
        readWorkspaceSkillFile(workspace, descriptor, 'linked.txt'),
      ).rejects.toMatchObject({ code: 'unsafe_skill_path' });
      const list = await listWorkspaceSkillFiles(workspace, descriptor);
      expect(list.files.some((entry) => entry.path === 'linked.txt')).toBe(
        false,
      );
      const bundledDir = await makeTempDir('qwen-skill-bundled-');
      await fs.writeFile(
        path.join(bundledDir, 'SKILL.md'),
        '---\nname: bundled-hard\ndescription: Bundled\n---\n\nBundled\n',
        'utf8',
      );
      const linkedBundled = path.join(bundledDir, 'resource.txt');
      await fs.writeFile(linkedBundled, 'bundled resource', 'utf8');
      await fs.link(linkedBundled, path.join(bundledDir, 'linked.txt'));
      const bundledDescriptor = descriptorFor(
        'bundled-hard',
        path.join(bundledDir, 'SKILL.md'),
        'bundled',
      );
      const bundledList = await listWorkspaceSkillFiles(
        workspace,
        bundledDescriptor,
      );
      expect(
        bundledList.files.some((entry) => entry.path === 'linked.txt'),
      ).toBe(true);
      await expect(
        readWorkspaceSkillFile(workspace, bundledDescriptor, 'linked.txt'),
      ).resolves.toMatchObject({ content: 'bundled resource' });
    }
  });
  it('rejects creating a name that exists in a legacy provider directory', async () => {
    const workspace = await makeTempDir('qwen-skill-provider-');
    const agentsSkillDir = path.join(workspace, '.agents', 'skills', 'shared');
    await fs.mkdir(agentsSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(agentsSkillDir, 'SKILL.md'),
      '---\nname: shared\ndescription: Legacy\n---\n\nLegacy\n',
      'utf8',
    );
    await expect(
      mkSkill(workspace, 'shared', 'Duplicate across providers'),
    ).rejects.toMatchObject({
      code: 'skill_already_exists',
      statusCode: 409,
    });
    const customDir = path.join(workspace, '.qwen', 'skills', 'custom-dir');
    await fs.mkdir(customDir, { recursive: true });
    await fs.writeFile(
      path.join(customDir, 'SKILL.md'),
      '---\nname: frontmatter-name\ndescription: Custom directory\n---\n\nBody\n',
      'utf8',
    );
    await expect(
      mkSkill(workspace, 'frontmatter-name', 'Duplicate from manifest name'),
    ).rejects.toMatchObject({
      code: 'skill_already_exists',
      statusCode: 409,
    });
    const linkedTarget = path.join(workspace, 'linked-target');
    await fs.mkdir(linkedTarget, { recursive: true });
    await fs.writeFile(
      path.join(linkedTarget, 'SKILL.md'),
      '---\nname: linked-name\ndescription: Linked\n---\n\nBody\n',
      'utf8',
    );
    await fs.symlink(
      linkedTarget,
      path.join(workspace, '.qwen', 'skills', 'linked-dir'),
    );
    await expect(
      mkSkill(workspace, 'linked-name', 'Duplicate from symlinked manifest'),
    ).rejects.toMatchObject({
      code: 'skill_already_exists',
      statusCode: 409,
    });
  });
  it('rejects creating through a symlinked workspace provider directory', async () => {
    const external = await makeTempDir('qwen-skill-external-qwen-');
    await fs.mkdir(path.join(external, '.qwen', 'skills'), {
      recursive: true,
    });
    const workspace = await makeTempDir('qwen-skill-linked-qwen-');
    await fs.symlink(
      path.join(external, '.qwen'),
      path.join(workspace, '.qwen'),
    );
    await expect(
      mkSkill(workspace, 'escaped-create', 'Should not escape workspace'),
    ).rejects.toMatchObject({ code: 'unsafe_skill_path', statusCode: 403 });
    expect(
      await fs
        .stat(path.join(external, '.qwen', 'skills', 'escaped-create'))
        .catch(() => undefined),
    ).toBeUndefined();
  });
  it('keeps read, write, create, and delete inside the skill when a directory is swapped for a symlink mid-flight', async () => {
    const workspace = await makeTempDir('qwen-skill-race-');
    const outside = await makeTempDir('qwen-skill-race-outside-');
    const created = await mkSkill(workspace, 'race-skill', 'Race test');
    const skillDir = path.dirname(created.installedPath!);
    const subDir = path.join(skillDir, 'sub');
    await fs.mkdir(subDir);
    await fs.writeFile(path.join(subDir, 'notes.md'), 'inside notes', 'utf8');
    await fs.writeFile(
      path.join(outside, 'notes.md'),
      'outside secret',
      'utf8',
    );
    const descriptor = descriptorFor('race-skill', created.installedPath);
    const swappedDir = path.join(skillDir, 'sub-swapped');
    const realOpen = fs.open.bind(fs);
    let swapOnOpen = false;
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (
        swapOnOpen &&
        typeof file === 'string' &&
        (file.endsWith('/sub') || file.includes('/sub/'))
      ) {
        swapOnOpen = false;
        await fs.rename(subDir, swappedDir);
        await fs.symlink(outside, subDir);
      }
      return realOpen(file, flags, mode);
    });
    const restoreSub = async () => {
      await fs.unlink(subDir);
      await fs.rename(swappedDir, subDir);
    };
    const operations: Array<() => Promise<unknown>> = [
      () => readWorkspaceSkillFile(workspace, descriptor, 'sub/notes.md'),
      () => writeSkillFile(workspace, descriptor, 'sub/notes.md', 'new inside'),
      () =>
        writeSkillFile(workspace, descriptor, 'sub/new.md', 'escaped bytes'),
      () => deleteSkillFile(workspace, descriptor, 'sub/notes.md'),
    ];
    try {
      for (const operation of operations) {
        swapOnOpen = true;
        await expect(operation()).rejects.toMatchObject({
          code: 'unsafe_skill_path',
        });
        expect(await fs.readFile(path.join(outside, 'notes.md'), 'utf8')).toBe(
          'outside secret',
        );
        expect(await fs.readdir(outside)).toEqual(['notes.md']);
        await restoreSub();
      }
    } finally {
      vi.restoreAllMocks();
      await fs.rm(subDir, { force: true }).catch(() => undefined);
      await fs.rename(swappedDir, subDir).catch(() => undefined);
    }
  });
  it('rejects create when the workspace skills directory is swapped for a symlink before rename', async () => {
    const workspace = await makeTempDir('qwen-skill-create-race-');
    const outside = await makeTempDir('qwen-skill-create-outside-');
    const skillsDir = path.join(workspace, '.qwen', 'skills');
    const realWriteFile = fs.writeFile.bind(fs);
    let swapped = false;
    const writeSpy = vi
      .spyOn(fs, 'writeFile')
      .mockImplementation(async (file, data, options) => {
        await realWriteFile(file, data as never, options as never);
        if (
          !swapped &&
          String(file).includes('.skills-race-skill') &&
          String(file).endsWith('SKILL.md')
        ) {
          swapped = true;
          await fs.rename(skillsDir, `${skillsDir}-moved`);
          await fs.symlink(outside, skillsDir);
        }
      });
    try {
      await expect(
        mkSkill(workspace, 'race-skill', 'Race test'),
      ).rejects.toMatchObject({ code: 'unsafe_skill_path' });
      expect(swapped).toBe(true);
      expect(await fs.readdir(outside)).toEqual([]);
    } finally {
      writeSpy.mockRestore();
    }
  });
  it('rejects refreshing a skill installed outside the managed Qwen base', async () => {
    const workspace = await makeTempDir('qwen-skill-refresh-legacy-');
    const agentsSkillDir = path.join(workspace, '.agents', 'skills', 'legacy');
    await fs.mkdir(agentsSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(agentsSkillDir, 'SKILL.md'),
      '---\nname: legacy\ndescription: Legacy\n---\n\nLegacy\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(agentsSkillDir, '.qwen-skill-source.json'),
      JSON.stringify({
        type: 'github',
        url: 'https://raw.githubusercontent.com/example/skills/main/demo/SKILL.md',
        installedAt: '2026-12-22T00:00:00.000Z',
      }),
      'utf8',
    );
    const install = vi.fn();
    const descriptor = descriptorFor(
      'legacy',
      path.join(agentsSkillDir, 'SKILL.md'),
    );
    const listed = await listWorkspaceSkillFiles(workspace, descriptor);
    expect(listed.source).toBeUndefined();
    await expect(
      refreshSkill(workspace, descriptor, install),
    ).rejects.toMatchObject({
      code: 'skill_not_refreshable',
      statusCode: 409,
    });
    expect(install).not.toHaveBeenCalled();
  });
  it('rejects binary files and files exceeding 1 MiB', async () => {
    const workspace = await makeTempDir('qwen-skill-limits-');
    const created = await mkSkill(workspace, 'limit-skill', 'Limits test');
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
    const descriptor = descriptorFor('limit-skill', created.installedPath);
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
      writeSkillFile(
        workspace,
        descriptor,
        'big-write.md',
        'y'.repeat(MAX_EDITABLE_SKILL_FILE_BYTES + 1),
      ),
    ).rejects.toMatchObject({ code: 'skill_file_too_large', statusCode: 413 });
  });
  it('keeps the listed tree within the editable depth limit', async () => {
    const workspace = await makeTempDir('qwen-skill-depth-');
    const created = await mkSkill(workspace, 'deep-skill', 'Depth test');
    const skillDir = path.dirname(created.installedPath!);
    const allowedSegments = [
      ...Array.from({ length: 15 }, (_, index) => `d${index + 1}`),
      'allowed.txt',
    ];
    const allowedPath = path.join(skillDir, ...allowedSegments);
    await fs.mkdir(path.dirname(allowedPath), { recursive: true });
    await fs.writeFile(allowedPath, 'allowed', 'utf8');
    const rejectedSegments = [
      ...Array.from({ length: 16 }, (_, index) => `e${index + 1}`),
      'rejected.txt',
    ];
    const rejectedPath = path.join(skillDir, ...rejectedSegments);
    await fs.mkdir(path.dirname(rejectedPath), { recursive: true });
    await fs.writeFile(rejectedPath, 'rejected', 'utf8');
    const list = await listWorkspaceSkillFiles(
      workspace,
      descriptorFor('deep-skill', created.installedPath),
    );
    const paths = list.files.map((entry) => entry.path);
    expect(paths).toContain(allowedSegments.join('/'));
    expect(paths).not.toContain(rejectedSegments.join('/'));
  });
  it.skipIf(process.platform === 'win32')(
    'preserves an existing file mode when rewriting it',
    async () => {
      const workspace = await makeTempDir('qwen-skill-mode-');
      const created = await mkSkill(workspace, 'mode-skill', 'Mode test');
      const scriptPath = path.join(
        path.dirname(created.installedPath!),
        'scripts',
        'run.sh',
      );
      await fs.mkdir(path.dirname(scriptPath), { recursive: true });
      await fs.writeFile(scriptPath, '#!/bin/sh\necho old\n', { mode: 0o755 });
      await fs.chmod(scriptPath, 0o755);
      await writeSkillFile(
        workspace,
        descriptorFor('mode-skill', created.installedPath),
        'scripts/run.sh',
        '#!/bin/sh\necho new\n',
      );
      expect((await fs.stat(scriptPath)).mode & 0o777).toBe(0o755);
    },
  );
  it('rejects create-only overwrites and concurrent create collisions', async () => {
    const workspace = await makeTempDir('qwen-skill-create-only-');
    const created = await mkSkill(workspace, 'create-skill', 'Create test');
    const descriptor = descriptorFor('create-skill', created.installedPath);
    await writeSkillFile(workspace, descriptor, 'notes.md', 'existing');
    await expect(
      writeSkillFile(workspace, descriptor, 'notes.md', 'overwrite', {
        createOnly: true,
      }),
    ).rejects.toMatchObject({ code: 'skill_file_exists', statusCode: 409 });
    expect(
      await fs.readFile(
        path.join(path.dirname(created.installedPath!), 'notes.md'),
        'utf8',
      ),
    ).toBe('existing');
    const fresh = await writeSkillFile(
      workspace,
      descriptor,
      'fresh.md',
      'new',
      { createOnly: true },
    );
    expect(fresh.created).toBe(true);
    expect(
      await fs.readFile(
        path.join(path.dirname(created.installedPath!), 'fresh.md'),
        'utf8',
      ),
    ).toBe('new');
    const attempts = ['from-A', 'from-B'].map((content) => ({
      content,
      promise: writeSkillFile(workspace, descriptor, 'race.md', content, {
        createOnly: true,
      }),
    }));
    const settled = await Promise.allSettled(attempts.map((a) => a.promise));
    const winnerIndex = settled.findIndex((s) => s.status === 'fulfilled');
    const loser = settled.find((s) => s.status === 'rejected');
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    expect(loser).toMatchObject({
      status: 'rejected',
      reason: { code: 'skill_file_exists', statusCode: 409 },
    });
    expect(
      await fs.readFile(
        path.join(path.dirname(created.installedPath!), 'race.md'),
        'utf8',
      ),
    ).toBe(attempts[winnerIndex]!.content);
  });
  it('rejects GitHub source URLs that embed credentials or query secrets', async () => {
    const workspace = await makeTempDir('qwen-skill-credential-url-');
    for (const url of [
      'https://user:secret@github.com/example/skills/blob/main/SKILL.md',
      'https://raw.githubusercontent.com/example/skills/main/demo/SKILL.md?token=secret',
      'https://raw.githubusercontent.com/example/skills/main/demo/SKILL.md#secret',
    ]) {
      await expect(
        installWorkspaceSkill(workspace, {
          name: 'credential-skill',
          scope: 'workspace',
          source: { type: 'github', url },
        }),
      ).rejects.toMatchObject({ code: 'invalid_skill_source' });
    }
    expect(
      await fs
        .stat(path.join(workspace, '.qwen', 'skills', 'credential-skill'))
        .catch(() => undefined),
    ).toBeUndefined();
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
    const descriptor = descriptorFor('remote-demo', installed.installedPath);
    const beforeList = await listWorkspaceSkillFiles(workspace, descriptor);
    expect(beforeList.source?.url).toBe(rawUrl);
    expect(beforeList.files.map((entry) => entry.path)).toEqual(['SKILL.md']);
    await writeSkillFile(
      workspace,
      descriptor,
      'local-only.md',
      'will be removed on raw refresh',
    );
    currentManifest = v2Manifest;
    const refreshed = await refreshSkill(workspace, descriptor, (req) =>
      installWorkspaceSkill(workspace, req),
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
  it('rejects refreshing a case-variant skill directory instead of installing a duplicate', async () => {
    const workspace = await makeTempDir('qwen-skill-refresh-case-');
    await mkSkill(workspace, 'remote-demo', 'One');
    const skillsRoot = path.join(workspace, '.qwen', 'skills');
    const skillDir = path.join(skillsRoot, 'Remote-Demo');
    await fs.rename(path.join(skillsRoot, 'remote-demo'), skillDir);
    await fs.writeFile(
      path.join(skillDir, '.qwen-skill-source.json'),
      '{"type":"github","url":"https://raw.githubusercontent.com/o/r/main/SKILL.md","installedAt":"2026-12-22T00:00:00.000Z"}',
      'utf8',
    );
    const descriptor = descriptorFor(
      'remote-demo',
      path.join(skillDir, 'SKILL.md'),
    );
    const install = vi.fn();
    await expect(
      refreshSkill(workspace, descriptor, install),
    ).rejects.toMatchObject({
      code: 'skill_not_refreshable',
      statusCode: 409,
    });
    expect(install).not.toHaveBeenCalled();
    expect(await fs.readdir(skillsRoot)).toEqual(['Remote-Demo']);
  });
  it('fails refresh when the workspace generation closes during install', async () => {
    const workspace = await makeTempDir('qwen-skill-refresh-closed-');
    const rawUrl =
      'https://raw.githubusercontent.com/example/skills/main/demo/SKILL.md';
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          '---\nname: remote-demo\ndescription: Initial\n---\n\nBody\n',
          { status: 200 },
        ),
    );
    const installed = await installWorkspaceSkill(workspace, {
      name: 'remote-demo',
      scope: 'workspace',
      source: { type: 'github', url: rawUrl },
    });
    let closed = false;
    await expect(
      refreshSkill(
        workspace,
        descriptorFor('remote-demo', installed.installedPath),
        async (req) => {
          const result = await installWorkspaceSkill(workspace, req);
          closed = true;
          return result;
        },
        () => {
          if (closed) {
            throw new WorkspaceSkillManagementError(
              'workspace_generation_closed',
              'generation closed',
              409,
            );
          }
        },
      ),
    ).rejects.toMatchObject({ code: 'workspace_generation_closed' });
  });
  it('keeps the original file when an update write fails', async () => {
    const workspace = await makeTempDir('qwen-skill-atomic-');
    const created = await mkSkill(workspace, 'atomic-skill', 'Atomic write');
    const skillDir = path.dirname(created.installedPath!);
    const notesPath = path.join(skillDir, 'notes.md');
    await fs.writeFile(notesPath, 'original bytes', 'utf8');
    const descriptor = descriptorFor('atomic-skill', created.installedPath);
    const renameSpy = vi
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(
        Object.assign(new Error('no space left'), { code: 'ENOSPC' }),
      );
    try {
      await expect(
        writeSkillFile(workspace, descriptor, 'notes.md', 'replacement bytes'),
      ).rejects.toThrow('no space left');
      expect(await fs.readFile(notesPath, 'utf8')).toBe('original bytes');
      const names = await fs.readdir(skillDir);
      expect(names.some((name) => name.startsWith('.qwen-edit-'))).toBe(false);
    } finally {
      renameSpy.mockRestore();
    }
  });
  it('treats a case-insensitive skill directory name as writable', async () => {
    const workspace = await makeTempDir('qwen-skill-case-');
    const skillDir = path.join(workspace, '.qwen', 'skills', 'Case-Skill');
    await fs.mkdir(skillDir, { recursive: true });
    const manifestPath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(
      manifestPath,
      '---\nname: case-skill\ndescription: Case\n---\n\nBody\n',
      'utf8',
    );
    const descriptor = descriptorFor('case-skill', manifestPath);
    const listed = await listWorkspaceSkillFiles(workspace, descriptor);
    expect(listed.writable).toBe(true);
    const written = await writeSkillFile(
      workspace,
      descriptor,
      'extra.md',
      'hello',
    );
    expect(written).toMatchObject({ path: 'extra.md', created: true });
    expect(await fs.readFile(path.join(skillDir, 'extra.md'), 'utf8')).toBe(
      'hello',
    );
  });
  it('uses identity-checked path fallbacks on darwin instead of /dev/fd anchors', async () => {
    const originalPlatform = process.platform;
    const realOpen = fs.open.bind(fs);
    const openedPaths: string[] = [];
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (typeof file === 'string') openedPaths.push(file);
      return realOpen(file, flags, mode);
    });
    const setPlatform = (value: string) =>
      Object.defineProperty(process, 'platform', {
        value,
        configurable: true,
      });
    setPlatform('darwin');
    vi.resetModules();
    try {
      const darwin = await import('./workspace-skill-files.js');
      const workspace = await makeTempDir('qwen-skill-darwin-');
      const created = await darwin.createWorkspaceSkill(workspace, {
        name: 'darwin-skill',
        description: 'Darwin test',
        scope: 'workspace',
      });
      const descriptor = descriptorFor('darwin-skill', created.installedPath);
      const read = await darwin.readWorkspaceSkillFile(
        workspace,
        descriptor,
        'SKILL.md',
      );
      expect(read.content).toContain('darwin-skill');
      await darwin.writeWorkspaceSkillFile(
        workspace,
        descriptor,
        'workspace',
        'dev.txt',
        'hello',
      );
      await expect(
        darwin.deleteWorkspaceSkillFile(
          workspace,
          descriptor,
          'workspace',
          'dev.txt',
        ),
      ).resolves.toMatchObject({ deleted: true });
      expect(
        openedPaths.some((file) => /^\/(dev|proc\/self)\/fd/.test(file)),
      ).toBe(false);
    } finally {
      setPlatform(originalPlatform);
      vi.resetModules();
      vi.restoreAllMocks();
    }
  });
});
