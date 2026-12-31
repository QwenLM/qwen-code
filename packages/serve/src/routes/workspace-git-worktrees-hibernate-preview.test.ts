/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { InventoryBudget } from '../daemon-storage-inventory.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';
import {
  isHibernatePreviewPlatformSupported,
  parseDarwinLsofCwds,
} from './workspace-git-worktrees-hibernate-preview.js';

const roots: string[] = [];
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

const CAN_PROBE_PROCESS_ON_HOST = (() => {
  if (process.platform === 'linux') return true;
  if (process.platform !== 'darwin') return false;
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
})();

const LOCKFILE_CONTENT =
  "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n";
const DECLARED_PM =
  'pnpm@11.24.0+sha512.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const INSTALLED_PM = 'pnpm@11.24.0';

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

function makeRepo(): { root: string; repo: string; worktree: string } {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-hibernate-h1-')),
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
    'dist/\npackages/*/dist/\nnode_modules/\npackages/*/node_modules/\n.qwen/worktrees/\n',
  );
  fs.writeFileSync(path.join(repo, '.nvmrc'), '22\n');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify(
      {
        name: 'fixture-repo',
        private: true,
        packageManager: DECLARED_PM,
        engines: { node: '>=22.0.0' },
        scripts: { build: 'echo build' },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), LOCKFILE_CONTENT);
  fs.mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src.ts'), 'export const value = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'qwen/hibernate');
  return { root, repo, worktree };
}

function setupPnpmWorktree(
  worktree: string,
  options: {
    installedPm?: string;
    modulesYamlFormat?: 'json' | 'yaml';
    installedLockContent?: string;
    includeModulesYaml?: boolean;
    includeDist?: boolean;
  } = {},
): void {
  const {
    installedPm = INSTALLED_PM,
    modulesYamlFormat = 'json',
    installedLockContent = LOCKFILE_CONTENT,
    includeModulesYaml = true,
    includeDist = true,
  } = options;
  const pnpmDir = path.join(worktree, 'node_modules', '.pnpm');
  fs.mkdirSync(path.join(pnpmDir, 'pkg@1.0.0', 'node_modules', 'pkg'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(pnpmDir, 'pkg@1.0.0', 'node_modules', 'pkg', 'index.js'),
    'module.exports = 42;\n',
  );
  // Realistic pnpm internal symlink must be skipped safely, never followed or rejected.
  fs.symlinkSync(
    '.pnpm/pkg@1.0.0/node_modules/pkg',
    path.join(worktree, 'node_modules', 'pkg'),
  );
  fs.writeFileSync(path.join(pnpmDir, 'lock.yaml'), installedLockContent);
  if (includeModulesYaml) {
    const content =
      modulesYamlFormat === 'json'
        ? JSON.stringify(
            {
              layoutVersion: 5,
              packageManager: installedPm,
              virtualStoreDir: '.pnpm',
            },
            null,
            2,
          )
        : `layoutVersion: 5\npackageManager: ${installedPm}\nvirtualStoreDir: .pnpm\n`;
    fs.writeFileSync(
      path.join(worktree, 'node_modules', '.modules.yaml'),
      content,
    );
  }
  if (includeDist) {
    fs.mkdirSync(path.join(worktree, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(worktree, 'dist', 'bundle.js'),
      'console.log(1);\n',
    );
    fs.mkdirSync(path.join(worktree, 'packages', 'app', 'dist'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(worktree, 'packages', 'app', 'dist', 'index.js'),
      'export const ok = true;\n',
    );
  }
}

function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string): void => {
    const full = rel ? path.join(dir, rel) : dir;
    for (const name of fs.readdirSync(full).sort()) {
      const childRel = rel ? `${rel}/${name}` : name;
      const childFull = path.join(full, name);
      const stat = fs.lstatSync(childFull);
      if (stat.isSymbolicLink()) {
        out[childRel] = `symlink:${fs.readlinkSync(childFull)}`;
      } else if (stat.isDirectory()) {
        out[childRel] = 'dir';
        walk(childRel);
      } else if (stat.isFile()) {
        const digest = createHash('sha256')
          .update(fs.readFileSync(childFull))
          .digest('hex');
        out[childRel] = `file:${stat.size}:${digest}`;
      }
    }
  };
  walk('');
  return out;
}

function runtime(
  repo: string,
  guard = createWorkspaceGenerationGuard(),
  workspaceId = 'primary',
  primary = true,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd: repo,
    primary,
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
    generationGuard: guard,
  } as unknown as WorkspaceRuntime;
}

