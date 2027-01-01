/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runManagedWorkspaceGit } from './managed-workspace-git.js';
import { readWorkspaceGit, type Query } from './workspace-git-read.js';

vi.mock('node:child_process', { spy: true });

let root: string;
function gitEnv(env: Record<string, string>, ...args: string[]) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    input: undefined,
    env: {
      PATH: process.env['PATH'],
      HOME: root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
function git(...args: string[]) {
  return gitEnv({}, ...args);
}
function commitFile(path: string, text: string) {
  const full = join(root, path);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, text);
  git('add', '--', path);
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '-qm',
    'commit',
  );
}
async function identity(dir: string) {
  const s = await fsPromises.stat(dir, { bigint: true });
  return { device: String(s.dev), inode: String(s.ino) };
}
async function runManaged(raw: unknown, reader = readWorkspaceGit) {
  return runManagedWorkspaceGit(
    root,
    '.',
    raw,
    await identity(root),
    undefined,
    reader,
  );
}
function serializedSize(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

describe.skipIf(process.platform === 'win32')(
  'worker Git protocol budgets and deadline parity',
  () => {
    beforeEach(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'git-protocol-')));
      git('init', '-qb', 'main');
      commitFile('base.txt', 'base\n');
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    });

    function stash(text: string, name = 'T') {
      writeFileSync(join(root, 'base.txt'), text);
      git('-c', `user.name=${name}`, '-c', 'user.email=t@t', 'stash', 'push');
    }

    it('shares only the selected repository stash across subdirectories and linked sessions', async () => {
      const query = { protocolVersion: 1, operation: 'status' };
      const id = await identity(root);
      const sub = join(root, 'sub');
      mkdirSync(sub);
      const status = () =>
        runManagedWorkspaceGit(
          root,
          'sub',
          query,
          id,
          undefined,
          readWorkspaceGit,
        );
      expect(await status()).toMatchObject({ data: { stashCount: 0 } });
      stash('one');
      expect(await status()).toMatchObject({ data: { stashCount: 1 } });
      stash('two');
      git('pack-refs', '--all');
      const cwdRelative = '.qwen-managed-worktrees/child';
      const target = join(root, cwdRelative);
      git('worktree', 'add', '-qb', 'child', target);
      writeFileSync(join(root, 'base.txt'), 'main only');
      const snapshot = () => [
        git('show-ref'),
        ...['HEAD', 'index', 'logs/refs/stash', 'worktrees/child/index'].map(
          (file) => readFileSync(join(root, '.git', file)),
        ),
      ];
      const before = snapshot();
      expect(await status()).toMatchObject({
        data: { branch: 'main', unstaged: 1, stashCount: 2 },
      });
      const scope = {
        sessionId: 's',
        contextDigest: `sha256:${'a'.repeat(64)}`,
        worktreeId: 'child',
        worktreeRevision: 1,
        cwdRelative,
        worktreeRootIdentity: await identity(target),
      };
      expect(
        await runManagedWorkspaceGit(
          root,
          cwdRelative,
          query,
          id,
          scope,
          readWorkspaceGit,
        ),
      ).toMatchObject({
        data: { branch: 'child', unstaged: 0, stashCount: 2 },
      });
      expect(snapshot()).toEqual(before);
      git('-C', sub, 'init', '-qb', 'nested');
      expect(await status()).toMatchObject({
        data: { branch: 'nested', stashCount: 0 },
      });
    });

    it('counts stashes with a tab in the committer name', async () => {
      stash('one', 'A\tB');
      stash('two');
      expect(
        await runManaged({ protocolVersion: 1, operation: 'status' }),
      ).toMatchObject({ data: { branch: 'main', stashCount: 2 } });
    });

    it('omits unknown stash counts without losing status', async () => {
      stash('one');
      stash('two');
      writeFileSync(join(root, 'base.txt'), 'unstaged change');
      const log = join(root, '.git/logs/refs/stash');
      const valid = readFileSync(log);
      const unknown = async () => {
        const response = await runManaged({
          protocolVersion: 1,
          operation: 'status',
        });
        expect(response).toMatchObject({
          data: { branch: 'main', unstaged: 1 },
        });
        expect(response['data']).not.toHaveProperty('stashCount');
      };
      writeFileSync(log, valid.toString().replace('<t@t>', '<t@t>>'));
      await unknown();
      writeFileSync(
        log,
        valid
          .toString()
          .replace(git('rev-parse', 'refs/stash'), git('rev-parse', 'HEAD')),
      );
      await unknown();
      writeFileSync(log, 'invalid\n');
      await unknown();
      writeFileSync(log, valid.subarray(0, -1));
      await unknown();
      writeFileSync(
        log,
        valid.toString().repeat(Math.ceil((1024 * 1024) / valid.length) + 1),
      );
      await unknown();
      rmSync(log);
      await unknown();
    });

    it('keeps the request deadline for the optional stash probe', async () => {
      const bin = join(root, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh
PATH=\${PATH#*:}
for a in "$@"; do
  if [ "$a" = refs/stash ]; then
    touch probe-started
    exec /bin/sleep 10
  fi
done
exec git "$@"
`,
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
      const start = Date.now();
      await expect(
        readWorkspaceGit(root, { operation: 'status' }, start + 2000),
      ).rejects.toMatchObject({
        code: 'workspace_git_unavailable',
        cause: 'timeout',
      });
      expect(readFileSync(join(root, 'probe-started'))).toHaveLength(0);
      expect(Date.now() - start).toBeLessThan(5000);
    });

    it('rejects Java-blank branch names while allowing non-breaking space', async () => {
      git('checkout', '-qb', '\u3000');
      await expect(
        readWorkspaceGit(root, { operation: 'status' }),
      ).rejects.toMatchObject({ code: 'workspace_git_unavailable' });
      expect(
        await runManaged({ protocolVersion: 1, operation: 'status' }),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_unavailable' },
      });
      git('checkout', '-qb', '\u00a0');
      expect(
        await readWorkspaceGit(root, { operation: 'status' }),
      ).toMatchObject({
        operation: 'status',
        data: { branch: '\u00a0' },
      });
    });

    it('refuses author dates that cannot round-trip as exact safe integers', async () => {
      gitEnv(
        {
          GIT_AUTHOR_DATE: '@9223372036854775296 +0000',
          GIT_COMMITTER_DATE: '@9223372036854775296 +0000',
        },
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        'commit',
        '--allow-empty',
        '-qm',
        'extreme',
      );
      await expect(
        readWorkspaceGit(root, { operation: 'log' }),
      ).rejects.toMatchObject({ code: 'workspace_git_unavailable' });
      expect(
        await runManaged({ protocolVersion: 1, operation: 'log' }),
      ).toMatchObject({ error: { code: 'workspace_git_unavailable' } });
    });

    it('bounds diffFile JSON size under 2 MiB when control characters expand', async () => {
      writeFileSync(
        join(root, 'base.txt'),
        ('\x01'.repeat(885) + '\n').repeat(400),
      );
      const r = await readWorkspaceGit(root, {
        operation: 'diffFile',
        path: 'base.txt',
      });
      expect(r.data).toMatchObject({ available: true, truncated: true });
      expect(serializedSize(r)).toBeLessThan(1_900_000);

      writeFileSync(join(root, 'one-line.txt'), '\x01'.repeat(500_000));
      const untracked = await readWorkspaceGit(root, {
        operation: 'diffFile',
        path: 'one-line.txt',
      });
      expect(untracked.data).toMatchObject({
        available: true,
        truncated: true,
      });
      expect(serializedSize(untracked)).toBeLessThan(1_900_000);
    });

    it('paginates log by serialized byte budget while preserving hasMore', async () => {
      const tree = git('write-tree');
      let parent = git('rev-parse', 'HEAD');
      for (let i = 0; i < 20; i++) {
        parent = git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.org',
          'commit-tree',
          tree,
          '-p',
          parent,
          '-m',
          `commit-${i}-` + 'x'.repeat(100_000),
        );
      }
      git('update-ref', 'refs/heads/main', parent);
      const first = await readWorkspaceGit(root, {
        operation: 'log',
        limit: 200,
      });
      if (first.operation !== 'log') throw new Error('unexpected operation');
      expect(first.data.entries.length).toBeGreaterThan(0);
      expect(first.data.entries.length).toBeLessThan(20);
      expect(first.data.hasMore).toBe(true);
      expect(serializedSize(first)).toBeLessThan(1_900_000);
      const second = await readWorkspaceGit(root, {
        operation: 'log',
        skip: first.data.entries.length,
        limit: 200,
      });
      if (second.operation !== 'log') throw new Error('unexpected operation');
      expect(second.data.hasMore).toBe(false);
      expect(
        [...first.data.entries, ...second.data.entries].map((e) => e.sha),
      ).toEqual(git('rev-list', 'HEAD').split('\n'));
    });

    it('trims a single oversized commit subject into one Java-valid entry', async () => {
      const tree = git('write-tree');
      const sha = execFileSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit-tree', tree],
        {
          cwd: root,
          input: 's'.repeat(2_500_000),
          encoding: 'utf8',
          env: { PATH: process.env['PATH'], HOME: root },
        },
      ).trim();
      git('update-ref', 'refs/heads/main', sha);
      const r = await readWorkspaceGit(root, { operation: 'log', limit: 10 });
      if (r.operation !== 'log') throw new Error('unexpected operation');
      expect(r.data.entries.length).toBe(1);
      expect(serializedSize(r)).toBeLessThan(1_900_000);
    });

    it('drains log and patch output buffered at successful Git exit', async () => {
      const real =
        await vi.importActual<typeof import('node:child_process')>(
          'node:child_process',
        );
      let delayed = 0;
      vi.mocked(spawn).mockImplementation((cmd, args, opts) => {
        const child = real.spawn(cmd, args, opts);
        const out = child.stdout;
        if (out && (args.includes('log') || args.includes('--src-prefix=a/'))) {
          process.nextTick(() => out.pause());
          child.once('exit', () => {
            delayed++;
            out.resume();
          });
        }
        return child;
      });
      writeFileSync(join(root, 'base.txt'), 'changed\n');
      expect(await readWorkspaceGit(root, { operation: 'log' })).toMatchObject({
        data: { entries: [{ subject: 'commit' }] },
      });
      expect(
        await readWorkspaceGit(root, {
          operation: 'diffFile',
          path: 'base.txt',
        }),
      ).toMatchObject({
        data: { available: true, hunks: [{ lines: ['-base', '+changed'] }] },
      });
      expect(delayed).toBe(2);
    });

    it.each(['exit 0', "trap '' TERM; exec /bin/sleep 30"])(
      'times out while a descendant holds stdout after %s',
      async (action) => {
        const fakeBin = join(root, 'fakebin');
        const pidFile = join(root, 'bg.pid');
        mkdirSync(fakeBin);
        const script = `#!/bin/sh
PATH=\${PATH#*:}
for a in "$@"; do
  if [ "$a" = "status" ]; then
    /bin/sleep 30 &
    echo $! > bg.pid
    ${action}
  fi
done
exec git "$@"
`;
        writeFileSync(join(fakeBin, 'git'), script, { mode: 0o755 });
        vi.stubEnv('PATH', `${fakeBin}:${process.env['PATH']}`);
        const started = Date.now();
        try {
          await expect(
            readWorkspaceGit(root, { operation: 'status' }, started + 2000),
          ).rejects.toMatchObject({
            code: 'workspace_git_unavailable',
            cause: 'timeout',
          });
        } finally {
          const pid = Number(readFileSync(pidFile, 'utf8'));
          expect(pid).toBeGreaterThan(0);
          process.kill(pid, 'SIGKILL');
        }
        expect(Date.now() - started).toBeLessThan(12_000);
      },
      20_000,
    );

    it('reads unborn branches containing U+2028 with hasHead false and unavailable reads', async () => {
      const u = join(root, 'unborn-u2028');
      mkdirSync(u);
      const branch = 'a\u2028b';
      execFileSync('git', ['init', '-qb', branch], {
        cwd: u,
        env: { PATH: process.env['PATH'], HOME: u },
      });
      writeFileSync(join(u, 'u.txt'), 'x\n');
      const st = await identity(u);
      const probeGit = (q: Record<string, unknown>) =>
        runManagedWorkspaceGit(
          u,
          '.',
          { protocolVersion: 1, ...q },
          st,
          undefined,
          readWorkspaceGit,
        );
      expect(await probeGit({ operation: 'status' })).toMatchObject({
        data: { branch, hasHead: false },
      });
      for (const q of [
        { operation: 'diff' },
        { operation: 'log' },
        { operation: 'diffFile', path: 'u.txt' },
      ]) {
        expect(await probeGit(q)).toMatchObject({
          data: { available: false },
        });
      }
    });

    it('fails closed instead of returning a false terminal page when one entry cannot fit the log budget', async () => {
      const tree = git('write-tree');
      const mk = (parents: string[], authorName: string, subject: string) =>
        execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
          cwd: root,
          input: `tree ${tree}\n${parents.map((p) => 'parent ' + p).join('\n') + (parents.length ? '\n' : '')}author ${authorName} <a@b> 1700000000 +0000\ncommitter T <t@e> 1700000000 +0000\n\n${subject}\n`,
          encoding: 'utf8',
          env: { PATH: process.env['PATH'], HOME: root },
        }).trim();
      const tip = git('rev-parse', 'HEAD');
      const huge = mk([tip], 'A'.repeat(2_200_000), 'huge-middle');
      const top = mk([huge], 'T', 'newest-normal');
      git('update-ref', 'refs/heads/main', top);
      const p1 = await runManaged({
        protocolVersion: 1,
        operation: 'log',
        limit: 10,
        skip: 0,
      });
      expect(p1).toMatchObject({
        operation: 'log',
        data: { hasMore: true, entries: [{ subject: 'newest-normal' }] },
      });
      const p2 = await runManaged({
        protocolVersion: 1,
        operation: 'log',
        limit: 10,
        skip: 1,
      });
      expect(p2).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_unavailable' },
      });
    });

    it('passes a total deadline into the reader and fails budget overruns as unavailable', async () => {
      const seen: Array<number | undefined> = [];
      const reader = async (dir: string, q: Query, deadline?: number) => {
        seen.push(deadline);
        return readWorkspaceGit(dir, q);
      };
      expect(
        await runManaged({ protocolVersion: 1, operation: 'status' }, reader),
      ).toMatchObject({ operation: 'status' });
      expect(typeof seen[0]).toBe('number');

      const realNow = Date.now.bind(Date);
      let calls = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => {
        calls++;
        return calls <= 3 ? realNow() : realNow() + 60_000;
      });
      expect(
        await runManaged({ protocolVersion: 1, operation: 'status' }, reader),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_unavailable' },
      });
    });

    it('rejects reftable tables.list path traversal before dispatch while reading valid reftable repos', async () => {
      const rt = join(root, 'rt');
      mkdirSync(rt);
      execFileSync('git', ['init', '-qb', 'main', '--ref-format=reftable'], {
        cwd: rt,
        env: { PATH: process.env['PATH'], HOME: rt },
      });
      writeFileSync(join(rt, 'f.txt'), 'rt-content\n');
      const env = {
        PATH: process.env['PATH'],
        HOME: rt,
        GIT_CONFIG_NOSYSTEM: '1',
      };
      execFileSync('git', ['add', '.'], { cwd: rt, env });
      execFileSync(
        'git',
        ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', 'rt'],
        { cwd: rt, env },
      );
      const st = await identity(rt);
      const call = (read = readWorkspaceGit) =>
        runManagedWorkspaceGit(
          rt,
          '.',
          { protocolVersion: 1, operation: 'log', limit: 5 },
          st,
          undefined,
          read,
        );
      expect(await call()).toMatchObject({
        operation: 'log',
        data: { available: true },
      });

      const listPath = join(rt, '.git', 'reftable', 'tables.list');
      for (const bad of [
        '../../../../outside.ref\n',
        'sub/inner.ref\n',
        '.hidden.ref\n',
      ]) {
        writeFileSync(listPath, bad);
        const spy = vi.fn(readWorkspaceGit);
        expect(await call(spy)).toEqual({
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        });
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('rejects worktree-private reftable tables.list traversal in session scope', async () => {
      const rt = join(root, 'rt-session-parent');
      mkdirSync(rt);
      execFileSync('git', ['init', '-qb', 'main', '--ref-format=reftable'], {
        cwd: rt,
        env: { PATH: process.env['PATH'], HOME: rt },
      });
      writeFileSync(join(rt, 'f.txt'), 'base\n');
      const env = {
        PATH: process.env['PATH'],
        HOME: rt,
        GIT_CONFIG_NOSYSTEM: '1',
      };
      execFileSync('git', ['add', '.'], { cwd: rt, env });
      execFileSync(
        'git',
        ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', 'c1'],
        { cwd: rt, env },
      );
      const cwdRel = '.qwen-managed-worktrees/wt-rt';
      const wtPath = join(rt, cwdRel);
      execFileSync('git', ['worktree', 'add', '-qb', 'branch-rt', wtPath], {
        cwd: rt,
        env,
      });
      const st = await identity(rt);
      const scope = {
        sessionId: 'sess-rt',
        contextDigest: 'sha256:' + 'c'.repeat(64),
        worktreeId: 'wt-rt',
        worktreeRevision: 1,
        cwdRelative: cwdRel,
        worktreeRootIdentity: await identity(wtPath),
      };
      expect(
        await runManagedWorkspaceGit(
          rt,
          cwdRel,
          { protocolVersion: 1, operation: 'status' },
          st,
          scope,
          readWorkspaceGit,
        ),
      ).toMatchObject({ data: { branch: 'branch-rt' } });

      const dotGit = readFileSync(join(wtPath, '.git'), 'utf8').trim();
      const gitAdmin = resolve(wtPath, dotGit.slice('gitdir: '.length).trim());
      writeFileSync(
        join(gitAdmin, 'reftable', 'tables.list'),
        '../../../../../outside.ref\n',
      );
      const spy = vi.fn(readWorkspaceGit);
      expect(
        await runManagedWorkspaceGit(
          rt,
          cwdRel,
          { protocolVersion: 1, operation: 'status' },
          st,
          scope,
          spy,
        ),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_scope_invalid' },
      });
      expect(spy).not.toHaveBeenCalled();
    });

    it('maps filesystem errno failures to unavailable rather than scope_invalid', async () => {
      const target = join(root, '.git', 'refs');
      const realLstat = fsPromises.lstat.bind(fsPromises);
      vi.spyOn(fsPromises, 'lstat').mockImplementation((p, opts) => {
        if (String(p) === target)
          return Promise.reject(
            Object.assign(new Error('denied'), { code: 'EACCES' }),
          );
        return realLstat(p, opts as never);
      });
      expect(
        await runManaged({ protocolVersion: 1, operation: 'status' }),
      ).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_unavailable' },
      });
    });
  },
);
