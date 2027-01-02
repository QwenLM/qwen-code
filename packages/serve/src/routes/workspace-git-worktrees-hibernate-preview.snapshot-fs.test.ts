/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as snapshot from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';
import { parseDarwinLsofCwds } from './workspace-git-worktrees-hibernate-preview.js';

const roots: string[] = [];
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const LOCKFILE_CONTENT =
  "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n";
const DECLARED_PM = 'pnpm@11.24.0+sha512.0123456789abcdef';

const CAN_VALIDATE_SNAPSHOT_ON_HOST =
  process.platform === 'linux' ||
  (process.platform === 'darwin' &&
    (() => {
      for (const bin of ['lsof', '/usr/sbin/lsof']) {
        try {
          const out = execFileSync(bin, ['-n', '-P', '-d', 'cwd', '-F', 'n'], {
            encoding: 'utf8',
            timeout: 5_000,
            maxBuffer: 16 * 1024 * 1024,
          });
          if (parseDarwinLsofCwds(out).length > 0) return true;
        } catch (error) {
          const err = error as { stdout?: unknown; code?: unknown };
          if (
            err.code === 1 &&
            typeof err.stdout === 'string' &&
            parseDarwinLsofCwds(err.stdout).length > 0
          ) {
            return true;
          }
        }
      }
      return false;
    })());

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: NULL_DEVICE,
      GIT_CONFIG_SYSTEM: NULL_DEVICE,
    },
  });
}

function makeRepo(): { repo: string; worktree: string } {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-hibernate-snapfs-')),
  );
  roots.push(root);
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(
    path.join(repo, '.gitignore'),
    'dist/\npackages/*/dist/\nnode_modules/\npackages/*/node_modules/\n',
  );
  fs.writeFileSync(path.join(repo, '.nvmrc'), '22\n');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'snapshot-fs-fixture',
      private: true,
      packageManager: DECLARED_PM,
      scripts: { build: 'echo build' },
    }),
  );
  fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), LOCKFILE_CONTENT);
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'sub', 'tracked.txt'), 'tracked\n');
  fs.writeFileSync(path.join(repo, 'src.ts'), 'export const a = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'qwen/snapshot-fs');
  return { repo, worktree };
}

