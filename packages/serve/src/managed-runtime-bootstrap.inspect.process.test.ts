/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
  promises as fs,
} from 'node:fs';
import {
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run, StaleSnapshot } from './managed-git/changes/changes.js';
import { pinHostMachineId } from './managed-runtime-bootstrap.test-helper.js';

const api = pathToFileURL(
  createRequire(import.meta.url).resolve('tsx/esm/api'),
).href;
const source = new URL('./managed-runtime-bootstrap.ts', import.meta.url).href;
const tsconfig = fileURLToPath(
  new URL('../../cli/tsconfig.json', import.meta.url),
);

describe.skipIf(process.platform === 'win32')(
  'inspect bootstrap process and child lifecycle',
  () => {
    let temp: string;

    beforeEach(async () => {
      pinHostMachineId();
      temp = await realpath(await mkdtemp(path.join(tmpdir(), 'd9-proc-')));
    });

    afterEach(async () => {
      await rm(temp, { recursive: true, force: true });
    });

    function setupWorktree(...initArgs: string[]) {
      const workspace = path.join(temp, 'ws');
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
      mkdirSync(workspace, { recursive: true });
      git('init', '-q', '-b', 'main', ...initArgs);
      writeFileSync(path.join(workspace, 'tracked.txt'), 'base\n');
      git('add', 'tracked.txt');
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'base');
      const cwdRelative = '.qwen-managed-worktrees/one';
      git('worktree', 'add', '-q', '--detach', cwdRelative);
      const wt = path.join(workspace, cwdRelative);
      const baseCommit = git('rev-parse', 'HEAD');
      const ctx = {
        root: wt,
        baseCommit,
        scopeVersion: 'a'.repeat(64),
        signal: new AbortController().signal,
      };
      return {
        workspace,
        wt,
        cwdRelative,
        baseCommit,
        git,
        async changes() {
          const result = await run(ctx, { operation: 'changes' });
          if (result.operation !== 'changes') throw new Error();
          return result.data;
        },
        async patch(snapshot: string) {
          const result = await run(ctx, { operation: 'patch', snapshot });
          if (result.operation !== 'patch') throw new Error();
          return result.data.patch;
        },
      };
    }

    it('serves clean and changed Session changes over real stdin/stdout in a strict envelope', async () => {
      const { workspace, wt, cwdRelative, baseCommit } = setupWorktree();
      const id = (dir: string) => {
        const s = statSync(dir, { bigint: true });
        return { device: String(s.dev), inode: String(s.ino) };
      };
      const entry = path.join(temp, 'entry.mjs');
      await writeFile(
        entry,
        `import {register} from ${JSON.stringify(api)};\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nawait (await import(${JSON.stringify(source)})).runManagedRuntimeBootstrap();\n`,
      );
      const inspect: {
        protocolVersion: number;
        operation: string;
        baseCommit: string;
        scopeVersion: string;
      } = {
        protocolVersion: 1,
        operation: 'changes',
        baseCommit,
        scopeVersion: 'a'.repeat(64),
      };
      const request = {
        protocolVersion: 1,
        operation: 'probe',
        nodeId: 'local-files',
        stateDirectory: path.join(temp, 'state'),
        root: workspace,
        allowedRoots: [workspace],
        cwdRelative,
        localRootIdentity: id(workspace),
        sessionFileScope: {
          sessionId: 's',
          contextDigest: `sha256:${'c'.repeat(64)}`,
          worktreeId: 'one',
          worktreeRevision: 1,
          cwdRelative,
          worktreeRootIdentity: id(wt),
        },
        inspect,
      };
      const send = (body: unknown) => {
        const res = spawnSync(process.execPath, [entry], {
          input: JSON.stringify(body),
          encoding: 'utf8',
          timeout: 20000,
          maxBuffer: 3 * 1024 * 1024,
        });
        expect(res.status).toBe(0);
        expect(res.stderr).toBe('');
        expect(Buffer.byteLength(res.stdout)).toBeLessThanOrEqual(
          2 * 1024 * 1024,
        );
        expect(res.stdout.endsWith('\n')).toBe(true);
        const envelope = JSON.parse(res.stdout);
        expect(Object.keys(envelope).sort()).toEqual([
          'ok',
          'protocolVersion',
          'result',
        ]);
        expect(envelope.protocolVersion).toBe(1);
        expect(envelope.ok).toBe(true);
        expect(typeof envelope.result.qwenVersion).toBe('string');
        return envelope.result.inspect;
      };

      const clean = send(request);
      expect(clean).toMatchObject({
        protocolVersion: 1,
        operation: 'changes',
        data: { v: 1, baseCommit, head: baseCommit, files: [] },
      });
      await writeFile(path.join(wt, 'tracked.txt'), 'base\nsession edit\n');
      await writeFile(path.join(workspace, 'root-only.txt'), 'ignore\n');
      const changed = send(request);
      expect(changed.operation).toBe('changes');
      expect(changed.data.files).toEqual([
        { path: 'tracked.txt', status: 'M' },
      ]);
      const patch = send({
        ...request,
        inspect: {
          ...inspect,
          operation: 'patch',
          snapshot: changed.data.snapshot,
        },
      });
      expect(patch).toMatchObject({
        protocolVersion: 1,
        operation: 'patch',
        data: { v: 1, patch: expect.stringContaining('+session edit') },
      });
      execFileSync('git', ['apply', '--check', '-'], {
        cwd: workspace,
        input: patch.data.patch,
      });
      const stale = send({
        ...request,
        inspect: {
          ...inspect,
          operation: 'patch',
          snapshot: 'f'.repeat(64),
        },
      });
      expect(stale).toEqual({
        protocolVersion: 1,
        error: { code: 'workspace_git_conflict' },
      });
    });

    it('applies info/attributes overrides when hashing files and rejecting stale patches', async () => {
      const { workspace, wt, git, changes, patch } = setupWorktree();
      const info = path.join(workspace, '.git/info/attributes');
      const attrs = path.join(wt, '.gitattributes');
      await writeFile(attrs, '*.txt text\n');
      await writeFile(info, '*.txt -text\n');
      const before = await changes();
      expect(before.files).toEqual([{ path: '.gitattributes', status: 'A' }]);
      await writeFile(path.join(wt, 'tracked.txt'), 'base\r\n');
      expect(git('-C', wt, 'diff', '--name-only')).toBe('tracked.txt');
      const after = await changes();
      expect(after.files).toContainEqual({ path: 'tracked.txt', status: 'M' });
      expect(after.snapshot).not.toBe(before.snapshot);
      await expect(patch(before.snapshot)).rejects.toBeInstanceOf(
        StaleSnapshot,
      );
      const exported = await patch(after.snapshot);
      expect(exported).toContain('+base\r\n');
      expect(exported).toContain('+*.txt text\n');

      await rm(attrs);
      await writeFile(info, '*.txt text eol=crlf\n');
      expect((await changes()).files).toEqual([]);

      const settled = await changes();
      await writeFile(info, '*.txt text\n');
      const infoOnly = await changes();
      expect(infoOnly.files).toEqual([]);
      expect(infoOnly.snapshot).not.toBe(settled.snapshot);
      await expect(patch(settled.snapshot)).rejects.toBeInstanceOf(
        StaleSnapshot,
      );
    });

    it('keeps encoding and ident conversion for indexed CRLF under text=auto', async () => {
      const { workspace, wt, git, changes, patch } = setupWorktree();
      const encoded = path.join(wt, 'encoded.txt');
      const mixed = path.join(wt, 'mixed.txt');
      await writeFile(encoded, 'base\r\n');
      await writeFile(mixed, 'one\r\ntwo\n');
      git('-C', wt, '-c', 'core.autocrlf=false', 'add', '.');
      await writeFile(
        path.join(wt, '.gitattributes'),
        '*.txt text=auto\nencoded.txt working-tree-encoding=UTF-16LE\nmixed.txt ident\n',
      );
      await writeFile(encoded, Buffer.from('edited\r\n', 'utf16le'));
      await writeFile(mixed, 'one\r\n$Id: expanded $\n');
      const listed = await changes();
      expect(listed.files).toContainEqual({ path: 'encoded.txt', status: 'A' });
      execFileSync('git', ['apply', '--cached', '--whitespace=nowarn', '-'], {
        cwd: workspace,
        input: await patch(listed.snapshot),
      });
      git('-C', wt, 'add', '-A');
      expect(git('write-tree')).toBe(git('-C', wt, 'write-tree'));
    });

    it('uses the indexed attributes until their deletion is staged', async () => {
      const { wt, git, changes, patch } = setupWorktree();
      const attrs = path.join(wt, '.gitattributes');
      await writeFile(attrs, '*.txt -diff\n');
      git('-C', wt, 'add', '.gitattributes');
      await rm(attrs);
      await writeFile(path.join(wt, 'tracked.txt'), 'edited\n');
      expect(git('-C', wt, 'diff', '--numstat', 'HEAD')).toBe(
        '-\t-\ttracked.txt',
      );
      const before = await changes();
      expect(before.files).toEqual([{ path: 'tracked.txt', status: 'binary' }]);
      await expect(patch(before.snapshot)).rejects.toThrow(
        'Session changes unavailable',
      );
      git('-C', wt, 'add', '-u', '.gitattributes');
      const after = await changes();
      expect(after.files).toEqual([{ path: 'tracked.txt', status: 'M' }]);
      expect(await patch(after.snapshot)).toContain('+edited');
    });

    it('refuses attribute files under symlinked ancestors and symlinked info directories', async () => {
      const { root, baseCommit } = (() => {
        const repo = path.join(temp, 'p1-repo');
        const g = (...a: string[]) =>
          execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
        mkdirSync(path.join(repo, 'sub'), { recursive: true });
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
        writeFileSync(path.join(repo, '.gitignore'), 'sub\n');
        writeFileSync(path.join(repo, 'a.txt'), 'a\n');
        writeFileSync(path.join(repo, 'sub', 'x'), 'x base\n');
        g('add', '.gitignore', 'a.txt');
        g('add', '-f', 'sub/x');
        g('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'base');
        return { root: repo, baseCommit: g('rev-parse', 'HEAD') };
      })();
      const wt = path.join(temp, 'p1-wt');
      execFileSync('git', ['worktree', 'add', '-q', '--detach', wt], {
        cwd: root,
      });
      const ext = path.join(temp, 'external');
      mkdirSync(ext);
      await writeFile(path.join(ext, '.gitattributes'), 'x binary\n');
      await rm(path.join(wt, 'sub', 'x'));
      execFileSync('git', ['rm', '--cached', 'sub/x'], { cwd: wt });
      await rm(path.join(wt, 'sub'), { recursive: true });
      await writeFile(path.join(wt, '.gitignore'), 'sub\n');
      await symlink(ext, path.join(wt, 'sub'));
      const ctx = {
        root: wt,
        baseCommit,
        scopeVersion: 'a'.repeat(64),
        signal: new AbortController().signal,
      };
      await expect(run(ctx, { operation: 'changes' })).rejects.toMatchObject({
        status: 409,
      });
      await rm(path.join(wt, 'sub'));
      await expect(run(ctx, { operation: 'changes' })).resolves.toMatchObject({
        data: { files: [{ path: 'sub/x', status: 'D' }] },
      });
      const infoTarget = path.join(temp, 'external-info');
      mkdirSync(infoTarget);
      await writeFile(path.join(infoTarget, 'attributes'), '*.txt -diff\n');
      const gitInfo = path.join(root, '.git', 'info');
      await rename(gitInfo, path.join(root, '.git', 'info-backup'));
      await symlink(infoTarget, gitInfo);
      await expect(run(ctx, { operation: 'changes' })).rejects.toMatchObject({
        status: 409,
      });
    });

    it('preserves indexed CRLF under text=auto and invalidates snapshots across worktree EOL flips', async () => {
      const { workspace, wt, git, baseCommit, changes, patch } =
        setupWorktree();
      const tracked = path.join(wt, 'tracked.txt');
      await writeFile(tracked, 'base\r\n');
      git('-C', wt, '-c', 'core.autocrlf=false', 'add', 'tracked.txt');
      await writeFile(
        path.join(workspace, '.git/info/attributes'),
        '*.txt text=auto\n',
      );
      await writeFile(tracked, 'base\n');
      await writeFile(path.join(wt, 'other.txt'), 'other\n');
      const first = await changes();
      expect(first.files).toEqual([{ path: 'other.txt', status: 'A' }]);
      await writeFile(tracked, 'base\r\n');
      expect(git('-C', wt, 'diff', 'HEAD', '--name-only')).toBe('tracked.txt');
      const third = await changes();
      expect(third.snapshot).not.toBe(first.snapshot);
      expect(third.files).toContainEqual({
        path: 'tracked.txt',
        status: 'M',
      });
      await expect(patch(first.snapshot)).rejects.toBeInstanceOf(StaleSnapshot);
      const exported = await patch(third.snapshot);
      const clean = path.join(temp, 'clean-apply');
      execFileSync(
        'git',
        ['worktree', 'add', '-q', '--detach', clean, baseCommit],
        { cwd: workspace },
      );
      execFileSync('git', ['apply', '-'], { cwd: clean, input: exported });
      expect(await readFile(path.join(clean, 'tracked.txt'), 'utf8')).toBe(
        'base\r\n',
      );
    });

    it('honors diff.<driver>.binary flags in snapshot and refuses text export for them', async () => {
      const { wt, git, changes, patch } = setupWorktree();
      await writeFile(path.join(wt, '.gitattributes'), '*.txt diff=opaque\n');
      const tracked = path.join(wt, 'tracked.txt');
      await writeFile(tracked, 'base\nworld\n');
      const first = await changes();
      git('config', '--local', 'diff.opaque.binary', 'true');
      expect(git('-C', wt, 'diff', '--numstat', 'HEAD')).toBe(
        '-\t-\ttracked.txt',
      );
      const binary = await changes();
      expect(binary.files).toContainEqual({
        path: 'tracked.txt',
        status: 'binary',
      });
      expect(binary.snapshot).not.toBe(first.snapshot);
      await expect(patch(first.snapshot)).rejects.toBeInstanceOf(StaleSnapshot);
      await expect(patch(binary.snapshot)).rejects.toThrow(
        'Session changes unavailable',
      );
      git('config', '--local', 'diff.opaque.binary', 'false');
      expect((await changes()).files).toContainEqual({
        path: 'tracked.txt',
        status: 'M',
      });
    });

    it('honors repository core.autocrlf when hashing clean CRLF worktrees', async () => {
      const repo = path.join(temp, 'autocrlf-repo');
      mkdirSync(repo);
      const g = (...a: string[]) =>
        execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
      g('init', '-q', '-b', 'main');
      g('config', 'core.autocrlf', 'true');
      writeFileSync(path.join(repo, 'tracked.txt'), 'line1\r\nline2\r\n');
      g('add', 'tracked.txt');
      g('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'base');
      const baseCommit = g('rev-parse', 'HEAD');
      writeFileSync(path.join(repo, 'tracked.txt'), 'line1\r\nline2\r\n');
      expect(g('status', '--porcelain')).toBe('');
      const ctx = {
        root: repo,
        baseCommit,
        scopeVersion: 'a'.repeat(64),
        signal: new AbortController().signal,
      };
      const clean = await run(ctx, { operation: 'changes' });
      expect(clean).toMatchObject({ data: { files: [] } });
      writeFileSync(path.join(repo, 'tracked.txt'), 'line1\r\nline2 edit\r\n');
      const edited = await run(ctx, { operation: 'changes' });
      expect(edited).toMatchObject({
        data: { files: [{ path: 'tracked.txt', status: 'M' }] },
      });

      g('config', 'core.autocrlf', 'false');
      writeFileSync(path.join(repo, 'tracked.txt'), 'staged\r\n');
      g('add', 'tracked.txt');
      g('config', 'core.autocrlf', 'true');
      writeFileSync(path.join(repo, 'tracked.txt'), 'staged-crlf\r\n');
      const implicit = await run(ctx, { operation: 'changes' });
      expect(implicit.operation).toBe('changes');
      if (implicit.operation !== 'changes') return;
      const exp = await run(ctx, {
        operation: 'patch',
        snapshot: implicit.data.snapshot,
      });
      if (exp.operation !== 'patch') throw new Error('expected patch');
      const cleanDir = path.join(temp, 'ac-clean-apply');
      execFileSync(
        'git',
        ['worktree', 'add', '-q', '--detach', cleanDir, baseCommit],
        { cwd: repo },
      );
      execFileSync('git', ['apply', '-'], {
        cwd: cleanDir,
        input: exp.data.patch,
      });
      expect(await readFile(path.join(cleanDir, 'tracked.txt'), 'utf8')).toBe(
        'staged-crlf\r\n',
      );
    });

    it('uses SHA-256 for clean, edited and deletion-only worktrees', async () => {
      const { workspace, wt, baseCommit, changes, patch } = setupWorktree(
        '--object-format=sha256',
      );
      expect(baseCommit).toHaveLength(64);
      expect((await changes()).files).toEqual([]);
      const file = path.join(wt, 'tracked.txt');
      await writeFile(file, 'edited\n');
      for (const status of ['M', 'D']) {
        if (status === 'D') await rm(file);
        const listed = await changes();
        expect(listed.files).toEqual([{ path: 'tracked.txt', status }]);
        const exported = await patch(listed.snapshot);
        expect(exported).toContain(
          status === 'D' ? '+++ /dev/null' : '+edited\n',
        );
        execFileSync('git', ['apply', '--check', '--cached', '-'], {
          cwd: workspace,
          input: exported,
        });
      }
    });

    it.each([
      ['read-tree', 'abort'],
      ['config --no-includes', 'abort'],
      ['config --no-includes', 'timeout'],
    ])('kills the Git process group during %s on %s', async (command, stop) => {
      const { wt, baseCommit } = setupWorktree();
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      const bin = path.join(temp, 'bin');
      const pidFile = path.join(temp, 'grandchild.pid');
      await fs.mkdir(bin);
      await writeFile(
        path.join(bin, 'git'),
        [
          '#!/bin/sh',
          'case " $* " in',
          `  *" ${command} "*) sleep 30 & echo $! > "${pidFile}"; exec sleep 30 ;;`,
          'esac',
          `exec "${realGit}" "$@"`,
        ].join('\n'),
        { mode: 0o755 },
      );
      const controller = new AbortController();
      const started = Date.now();
      const timer = setInterval(() => {
        if (stop === 'abort' && existsSync(pidFile)) controller.abort();
      }, 25);
      const originalPath = process.env['PATH'];
      let grandchildPid = 0;
      try {
        process.env['PATH'] = `${bin}:${originalPath}`;
        await expect(
          run(
            {
              root: wt,
              baseCommit,
              scopeVersion: 'a'.repeat(64),
              signal: controller.signal,
              deadline: Date.now() + (stop === 'abort' ? 8000 : 2500),
            },
            { operation: 'changes' },
          ),
        ).rejects.toMatchObject({ status: 409 });
      } finally {
        clearInterval(timer);
        process.env['PATH'] = originalPath;
      }
      grandchildPid = Number(
        await fs.readFile(pidFile, 'utf8').catch(() => '0'),
      );
      expect(grandchildPid).toBeGreaterThan(0);
      let alive = true;
      for (let i = 0; i < 30 && alive; i++) {
        try {
          process.kill(grandchildPid, 0);
          if (process.platform === 'linux') {
            const stat = await fs
              .readFile(`/proc/${grandchildPid}/stat`, 'utf8')
              .catch(() => '');
            if (stat && stat.split(' ')[2] === 'Z') {
              alive = false;
              break;
            }
          } else if (process.platform === 'darwin') {
            const stat = spawnSync(
              'ps',
              ['-o', 'stat=', '-p', String(grandchildPid)],
              {
                encoding: 'utf8',
              },
            ).stdout?.trim();
            if (stat && stat.startsWith('Z')) {
              alive = false;
              break;
            }
          }
        } catch {
          alive = false;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (alive) process.kill(grandchildPid, 'SIGKILL');
      expect(alive).toBe(false);
      expect(Date.now() - started).toBeLessThan(5000);
    });
  },
);
