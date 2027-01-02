/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeSshBootstrap } from './managed-runtime-bootstrap.js';

const files = { protocolVersion: 1, operation: 'discovery' };
const empty = {
  protocolVersion: 1,
  discoveredSkills: 0,
  rules: 0,
  contextFiles: 0,
};
const manifest = (name: string) =>
  `---\nname: ${name}\ndescription: Test skill\n---\nTest content.`;

describe('LOCAL workspace discovery', () => {
  let temp: string;
  let root: string;
  let cwd: string;
  let request: Record<string, unknown>;
  beforeEach(async () => {
    temp = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-discovery-')),
    );
    root = path.join(temp, 'workspace');
    cwd = path.join(root, 'project');
    await fs.mkdir(cwd, { recursive: true });
    const stat = await fs.stat(root, { bigint: true });
    request = {
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'local',
      root,
      stateDirectory: path.join(temp, 'private'),
      allowedRoots: [temp],
      localRootIdentity: { device: String(stat.dev), inode: String(stat.ino) },
      cwdRelative: 'project',
      files,
    };
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(temp, { recursive: true, force: true });
  });
  async function write(name: string, text = '') {
    const file = path.join(cwd, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  async function discover() {
    return (await executeSshBootstrap(request))['files'];
  }

  it('preserves exact empty counts without looking above or below cwd', async () => {
    await write('../AGENTS.md');
    await write('../.qwen/skills/parent/SKILL.md', manifest('parent'));
    await write('nested/QWEN.md');
    expect(await discover()).toEqual(empty);
  });

  it('counts valid manifests even when managed import would reject their model', async () => {
    await write(
      '.qwen/skills/custom/SKILL.md',
      manifest('custom').replace('name:', 'model: custom-model\nname:'),
    );
    expect(await discover()).toEqual({ ...empty, discoveredSkills: 1 });
  });

  it('returns only validated, unshadowed counts via stdin', async () => {
    await write('.qwen/skills/first/SKILL.md', manifest('review'));
    await write('.agents/skills/second/SKILL.md', manifest('review'));
    await write('.agents/skills/third/SKILL.md', manifest('build'));
    await write('.qwen/skills/bad/SKILL.md', 'invalid');
    await write('.qwen/skills/first/helpers/SKILL.md', manifest('nested'));
    await write('AGENTS.md');
    await write('QWEN.md');
    await write('.qwen/rules/a.md');
    await write('.qwen/rules/sub/b.md');
    await write('.qwen/rules/sub/c.txt');
    await write('.qwen/rules/.git/d.md');
    const source = new URL('./managed-runtime-bootstrap.ts', import.meta.url);
    const line = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import {runManagedRuntimeBootstrap} from ${JSON.stringify(source.href)}; await runManagedRuntimeBootstrap();`,
      ],
      { input: JSON.stringify(request), encoding: 'utf8', timeout: 10000 },
    );
    expect(JSON.parse(line)).toEqual({
      protocolVersion: 1,
      ok: true,
      result: {
        qwenVersion: expect.any(String),
        files: {
          protocolVersion: 1,
          discoveredSkills: 2,
          contextFiles: 2,
          rules: 2,
        },
      },
    });
  }, 12000);

  it.skipIf(process.platform === 'win32')(
    'skips symlinks at every level and refuses linked cwd',
    async () => {
      await write('../other/skill/SKILL.md', manifest('outside'));
      const outside = path.join(root, 'other');
      const file = path.join(outside, 'skill/SKILL.md');
      await fs.mkdir(path.join(cwd, '.qwen/skills/container'), {
        recursive: true,
      });
      await fs.mkdir(path.join(cwd, '.qwen/rules'));
      await fs.symlink(file, path.join(cwd, 'AGENTS.md'));
      await fs.symlink(outside, path.join(cwd, '.qwen/rules/linked'));
      await fs.symlink(file, path.join(cwd, '.qwen/rules/link.md'));
      await fs.symlink(file, path.join(cwd, '.qwen/skills/container/SKILL.md'));
      await fs.symlink(
        path.join(outside, 'skill'),
        path.join(cwd, '.qwen/skills/link'),
      );
      await fs.symlink(outside, path.join(cwd, '.agents'));
      expect(await discover()).toEqual(empty);
      await fs.symlink(cwd, path.join(root, 'link'));
      await expect(
        executeSshBootstrap({ ...request, cwdRelative: 'link' }),
      ).rejects.toThrow();
    },
  );

  it('counts the local context slot alongside the root files', async () => {
    await write('.git/HEAD');
    await write('.qwen/QWEN.local.md');
    expect(await discover()).toEqual({ ...empty, contextFiles: 1 });
    await write('QWEN.md');
    await write('AGENTS.md');
    expect(await discover()).toEqual({ ...empty, contextFiles: 3 });
  });

  it('ignores the local slot outside a project root', async () => {
    await write('.qwen/QWEN.local.md');
    expect(await discover()).toEqual(empty);
  });

  it('counts the local slot in a worktree with a .git file', async () => {
    await write('.git', 'gitdir: ../repo/.git/worktrees/project\n');
    await write('.qwen/QWEN.local.md');
    expect(await discover()).toEqual({ ...empty, contextFiles: 1 });
  });

  it.skipIf(process.platform === 'win32')(
    'ignores a symlinked .git marker when counting the local slot',
    async () => {
      await write('../repo/.git/HEAD');
      await fs.symlink('../repo/.git', path.join(cwd, '.git'), 'dir');
      await write('.qwen/QWEN.local.md');
      await write('AGENTS.md');
      expect(await discover()).toEqual({ ...empty, contextFiles: 1 });
    },
  );

  it('refuses the local context slot through a symlinked config directory', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      await write('.git/HEAD');
      await fs.writeFile(path.join(outside, 'QWEN.local.md'), 'outside');
      await fs.symlink(outside, path.join(cwd, '.qwen'), 'dir');
      expect(await discover()).toEqual(empty);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('skips rule directories the rule importer never reads', async () => {
    await write('.qwen/rules/a.md');
    await write('.qwen/rules/node_modules/pkg/rule.md');
    expect(await discover()).toEqual({ ...empty, rules: 1 });
  });

  it('skips interrupted install artifacts like the core loader does', async () => {
    await write('.qwen/skills/real/SKILL.md', manifest('real'));
    await write(
      '.qwen/skills/real.backup-1234-1700000000/SKILL.md',
      manifest('ghost'),
    );
    await write(
      '.qwen/skills/pending.installing-99-1700000001/SKILL.md',
      manifest('pending'),
    );
    await write('.qwen/skills/db.backup-2024/SKILL.md', manifest('db'));
    expect(await discover()).toEqual({ ...empty, discoveredSkills: 2 });
  });

  it('omits only the incomplete metric rather than returning a partial count', async () => {
    await write('.qwen/skills/one/SKILL.md', manifest('one'));
    await write('.qwen/skills/huge/SKILL.md', 'x'.repeat(24 * 1024 + 1));
    await write('AGENTS.md');
    await write('.qwen/rules/a.md');
    expect(await discover()).toEqual({
      protocolVersion: 1,
      contextFiles: 1,
      rules: 1,
    });
    await fs.unlink(path.join(cwd, '.qwen/skills/huge/SKILL.md'));
    await write(`.qwen/rules/${'a/'.repeat(33)}b.md`);
    expect(await discover()).toEqual({
      protocolVersion: 1,
      contextFiles: 1,
      discoveredSkills: 1,
    });
  });

  it('stops descending into rules when the scan deadline expires', async () => {
    await write('.qwen/rules/sub/a.md');
    const opendir = fs.opendir;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    vi.spyOn(fs, 'opendir').mockImplementation(async (dir, options) => {
      clock.mockReturnValue(3000);
      return opendir(dir, options);
    });
    expect(await discover()).not.toHaveProperty('rules');
    expect(fs.opendir).toHaveBeenCalledOnce();
  });

  it('omits a count if the final file check finishes past the deadline', async () => {
    await write('.git/HEAD');
    await write('.qwen/QWEN.local.md');
    const lstat = fs.lstat;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      if (path.basename(String(file)) === 'QWEN.local.md')
        clock.mockReturnValue(2001);
      return lstat(file, options);
    });
    expect(await discover()).not.toHaveProperty('contextFiles');
  });

  it('applies the entry ceiling independently to each metric', async () => {
    await write('.qwen/rules/ceiling-marker.md');
    await write('.qwen/skills/one/SKILL.md', manifest('one'));
    await write('AGENTS.md');
    const opendir = fs.opendir;
    let ruleCount = 4096;
    vi.spyOn(fs, 'opendir').mockImplementation((async (
      dir: Parameters<typeof opendir>[0],
      options: Parameters<typeof opendir>[1],
    ) => {
      const handle = await opendir(dir, options);
      const entries = [];
      for await (const entry of handle) entries.push(entry);
      if (entries.some((entry) => String(entry.name).startsWith('ceiling-'))) {
        return (async function* () {
          for (let index = 0; index < ruleCount; index++)
            yield {
              name: `ceiling-${index}.md`,
              isFile: () => true,
              isDirectory: () => false,
            };
        })();
      }
      return (async function* () {
        yield* entries;
      })();
    }) as unknown as typeof fs.opendir);
    const siblings = {
      protocolVersion: 1,
      discoveredSkills: 1,
      contextFiles: 1,
    };
    expect(await discover()).toEqual({ ...siblings, rules: 4096 });
    ruleCount++;
    expect(await discover()).toEqual(siblings);
  });

  it('omits failed context stat without discarding other counts', async () => {
    const lstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
      if (String(file).endsWith('AGENTS.md')) throw new Error('unavailable');
      return lstat(file, options);
    });
    expect(await discover()).toEqual({
      protocolVersion: 1,
      discoveredSkills: 0,
      rules: 0,
    });
  });

  it('rejects extra selectors, mismatched identities and session or SSH probes', async () => {
    const cwdRelative = '.qwen-managed-worktrees/owned';
    const worktree = path.join(root, cwdRelative);
    await fs.mkdir(worktree, { recursive: true });
    const stat = await fs.stat(worktree, { bigint: true });
    const sessionFileScope = {
      sessionId: 'session',
      contextDigest: `sha256:${'a'.repeat(64)}`,
      worktreeId: 'owned',
      worktreeRevision: 1,
      cwdRelative,
      worktreeRootIdentity: {
        device: String(stat.dev),
        inode: String(stat.ino),
      },
    };
    for (const extra of [
      { files: { ...files, directory: '.' } },
      { localRootIdentity: { device: '0', inode: '0' } },
      { cwdRelative, sessionFileScope },
    ])
      await expect(
        executeSshBootstrap({ ...request, ...extra }),
      ).rejects.toThrow();
    await expect(
      executeSshBootstrap({ ...request, identity: {} }),
    ).rejects.toThrow(/Discovery requires a local Workspace/);
  });
});
