/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, statSync, writeFileSync, promises as fs } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from './managed-git/changes/changes.js';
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

    function setupWorktree() {
      const workspace = path.join(temp, 'ws');
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
      mkdirSync(workspace, { recursive: true });
      git('init', '-q', '-b', 'main');
      writeFileSync(path.join(workspace, 'tracked.txt'), 'base\n');
      git('add', 'tracked.txt');
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'base');
      const cwdRelative = '.qwen-managed-worktrees/one';
      git('worktree', 'add', '-q', '--detach', cwdRelative);
      const wt = path.join(workspace, cwdRelative);
      return {
        workspace,
        wt,
        cwdRelative,
        baseCommit: git('rev-parse', 'HEAD'),
        git,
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

    it('kills the whole Git process group promptly on abort so descendants cannot hold the call open', async () => {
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
          '  *" read-tree "*) sleep 30 & echo $! > "' +
            pidFile +
            '"; exec sleep 30 ;;',
          'esac',
          `exec "${realGit}" "$@"`,
        ].join('\n'),
        { mode: 0o755 },
      );
      const controller = new AbortController();
      const started = Date.now();
      const timer = setTimeout(() => controller.abort(), 800);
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
              deadline: Date.now() + 2500,
            },
            { operation: 'changes' },
          ),
        ).rejects.toMatchObject({ status: 409 });
      } finally {
        clearTimeout(timer);
        process.env['PATH'] = originalPath;
      }
      expect(Date.now() - started).toBeLessThan(4000);
      grandchildPid = Number(
        await fs.readFile(pidFile, 'utf8').catch(() => '0'),
      );
      expect(grandchildPid).toBeGreaterThan(0);
      let alive = true;
      for (let i = 0; i < 20 && alive; i++) {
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
          }
        } catch {
          alive = false;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(alive).toBe(false);
    });
  },
);