function mount(rt: WorkspaceRuntime, siblings: WorkspaceRuntime[] = []) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([rt, ...siblings]),
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return app;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function postPreview(
  app: ReturnType<typeof mount>,
  targetPath: string,
  workspaceId = 'primary',
) {
  return request(app)
    .post(`/workspaces/${workspaceId}/git/worktrees/hibernate/preview`)
    .send({ path: targetPath });
}

const previewRepo = (repo: string, targetPath: string) =>
  postPreview(mount(runtime(repo)), targetPath);

function expectEmptyBlockedPreview(
  body: unknown,
  worktreePath: string,
  reason: string,
): void {
  expect(body).toEqual({
    v: 1,
    path: worktreePath,
    eligible: false,
    reasons: [reason],
    dependencies: {
      present: false,
      rootKind: 'unsupported',
      lockfileMatchesInstalled: null,
      estimatedBytes: null,
    },
    buildOutputs: { estimatedBytes: null },
    snapshot: {
      required: false,
      dirty: null,
      eligible: null,
      estimatedSourceBytes: null,
    },
    restoreRequirements: { commands: [], estimatedRestoreFreeBytes: null },
  });
}

describe('workspace git worktree hibernate preview cross-platform contract (H1)', () => {
  it('declares Linux and macOS as supported and rejects Windows and unknown platforms', () => {
    expect(isHibernatePreviewPlatformSupported('linux')).toBe(true);
    expect(isHibernatePreviewPlatformSupported('darwin')).toBe(true);
    expect(isHibernatePreviewPlatformSupported('win32')).toBe(false);
    expect(isHibernatePreviewPlatformSupported('freebsd')).toBe(false);
    expect(parseDarwinLsofCwds('')).toEqual([]);
    expect(
      parseDarwinLsofCwds('p123\nfcwd\nn/tmp/wt-a\np456\nfcwd\nn/tmp/wt-b\n'),
    ).toEqual(['/tmp/wt-a', '/tmp/wt-b']);
  });

  it('enforces invalid_path, worktree_not_found, and closed-generation errors on every platform', async () => {
    const { repo, worktree } = makeRepo();
    const guard = createWorkspaceGenerationGuard();
    const app = mount(runtime(repo, guard));

    const invalid = await request(app)
      .post('/workspaces/primary/git/worktrees/hibernate/preview')
      .send({});
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_path');

    const notFound = await request(app)
      .post('/workspaces/primary/git/worktrees/hibernate/preview')
      .send({ path: path.join(repo, 'does-not-exist') });
    expect(notFound.status).toBe(404);
    expect(notFound.body.code).toBe('worktree_not_found');

    guard.close();
    const closed = await request(app)
      .post('/workspaces/primary/git/worktrees/hibernate/preview')
      .send({ path: worktree });
    expect(closed.status).toBe(503);
    expect(closed.body.code).toBe('workspace_runtime_unavailable');
  }, 20_000);

  it('fails closed with platform_unsupported on unsupported hosts without mutating disk', async () => {
    const { repo, worktree } = makeRepo();
    const app = mount(runtime(repo));
    const listed = await request(app).get('/workspaces/primary/git/worktrees');
    expect(listed.status).toBe(200);
    const linked = (
      listed.body.worktrees as Array<{ path: string; isMain?: boolean }>
    ).find((item) => !item.isMain);
    expect(linked).toBeDefined();

    if (isHibernatePreviewPlatformSupported()) {
      setupPnpmWorktree(worktree);
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    }
    const beforeWorktree = snapshotTree(worktree);
    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/hibernate/preview')
      .send({ path: linked!.path });

    expect(response.status).toBe(200);
    expectEmptyBlockedPreview(
      response.body,
      linked!.path,
      'platform_unsupported',
    );
    expect(snapshotTree(worktree)).toEqual(beforeWorktree);
  }, 20_000);

  it.skipIf(process.platform !== 'darwin' || CAN_PROBE_PROCESS_ON_HOST)(
    'fails closed with worktree_process_unknown on macOS when lsof is unavailable',
    async () => {
      const { repo, worktree } = makeRepo();
      setupPnpmWorktree(worktree);
      const response = await request(mount(runtime(repo)))
        .post('/workspaces/primary/git/worktrees/hibernate/preview')
        .send({ path: worktree });
      expect(response.status).toBe(200);
      expect(response.body.eligible).toBe(false);
      expect(response.body.reasons).toContain('worktree_process_unknown');
    },
    20_000,
  );
});

