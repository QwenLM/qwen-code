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
import { parseGitWorktreeList } from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { getAdvertisedServeFeatures } from '../capabilities.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { isWorktreeArtifactReleaseSupported } from '../worktree-artifact-release-platform.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

const describeLinux = process.platform === 'linux' ? describe : describe.skip;

const roots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  });
}

function makeRepo(): { repo: string; worktree: string } {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-release-')),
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
    'dist/\npackages/*/dist/\nnode_modules/\nsrc/user.txt\n.qwen/worktrees/\n',
  );
  fs.mkdirSync(path.join(repo, 'packages'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src.ts'), 'source\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'qwen/release');
  // The route matches git's exact listing spelling, which differs from
  // path.join on Windows; ask git which path it recorded.
  const recorded = parseGitWorktreeList(
    git(repo, 'worktree', 'list', '--porcelain', '-z'),
  ).find((entry) => !entry.isMain);
  return { repo, worktree: recorded?.path ?? worktree };
}

function runtime(
  repo: string,
  guard = createWorkspaceGenerationGuard(),
  workspaceId = 'primary',
  primary = true,
  envPatch: Record<string, string> = {},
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
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        ...envPatch,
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
  return mountRegistry(createWorkspaceRegistry([rt, ...siblings]));
}

function mountRegistry(
  workspaceRegistry: ReturnType<typeof createWorkspaceRegistry>,
) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return app;
}

function makeGitGate(): {
  env: Record<string, string>;
  waitFor: (name: string) => Promise<void>;
  release: (name: string) => void;
} {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-release-git-')),
  );
  roots.push(root);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const wrapper = path.join(bin, 'git');
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
set -eu
case " $* " in
  *" worktree remove "*)
    printf 1 > "$QWEN_TEST_GIT_GATE/remove-entered"
    while [ ! -f "$QWEN_TEST_GIT_GATE/remove-release" ]; do sleep 0.01; done
    ;;
esac
if [ "\${QWEN_TEST_BLOCK_STATUS:-0}" = 1 ]; then
  case " $* " in
    *" status "*)
      printf 1 > "$QWEN_TEST_GIT_GATE/status-entered"
      while [ ! -f "$QWEN_TEST_GIT_GATE/status-release" ]; do sleep 0.01; done
      ;;
  esac
fi
exec "$QWEN_TEST_REAL_GIT" "$@"
`,
    { mode: 0o755 },
  );
  const env = {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
    QWEN_TEST_GIT_GATE: root,
    QWEN_TEST_REAL_GIT: realGit,
    QWEN_TEST_BLOCK_STATUS: '0',
  };
  const waitFor = async (name: string): Promise<void> => {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      if (fs.existsSync(path.join(root, name))) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${name}`);
  };
  return {
    env,
    waitFor,
    release: (name) => fs.writeFileSync(path.join(root, name), '1'),
  };
}

function withGate(
  runtimeValue: WorkspaceRuntime,
  env: Record<string, string>,
): void {
  const currentEnv = runtimeValue.env.effectiveEnv;
  (
    runtimeValue as unknown as {
      env: { effectiveEnv: Record<string, string | undefined> };
    }
  ).env = {
    ...runtimeValue.env,
    effectiveEnv: { ...currentEnv, ...env },
  };
}