function setupPnpmWorktree(worktree: string): void {
  const pnpmDir = path.join(worktree, 'node_modules', '.pnpm');
  fs.mkdirSync(path.join(pnpmDir, 'pkg@1.0.0', 'node_modules', 'pkg'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(pnpmDir, 'pkg@1.0.0', 'node_modules', 'pkg', 'index.js'),
    'module.exports = 1;\n',
  );
  fs.symlinkSync(
    '.pnpm/pkg@1.0.0/node_modules/pkg',
    path.join(worktree, 'node_modules', 'pkg'),
  );
  fs.writeFileSync(path.join(pnpmDir, 'lock.yaml'), LOCKFILE_CONTENT);
  fs.writeFileSync(
    path.join(worktree, 'node_modules', '.modules.yaml'),
    JSON.stringify({
      layoutVersion: 5,
      packageManager: 'pnpm@11.24.0',
      virtualStoreDir: '.pnpm',
    }),
  );
  fs.mkdirSync(path.join(worktree, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(worktree, 'dist', 'bundle.js'),
    'console.log(1);\n',
  );
}

function mount(repo: string) {
  const runtime = {
    workspaceId: 'primary',
    workspaceCwd: repo,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: path.join(repo, '.session-runtime'),
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: {
        ...process.env,
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_CONFIG_SYSTEM: NULL_DEVICE,
      },
    },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge,
    generationGuard: createWorkspaceGenerationGuard(),
  } as unknown as WorkspaceRuntime;
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([runtime]),
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return app;
}

function preview(repo: string, worktree: string) {
  return request(mount(repo))
    .post('/workspaces/primary/git/worktrees/hibernate/preview')
    .send({ path: worktree });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(!CAN_VALIDATE_SNAPSHOT_ON_HOST)(
  'hibernate preview snapshot filesystem invariants (H1)',
  () => {
    it.each(['tracked', 'bare'])(
      'blocks a nested repository in a %s directory',
      async (kind) => {
        const { repo, worktree } = makeRepo();
        setupPnpmWorktree(worktree);
        if (kind === 'tracked') {
          git(path.join(worktree, 'sub'), 'init', '-q', '-b', 'main');
        } else {
          git(worktree, 'init', '-q', '--bare', 'inner.git');
        }

        const res = await preview(repo, worktree);
        expect(res.status).toBe(200);
        expect(res.body.reasons).toContain('nested_repository');
        expect(res.body.eligible).toBe(false);
        expect(res.body.snapshot.eligible).toBe(false);
      },
    );

    it.each(['ordinary', 'ignored', 'filtered'])(
      'counts the %s empty directory against the snapshot entry limit',
      async (kind) => {
        const limits: { DEFAULT_SNAPSHOT_MAX_FILES: number } = snapshot;
        vi.spyOn(limits, 'DEFAULT_SNAPSHOT_MAX_FILES', 'get').mockReturnValue(
          1,
        );
        const { repo, worktree } = makeRepo();
        setupPnpmWorktree(worktree);
        fs.appendFileSync(
          path.join(worktree, '.gitignore'),
          'ignored/\ntarget/debug/\n',
        );
        git(worktree, 'commit', '-qam', 'ignore local directory');
        const cache = path.join(worktree, 'target', 'debug');
        fs.mkdirSync(cache, { recursive: true });
        fs.writeFileSync(path.join(cache, 'output'), 'x');
        fs.writeFileSync(path.join(worktree, 'note.txt'), 'hi');
        const one = await preview(repo, worktree);
        expect(one.body.snapshot.eligible).toBe(true);

        const dir = path.join(worktree, kind);
        fs.mkdirSync(dir);
        if (kind === 'filtered') {
          fs.mkdirSync(path.join(dir, 'node_modules'));
          fs.writeFileSync(path.join(dir, 'node_modules', 'dependency'), 'x');
        }
        const two = await preview(repo, worktree);
        expect(two.body.reasons).toContain('snapshot_bounds_exceeded');
        expect(two.body.eligible).toBe(false);
        expect(two.body.snapshot.eligible).toBe(false);
        expect(two.body.snapshot.estimatedSourceBytes).toBeNull();
      },
    );

    it('counts the logical size of a sparse file once across hard links', async () => {
      const { repo, worktree } = makeRepo();
      setupPnpmWorktree(worktree);
      const file = path.join(worktree, 'sparse.bin');
      fs.writeFileSync(file, 'x');
      fs.truncateSync(file, snapshot.DEFAULT_SNAPSHOT_MAX_BYTES);
      fs.linkSync(file, path.join(worktree, 'alias.bin'));

      const atLimit = await preview(repo, worktree);
      expect(atLimit.body.snapshot).toMatchObject({
        required: true,
        eligible: true,
        estimatedSourceBytes: snapshot.DEFAULT_SNAPSHOT_MAX_BYTES,
      });

      fs.appendFileSync(file, 'x');
      const over = await preview(repo, worktree);
      expect(over.body.reasons).toContain('snapshot_bounds_exceeded');
      expect(over.body.eligible).toBe(false);
      expect(over.body.snapshot.eligible).toBe(false);
      expect(over.body.snapshot.estimatedSourceBytes).toBeNull();
      expect(
        over.body.restoreRequirements.estimatedRestoreFreeBytes,
      ).toBeNull();
    });

    it.each(['delete', 'rename'])(
      'checks serialized metadata for a large %s',
      async (operation) => {
        const { repo, worktree } = makeRepo();
        setupPnpmWorktree(worktree);
        const dir = '文'.repeat(54);
        const root = path.join(worktree, dir);
        fs.mkdirSync(root);
        // The raw paths fit in 64 KiB. JSON quoting, indentation and separators tip them over.
        for (let i = 0; i < 370; i++) {
          fs.writeFileSync(path.join(root, `${i}.txt`), String(i));
        }
        git(worktree, 'add', '--', dir);
        git(worktree, 'commit', '-qm', 'track long paths');
        if (operation === 'delete') {
          fs.unlinkSync(path.join(root, '0.txt'));
          const small = await preview(repo, worktree);
          expect(small.body.snapshot).toMatchObject({
            required: true,
            eligible: true,
            estimatedSourceBytes: 0,
          });
          fs.rmSync(root, { recursive: true });
        } else {
          git(worktree, 'mv', dir, 'renamed');
          expect(git(worktree, 'status', '--porcelain', '-z')).toContain(
            'R  renamed/',
          );
        }

        const res = await preview(repo, worktree);
        expect(res.status).toBe(200);
        expect(res.body.reasons).toContain('snapshot_bounds_exceeded');
        expect(res.body.eligible).toBe(false);
        expect(res.body.snapshot).toMatchObject({
          required: true,
          eligible: false,
          estimatedSourceBytes: null,
        });
        expect(
          res.body.restoreRequirements.estimatedRestoreFreeBytes,
        ).toBeNull();
      },
    );

    it('blocks nested and root non-regular entries including clean checkouts', async () => {
      const nested = makeRepo();
      setupPnpmWorktree(nested.worktree);
      execFileSync('mkfifo', [path.join(nested.worktree, 'sub', 'pipe')]);
      fs.writeFileSync(path.join(nested.worktree, 'note.txt'), 'note\n');

      const nestedRes = await preview(nested.repo, nested.worktree);
      expect(nestedRes.status).toBe(200);
      expect(nestedRes.body.eligible).toBe(false);
      expect(nestedRes.body.reasons).toContain('snapshot_non_regular_entry');
      expect(nestedRes.body.snapshot).toEqual({
        required: true,
        dirty: true,
        eligible: false,
        estimatedSourceBytes: 5,
      });

      const cleanNested = makeRepo();
      setupPnpmWorktree(cleanNested.worktree);
      execFileSync('mkfifo', [path.join(cleanNested.worktree, 'sub', 'pipe')]);

      const cleanNestedRes = await preview(
        cleanNested.repo,
        cleanNested.worktree,
      );
      expect(cleanNestedRes.status).toBe(200);
      expect(cleanNestedRes.body.eligible).toBe(false);
      expect(cleanNestedRes.body.reasons).toContain(
        'snapshot_non_regular_entry',
      );
      expect(cleanNestedRes.body.snapshot).toEqual({
        required: false,
        dirty: false,
        eligible: false,
        estimatedSourceBytes: 0,
      });

      const rootFifo = makeRepo();
      setupPnpmWorktree(rootFifo.worktree);
      execFileSync('mkfifo', [path.join(rootFifo.worktree, 'pipe')]);
      fs.writeFileSync(path.join(rootFifo.worktree, 'note.txt'), 'note\n');

      const rootRes = await preview(rootFifo.repo, rootFifo.worktree);
      expect(rootRes.status).toBe(200);
      expect(rootRes.body.eligible).toBe(false);
      expect(rootRes.body.reasons).toContain('snapshot_non_regular_entry');
      expect(rootRes.body.snapshot.eligible).toBe(false);
    }, 20_000);

    it('blocks clean tracked and untracked non-UTF-8 symlinks at root and nested paths', async () => {
      const nestedTracked = makeRepo();
      fs.symlinkSync(
        Buffer.from([0xff, 0x41]),
        path.join(nestedTracked.worktree, 'sub', 'badlink'),
      );
      git(nestedTracked.worktree, 'add', 'sub/badlink');
      git(nestedTracked.worktree, 'commit', '-qm', 'add bad symlink');
      setupPnpmWorktree(nestedTracked.worktree);

      const cleanRes = await preview(
        nestedTracked.repo,
        nestedTracked.worktree,
      );
      expect(cleanRes.status).toBe(200);
      expect(cleanRes.body.eligible).toBe(false);
      expect(cleanRes.body.reasons).toContain('snapshot_non_utf8_path');
      expect(cleanRes.body.snapshot).toEqual({
        required: false,
        dirty: false,
        eligible: false,
        estimatedSourceBytes: 0,
      });

      fs.writeFileSync(path.join(nestedTracked.worktree, 'note.txt'), 'note\n');
      const dirtyRes = await preview(
        nestedTracked.repo,
        nestedTracked.worktree,
      );
      expect(dirtyRes.status).toBe(200);
      expect(dirtyRes.body.eligible).toBe(false);
      expect(dirtyRes.body.reasons).toContain('snapshot_non_utf8_path');
      expect(dirtyRes.body.snapshot.eligible).toBe(false);

      const rootTracked = makeRepo();
      fs.symlinkSync(
        Buffer.from([0xff, 0x41]),
        path.join(rootTracked.worktree, 'badlink'),
      );
      git(rootTracked.worktree, 'add', 'badlink');
      git(rootTracked.worktree, 'commit', '-qm', 'add root bad symlink');
      setupPnpmWorktree(rootTracked.worktree);

      const rootRes = await preview(rootTracked.repo, rootTracked.worktree);
      expect(rootRes.status).toBe(200);
      expect(rootRes.body.eligible).toBe(false);
      expect(rootRes.body.reasons).toContain('snapshot_non_utf8_path');
      expect(rootRes.body.snapshot.eligible).toBe(false);

      const untracked = makeRepo();
      setupPnpmWorktree(untracked.worktree);
      fs.symlinkSync(
        Buffer.from([0xff, 0x41]),
        path.join(untracked.worktree, 'badlink'),
      );

      const untrackedRes = await preview(untracked.repo, untracked.worktree);
      expect(untrackedRes.status).toBe(200);
      expect(untrackedRes.body.eligible).toBe(false);
      expect(untrackedRes.body.reasons).toContain('snapshot_non_utf8_path');
      expect(untrackedRes.body.snapshot.eligible).toBe(false);
    }, 20_000);
  },
);