describe.skipIf(!CAN_PROBE_PROCESS_ON_HOST)(
  'workspace git worktree hibernate preview route on supported platforms (H1)',
  () => {
    it('diagnoses an eligible clean checkout, excludes multi-link files, and leaves disk unchanged', async () => {
      const { root, repo, worktree } = makeRepo();
      setupPnpmWorktree(worktree);
      const gitDir = path.resolve(
        worktree,
        git(worktree, 'rev-parse', '--git-dir').trim(),
      );
      const app = mount(runtime(repo));
      const beforeWorktree = snapshotTree(worktree);
      const beforeGitDir = snapshotTree(gitDir);

      const response = await request(app)
        .post('/workspaces/primary/git/worktrees/hibernate/preview')
        .send({ path: worktree });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        v: 1,
        path: worktree,
        eligible: true,
        reasons: [],
        dependencies: {
          present: true,
          rootKind: 'directory',
          packageManagerDeclared: DECLARED_PM,
          packageManagerInstalled: INSTALLED_PM,
          lockfileMatchesInstalled: true,
        },
        snapshot: {
          required: false,
          dirty: false,
          eligible: true,
          estimatedSourceBytes: 0,
        },
        restoreRequirements: {
          commands: [
            'corepack pnpm install --frozen-lockfile',
            'corepack pnpm run build',
          ],
          packageManager: DECLARED_PM,
          lockfileDigest: `sha256:${createHash('sha256').update(LOCKFILE_CONTENT).digest('hex')}`,
          nodeVersion: '22',
        },
      });
      expect(response.body.dependencies.estimatedBytes).toBeGreaterThan(0);
      expect(response.body.buildOutputs.estimatedBytes).toBeGreaterThan(0);
      expect(response.body.restoreRequirements.estimatedRestoreFreeBytes).toBe(
        response.body.dependencies.estimatedBytes +
          response.body.buildOutputs.estimatedBytes,
      );
      expect(snapshotTree(worktree)).toEqual(beforeWorktree);
      expect(snapshotTree(gitDir)).toEqual(beforeGitDir);

      // Multiply linked files (like pnpm hardlinks to global store) must not inflate single-link metering.
      const storeFile = path.join(root, 'fake-store-blob.js');
      fs.writeFileSync(storeFile, 'x'.repeat(8192));
      fs.linkSync(
        storeFile,
        path.join(worktree, 'node_modules', '.pnpm', 'shared-hardlink.js'),
      );
      const afterHardlink = await request(app)
        .post('/workspaces/primary/git/worktrees/hibernate/preview')
        .send({ path: worktree });
      expect(afterHardlink.status).toBe(200);
      expect(afterHardlink.body.eligible).toBe(true);
      expect(afterHardlink.body.dependencies.estimatedBytes).toBe(
        response.body.dependencies.estimatedBytes,
      );
    }, 20_000);

    it('allows an eligible dirty checkout with untracked and modified files without mutating disk', async () => {
      const { repo, worktree } = makeRepo();
      setupPnpmWorktree(worktree, { includeDist: false });
      const modifiedContent = 'export const value = 2;\n';
      const untrackedContent = 'notes for resume\n';
      fs.writeFileSync(path.join(worktree, 'src.ts'), modifiedContent);
      fs.writeFileSync(path.join(worktree, 'notes.txt'), untrackedContent);
      const beforeWorktree = snapshotTree(worktree);

      const response = await previewRepo(repo, worktree);

      expect(response.status).toBe(200);
      expect(response.body.eligible).toBe(true);
      expect(response.body.reasons).toEqual([]);
      expect(response.body.buildOutputs.estimatedBytes).toBe(0);
      expect(response.body.snapshot).toEqual({
        required: true,
        dirty: true,
        eligible: true,
        estimatedSourceBytes:
          Buffer.byteLength(modifiedContent) +
          Buffer.byteLength(untrackedContent),
      });
      expect(response.body.restoreRequirements.commands).toEqual([
        'corepack pnpm install --frozen-lockfile',
      ]);
      expect(response.body.restoreRequirements.estimatedRestoreFreeBytes).toBe(
        response.body.dependencies.estimatedBytes +
          response.body.snapshot.estimatedSourceBytes,
      );
      expect(snapshotTree(worktree)).toEqual(beforeWorktree);
    }, 20_000);

    it('blocks missing node_modules, symlinked node_modules, and missing .modules.yaml', async () => {
      const missing = makeRepo();
      const missingRes = await previewRepo(missing.repo, missing.worktree);
      expect(missingRes.status).toBe(200);
      expect(missingRes.body.eligible).toBe(false);
      expect(missingRes.body.reasons).toContain('dependencies_missing');
      expect(missingRes.body.dependencies).toMatchObject({
        present: false,
        rootKind: 'missing',
        lockfileMatchesInstalled: null,
        estimatedBytes: 0,
      });
      expect(
        missingRes.body.restoreRequirements.estimatedRestoreFreeBytes,
      ).toBeNull();

      const symlinked = makeRepo();
      const externalDir = path.join(symlinked.root, 'external-nm');
      fs.mkdirSync(externalDir);
      fs.writeFileSync(path.join(externalDir, 'secret.txt'), 'outside');
      fs.symlinkSync(
        externalDir,
        path.join(symlinked.worktree, 'node_modules'),
      );
      const symlinkRes = await previewRepo(symlinked.repo, symlinked.worktree);
      expect(symlinkRes.status).toBe(200);
      expect(symlinkRes.body.eligible).toBe(false);
      expect(symlinkRes.body.reasons).toContain('dependencies_symlink');
      expect(symlinkRes.body.dependencies).toMatchObject({
        present: true,
        rootKind: 'symlink',
        estimatedBytes: null,
      });

      const noMeta = makeRepo();
      setupPnpmWorktree(noMeta.worktree, { includeModulesYaml: false });
      const noMetaRes = await previewRepo(noMeta.repo, noMeta.worktree);
      expect(noMetaRes.status).toBe(200);
      expect(noMetaRes.body.eligible).toBe(false);
      expect(noMetaRes.body.reasons).toContain('modules_yaml_missing');
      expect(
        noMetaRes.body.dependencies.packageManagerInstalled,
      ).toBeUndefined();
    }, 20_000);

    it('blocks packageManager mismatch and lockfile mismatch', async () => {
      const pmMismatch = makeRepo();
      setupPnpmWorktree(pmMismatch.worktree, {
        installedPm: 'pnpm@10.5.0',
        modulesYamlFormat: 'yaml',
      });
      const pmRes = await previewRepo(pmMismatch.repo, pmMismatch.worktree);
      expect(pmRes.status).toBe(200);
      expect(pmRes.body.eligible).toBe(false);
      expect(pmRes.body.reasons).toContain('package_manager_mismatch');
      expect(pmRes.body.dependencies.packageManagerDeclared).toBe(DECLARED_PM);
      expect(pmRes.body.dependencies.packageManagerInstalled).toBe(
        'pnpm@10.5.0',
      );

      const lockMismatch = makeRepo();
      setupPnpmWorktree(lockMismatch.worktree, {
        installedLockContent:
          "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: false\n",
      });
      const lockRes = await previewRepo(
        lockMismatch.repo,
        lockMismatch.worktree,
      );
      expect(lockRes.status).toBe(200);
      expect(lockRes.body.eligible).toBe(false);
      expect(lockRes.body.reasons).toContain('lockfile_mismatch');
      expect(lockRes.body.dependencies.lockfileMatchesInstalled).toBe(false);
    }, 20_000);

    it('blocks staged/worktree divergence and hidden index bits', async () => {
      const diverged = makeRepo();
      setupPnpmWorktree(diverged.worktree);
      fs.writeFileSync(
        path.join(diverged.worktree, 'src.ts'),
        'staged version\n',
      );
      git(diverged.worktree, 'add', 'src.ts');
      fs.writeFileSync(
        path.join(diverged.worktree, 'src.ts'),
        'worktree version\n',
      );
      const divergedRes = await previewRepo(diverged.repo, diverged.worktree);
      expect(divergedRes.status).toBe(200);
      expect(divergedRes.body.eligible).toBe(false);
      expect(divergedRes.body.reasons).toContain(
        'snapshot_staged_worktree_mismatch',
      );
      expect(divergedRes.body.snapshot.eligible).toBe(false);

      const hidden = makeRepo();
      setupPnpmWorktree(hidden.worktree);
      git(hidden.worktree, 'update-index', '--assume-unchanged', 'src.ts');
      const hiddenRes = await previewRepo(hidden.repo, hidden.worktree);
      expect(hiddenRes.status).toBe(200);
      expect(hiddenRes.body.eligible).toBe(false);
      expect(hiddenRes.body.reasons).toContain('snapshot_hidden_index_bit');
      expect(hiddenRes.body.snapshot.eligible).toBe(false);

      const skipWt = makeRepo();
      setupPnpmWorktree(skipWt.worktree);
      git(skipWt.worktree, 'update-index', '--skip-worktree', 'src.ts');
      const skipWtRes = await previewRepo(skipWt.repo, skipWt.worktree);
      expect(skipWtRes.status).toBe(200);
      expect(skipWtRes.body.eligible).toBe(false);
      expect(skipWtRes.body.reasons).toContain('snapshot_hidden_index_bit');
      expect(skipWtRes.body.snapshot.eligible).toBe(false);
    }, 20_000);

    it('blocks populated submodules and nested worktrees', async () => {
      const sub = makeRepo();
      const subOrigin = path.join(sub.root, 'sub-origin');
      fs.mkdirSync(subOrigin);
      git(subOrigin, 'init', '-q', '-b', 'main');
      git(subOrigin, 'config', 'user.email', 'test@example.com');
      git(subOrigin, 'config', 'user.name', 'Test');
      git(subOrigin, 'config', 'commit.gpgsign', 'false');
      fs.writeFileSync(path.join(subOrigin, 'lib.txt'), 'sub\n');
      git(subOrigin, 'add', '.');
      git(subOrigin, 'commit', '-qm', 'sub init');
      git(
        sub.worktree,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        subOrigin,
        'vendor/sub',
      );
      git(sub.worktree, 'commit', '-qm', 'add submodule');
      setupPnpmWorktree(sub.worktree);
      const subRes = await previewRepo(sub.repo, sub.worktree);
      expect(subRes.status).toBe(200);
      expect(subRes.body.eligible).toBe(false);
      expect(subRes.body.reasons).toContain('populated_submodule');
      expect(subRes.body.snapshot.eligible).toBe(false);

      const nested = makeRepo();
      setupPnpmWorktree(nested.worktree);
      const inner = path.join(nested.worktree, '.qwen', 'worktrees', 'inner');
      fs.mkdirSync(path.dirname(inner), { recursive: true });
      git(nested.repo, 'worktree', 'add', '-q', inner, '-b', 'qwen/nested');
      const nestedRes = await previewRepo(nested.repo, nested.worktree);
      expect(nestedRes.status).toBe(200);
      expect(nestedRes.body.eligible).toBe(false);
      expect(nestedRes.body.reasons).toContain('nested_worktree');
      expect(nestedRes.body.snapshot.eligible).toBe(false);
    }, 20_000);

    it('blocks active sessions, running processes, sibling workspaces, main worktree, and invalid/missing paths', async () => {
      const { repo, worktree } = makeRepo();
      setupPnpmWorktree(worktree);
      const rt = runtime(repo);
      (
        rt.bridge as unknown as { listWorkspaceSessions: () => unknown[] }
      ).listWorkspaceSessions = () => [
        { sessionId: 'session-1', worktree: { path: worktree } },
      ];
      const activeRes = await postPreview(mount(rt), worktree);
      expect(activeRes.status).toBe(200);
      expect(activeRes.body.eligible).toBe(false);
      expect(activeRes.body.reasons).toContain('worktree_session_active');

      (
        rt.bridge as unknown as { listWorkspaceSessions: () => unknown[] }
      ).listWorkspaceSessions = () => [];
      const child = spawn(
        process.execPath,
        ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'],
        {
          cwd: worktree,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      try {
        await new Promise((resolve) => child.stdout.once('data', resolve));
        const procRes = await postPreview(mount(rt), worktree);
        expect(procRes.status).toBe(200);
        expect(procRes.body.eligible).toBe(false);
        expect(procRes.body.reasons).toContain('worktree_process_running');
      } finally {
        child.kill('SIGKILL');
        await new Promise((resolve) => child.once('exit', resolve));
      }

      const mainRes = await postPreview(mount(rt), repo);
      expect(mainRes.status).toBe(200);
      expect(mainRes.body.eligible).toBe(false);
      expect(mainRes.body.reasons).toContain('worktree_is_main');
      expect(mainRes.body.dependencies.estimatedBytes).toBeNull();

      const siblingTarget = path.join(
        repo,
        '.qwen',
        'worktrees',
        'owned-by-main',
      );
      git(
        repo,
        'worktree',
        'add',
        '-q',
        siblingTarget,
        '-b',
        'qwen/owned-by-main',
      );
      setupPnpmWorktree(siblingTarget);
      const ownerRt = runtime(
        repo,
        createWorkspaceGenerationGuard(),
        'primary',
        true,
      );
      const selectedRt = runtime(
        worktree,
        createWorkspaceGenerationGuard(),
        'secondary',
        false,
      );
      const siblingRes = await postPreview(
        mount(ownerRt, [selectedRt]),
        siblingTarget,
        'secondary',
      );
      expect(siblingRes.status).toBe(200);
      expect(siblingRes.body.eligible).toBe(false);
      expect(siblingRes.body.reasons).toContain('worktree_owned_by_workspace');
      expect(siblingRes.body.dependencies.estimatedBytes).toBeNull();
      expect(JSON.stringify(siblingRes.body)).not.toContain(repo + '"');

      const notFound = await postPreview(
        mount(ownerRt),
        path.join(repo, 'does-not-exist'),
      );
      expect(notFound.status).toBe(404);
      expect(notFound.body.code).toBe('worktree_not_found');

      const invalid = await request(mount(ownerRt))
        .post('/workspaces/primary/git/worktrees/hibernate/preview')
        .send({});
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('invalid_path');
    }, 20_000);

    it('blocks locked worktrees, pending git operations, index.lock, and closed generations', async () => {
      const { repo, worktree } = makeRepo();
      setupPnpmWorktree(worktree);
      const guard = createWorkspaceGenerationGuard();
      const app = mount(runtime(repo, guard));
      const gitDir = path.resolve(
        worktree,
        git(worktree, 'rev-parse', '--git-dir').trim(),
      );

      fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), 'deadbeef\n');
      const opRes = await postPreview(app, worktree);
      expect(opRes.status).toBe(200);
      expect(opRes.body.eligible).toBe(false);
      expect(opRes.body.reasons).toContain('worktree_operation_in_progress');
      expect(opRes.body.snapshot.eligible).toBe(false);
      fs.rmSync(path.join(gitDir, 'MERGE_HEAD'));

      fs.writeFileSync(path.join(gitDir, 'index.lock'), '');
      const indexLockRes = await postPreview(app, worktree);
      expect(indexLockRes.status).toBe(200);
      expect(indexLockRes.body.eligible).toBe(false);
      expect(indexLockRes.body.reasons).toContain('worktree_git_locked');
      expect(indexLockRes.body.snapshot.eligible).toBe(false);
      fs.rmSync(path.join(gitDir, 'index.lock'));

      git(repo, 'worktree', 'lock', worktree);
      const lockRes = await postPreview(app, worktree);
      expect(lockRes.status).toBe(200);
      expect(lockRes.body.eligible).toBe(false);
      expect(lockRes.body.reasons).toContain('worktree_locked');

      guard.close();
      const closedRes = await postPreview(app, worktree);
      expect(closedRes.status).toBe(503);
      expect(closedRes.body.code).toBe('workspace_runtime_unavailable');
    }, 20_000);

    it('preserves completed snapshot/build diagnostics on dependency truncation while keeping unchecked nested repos ineligible', async () => {
      const { repo, worktree } = makeRepo();
      setupPnpmWorktree(worktree);
      fs.writeFileSync(path.join(worktree, 'untracked.txt'), 'draft\n');
      vi.spyOn(InventoryBudget.prototype, 'consume').mockReturnValue(false);

      const exhaustedRes = await postPreview(mount(runtime(repo)), worktree);

      expect(exhaustedRes.status).toBe(200);
      expect(exhaustedRes.body.eligible).toBe(false);
      expect(exhaustedRes.body.reasons).toContain('inventory_budget_exhausted');
      expect(exhaustedRes.body.dependencies.estimatedBytes).toBeNull();
      expect(exhaustedRes.body.buildOutputs.estimatedBytes).toBeNull();
      expect(exhaustedRes.body.snapshot.eligible).toBeNull();
      expect(exhaustedRes.body.snapshot.estimatedSourceBytes).toBeNull();
      expect(
        exhaustedRes.body.restoreRequirements.estimatedRestoreFreeBytes,
      ).toBeNull();

      vi.restoreAllMocks();
      const deep = makeRepo();
      setupPnpmWorktree(deep.worktree);
      fs.writeFileSync(path.join(deep.worktree, 'draft.txt'), 'pending\n');
      // Realistic scoped pnpm layout exceeding maxDepth (8), with an unchecked nested git repo beyond truncation.
      const deepScopedPkg = path.join(
        deep.worktree,
        'node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/dist/esm/internal/deep',
      );
      fs.mkdirSync(deepScopedPkg, { recursive: true });
      fs.writeFileSync(path.join(deepScopedPkg, 'index.js'), 'export {};\n');
      const hiddenRepo = path.join(deepScopedPkg, 'hidden-repo');
      fs.mkdirSync(hiddenRepo);
      git(hiddenRepo, 'init', '-q', '-b', 'main');
      fs.mkdirSync(path.join(deep.worktree, 'node_modules', '@scope'), {
        recursive: true,
      });
      fs.symlinkSync(
        '../.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg',
        path.join(deep.worktree, 'node_modules', '@scope', 'pkg'),
      );

      const deepRes = await previewRepo(deep.repo, deep.worktree);
      expect(deepRes.status).toBe(200);
      expect(deepRes.body.eligible).toBe(false);
      expect(deepRes.body.reasons).toContain('inventory_budget_exhausted');
      expect(deepRes.body.dependencies.estimatedBytes).toBeNull();
      expect(deepRes.body.buildOutputs.estimatedBytes).toBeGreaterThan(0);
      expect(deepRes.body.snapshot).toEqual({
        required: true,
        dirty: true,
        eligible: true,
        estimatedSourceBytes: Buffer.byteLength('pending\n'),
      });
      expect(deepRes.body.restoreRequirements.commands).toEqual([
        'corepack pnpm install --frozen-lockfile',
        'corepack pnpm run build',
      ]);
      expect(
        deepRes.body.restoreRequirements.estimatedRestoreFreeBytes,
      ).toBeNull();

      // Snapshot-phase budget exhaustion stays fully conservative across downstream phases.
      const deepDirty = makeRepo();
      setupPnpmWorktree(deepDirty.worktree);
      const ignoredDeep = path.join(
        deepDirty.worktree,
        'local-cache/d1/d2/d3/d4/d5/d6/d7/d8/d9',
      );
      fs.appendFileSync(
        path.join(deepDirty.worktree, '.gitignore'),
        'local-cache/\n',
      );
      fs.mkdirSync(ignoredDeep, { recursive: true });
      fs.writeFileSync(path.join(ignoredDeep, 'blob.txt'), 'x\n');
      const snapExhausted = await previewRepo(
        deepDirty.repo,
        deepDirty.worktree,
      );
      expect(snapExhausted.status).toBe(200);
      expect(snapExhausted.body.eligible).toBe(false);
      expect(snapExhausted.body.reasons).toContain(
        'inventory_budget_exhausted',
      );
      expect(snapExhausted.body.snapshot.eligible).toBeNull();
      expect(snapExhausted.body.snapshot.estimatedSourceBytes).toBeNull();
      expect(snapExhausted.body.buildOutputs.estimatedBytes).toBeNull();
      expect(snapExhausted.body.dependencies.estimatedBytes).toBeNull();
      expect(
        snapExhausted.body.restoreRequirements.estimatedRestoreFreeBytes,
      ).toBeNull();
    }, 20_000);

    it.skipIf(process.platform !== 'linux')(
      'stops early with null estimates on cross-mount or unreadable mountinfo without reading target metadata',
      async () => {
        const { repo, worktree } = makeRepo();
        setupPnpmWorktree(worktree);
        fs.writeFileSync(path.join(worktree, 'untracked.txt'), 'draft\n');
        const realReadFile = fs.promises.readFile.bind(fs.promises);
        const lstatSpy = vi.spyOn(fs.promises, 'lstat');
        const readFileSpy = vi
          .spyOn(fs.promises, 'readFile')
          .mockImplementation((filePath, ...rest) => {
            if (filePath === '/proc/self/mountinfo') {
              return Promise.reject(
                Object.assign(new Error('EACCES'), { code: 'EACCES' }),
              );
            }
            return realReadFile(filePath, ...rest);
          });

        const unknownMountRes = await previewRepo(repo, worktree);
        expect(unknownMountRes.status).toBe(200);
        expectEmptyBlockedPreview(
          unknownMountRes.body,
          worktree,
          'worktree_mount_unknown',
        );
        const lstatPaths1 = lstatSpy.mock.calls.map((c) => String(c[0]));
        expect(lstatPaths1).not.toContain(path.join(worktree, 'package.json'));
        expect(lstatPaths1).not.toContain(path.join(worktree, 'node_modules'));

        lstatSpy.mockClear();
        const mountedNm = path.join(worktree, 'node_modules');
        readFileSpy.mockImplementation((filePath, ...rest) => {
          if (filePath === '/proc/self/mountinfo') {
            return Promise.resolve(
              `101 50 0:99 / ${mountedNm} rw,relatime - tmpfs tmpfs rw\n`,
            ) as ReturnType<typeof fs.promises.readFile>;
          }
          return realReadFile(filePath, ...rest);
        });

        const crossMountRes = await previewRepo(repo, worktree);
        expect(crossMountRes.status).toBe(200);
        expectEmptyBlockedPreview(
          crossMountRes.body,
          worktree,
          'worktree_cross_mount',
        );
        const lstatPaths2 = lstatSpy.mock.calls.map((c) => String(c[0]));
        expect(lstatPaths2).not.toContain(path.join(worktree, 'package.json'));
        expect(lstatPaths2).not.toContain(path.join(worktree, 'node_modules'));
      },
      20_000,
    );

    it('blocks symlinked worktree roots, registered workspaces, tracked node_modules, and nested repositories', async () => {
      const escaped = makeRepo();
      setupPnpmWorktree(escaped.worktree);
      const moved = path.join(escaped.root, 'moved-worktree');
      fs.renameSync(escaped.worktree, moved);
      fs.symlinkSync(moved, escaped.worktree);
      const escapedRes = await previewRepo(escaped.repo, escaped.worktree);
      expect(escapedRes.status).toBe(200);
      expect(escapedRes.body.eligible).toBe(false);
      expect(escapedRes.body.reasons).toContain('worktree_symlink_escape');
      expect(escapedRes.body.dependencies.estimatedBytes).toBeNull();

      const registered = makeRepo();
      setupPnpmWorktree(registered.worktree);
      const regMain = runtime(
        registered.repo,
        createWorkspaceGenerationGuard(),
        'primary',
        true,
      );
      const regNested = runtime(
        path.join(registered.worktree, 'packages', 'app'),
        createWorkspaceGenerationGuard(),
        'nested-ws',
        false,
      );
      const regRes = await postPreview(
        mount(regMain, [regNested]),
        registered.worktree,
      );
      expect(regRes.status).toBe(200);
      expect(regRes.body.eligible).toBe(false);
      expect(regRes.body.reasons).toContain('worktree_is_workspace');
      expect(regRes.body.dependencies.estimatedBytes).toBeNull();

      const trackedNm = makeRepo();
      setupPnpmWorktree(trackedNm.worktree);
      fs.writeFileSync(
        path.join(trackedNm.worktree, 'node_modules', 'committed.js'),
        'tracked\n',
      );
      git(trackedNm.worktree, 'add', '-f', 'node_modules/committed.js');
      git(trackedNm.worktree, 'commit', '-qm', 'track inside node_modules');
      const trackedNmRes = await previewRepo(
        trackedNm.repo,
        trackedNm.worktree,
      );
      expect(trackedNmRes.status).toBe(200);
      expect(trackedNmRes.body.eligible).toBe(false);
      expect(trackedNmRes.body.reasons).toContain('dependencies_tracked');

      const nestedRepo = makeRepo();
      setupPnpmWorktree(nestedRepo.worktree);
      const strayRepo = path.join(nestedRepo.worktree, 'stray-repo');
      fs.mkdirSync(strayRepo);
      git(strayRepo, 'init', '-q', '-b', 'main');
      const nestedRepoRes = await previewRepo(
        nestedRepo.repo,
        nestedRepo.worktree,
      );
      expect(nestedRepoRes.status).toBe(200);
      expect(nestedRepoRes.body.eligible).toBe(false);
      expect(nestedRepoRes.body.reasons).toContain('nested_repository');
      expect(nestedRepoRes.body.snapshot.eligible).toBe(false);
    }, 20_000);
  },
);
