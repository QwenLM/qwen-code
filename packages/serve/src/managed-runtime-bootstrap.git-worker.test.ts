/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { executeSshBootstrap } from './managed-runtime-bootstrap.js';
import * as index from './managed-git/index/index.js';

function identity(dir: string) {
  const stat = statSync(dir, { bigint: true });
  return { device: String(stat.dev), inode: String(stat.ino) };
}

describe.skipIf(process.platform === 'win32')('LOCAL Git worker', () => {
  let root: string;
  let probe: Record<string, unknown>;
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        HOME: devNull,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    }).trim();
  const preview = { protocolVersion: 1, operation: 'preview' };
  const refs = { protocolVersion: 1, operation: 'refs' };
  const send = (fields: Record<string, unknown>) =>
    executeSshBootstrap({ ...probe, ...fields });

  beforeEach(() => {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), 'git-probe-')));
    root = join(temp, 'workspace');
    mkdirSync(root);
    git('init', '-q', '-b', 'main');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      'commit',
      '--allow-empty',
      '-qm',
      'base',
    );
    probe = {
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'local-files',
      root,
      allowedRoots: [temp],
      stateDirectory: join(temp, 'private'),
      cwdRelative: '.',
      localRootIdentity: identity(root),
    };
    return () => {
      vi.restoreAllMocks();
      rmSync(temp, { recursive: true, force: true });
    };
  });

  async function settle(key: string, input: Record<string, unknown>) {
    const observe = async (phase: string) =>
      (await send({ gitPlan: { protocolVersion: 1, phase, input } }))[
        'gitPlan'
      ];
    const prepared = await observe('prepare');
    expect(prepared).toMatchObject({
      protocolVersion: 1,
      operation: 'prepare',
      data: { v: 1 },
    });
    const { before, intended } = (
      prepared as { data: { before: object; intended: object } }
    ).data;
    expect(Object.keys(before).sort()).toEqual([
      'config',
      'files',
      'head',
      'index',
      'refs',
      'symbolicRef',
    ]);
    expect(intended).not.toEqual(before);
    expect(await observe('actual')).toEqual({
      protocolVersion: 1,
      operation: 'actual',
      data: { v: 1, actual: before },
    });
    const request = { [key]: { protocolVersion: 1, ...input } };
    expect(await send(request)).toMatchObject({
      [key]: {
        protocolVersion: 1,
        operation: input['operation'],
        data: { v: 1 },
      },
    });
    expect(await observe('actual')).toEqual({
      protocolVersion: 1,
      operation: 'actual',
      data: { v: 1, actual: intended },
    });
    expect(await send(request)).toMatchObject({
      [key]: { error: { code: 'workspace_git_conflict' } },
    });
  }

  it('binds session refs without redirecting index work to the primary checkout', async () => {
    const cwdRelative = '.qwen-managed-worktrees/w';
    const dir = join(root, cwdRelative);
    git('worktree', 'add', '-q', '-b', 'session', dir);
    const scope = {
      sessionId: 's',
      worktreeId: 'w',
      worktreeRevision: 1,
      contextDigest: `sha256:${'a'.repeat(64)}`,
      cwdRelative,
      worktreeRootIdentity: identity(dir),
    };
    probe = { ...probe, cwdRelative, sessionFileScope: scope };
    const sessionRefs = await send({ gitRefs: refs });
    expect(sessionRefs).toMatchObject({
      gitRefs: {
        data: {
          branches: expect.arrayContaining([
            expect.objectContaining({ name: 'session', current: true }),
          ]),
        },
      },
    });
    const { head, refsVersion } = (
      sessionRefs['gitRefs'] as { data: { head: string; refsVersion: string } }
    ).data;
    const sessionSwitch = {
      operation: 'switchBranch',
      name: 'main',
      expectedHead: head,
      refsVersion,
    };
    for (const [key, payload] of Object.entries({
      gitRefs: sessionSwitch,
      gitPlan: { phase: 'prepare', input: sessionSwitch },
    })) {
      expect(
        await send({ [key]: { protocolVersion: 1, ...payload } }),
      ).toMatchObject({
        [key]: { error: { code: 'workspace_git_unsupported' } },
      });
    }
    expect(
      await send({
        gitPlan: { protocolVersion: 1, phase: 'actual', input: sessionSwitch },
      }),
    ).toMatchObject({
      gitPlan: { error: { code: 'workspace_git_unsupported' } },
    });
    expect(git('-C', dir, 'branch', '--show-current')).toBe('session');
    expect(git('branch', '--show-current')).toBe('main');
    expect(await send({ gitIndex: preview })).toMatchObject({
      gitIndex: { error: { code: 'workspace_git_unsupported' } },
    });
    expect(
      await send({
        gitRefs: refs,
        sessionFileScope: { ...scope, worktreeId: 'other' },
      }),
    ).toMatchObject({ gitRefs: { error: { code: 'invalid_request' } } });
    for (const sessionFileScope of [
      undefined,
      { ...scope, worktreeRootIdentity: identity(root) },
    ]) {
      expect(await send({ gitRefs: refs, sessionFileScope })).toMatchObject({
        gitRefs: { error: { code: 'workspace_git_scope_invalid' } },
      });
    }
  });

  it('stages in the exact checkout and observes all six fields', async () => {
    git('read-tree', 'HEAD');
    writeFileSync(join(root, 'item'), 'here');
    for (const operation of ['stage', 'unstage', 'stage']) {
      const { gitIndex } = await send({ gitIndex: preview });
      expect(gitIndex).toMatchObject({
        ...preview,
        data: { files: [{ path: 'item' }] },
      });
      const { head, previewId, files } = (
        gitIndex as Extract<index.Output, { operation: 'preview' }>
      ).data;
      await settle('gitIndex', {
        operation,
        expectedHead: head,
        previewId,
        files: files.map(({ path, version }) => ({ path, version })),
      });
      expect(git('ls-files')).toBe(operation === 'unstage' ? '' : 'item');
    }
    expect(git('show', ':item')).toBe('here');
  });

  async function switchInput(name: string) {
    const latest = (await send({ gitRefs: refs }))['gitRefs'] as {
      data: { head: string; refsVersion: string };
    };
    return {
      operation: 'switchBranch',
      name,
      expectedHead: latest.data.head,
      refsVersion: latest.data.refsVersion,
    };
  }

  async function expectSwitchConflict(name: string) {
    const input = await switchInput(name);
    const plan = (phase: string) =>
      send({ gitPlan: { protocolVersion: 1, phase, input } });
    const before = await plan('actual');
    expect(before).toMatchObject({ gitPlan: { operation: 'actual' } });
    const conflict = { error: { code: 'workspace_git_conflict' } };
    expect(await plan('prepare')).toMatchObject({ gitPlan: conflict });
    expect(await send({ gitRefs: { ...refs, ...input } })).toMatchObject({
      gitRefs: conflict,
    });
    expect(await plan('actual')).toEqual(before);
    expect(git('branch', '--show-current')).toBe('main');
  }

  it('plans a conditional branch without switching HEAD, then plans and switches workspace branches', async () => {
    const { gitRefs } = await send({ gitRefs: refs });
    expect(gitRefs).toMatchObject({
      ...refs,
      data: { head: git('rev-parse', 'HEAD') },
    });
    const { head, refsVersion } = (
      gitRefs as { data: { head: string; refsVersion: string } }
    ).data;
    const input = {
      operation: 'createBranch',
      name: 'a/'.repeat(29) + 'x',
      expectedHead: head,
      refsVersion,
    };
    await settle('gitRefs', input);
    expect(git('rev-parse', `refs/heads/${input.name}`)).toBe(head);
    expect(git('branch', '--show-current')).toBe('main');

    git('switch', '-qc', 'feature');
    writeFileSync(join(root, 'feature.txt'), 'from-feature');
    git('add', 'feature.txt');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      'commit',
      '-qm',
      'feature',
    );
    git('switch', '-q', 'main');
    await settle('gitRefs', await switchInput('feature'));
    expect(git('branch', '--show-current')).toBe('feature');
    expect(readFileSync(join(root, 'feature.txt'), 'utf8')).toBe(
      'from-feature',
    );
  });

  it('checks for missing target blobs even without conversion attributes', async () => {
    const file = join(root, 'tracked');
    const commit = (value: string) => {
      writeFileSync(file, value);
      git('add', 'tracked');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.test',
        'commit',
        '-qm',
        value,
      );
    };
    commit('base');
    git('switch', '-qc', 'topic');
    commit('changed');
    git('switch', '-q', 'main');
    const oid = git('rev-parse', 'topic:tracked');
    const blob = join(root, '.git/objects', oid.slice(0, 2), oid.slice(2));
    renameSync(blob, blob + '.held');
    await expectSwitchConflict('topic');
    expect(readFileSync(file, 'utf8')).toBe('base');
    renameSync(blob + '.held', blob);
    await settle('gitRefs', await switchInput('topic'));
    expect(readFileSync(file, 'utf8')).toBe('changed');
  });

  it('distinguishes symbolic refs through HEAD from stable branch aliases', async () => {
    git('branch', 'topic');
    git('symbolic-ref', 'refs/tags/current', 'HEAD');
    git('symbolic-ref', 'refs/tags/chain', 'refs/tags/current');
    await expectSwitchConflict('topic');
    git('symbolic-ref', 'refs/tags/current', 'refs/heads/main');
    await settle('gitRefs', await switchInput('topic'));
  });

  it.each([
    ['component', 'new/' + 'a'.repeat(256)],
    ['full path', ('a'.repeat(210) + '/').repeat(20) + 'file'],
  ])('rejects a too-long %s below an absent directory', async (_, path) => {
    const blob = git('hash-object', '-w', '.git/HEAD');
    git('update-index', '--add', '--cacheinfo', `100644,${blob},${path}`);
    const tree = git('write-tree');
    git('read-tree', 'HEAD');
    const tip = git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      'commit-tree',
      tree,
      '-m',
      'long path',
    );
    git('branch', 'topic', tip);
    await expectSwitchConflict('topic');
    expect(readdirSync(root)).toEqual(['.git']);
  });

  it('checks the projected reflog depth before planning or creating a branch', async () => {
    const { gitRefs } = await send({ gitRefs: refs });
    const { head, refsVersion } = (
      gitRefs as { data: { head: string; refsVersion: string } }
    ).data;
    const input = {
      operation: 'createBranch',
      name: 'a/'.repeat(30) + 'x',
      expectedHead: head,
      refsVersion,
    };
    const listing = () =>
      readdirSync(join(root, '.git'), { recursive: true }).sort();
    const before = listing();
    const unavailable = { error: { code: 'workspace_git_unavailable' } };
    const plan = (phase: string) =>
      send({ gitPlan: { protocolVersion: 1, phase, input } });
    expect(await plan('prepare')).toMatchObject({ gitPlan: unavailable });
    expect(await send({ gitRefs: { ...refs, ...input } })).toMatchObject({
      gitRefs: unavailable,
    });
    expect(listing()).toEqual(before);
    expect(await plan('actual')).toMatchObject({
      gitPlan: { operation: 'actual' },
    });
  });

  it('distinguishes missing Git from malformed scope and checkout drift', async () => {
    expect(await send({ gitRefs: refs, sessionFileScope: {} })).toMatchObject({
      gitRefs: { error: { code: 'invalid_request' } },
    });
    vi.stubEnv('PATH', root);
    try {
      for (const key of ['gitIndex', 'gitRefs']) {
        expect(
          await send({ [key]: key === 'gitIndex' ? preview : refs }),
        ).toMatchObject({
          [key]: { error: { code: 'workspace_git_unavailable' } },
        });
      }
      expect(
        await send({
          gitRefs: refs,
          localRootIdentity: { ...identity(root), inode: '0' },
        }),
      ).toMatchObject({
        gitRefs: { error: { code: 'workspace_git_scope_invalid' } },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('discards a write reply if the object directory was replaced', async () => {
    const head = git('rev-parse', 'HEAD');
    vi.spyOn(index, 'run').mockImplementationOnce(async () => {
      const objects = join(root, '.git/objects');
      renameSync(objects, objects + '-old');
      mkdirSync(objects);
      return { operation: 'stage', data: { v: 1, head } };
    });
    expect(
      await send({ gitIndex: { protocolVersion: 1, operation: 'stage' } }),
    ).toMatchObject({
      gitIndex: { error: { code: 'workspace_git_scope_invalid' } },
    });
    expect(index.run).toHaveBeenCalledOnce();
  });

  it('does not discover parents, accept nested repositories or follow metadata links', async () => {
    const child = join(root, 'child');
    mkdirSync(child);
    const nested = { cwdRelative: 'child', gitIndex: preview };
    expect(await send(nested)).toMatchObject({
      gitIndex: { error: { code: 'workspace_git_not_repository' } },
    });
    git('init', '-q', child);
    expect(await send(nested)).toMatchObject({
      gitIndex: { error: { code: 'workspace_git_scope_invalid' } },
    });
    symlinkSync('HEAD', join(root, '.git', 'unsafe'));
    expect(await send({ gitRefs: refs })).toMatchObject({
      gitRefs: { error: { code: 'workspace_git_scope_invalid' } },
    });
  });

  it('rejects mixed messages, SSH, clone, extra fields and unsupported versions', async () => {
    for (const key of ['gitIndex', 'gitRefs', 'gitPlan', 'gitClone']) {
      await expect(
        send({ operation: 'ensure', [key]: preview }),
      ).rejects.toThrow('requires a probe');
      for (const other of [
        'files',
        'github',
        'git',
        'inspect',
        'gitIndex',
        'gitRefs',
        'gitPlan',
        'gitClone',
      ]) {
        if (other !== key)
          await expect(send({ [key]: preview, [other]: null })).rejects.toThrow(
            'only one',
          );
      }
      for (const extra of [
        { nodeId: 'remote' },
        { identity: {} },
        { marker: {} },
      ]) {
        expect(await send({ [key]: preview, ...extra })).toMatchObject({
          [key]: { error: { code: 'workspace_git_unsupported' } },
        });
      }
    }
    expect(await send({ gitClone: { protocolVersion: 1 } })).toMatchObject({
      gitClone: { error: { code: 'workspace_git_unsupported' } },
    });
    for (const extra of [
      { authFd: 3 },
      { gitIndex: { ...preview, token: 'fake' } },
      { gitIndex: refs },
      { gitIndex: { ...preview, protocolVersion: 2 } },
    ]) {
      expect(await send({ gitIndex: preview, ...extra })).toMatchObject({
        gitIndex: { error: { code: 'invalid_request' } },
      });
    }
    expect(
      await send({
        gitPlan: {
          protocolVersion: 2,
          phase: 'actual',
          input: { operation: 'stage' },
        },
      }),
    ).toMatchObject({ gitPlan: { error: { code: 'invalid_request' } } });
  });

  it('discards an engine reply after checkout metadata changes', async () => {
    vi.spyOn(index, 'run').mockImplementationOnce(async () => {
      writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/other\n');
      return {
        operation: 'preview',
        data: {
          v: 1,
          head: 'a'.repeat(40),
          previewId: 'b'.repeat(64),
          files: [],
          stagedPatch: '',
        },
      };
    });
    expect(await send({ gitIndex: preview })).toMatchObject({
      gitIndex: { error: { code: 'workspace_git_scope_invalid' } },
    });
    expect(index.run).toHaveBeenCalledOnce();
  });

  it('checks escaped UTF-8 framing including the final newline', async () => {
    const reply: index.Output = {
      operation: 'preview',
      data: {
        v: 1,
        head: git('rev-parse', 'HEAD'),
        previewId: 'a'.repeat(64),
        files: [],
        stagedPatch: '"界\n',
      },
    };
    vi.spyOn(index, 'run').mockResolvedValue(reply);
    const result = await send({ gitIndex: preview });
    expect(result).toMatchObject({
      gitIndex: { ...preview, data: reply.data },
    });
    const bytes = Buffer.byteLength(
      JSON.stringify({ protocolVersion: 1, ok: true, result }),
    );
    reply.data.stagedPatch += 'a'.repeat(2 * 1024 * 1024 - bytes - 1);
    expect(await send({ gitIndex: preview })).toMatchObject({
      gitIndex: preview,
    });
    reply.data.stagedPatch += 'a';
    expect(await send({ gitIndex: preview })).toMatchObject({
      gitIndex: { error: { code: 'workspace_git_too_large' } },
    });
  });
});
