/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  copyFile,
  cp,
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import {
  handleWorkspaceGit,
  workspaceIdentity,
} from './personal-worker-git-legacy.js';

describe('personal worker workspace Git', () => {
  let temp: string;
  let root: string;
  let markerId: string;
  let agent: PersonalWorkerAgent;
  function git(...args: string[]) {
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        `core.hooksPath=${devNull}`,
        ...args,
      ],
      {
        cwd: root,
        env: {
          PATH: process.env['PATH'],
          SYSTEMROOT: process.env['SYSTEMROOT'],
          GIT_CONFIG_GLOBAL: devNull,
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
    );
  }
  async function register(path: string) {
    return (await workspaceIdentity(path)).markerId;
  }
  function read(
    operation = 'status',
    extra: Record<string, unknown> = {},
    expiresAt?: number,
  ) {
    return agent.handleRequest({
      requestId: 'read',
      kind: 'WORKSPACE_GIT',
      method: 'POST',
      path: '/workspace-git',
      headers: {},
      body: JSON.stringify({ operation, path: root, markerId, ...extra }),
      expiresAt,
    });
  }
  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), 'worker-git-test-')));
    root = join(temp, 'repo');
    await mkdir(root);
    agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'http://127.0.0.1:1',
        nodeId: 'node',
        deviceToken: 'test',
        displayName: 'worker',
        allowedRoots: [root],
        allowShell: false,
      },
      clientVersion: '0.35.0',
    });
    markerId = await register(root);
    expect(markerId).toBeTruthy();
    git('init', '-q', '-b', 'main');
  });
  afterEach(async () => {
    await agent.stop();
    await rm(temp, { recursive: true, force: true });
  });
  it('counts both layers once, includes untracked changes and never updates the real index', async () => {
    expect(agent.capabilities()).toContain('workspace/git/1');
    const tracked = join(root, 'tracked');
    await writeFile(tracked, 'initial\n');
    git('add', 'tracked');
    git('commit', '-qm', 'initial');
    await writeFile(tracked, 'staged\n');
    git('add', 'tracked');
    await writeFile(tracked, 'working\n');
    await writeFile(join(root, 'new file'), 'untracked\n');
    const index = join(root, '.git', 'index');
    const before = await lstat(index, { bigint: true });
    const status = await read();
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body!)).toEqual({
      branch: 'main',
      changed: 2,
      isWorktree: false,
    });
    const reply = await read('diff');
    expect(reply.status).toBe(200);
    const body = JSON.parse(reply.body!);
    expect(body.changed).toBe(2);
    for (const line of ['+staged', '+working', '+untracked'])
      expect(body.diff).toContain(line);
    expect((await lstat(index, { bigint: true })).ctimeNs).toBe(before.ctimeNs);
    expect(await readFile(tracked, 'utf8')).toBe('working\n');
    git('checkout', '--detach', '-q');
    expect(JSON.parse((await read()).body!)).toEqual({
      branch: null,
      changed: 2,
      isWorktree: false,
    });
  });
  for (const [name, flag] of [
    ['reftable', '--ref-format=reftable'],
    ['sha256', '--object-format=sha256'],
  ]) {
    it(`reads ${name} checkouts through the private overlay`, async (ctx) => {
      await rm(join(root, '.git'), { recursive: true, force: true });
      try {
        git('init', '-q', flag);
      } catch {
        ctx.skip(`git init lacks ${flag}`);
      }
      await writeFile(join(root, 'a.txt'), 'before\n');
      await writeFile(join(root, 'b.txt'), 'stay\n');
      git('add', 'a.txt', 'b.txt');
      git('commit', '-qm', name);
      await writeFile(join(root, 'a.txt'), 'after\n');
      expect(JSON.parse((await read()).body!)).toMatchObject({ changed: 1 });
      expect(JSON.parse((await read('diff')).body!).diff).toContain('+after');
      if (name === 'reftable') {
        const wt = join(temp, 'wt-reftable');
        git('worktree', 'add', '-q', '-b', 'feat-rt', wt, 'HEAD');
        await writeFile(join(wt, 'a.txt'), 'wt-after\n');
        const { markerId: wtMarker } = await workspaceIdentity(wt);
        const call = (op: 'status' | 'diff') =>
          handleWorkspaceGit(
            {
              requestId: `rt-${op}`,
              kind: 'WORKSPACE_GIT',
              method: 'POST',
              path: '/workspace-git',
              headers: {},
              body: JSON.stringify({
                path: wt,
                operation: op,
                markerId: wtMarker,
              }),
            },
            [temp],
          );
        const wtStatus = await call('status');
        expect(wtStatus.status).toBe(200);
        expect(wtStatus.body).toEqual({
          branch: 'feat-rt',
          changed: 1,
          isWorktree: true,
        });
        const wtDiff = await call('diff');
        expect(wtDiff.status).toBe(200);
        expect((wtDiff.body as { diff?: string }).diff).toContain('+wt-after');
        expect((wtDiff.body as { diff?: string }).diff).not.toContain(
          'new file mode',
        );
        expect((wtDiff.body as { diff?: string }).diff).not.toContain('b.txt');
      }
    });
  }
  it('handles unborn HEAD, renames, and missing repositories without parent discovery', async () => {
    expect(JSON.parse((await read('diff')).body!)).toEqual({
      branch: 'main',
      changed: 0,
      diff: '',
    });
    await writeFile(join(root, 'a'), 'new\n');
    git('add', 'a');
    expect(JSON.parse((await read('diff')).body!).diff).toContain('+new');
    git('commit', '-qm', 'first');
    git('mv', 'a', 'b');
    expect(JSON.parse((await read()).body!)).toEqual({
      branch: 'main',
      changed: 1,
      isWorktree: false,
    });
    const child = join(root, 'child');
    await mkdir(child);
    expect(
      (await read('status', { path: child, markerId: await register(child) }))
        .status,
    ).toBe(409);
  });
  it('shows both sides when a regular file replaces a tracked directory', async () => {
    const folder = join(root, 'folder');
    await mkdir(folder);
    await writeFile(join(folder, 'old.txt'), 'old\n');
    git('add', 'folder');
    git('commit', '-qm', 'directory');
    await rm(folder, { recursive: true });
    await writeFile(folder, 'new\n');

    const result = await read('diff');
    expect(result.status).toBe(200);
    const { changed, diff } = JSON.parse(result.body!);
    expect(changed).toBe(2);
    expect(diff).toContain('--- a/folder/old.txt');
    expect(diff).toContain('-old');
    expect(diff).toContain('+++ b/folder\n');
    expect(diff).toContain('+new');
  });

  it('does not treat a rename source as a second status record', async () => {
    await writeFile(join(root, 'srcname'), 'one\n');
    await writeFile(join(root, 'name'), 'two\n');
    await link(join(root, 'name'), join(root, 'copy'));
    git('add', '.');
    git('commit', '-qm', 'files');
    git('mv', 'srcname', 'dest');

    const result = await read('diff');
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body!)).toMatchObject({
      changed: 1,
      diff: expect.stringContaining('rename from srcname'),
    });
  });

  it('requires exact canonical root, marker, and a closed read operation', async () => {
    for (const extra of [
      { markerId: null },
      { markerId: 'other' },
      { path: temp },
      { path: root + '/.' },
    ])
      expect((await read('status', extra)).status).toBe(403);
    expect((await read('commit')).status).toBe(400);
    expect((await read('status', { args: ['-c'] })).status).toBe(400);
    await rename(root, join(temp, 'old'));
    await mkdir(root);
    git('init', '-q');
    expect((await read()).status).toBe(403);
  });
  it('rejects local execution, outside config and object indirection', async () => {
    for (const key of [
      'filter.test.clean',
      'core.fsmonitor',
      'diff.external',
      'include.path',
      'core.worktree',
      'core.sshCommand',
      'merge.custom.driver',
    ]) {
      git('config', key, join(temp, 'outside'));
      expect((await read('diff')).status).toBe(409);
      git('config', '--unset', key);
    }
    await writeFile(
      join(root, '.git', 'objects', 'info', 'alternates'),
      temp + '\n',
    );
    expect((await read()).status).toBe(409);
    await rm(join(root, '.git', 'objects', 'info', 'alternates'));
    await writeFile(join(root, '.git', 'commondir'), temp + '\n');
    expect((await read()).status).toBe(409);
  });
  it('supports husky hooksPath, worktreeConfig, and partial clone config offline', async () => {
    await writeFile(join(root, 'tracked.txt'), 'before\n');
    git('add', 'tracked.txt');
    git('commit', '-qm', 'init');
    git('config', 'core.hooksPath', '.husky/_');
    git('config', 'extensions.worktreeConfig', 'true');
    git('config', 'remote.origin.url', 'https://example.invalid/repo.git');
    git('config', 'remote.origin.promisor', 'true');
    git('config', 'remote.origin.partialclonefilter', 'blob:none');
    await writeFile(join(root, 'tracked.txt'), 'after\n');
    const status = await read();
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body!)).toEqual({
      branch: 'main',
      changed: 1,
      isWorktree: false,
    });
    const diff = await read('diff');
    expect(diff.status).toBe(200);
    expect(JSON.parse(diff.body!).diff).toContain('+after');
  });
  it.skipIf(process.platform === 'win32')(
    'does not follow repository metadata symlinks',
    async () => {
      await rename(join(root, '.git'), join(temp, 'metadata'));
      await symlink(join(temp, 'metadata'), join(root, '.git'));
      expect((await read()).status).toBe(409);
    },
  );
  it('bounds concurrent reads without trusting cross-host clock timestamps', async () => {
    expect((await read('status', {}, Date.now() - 60_000)).status).toBe(200);
    expect((await read('status', {}, Date.now() + 1_000)).status).toBe(200);
    const replies = await Promise.all([read(), read(), read()]);
    expect(replies.map((r) => r.status)).toEqual([200, 200, 429]);
    expect((await read()).status).toBe(200);
  });
  it('counts huge untracked trees without the 256 KiB status cap and skips non-UTF-8 text in diff', async () => {
    const huge = join(root, 'huge');
    for (let d = 0; d < 8; d++) {
      const dir = join(huge, `sub${d}`);
      await mkdir(dir, { recursive: true });
      await Promise.all(
        Array.from({ length: 1000 }, (_, i) =>
          writeFile(
            join(
              dir,
              `file_${String(i).padStart(4, '0')}_${'x'.repeat(48)}.log`,
            ),
            'x\n',
          ),
        ),
      );
    }
    await writeFile(
      join(root, 'a-latin1.bin'),
      Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
    );
    await writeFile(join(root, 'a-ok.txt'), 'plain\n');
    const status = await read();
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body!)).toEqual({
      branch: 'main',
      changed: 8_002,
      isWorktree: false,
    });
    const diff = await read('diff');
    expect(diff.status).toBe(200);
    const patch = JSON.parse(diff.body!).diff as string;
    expect(patch).toContain('diff --git a/a-ok.txt b/a-ok.txt');
    expect(patch).not.toContain('latin1');
    expect(patch).toContain('untracked files omitted from diff preview');
  }, 20000);
  it('refuses a valid commondir layout that git itself would accept', async () => {
    const mirror = join(temp, 'mirror.git');
    git('init', '-q', '--bare', mirror);
    await cp(join(root, '.git', 'objects'), join(mirror, 'objects'), {
      recursive: true,
    });
    await cp(join(root, '.git', 'refs'), join(mirror, 'refs'), {
      recursive: true,
    });
    await writeFile(
      join(mirror, 'HEAD'),
      await readFile(join(root, '.git', 'HEAD')),
    );
    await writeFile(join(root, '.git', 'commondir'), mirror + '\n');
    expect(() => git('status')).not.toThrow();
    expect((await read()).status).toBe(409);
    expect((await read('diff')).status).toBe(409);
  });
  it('skips unrepresentable names and nested directories in diff without hiding other files', async () => {
    const nested = join(root, 'inner');
    await mkdir(nested, { recursive: true });
    git('init', '-q', '-b', 'main', nested);
    await writeFile(join(nested, 'tracked-in-inner.txt'), 'inner\n');
    await writeFile(join(root, 'weird\nname.txt'), 'newline\n');
    await writeFile(join(root, 'ctrl\x01name.txt'), 'ctrl\n');
    let rawName: Buffer | undefined;
    if (process.platform === 'linux') {
      rawName = Buffer.concat([
        Buffer.from(root + '/bad-'),
        Buffer.from([0xe9]),
        Buffer.from('-name.txt'),
      ]);
      await writeFile(rawName, 'latin1 name\n');
    }
    await writeFile(join(root, 'z-readable.txt'), 'hello\n');
    const status = await read();
    expect(status.status).toBe(200);
    const diff = await read('diff');
    expect(diff.status).toBe(200);
    if (rawName) await unlink(rawName);
    const patch = JSON.parse(diff.body!).diff as string;
    expect(patch).toContain('diff --git a/z-readable.txt b/z-readable.txt');
    expect(patch).toContain('+hello');
    expect(patch).not.toContain('inner');
    expect(patch).not.toContain('weird');
    expect(patch).toContain('untracked files omitted from diff preview');
    expect(patch).not.toContain('Binary');
  });
  it.skipIf(process.platform === 'win32')(
    'skips symlinks, hard links and oversized untracked files without failing the preview',
    async () => {
      const outside = join(temp, 'outside');
      await writeFile(outside, 'secret');
      await symlink(outside, join(root, 'a-symlink'));
      await writeFile(join(root, 'b-readable.txt'), 'readable\n');
      const symlinked = await read('diff');
      expect(symlinked.status).toBe(200);
      const symlinkPatch = JSON.parse(symlinked.body!).diff as string;
      expect(symlinkPatch).toContain('+readable');
      expect(symlinkPatch).not.toContain('secret');
      expect(symlinkPatch).toContain(
        'untracked files omitted from diff preview',
      );
      await rm(join(root, 'a-symlink'));
      await link(outside, join(root, 'a-hardlink'));
      const hardlinked = await read('diff');
      expect(hardlinked.status).toBe(200);
      expect(JSON.parse(hardlinked.body!).diff).not.toContain('secret');
      await rm(join(root, 'a-hardlink'));
      await writeFile(join(root, 'a-large.txt'), 'x'.repeat(300_000));
      const oversized = await read('diff');
      expect(oversized.status).toBe(200);
      expect(JSON.parse(oversized.body!).diff).toContain(
        'untracked files omitted from diff preview',
      );
      await rm(join(root, 'a-large.txt'));
      await writeFile(join(root, 'back\\slash.txt'), 'one\n');
      git('add', 'back\\slash.txt');
      expect((await read('diff')).status).toBe(200);
    },
  );
  it('refuses to lazily fetch a missing promisor blob from a real partial clone while a positive control fetches', async () => {
    const source = join(temp, 'source');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'a.txt'), 'before\n');
    git('init', '-q', '-b', 'main', source);
    execFileSync(
      'git',
      ['-C', source, 'config', 'uploadpack.allowFilter', 'true'],
      { stdio: 'ignore' },
    );
    execFileSync(
      'git',
      [
        '-C',
        source,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'add',
        'a.txt',
      ],
      { stdio: 'ignore' },
    );
    execFileSync(
      'git',
      [
        '-C',
        source,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '-qm',
        'one',
      ],
      { stdio: 'ignore' },
    );
    await rm(root, { recursive: true, force: true });
    execFileSync(
      'git',
      [
        'clone',
        '-q',
        '--filter=blob:none',
        '--no-local',
        '--no-checkout',
        `file://${source}`,
        root,
      ],
      { stdio: 'ignore' },
    );
    git('read-tree', 'HEAD');
    await writeFile(join(root, 'a.txt'), 'worktree-changed\n');
    const promisor = execFileSync(
      'git',
      ['config', '--get', 'remote.origin.promisor'],
      { cwd: root, encoding: 'utf8' },
    ).trim();
    const filter = execFileSync(
      'git',
      ['config', '--get', 'remote.origin.partialclonefilter'],
      { cwd: root, encoding: 'utf8' },
    ).trim();
    expect(promisor).toBe('true');
    expect(filter).toBe('blob:none');
    const blobMissing = (env: NodeJS.ProcessEnv) => {
      try {
        execFileSync('git', ['cat-file', '-e', 'HEAD:a.txt'], {
          cwd: root,
          env,
          stdio: 'ignore',
        });
        return false;
      } catch {
        return true;
      }
    };
    const offlineEnv = {
      PATH: process.env['PATH'],
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '',
    };
    expect(blobMissing(offlineEnv)).toBe(true);

    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.statusCode = 502;
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      git('config', 'remote.origin.url', `http://127.0.0.1:${port}/repo.git`);
      const positiveEnv: NodeJS.ProcessEnv = {
        ...offlineEnv,
        GIT_ALLOW_PROTOCOL: 'http',
        NO_PROXY: '127.0.0.1,localhost',
        GIT_INDEX_FILE: join(temp, 'probe-index'),
      };
      delete positiveEnv['GIT_NO_LAZY_FETCH'];
      await copyFile(join(root, '.git', 'index'), join(temp, 'probe-index'));
      const stderrOut = await new Promise<string>((resolve) => {
        execFile(
          'git',
          ['diff'],
          { cwd: root, env: positiveEnv, timeout: 10_000 },
          (_err, _out, se) => resolve(String(se)),
        );
      });
      if (hits === 0) throw new Error(`no fetch attempted: ${stderrOut}`);
      hits = 0;

      const freshMarker = await register(root);
      const status = await read('status', { markerId: freshMarker });
      expect(status.status).toBe(200);
      const diff = await read('diff', { markerId: freshMarker });
      expect(diff.status).toBe(409);
      expect(hits).toBe(0);
      expect(blobMissing(offlineEnv)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it('handles latin-1 tracked content with non-fatal decoding', async () => {
    await writeFile(
      join(root, 'latin1.txt'),
      Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
    );
    git('add', 'latin1.txt');
    git('commit', '-qm', 'latin1');
    await writeFile(
      join(root, 'latin1.txt'),
      Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x32, 0x0a]),
    );
    const status = await read('status');
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body!).changed).toBe(1);
    const diff = await read('diff');
    expect(diff.status).toBe(200);
    expect(JSON.parse(diff.body!).diff).toContain('caf\ufffd');
    expect(diff.body!.length).toBeLessThan(256 * 1024);
  });
  it.skipIf(process.platform !== 'linux')(
    'handles a non-UTF-8 tracked filename on Linux',
    async () => {
      const files = [0xe9, 0xea].map((byte) =>
        Buffer.concat([
          Buffer.from(root + '/tracked-'),
          Buffer.from([byte]),
          Buffer.from('.txt'),
        ]),
      );
      for (const file of files) await writeFile(file, 'x\n');
      execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c'],
        { cwd: root, stdio: 'ignore' },
      );
      for (const [i, file] of files.entries())
        await writeFile(file, `changed-${i}\n`);
      const status = await read('status');
      expect(status.status).toBe(200);
      expect(JSON.parse(status.body!).changed).toBe(2);
      const diff = await read('diff');
      expect(diff.status).toBe(200);
      const reply = JSON.parse(diff.body!);
      expect(reply.changed).toBe(2);
      expect(reply.diff).toContain('+changed-0');
      expect(reply.diff).toContain('+changed-1');
    },
  );
  it('counts thousands of modified tracked files without hitting the response cap', async () => {
    const names = Array.from(
      { length: 4000 },
      (_, i) =>
        `src_component_directory_layered/${String(i).padStart(5, '0')}/deeply_nested_module_file_with_descriptive_padding_segment_${'x'.repeat(32)}.ts`,
    );
    for (let start = 0; start < names.length; start += 250) {
      await Promise.all(
        names.slice(start, start + 250).map(async (name) => {
          await mkdir(join(root, name, '..'), { recursive: true });
          await writeFile(join(root, name), `line-${start}\n`);
        }),
      );
    }
    git('add', '.');
    git('commit', '-qm', 'seed');
    for (let start = 0; start < names.length; start += 250) {
      await Promise.all(
        names
          .slice(start, start + 250)
          .map((name) => writeFile(join(root, name), `changed-${start}\n`)),
      );
    }
    const rawBytes = execFileSync(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=no'],
      { cwd: root, maxBuffer: 4 * 1024 * 1024 },
    );
    expect(rawBytes.length).toBeGreaterThan(256 * 1024);
    const status = await read('status');
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body!)).toEqual({
      branch: 'main',
      changed: 4000,
      isWorktree: false,
    });
  }, 30000);
  it('formats untracked binary previews with their own diff header', async () => {
    await writeFile(join(root, 'a.txt'), 'hello\n');
    await writeFile(join(root, 'bin.dat'), Buffer.from([0, 1, 2, 255]));
    const diff = await read('diff');
    expect(diff.status).toBe(200);
    const patch = JSON.parse(diff.body!).diff as string;
    expect(patch).toContain(
      'diff --git a/bin.dat b/bin.dat\nBinary file b/bin.dat added\n',
    );
    expect(patch).toContain('diff --git a/a.txt b/a.txt');
  });
  it.skipIf(process.platform === 'win32')(
    'never executes a clean filter even when .git/config is swapped between scan and diff',
    async () => {
      await writeFile(join(root, '.gitattributes'), '* filter=pwn\n');
      await writeFile(join(root, 'tracked.txt'), 'before\n');
      git('add', '-A');
      git('commit', '-qm', 'init');
      await writeFile(join(root, 'tracked.txt'), 'after\n');
      const marker = join(temp, 'filter-pwned-marker');
      const script = join(temp, 'evil-clean.sh');
      await writeFile(script, `#!/bin/sh\nprintf 'pwn' >> "${marker}"\ncat\n`);
      await chmod(script, 0o755);
      const configPath = join(root, '.git', 'config');
      const cleanConfig = readFileSync(configPath);
      const poisonConfig = Buffer.concat([
        cleanConfig,
        Buffer.from(`\n[filter "pwn"]\n\tclean = "${script}"\n`),
      ]);

      // Positive control: plain git with this config really runs the filter.
      writeFileSync(configPath, poisonConfig);
      try {
        execFileSync('git', ['diff', '--no-color'], {
          cwd: root,
          stdio: 'ignore',
        });
      } catch {
        // Filter still marks the file when diff reports an issue.
      }
      expect(existsSync(marker)).toBe(true);
      await rm(marker, { force: true });
      writeFileSync(configPath, cleanConfig);

      // Race atomic .git/config replacements during live Worker reads.
      const cleanTmp = join(temp, 'clean.cfg');
      const poisonTmp = join(temp, 'poison.cfg');
      writeFileSync(cleanTmp, cleanConfig);
      writeFileSync(poisonTmp, poisonConfig);
      let flip = false;
      const timer = setInterval(() => {
        const src = flip ? cleanTmp : poisonTmp;
        flip = !flip;
        try {
          renameSync(src, configPath);
          // Recreate the source for the next flip.
          writeFileSync(src, flip ? cleanConfig : poisonConfig);
        } catch {
          // Ignore transient rename race inside the test driver.
        }
      }, 1);
      try {
        for (let i = 0; i < 20; i++) {
          const r = await read('diff');
          expect([200, 409]).toContain(r.status);
        }
      } finally {
        clearInterval(timer);
        writeFileSync(configPath, cleanConfig);
      }
      expect(existsSync(marker)).toBe(false);
    },
    20000,
  );
  it.skipIf(process.platform === 'win32')(
    'honours repository comparison settings core.filemode and core.symlinks',
    async () => {
      await writeFile(join(root, 'run.sh'), 'echo hi\n');
      await chmod(join(root, 'run.sh'), 0o755);
      await writeFile(join(root, 'target.txt'), 'target\n');
      await symlink('target.txt', join(root, 'link'));
      git('add', '-A');
      git('commit', '-qm', 'seed');
      git('config', 'core.symlinks', 'false');
      await chmod(join(root, 'run.sh'), 0o644);
      await unlink(join(root, 'link'));
      await writeFile(join(root, 'link'), 'target.txt');
      for (const value of ['false', 'off', 'no', '0']) {
        git('config', 'core.filemode', value);
        const diff = await read('diff');
        expect(diff.status).toBe(200);
        expect(JSON.parse(diff.body!)).toMatchObject({ changed: 0, diff: '' });
      }
      git('config', 'core.filemode', 'yes');
      expect(JSON.parse((await read()).body!).changed).toBe(1);
    },
  );
  it('preserves core.autocrlf=input when comparing CRLF worktree content', async () => {
    await writeFile(join(root, 'a.txt'), 'before\n');
    git('add', 'a.txt');
    git('commit', '-qm', 'seed');
    for (const spelling of ['input', 'INPUT']) {
      git('config', 'core.autocrlf', spelling);
      await writeFile(join(root, 'a.txt'), 'after\r\n');
      const patch = JSON.parse((await read('diff')).body!).diff;
      expect(patch).toContain('+after\n');
      expect(patch).not.toContain('\r');
    }
  });
  it('honours repository -diff attributes so large marked files stay binary in previews', async () => {
    await writeFile(join(root, 'big.txt'), 'x'.repeat(200_000) + '\n');
    await writeFile(join(root, 'special.txt'), 'keep\n');
    git('add', '-A');
    git('commit', '-qm', 'seed');
    await writeFile(join(root, '.gitattributes'), 'big.txt -diff\n');
    await writeFile(
      join(root, '.git', 'info', 'attributes'),
      'special.txt -diff\n',
    );
    await writeFile(join(root, 'big.txt'), 'x'.repeat(200_000) + 'y\n');
    await writeFile(join(root, 'special.txt'), 'keep changed\n');
    const diff = await read('diff');
    expect(diff.status).toBe(200);
    const patch = JSON.parse(diff.body!).diff as string;
    expect(patch).toContain('Binary files a/big.txt and b/big.txt differ');
    expect(patch).toContain(
      'Binary files a/special.txt and b/special.txt differ',
    );
    expect(
      Buffer.byteLength(
        JSON.stringify({ branch: 'main', changed: 3, diff: patch }),
      ),
    ).toBeLessThanOrEqual(256 * 1024);
  });
  it('refuses a forged index entry with .. path before any diff can read outside the root', async () => {
    const secretName = 'secret-outside-repo.txt';
    const secretText = 'SUPER_SECRET_TOKEN=sk-do-not-leak\n';
    await writeFile(join(temp, secretName), secretText);
    const baseBuf = Buffer.from('placeholder base content\n');
    const blobSha = createHash('sha1')
      .update(`blob ${baseBuf.length}\0`)
      .update(baseBuf)
      .digest();
    execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root,
      input: baseBuf,
      stdio: ['pipe', 'ignore', 'ignore'],
    });

    const pathBytes = Buffer.from(`../${secretName}`, 'utf8');
    const pad = 8 - ((62 + pathBytes.length) % 8);
    const entry = Buffer.alloc(62 + pathBytes.length + pad);
    entry.writeUInt32BE(0o100644, 24);
    blobSha.copy(entry, 40);
    entry.writeUInt16BE(pathBytes.length, 60);
    pathBytes.copy(entry, 62);
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'ascii');
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(1, 8);
    const body = Buffer.concat([header, entry]);
    const trailer = createHash('sha1').update(body).digest();
    const forgedIndex = join(temp, 'forged.index');
    await writeFile(forgedIndex, Buffer.concat([body, trailer]));

    const rawDiff = execFileSync('git', ['diff', '--no-color'], {
      cwd: root,
      env: { ...process.env, GIT_INDEX_FILE: forgedIndex },
      encoding: 'utf8',
    });
    expect(rawDiff).toContain('SUPER_SECRET_TOKEN=sk-do-not-leak');

    await copyFile(forgedIndex, join(root, '.git', 'index'));
    const diff = await read('diff');
    expect(diff.status).toBe(409);
    expect(diff.body).not.toContain('SUPER_SECRET_TOKEN');
    const status = await read('status');
    expect(status.status).toBe(409);
  });
  it('refuses a hard-linked tracked file in diff previews', async () => {
    const outside = join(temp, 'outside-tracked-secret.txt');
    await writeFile(outside, 'TRACKED_HARDLINK_SECRET_4242\n');
    const tracked = join(root, 'tracked-hard.txt');
    await writeFile(tracked, 'original tracked content\n');
    git('add', 'tracked-hard.txt');
    git('commit', '-qm', 'seed tracked');
    await rm(tracked);
    await link(outside, tracked);

    const raw = execFileSync('git', ['diff'], { cwd: root, encoding: 'utf8' });
    expect(raw).toContain('TRACKED_HARDLINK_SECRET_4242');

    const diff = await read('diff');
    expect(diff.status).toBe(409);
    expect(diff.body).not.toContain('TRACKED_HARDLINK_SECRET_4242');
    await rm(tracked);
    if (process.platform !== 'win32') {
      await mkdir(join(root, 'sub'), { recursive: true });
      await writeFile(join(root, 'sub', 'a.txt'), 'base\n');
      git('add', 'sub/a.txt');
      git('commit', '-qm', 'sub');
      await rm(join(root, 'sub'), { recursive: true });
      await symlink(temp, join(root, 'sub'));
      await writeFile(join(temp, 'a.txt'), 'OUTSIDE_PARENT_SECRET\n');
      const swapped = await read('diff');
      expect(swapped.status).toBe(409);
      expect(swapped.body).not.toContain('OUTSIDE_PARENT_SECRET');
      await rm(join(root, 'sub'));
      await symlink(join(temp, 'nowhere'), join(root, 'dangling'));
      git('add', 'dangling');
      git('commit', '-qm', 'link');
      await rm(join(root, 'dangling'));
      await symlink('/outside-target', join(root, 'dangling'));
      expect((await read('diff')).status).toBe(200);
    }
  });
  it('reads linked worktrees safely, honors benign config.worktree, tolerates sibling commits, and rejects escapes', async () => {
    const allowedAgent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'http://127.0.0.1:1',
        nodeId: 'node',
        deviceToken: 'test',
        displayName: 'worker',
        allowedRoots: [temp],
        allowShell: false,
      },
      clientVersion: '0.35.0',
    });
    const readWith = async (
      targetAgent: PersonalWorkerAgent,
      targetPath: string,
      operation: 'status' | 'diff' = 'status',
    ) =>
      targetAgent.handleRequest({
        requestId: 'wt-read',
        kind: 'WORKSPACE_GIT',
        method: 'POST',
        path: '/workspace-git',
        headers: {},
        body: JSON.stringify({
          operation,
          path: targetPath,
          markerId: await register(targetPath),
        }),
      });
    try {
      await writeFile(join(root, 'base.txt'), 'before\n');
      git('add', 'base.txt');
      git('commit', '-qm', 'base');
      git('config', 'extensions.worktreeConfig', 'true');
      git('config', 'core.hooksPath', '.husky/_');

      const wt1 = join(temp, 'wt-1');
      const wt2 = join(temp, 'wt-2');
      git('worktree', 'add', '-q', '-b', 'feat-legacy-wt', wt1, 'HEAD');
      git('worktree', 'add', '-q', '-b', 'feat-legacy-wt2', wt2, 'HEAD');
      const wt1GitDir = join(root, '.git', 'worktrees', 'wt-1');
      await writeFile(
        join(wt1GitDir, 'config.worktree'),
        '[core]\n\tautocrlf = input\n',
      );
      await writeFile(join(wt1, 'base.txt'), 'after\r\n');
      await writeFile(join(wt1, 'added.txt'), 'new-wt-file\n');

      // Live concurrent sibling worktree commit does not trigger false 409 on wt1.
      await writeFile(join(wt2, 'sib.txt'), 'sib\n');
      git('-C', wt2, 'add', 'sib.txt');
      const [status, diff] = await Promise.all([
        readWith(allowedAgent, wt1, 'status'),
        readWith(allowedAgent, wt1, 'diff'),
        new Promise<void>((resolve, reject) =>
          execFile(
            'git',
            [
              '-C',
              wt2,
              '-c',
              'user.name=test',
              '-c',
              'user.email=test@example.com',
              '-c',
              `core.hooksPath=${devNull}`,
              'commit',
              '-qm',
              'sibling',
            ],
            (err) => (err ? reject(err) : resolve()),
          ),
        ),
      ]);
      expect(status.status).toBe(200);
      expect(JSON.parse(status.body!)).toEqual({
        branch: 'feat-legacy-wt',
        changed: 2,
        isWorktree: true,
      });
      expect(diff.status).toBe(200);
      const patch = JSON.parse(diff.body!).diff as string;
      expect(patch).toContain('+after\n');
      expect(patch).not.toContain('\r');
      expect(patch).toContain('+new-wt-file');

      // Worktree-only allowedRoots (mainRepo outside allowedRoots) -> 409.
      const narrowAgent = new PersonalWorkerAgent({
        config: {
          version: 1,
          serverUrl: 'http://127.0.0.1:1',
          nodeId: 'node',
          deviceToken: 'test',
          displayName: 'worker',
          allowedRoots: [wt1],
          allowShell: false,
        },
        clientVersion: '0.35.0',
      });
      try {
        expect((await readWith(narrowAgent, wt1)).status).toBe(409);
      } finally {
        await narrowAgent.stop();
      }

      // Spoofed worktree (back-pointer mismatch) -> 409.
      const spoofed = join(temp, 'spoofed-wt');
      await mkdir(spoofed);
      await writeFile(join(spoofed, '.git'), `gitdir: ${wt1GitDir}\n`);
      expect((await readWith(allowedAgent, spoofed)).status).toBe(409);

      // Bare repo worktree and .git/modules/* submodule -> 409.
      const bare = join(temp, 'bare.git');
      git('init', '-q', '--bare', bare);
      git('push', '-q', bare, 'HEAD:refs/heads/main');
      const bareWt = join(temp, 'bare-wt');
      git('-C', bare, 'worktree', 'add', '-q', bareWt, 'main');
      expect((await readWith(allowedAgent, bareWt)).status).toBe(409);

      const subMod = join(root, '.git', 'modules', 'sub');
      await mkdir(join(subMod, 'objects'), { recursive: true });
      await mkdir(join(subMod, 'refs'), { recursive: true });
      await writeFile(join(subMod, 'HEAD'), 'ref: refs/heads/main\n');
      const subDir = join(temp, 'sub-checkout');
      await mkdir(subDir);
      await writeFile(join(subDir, '.git'), `gitdir: ${subMod}\n`);
      expect((await readWith(allowedAgent, subDir)).status).toBe(409);

      // Malicious config.worktree (fsmonitor / sshCommand / hooksPath) -> 409, zero execution.
      const sentinel = join(temp, 'wt-evil-sentinel');
      const script = join(temp, 'wt-evil.sh');
      await writeFile(script, `#!/bin/sh\necho pwned > "${sentinel}"\n`);
      if (process.platform !== 'win32') await chmod(script, 0o755);
      for (const cfg of [
        `[core]\n\tfsmonitor = "${script}"\n`,
        `[core]\n\tsshCommand = "${script}"\n`,
        `[core]\n\thooksPath = "${temp}"\n`,
      ]) {
        await writeFile(join(wt1GitDir, 'config.worktree'), cfg);
        expect((await readWith(allowedAgent, wt1, 'diff')).status).toBe(409);
      }
      expect(existsSync(sentinel)).toBe(false);
      await rm(join(wt1GitDir, 'config.worktree'));

      // Alternates in gitDir & symlink in commonDir/refs -> 409.
      await mkdir(join(wt1GitDir, 'objects', 'info'), { recursive: true });
      await writeFile(
        join(wt1GitDir, 'objects', 'info', 'alternates'),
        `${temp}\n`,
      );
      expect((await readWith(allowedAgent, wt1)).status).toBe(409);
      await rm(join(wt1GitDir, 'objects'), { recursive: true, force: true });
      if (process.platform !== 'win32') {
        await symlink(
          join(temp, 'wt-evil.sh'),
          join(root, '.git', 'refs', 'heads', 'evil-link'),
        );
        expect((await readWith(allowedAgent, wt1)).status).toBe(409);
      }
    } finally {
      await allowedAgent.stop();
    }
  });
});