function setupOutputs(worktree: string): void {
  fs.mkdirSync(path.join(worktree, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dist', 'app.js'), 'build\n');
  fs.mkdirSync(path.join(worktree, 'packages', 'app', 'dist'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(worktree, 'packages', 'app', 'dist', 'chunk.js'),
    'chunk\n',
  );
  fs.mkdirSync(path.join(worktree, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(
    path.join(worktree, 'node_modules', 'pkg', 'index.js'),
    'dependency\n',
  );
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'src', 'user.txt'), 'keep\n');
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('workspace git worktree artifact release platform guard', () => {
  it('supports artifact release only on Linux and gates capability advertisement', () => {
    expect(isWorktreeArtifactReleaseSupported('linux')).toBe(true);
    expect(isWorktreeArtifactReleaseSupported('darwin')).toBe(false);
    expect(isWorktreeArtifactReleaseSupported('win32')).toBe(false);
    expect(
      getAdvertisedServeFeatures(undefined, {
        worktreeArtifactReleaseAvailable: true,
      }),
    ).toContain('workspace_git_worktree_artifact_release');
    expect(
      getAdvertisedServeFeatures(undefined, {
        worktreeArtifactReleaseAvailable: false,
      }),
    ).not.toContain('workspace_git_worktree_artifact_release');
    expect(
      getAdvertisedServeFeatures(undefined, {
        worktreeArtifactReleaseAvailable: true,
        executionSandboxEnabled: true,
      }),
    ).not.toContain('workspace_git_worktree_artifact_release');
  });

  it('fails closed with worktree_process_unknown off Linux without deleting outputs', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('darwin');
    try {
      const response = await request(app)
        .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
        .send({ path: worktree });

      expect(response.status).toBe(409);
      expect(response.body.blocked).toBe(true);
      expect(response.body.blockReason).toBe('worktree_process_unknown');
      expect(fs.existsSync(path.join(worktree, 'dist', 'app.js'))).toBe(true);
    } finally {
      platformSpy.mockRestore();
    }
  }, 20_000);
});

describeLinux('workspace git worktree artifact release routes', () => {
  it('previews only ignored dist outputs without mutation (R1)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const before = fs.readFileSync(path.join(worktree, 'dist', 'app.js'));

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });

    expect(response.status).toBe(200);
    expect(response.body.blocked).toBe(false);
    expect(response.body.paths).toEqual(['dist', 'packages/app/dist']);
    expect(response.body.skipped).toEqual([]);
    expect(response.body.beforeBytes).toBeGreaterThan(0);
    expect(response.body.afterBytes).toBe(response.body.beforeBytes);
    expect(response.body.releasedBytes).toBe(0);
    expect(response.body.planId).toEqual(expect.any(String));
    expect(fs.readFileSync(path.join(worktree, 'dist', 'app.js'))).toEqual(
      before,
    );
    expect(fs.existsSync(path.join(worktree, 'node_modules'))).toBe(true);
    expect(fs.existsSync(path.join(worktree, 'src', 'user.txt'))).toBe(true);
  }, 20_000);

  it('executes a plan and repeated execution is an explicit no-op (R2)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const preview = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    const planId = preview.body.planId as string;

    const executed = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId });

    expect(executed.status).toBe(200);
    expect(executed.body.releasedBytes).toBe(preview.body.beforeBytes);
    expect(executed.body.afterBytes).toBe(0);
    expect(fs.existsSync(path.join(worktree, 'dist'))).toBe(false);
    expect(fs.existsSync(path.join(worktree, 'packages', 'app', 'dist'))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(worktree, 'node_modules'))).toBe(true);
    expect(fs.existsSync(path.join(worktree, 'src', 'user.txt'))).toBe(true);

    const repeated = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId });
    expect(repeated.status).toBe(200);
    expect(repeated.body.releasedBytes).toBe(0);
    expect(repeated.body.afterBytes).toBe(0);
  }, 20_000);

  it('rejects a changed plan before deleting output (R2)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const preview = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    fs.appendFileSync(path.join(worktree, 'dist', 'app.js'), 'changed\n');

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId: preview.body.planId });

    expect(response.status).toBe(409);
    expect(response.body.path).toBe(worktree);
    expect(response.body.blockReason).toBe('release_plan_stale');
    expect(fs.existsSync(path.join(worktree, 'dist', 'app.js'))).toBe(true);
  }, 20_000);

  it('checks every output root before releasing the first one', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const preview = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(preview.body.paths).toEqual(['dist', 'packages/app/dist']);
    const second = path.join(worktree, 'packages', 'app', 'dist');
    fs.utimesSync(second, 1, 1);

    const result = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId: preview.body.planId });
    expect(result.status).toBe(409);
    expect(result.body.blockReason).toBe('release_plan_stale');
    expect(fs.existsSync(path.join(worktree, 'dist', 'app.js'))).toBe(true);
    expect(fs.existsSync(path.join(second, 'chunk.js'))).toBe(true);
  }, 20_000);

  it('preserves tracked edits in a package that becomes a nested repository', async () => {
    const { repo, worktree } = makeRepo();
    fs.appendFileSync(
      path.join(repo, '.git/info/exclude'),
      '\npackages/app/\n',
    );
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const preview = () =>
      request(app)
        .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
        .send({ path: worktree });
    const before = await preview();
    expect(before.body.paths).toContain('packages/app/dist');

    const pkg = path.join(worktree, 'packages', 'app');
    const file = path.join(pkg, 'dist', 'chunk.js');
    git(pkg, 'init', '-q', '-b', 'main');
    git(pkg, 'add', '-f', 'dist/chunk.js');
    git(
      pkg,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      'init',
    );
    fs.appendFileSync(file, 'local edit\n');
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect((await preview()).body.paths).toEqual(['dist']);

    const result = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId: before.body.planId });
    expect(result.status).toBe(409);
    expect(result.body.blockReason).toBe('release_plan_stale');
    expect(fs.readFileSync(file, 'utf8')).toBe('chunk\nlocal edit\n');
    expect(fs.existsSync(path.join(worktree, 'dist', 'app.js'))).toBe(true);
  }, 20_000);

  it.each(['session', 'workspace'])(
    'refuses a late %s while execution is inspecting the checkout',
    async (kind) => {
      const { repo, worktree } = makeRepo();
      setupOutputs(worktree);
      const gate = makeGitGate();
      const rt = runtime(repo, undefined, 'primary', true, gate.env);
      const registry = createWorkspaceRegistry([rt]);
      const app = mountRegistry(registry);
      const preview = await request(app)
        .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
        .send({ path: worktree });
      expect(preview.status).toBe(200);
      withGate(rt, { QWEN_TEST_BLOCK_STATUS: '1' });
      const executing = request(app)
        .post('/workspaces/primary/git/worktrees/artifacts/release')
        .send({ path: worktree, planId: preview.body.planId })
        .then((response) => response);
      try {
        await gate.waitFor('status-entered');
        if (kind === 'session') {
          Object.assign(rt.bridge, {
            listWorkspaceSessions: () => [
              { sessionId: 'new-session', worktree: { path: worktree } },
            ],
          });
        } else {
          registry.add(runtime(worktree, undefined, 'late', false));
        }
      } finally {
        gate.release('status-release');
      }
      const result = await executing;
      expect(result.status).toBe(409);
      expect(result.body.blockReason).toBe(
        kind === 'session'
          ? 'worktree_session_active'
          : 'worktree_is_workspace',
      );
      expect(fs.existsSync(path.join(worktree, 'dist', 'app.js'))).toBe(true);
    },
    20_000,
  );

  it('previews and executes an empty plan when no disposable outputs exist', async () => {
    const { repo, worktree } = makeRepo();
    const app = mount(runtime(repo));

    const preview = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(preview.status).toBe(200);
    expect(preview.body.paths).toEqual([]);
    expect(preview.body.releasableBytes).toBe(0);
    expect(preview.body.skipped).toEqual([{ path: 'dist', reason: 'missing' }]);

    const executed = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId: preview.body.planId });
    expect(executed.status).toBe(200);
    expect(executed.body.releasedBytes).toBe(0);
    expect(fs.existsSync(path.join(worktree, 'src.ts'))).toBe(true);
  }, 20_000);

  it('skips tracked dist and refuses symlinked output (R1/R3)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    fs.writeFileSync(path.join(worktree, 'dist', 'tracked.js'), 'tracked\n');
    git(worktree, 'add', '-f', 'dist/tracked.js');
    git(worktree, 'commit', '-qm', 'track build output');
    const app = mount(runtime(repo));

    const tracked = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(tracked.status).toBe(200);
    expect(tracked.body.paths).toEqual(['packages/app/dist']);
    expect(tracked.body.skipped).toContainEqual({
      path: 'dist',
      reason: 'tracked',
    });

    const symlinkFixture = makeRepo();
    setupOutputs(symlinkFixture.worktree);
    const commonDir = path.resolve(
      symlinkFixture.worktree,
      git(symlinkFixture.worktree, 'rev-parse', '--git-common-dir').trim(),
    );
    fs.appendFileSync(path.join(commonDir, 'info', 'exclude'), '\ndist\n');
    fs.rmSync(path.join(symlinkFixture.worktree, 'dist'), {
      recursive: true,
      force: true,
    });
    fs.symlinkSync(
      path.join(symlinkFixture.worktree, 'src'),
      path.join(symlinkFixture.worktree, 'dist'),
    );
    const symlinked = await request(mount(runtime(symlinkFixture.repo)))
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: symlinkFixture.worktree });
    expect(symlinked.status).toBe(409);
    expect(symlinked.body.blockReason).toBe('artifact_symlink');
    expect(
      fs.existsSync(path.join(symlinkFixture.worktree, 'src', 'user.txt')),
    ).toBe(true);
  }, 20_000);

  it('rejects a worktree that becomes dirty after preview (R3)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const preview = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    fs.appendFileSync(path.join(worktree, 'src.ts'), 'changed after preview\n');

    const execute = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId: preview.body.planId });

    expect(execute.status).toBe(409);
    expect(execute.body.blockReason).toBe('worktree_dirty');
    expect(fs.existsSync(path.join(worktree, 'dist', 'app.js'))).toBe(true);
  }, 20_000);

  it.each([false, true])(
    'serializes remove and release in both directions (force=%s) (R4)',
    async (force) => {
      const first = makeRepo();
      setupOutputs(first.worktree);
      const firstGate = makeGitGate();
      const firstRuntime = runtime(
        first.repo,
        undefined,
        'primary',
        true,
        firstGate.env,
      );
      const firstApp = mount(firstRuntime);
      const firstPreview = await request(firstApp)
        .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
        .send({ path: first.worktree });
      const firstRemove = request(firstApp)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: first.worktree, force })
        .then((response) => response);
      await firstGate.waitFor('remove-entered');
      let releaseSettled = false;
      const firstRelease = request(firstApp)
        .post('/workspaces/primary/git/worktrees/artifacts/release')
        .send({ path: first.worktree, planId: firstPreview.body.planId })
        .then(
          (response) => {
            releaseSettled = true;
            return response;
          },
          (error) => {
            releaseSettled = true;
            throw error;
          },
        );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(releaseSettled).toBe(false);
      expect(fs.existsSync(path.join(first.worktree, 'dist', 'app.js'))).toBe(
        true,
      );
      firstGate.release('remove-release');
      expect((await firstRemove).status).toBe(200);
      expect((await firstRelease).status).toBe(409);

      const second = makeRepo();
      setupOutputs(second.worktree);
      const secondGate = makeGitGate();
      const secondRuntime = runtime(
        second.repo,
        undefined,
        'primary',
        true,
        secondGate.env,
      );
      const secondApp = mount(secondRuntime);
      const secondPreview = await request(secondApp)
        .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
        .send({ path: second.worktree });
      withGate(secondRuntime, {
        ...secondGate.env,
        QWEN_TEST_BLOCK_STATUS: '1',
      });
      const secondRelease = request(secondApp)
        .post('/workspaces/primary/git/worktrees/artifacts/release')
        .send({ path: second.worktree, planId: secondPreview.body.planId })
        .then((response) => response);
      await secondGate.waitFor('status-entered');
      let removeSettled = false;
      const secondRemove = request(secondApp)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: second.worktree, force })
        .then(
          (response) => {
            removeSettled = true;
            return response;
          },
          (error) => {
            removeSettled = true;
            throw error;
          },
        );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(removeSettled).toBe(false);
      expect(fs.existsSync(path.join(second.worktree, 'dist', 'app.js'))).toBe(
        true,
      );
      secondGate.release('status-release');
      expect((await secondRelease).status).toBe(200);
      withGate(secondRuntime, {
        ...secondGate.env,
        QWEN_TEST_BLOCK_STATUS: '0',
      });
      await secondGate.waitFor('remove-entered');
      expect(removeSettled).toBe(false);
      secondGate.release('remove-release');
      expect((await secondRemove).status).toBe(200);
    },
    30_000,
  );

  it('rejects dirty worktrees and unborn worktrees before planning release (R3)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    fs.writeFileSync(path.join(worktree, 'src.ts'), 'changed\n');
    const app = mount(runtime(repo));

    const dirty = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(dirty.status).toBe(409);
    expect(dirty.body.blockReason).toBe('worktree_dirty');
    expect(fs.existsSync(path.join(worktree, 'dist', 'app.js'))).toBe(true);

    const orphan = path.join(path.dirname(worktree), 'orphan');
    git(repo, 'worktree', 'add', '-q', '--orphan', '-b', 'qwen/unborn', orphan);
    fs.mkdirSync(path.join(orphan, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(orphan, 'dist', 'app.js'), 'build\n');
    const orphanResponse = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: orphan });
    expect(orphanResponse.status).toBe(409);
    expect(orphanResponse.body.blockReason).toBe('worktree_head_missing');
    expect(fs.existsSync(path.join(orphan, 'dist', 'app.js'))).toBe(true);
  }, 20_000);

  it('refuses a worktree owned by a sibling workspace (R3)', async () => {
    const { repo, worktree } = makeRepo();
    const target = path.join(repo, '.qwen', 'worktrees', 'release-target');
    git(repo, 'worktree', 'add', '-q', target, '-b', 'qwen/release-target');
    setupOutputs(target);
    const owner = runtime(repo);
    const selected = runtime(
      worktree,
      createWorkspaceGenerationGuard(),
      'secondary',
      false,
    );
    const app = mount(owner, [selected]);

    const response = await request(app)
      .post('/workspaces/secondary/git/worktrees/artifacts/release/preview')
      .send({ path: target });

    expect(response.status).toBe(409);
    expect(response.body.blockReason).toBe('worktree_owned_by_workspace');
    expect(fs.existsSync(path.join(target, 'dist', 'app.js'))).toBe(true);
  }, 20_000);

  it('rejects active sessions, locks, pending operations, and closed generations (R3)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const guard = createWorkspaceGenerationGuard();
    const rt = runtime(repo, guard);
    const active = {
      sessionId: 'session-1',
      worktree: { path: worktree },
    };
    (
      rt.bridge as unknown as { listWorkspaceSessions: () => unknown[] }
    ).listWorkspaceSessions = () => [active];
    const app = mount(rt);

    const sessionResponse = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(sessionResponse.status).toBe(409);
    expect(sessionResponse.body.blockReason).toBe('worktree_session_active');

    (
      rt.bridge as unknown as { listWorkspaceSessions: () => unknown[] }
    ).listWorkspaceSessions = () => [];
    const gitDir = path.resolve(
      worktree,
      git(worktree, 'rev-parse', '--git-dir').trim(),
    );
    fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), 'deadbeef\n');
    const operationResponse = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(operationResponse.status).toBe(409);
    expect(operationResponse.body.blockReason).toBe(
      'worktree_operation_in_progress',
    );
    fs.rmSync(path.join(gitDir, 'MERGE_HEAD'));
    git(repo, 'worktree', 'lock', worktree);
    const lockResponse = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(lockResponse.status).toBe(409);
    expect(lockResponse.body.blockReason).toBe('worktree_locked');

    guard.close();
    const closedResponse = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(closedResponse.status).toBe(503);
    expect(closedResponse.body.code).toBe('workspace_runtime_unavailable');
  }, 20_000);
});
