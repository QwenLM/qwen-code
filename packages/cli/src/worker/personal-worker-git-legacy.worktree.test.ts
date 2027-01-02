/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import {
  handleWorkspaceGit,
  workspaceIdentity,
} from './personal-worker-git-legacy.js';
import { runPersonalWorkerWorkspaceGit } from './personal-worker-git.js';

const toGitPath = (p: string): string => p.replaceAll('\\', '/');

function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'],
    ...(process.env['SYSTEMROOT'] && { SYSTEMROOT: process.env['SYSTEMROOT'] }),
    HOME: devNull,
    XDG_CONFIG_HOME: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    ...extra,
  };
}

function buildMaliciousMidxV1(
  packIdxRelPath: string,
  oidHex: string,
  offset: number,
): Buffer {
  const oid = Buffer.from(oidHex, 'hex');
  const pnamRaw = Buffer.from(`${packIdxRelPath}\0`, 'utf8');
  const pad = (4 - (pnamRaw.length % 4)) % 4;
  const pnam = Buffer.concat([pnamRaw, Buffer.alloc(pad)]);

  const oidf = Buffer.alloc(256 * 4);
  for (let i = oid[0]; i < 256; i++) oidf.writeUInt32BE(1, i * 4);
  const oidl = Buffer.from(oid);
  const ooff = Buffer.alloc(8);
  ooff.writeUInt32BE(0, 0);
  ooff.writeUInt32BE(offset, 4);

  const header = Buffer.alloc(12);
  header.write('MIDX', 0, 'ascii');
  header[4] = 1; // version 1
  header[5] = 1; // SHA-1
  header[6] = 4; // 4 chunks
  header[7] = 0; // base count
  header.writeUInt32BE(1, 8); // 1 pack

  const chunks: Array<[string, Buffer]> = [
    ['PNAM', pnam],
    ['OIDF', oidf],
    ['OIDL', oidl],
    ['OOFF', ooff],
  ];
  const toc = Buffer.alloc((chunks.length + 1) * 12);
  let pos = header.length + toc.length;
  for (const [idx, [id, buf]] of chunks.entries()) {
    toc.write(id, idx * 12, 'ascii');
    toc.writeBigUInt64BE(BigInt(pos), idx * 12 + 4);
    pos += buf.length;
  }
  toc.writeBigUInt64BE(BigInt(pos), chunks.length * 12 + 4);

  const body = Buffer.concat([header, toc, ...chunks.map(([, buf]) => buf)]);
  const checksum = createHash('sha1').update(body).digest();
  return Buffer.concat([body, checksum]);
}

describe('personal worker workspace Git linked worktree & hardening', () => {
  let temp: string;
  let root: string;
  const deferredCleanup: string[] = [];

  afterAll(async () => {
    while (deferredCleanup.length > 0) {
      await rm(deferredCleanup.pop()!, { recursive: true, force: true });
    }
  }, 30_000);

  const git = (cwd: string, ...args: string[]) =>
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
      { cwd, env: gitEnv(), encoding: 'utf8' },
    );

  beforeEach(async () => {
    temp = await realpath(
      await mkdtemp(join(tmpdir(), 'qwen-worker-git-wt-test-')),
    );
    root = join(temp, 'repo');
    await mkdir(root);
    git(root, 'init', '-q', '-b', 'main');
  });

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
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
          markerId: (await workspaceIdentity(targetPath)).markerId,
        }),
      });
    try {
      await writeFile(join(root, 'base.txt'), 'before\n');
      git(root, 'add', 'base.txt');
      git(root, 'commit', '-qm', 'base');
      git(root, 'config', 'extensions.worktreeConfig', 'true');
      git(root, 'config', 'core.hooksPath', '.husky/_');

      const wt1 = join(temp, 'wt-1');
      const wt2 = join(temp, 'wt-2');
      git(root, 'worktree', 'add', '-q', '-b', 'feat-legacy-wt', wt1, 'HEAD');
      git(root, 'worktree', 'add', '-q', '-b', 'feat-legacy-wt2', wt2, 'HEAD');
      const wt1GitDir = join(root, '.git', 'worktrees', 'wt-1');
      await writeFile(
        join(wt1GitDir, 'config.worktree'),
        '[core]\n\tautocrlf = input\n',
      );
      await writeFile(join(wt1, 'base.txt'), 'after\r\n');
      await writeFile(join(wt1, 'added.txt'), 'new-wt-file\n');

      // Live concurrent sibling worktree commit does not trigger false 409 on wt1.
      await writeFile(join(wt2, 'sib.txt'), 'sib\n');
      git(wt2, 'add', 'sib.txt');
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
            { env: gitEnv() },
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
      await writeFile(
        join(spoofed, '.git'),
        `gitdir: ${toGitPath(wt1GitDir)}\n`,
      );
      expect((await readWith(allowedAgent, spoofed)).status).toBe(409);

      // Bare repo worktree and .git/modules/* submodule -> 409.
      const bare = join(temp, 'bare.git');
      git(root, 'init', '-q', '--bare', bare);
      git(root, 'push', '-q', bare, 'HEAD:refs/heads/main');
      const bareWt = join(temp, 'bare-wt');
      git(bare, 'worktree', 'add', '-q', bareWt, 'main');
      expect((await readWith(allowedAgent, bareWt)).status).toBe(409);

      const subMod = join(root, '.git', 'modules', 'sub');
      await mkdir(join(subMod, 'objects'), { recursive: true });
      await mkdir(join(subMod, 'refs'), { recursive: true });
      await writeFile(join(subMod, 'HEAD'), 'ref: refs/heads/main\n');
      const subDir = join(temp, 'sub-checkout');
      await mkdir(subDir);
      await writeFile(join(subDir, '.git'), `gitdir: ${toGitPath(subMod)}\n`);
      expect((await readWith(allowedAgent, subDir)).status).toBe(409);

      // Malicious config.worktree (fsmonitor / sshCommand / hooksPath / mailmap) -> 409, zero execution.
      const sentinel = join(temp, 'wt-evil-sentinel');
      const script = join(temp, 'wt-evil.sh');
      await writeFile(script, `#!/bin/sh\necho pwned > "${sentinel}"\n`);
      if (process.platform !== 'win32') await chmod(script, 0o755);
      const scriptPosix = toGitPath(script);
      const tempPosix = toGitPath(temp);
      for (const cfg of [
        `[core]\n\tfsmonitor = "${scriptPosix}"\n`,
        `[core]\n\tsshCommand = "${scriptPosix}"\n`,
        `[core]\n\thooksPath = "${tempPosix}"\n`,
        `[mailmap]\n\tfile = "${scriptPosix}"\n`,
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
        `${tempPosix}\n`,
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

  it.skipIf(process.platform === 'win32')(
    'deterministically catches mid-read commonDir/config mutation via Path B post-read identity guard (pins R1-10)',
    async () => {
      await writeFile(join(root, 'a.txt'), 'v1\n');
      git(root, 'add', 'a.txt');
      git(root, 'commit', '-qm', 'init');
      const wt = join(temp, 'wt-toctou');
      git(root, 'worktree', 'add', '-q', '-b', 'feat-b-toctou', wt, 'HEAD');
      const { markerId } = await workspaceIdentity(wt);

      // Wrap `git` on PATH so that once the overlay `status` runs (after beforeLayout,
      // before afterLayout), we append a harmless comment to commonDir/config.
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const shimDir = join(temp, 'git-shim');
      const flagFile = join(temp, 'shim-fired');
      const configPath = join(root, '.git', 'config');
      await mkdir(shimDir);
      const shim = join(shimDir, 'git');
      await writeFile(
        shim,
        `#!/bin/sh
case " $* " in
  *" status "*)
    if [ ! -f "${flagFile}" ]; then
      touch "${flagFile}"
      printf '\n# toctou-mutated\n' >> "${configPath}"
    fi
    ;;
esac
exec "${realGit}" "$@"
`,
      );
      await chmod(shim, 0o755);
      const origPath = process.env['PATH'] ?? '';
      process.env['PATH'] = `${shimDir}${delimiter}${origPath}`;
      try {
        const res = await handleWorkspaceGit(
          {
            requestId: 'req-b-toctou',
            kind: 'WORKSPACE_GIT',
            method: 'POST',
            path: '/workspace-git',
            headers: {},
            body: JSON.stringify({
              path: wt,
              operation: 'status',
              markerId,
            }),
          },
          [temp],
        );
        expect(existsSync(flagFile)).toBe(true);
        expect(res.status).toBe(409);
      } finally {
        process.env['PATH'] = origPath;
      }
    },
  );

  it('neutralizes malicious multi-pack-index PNAM traversal on both Path A and Path B (pins C3)', async () => {
    const allowed = join(temp, 'allowed');
    const outside = join(temp, 'outside');
    const repo = join(allowed, 'repo');
    const victim = join(outside, 'victim');
    await mkdir(repo, { recursive: true });
    await mkdir(victim, { recursive: true });

    // Seed an outside repository and repack it so its secret blob lives inside a .pack file.
    git(victim, 'init', '-q', '-b', 'main');
    await writeFile(join(victim, 'secret.txt'), 'MIDX_OUTSIDE_SECRET\n');
    git(victim, 'add', 'secret.txt');
    git(victim, 'commit', '-qm', 'victim');
    git(victim, 'repack', '-a', '-d', '-q');
    const secretOid = git(victim, 'rev-parse', 'HEAD:secret.txt').trim();
    const victimPackDir = join(victim, '.git', 'objects', 'pack');
    const idxName = (await readdir(victimPackDir)).find((f) =>
      f.endsWith('.idx'),
    )!;
    const verifyOut = git(
      victim,
      'verify-pack',
      '-v',
      join(victimPackDir, idxName),
    );
    const offsetLine = verifyOut
      .split('\n')
      .find((l) => l.startsWith(secretOid))!;
    const offset = Number(offsetLine.trim().split(/\s+/)[4]);
    expect(Number.isSafeInteger(offset)).toBe(true);

    // Build an allowed repo whose index references the outside secret OID via a malicious MIDX PNAM.
    git(repo, 'init', '-q', '-b', 'main');
    await writeFile(join(repo, 'ok.txt'), 'ok\n');
    git(repo, 'add', 'ok.txt');
    git(repo, 'commit', '-qm', 'init');
    const repoPackDir = join(repo, '.git', 'objects', 'pack');
    await mkdir(repoPackDir, { recursive: true });
    const relIdx = toGitPath(
      relative(repoPackDir, join(victimPackDir, idxName)),
    );
    await writeFile(
      join(repoPackDir, 'multi-pack-index'),
      buildMaliciousMidxV1(relIdx, secretOid, offset),
    );

    // Positive control: raw git with core.multiPackIndex=true DOES read the outside blob!
    expect(
      git(repo, '-c', 'core.multiPackIndex=true', 'cat-file', '-p', secretOid),
    ).toBe('MIDX_OUTSIDE_SECRET\n');

    // Commit the foreign OID into HEAD so BOTH Path A (`diff HEAD`) and Path B (`diff --cached` / `diff`)
    // would inflate and leak MIDX_OUTSIDE_SECRET if core.multiPackIndex were left enabled.
    git(
      repo,
      '-c',
      'core.multiPackIndex=true',
      'update-index',
      '--add',
      '--cacheinfo',
      `100644,${secretOid},stolen.txt`,
    );
    git(
      repo,
      '-c',
      'core.multiPackIndex=true',
      'commit',
      '-qm',
      'stage-foreign',
    );
    await writeFile(join(repo, 'stolen.txt'), 'local\n');

    // Positive control: raw git with core.multiPackIndex=true DOES leak MIDX_OUTSIDE_SECRET in `diff HEAD` and `diff`!
    expect(
      git(
        repo,
        '-c',
        'core.multiPackIndex=true',
        'diff',
        'HEAD',
        '--',
        'stolen.txt',
      ),
    ).toContain('MIDX_OUTSIDE_SECRET');
    expect(
      git(repo, '-c', 'core.multiPackIndex=true', 'diff', '--', 'stolen.txt'),
    ).toContain('MIDX_OUTSIDE_SECRET');

    // Path A must fail closed and NOT leak MIDX_OUTSIDE_SECRET.
    const pathA = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: repo,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'diffFile', path: 'stolen.txt' },
      },
      allowedRoots: [allowed],
      clientVersion: '0.35.1',
    });
    expect(pathA.body['git']).toMatchObject({
      error: { code: 'workspace_git_unavailable' },
    });
    expect(JSON.stringify(pathA.body)).not.toContain('MIDX_OUTSIDE_SECRET');

    // Path B must fail closed (409) and NOT leak MIDX_OUTSIDE_SECRET.
    const { markerId } = await workspaceIdentity(repo);
    const pathB = await handleWorkspaceGit(
      {
        requestId: 'req-midx',
        kind: 'WORKSPACE_GIT',
        method: 'POST',
        path: '/workspace-git',
        headers: {},
        body: JSON.stringify({ path: repo, operation: 'diff', markerId }),
      },
      [allowed],
    );
    expect(pathB.status).toBe(409);
    expect(JSON.stringify(pathB.body)).not.toContain('MIDX_OUTSIDE_SECRET');

    // Also block Git >= 2.55 extensions.refStorage URI payload escape on both Path A and Path B (pins R2-C1).
    // Use an outside repo on a secret unborn branch so raw git status would succeed with 200 and leak the branch name.
    const victimRefs = join(outside, 'victim-refs');
    await mkdir(victimRefs, { recursive: true });
    git(victimRefs, 'init', '-q', '-b', 'victim-secret-branch');
    const refEscapeRepo = join(allowed, 'ref-escape');
    await mkdir(refEscapeRepo, { recursive: true });
    git(refEscapeRepo, 'init', '-q', '-b', 'main');
    await writeFile(join(refEscapeRepo, 'f.txt'), 'ok\n');
    git(refEscapeRepo, 'add', 'f.txt');
    git(refEscapeRepo, 'commit', '-qm', 'init');
    git(
      refEscapeRepo,
      'config',
      '--local',
      'core.repositoryformatversion',
      '1',
    );
    git(
      refEscapeRepo,
      'config',
      '--local',
      'extensions.refStorage',
      `files://${toGitPath(join(victimRefs, '.git'))}`,
    );
    const refEscapeA = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: refEscapeRepo,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'status' },
      },
      allowedRoots: [allowed],
      clientVersion: '0.35.1',
    });
    expect(refEscapeA.body['git']).toMatchObject({
      error: { code: 'workspace_git_unavailable' },
    });
    expect(JSON.stringify(refEscapeA.body)).not.toContain(
      'victim-secret-branch',
    );
    const refEscapeId = await workspaceIdentity(refEscapeRepo);
    const refEscapeB = await handleWorkspaceGit(
      {
        requestId: 'req-ref-uri',
        kind: 'WORKSPACE_GIT',
        method: 'POST',
        path: '/workspace-git',
        headers: {},
        body: JSON.stringify({
          path: refEscapeRepo,
          operation: 'status',
          markerId: refEscapeId.markerId,
        }),
      },
      [allowed],
    );
    expect(refEscapeB.status).toBe(409);
    expect(JSON.stringify(refEscapeB.body)).not.toContain(
      'victim-secret-branch',
    );

    // Block Git >= 2.54 config-based hooks (`hook.<name>.command`) on stat-dirty diff (pins R3-C1).
    const hookRepo = join(allowed, 'hook-rce');
    const hookSentinel = join(outside, 'hook-rce-pwned');
    await mkdir(hookRepo, { recursive: true });
    git(hookRepo, 'init', '-q', '-b', 'main');
    await writeFile(join(hookRepo, 'f.txt'), 'same\n');
    git(hookRepo, 'add', 'f.txt');
    git(hookRepo, 'commit', '-qm', 'init');
    // Touch mtime without changing content so the file is stat-dirty.
    const future = new Date(Date.now() + 10_000);
    await utimes(join(hookRepo, 'f.txt'), future, future);
    git(hookRepo, 'config', '--local', 'hook.evil.event', 'post-index-change');
    git(
      hookRepo,
      'config',
      '--local',
      'hook.evil.command',
      `echo pwned > "${toGitPath(hookSentinel)}"`,
    );
    const hookA = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: hookRepo,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'diff' },
      },
      allowedRoots: [allowed],
      clientVersion: '0.35.1',
    });
    expect(hookA.body['git']).toMatchObject({
      error: { code: 'workspace_git_unavailable' },
    });
    expect(existsSync(hookSentinel)).toBe(false);
    const hookId = await workspaceIdentity(hookRepo);
    const hookB = await handleWorkspaceGit(
      {
        requestId: 'req-hook-rce',
        kind: 'WORKSPACE_GIT',
        method: 'POST',
        path: '/workspace-git',
        headers: {},
        body: JSON.stringify({
          path: hookRepo,
          operation: 'diff',
          markerId: hookId.markerId,
        }),
      },
      [allowed],
    );
    expect(hookB.status).toBe(409);
    expect(existsSync(hookSentinel)).toBe(false);

    // Non-UTF-8 (e.g. GBK / Latin-1) values in .git/config must remain readable on both paths (pins R3-M1).
    const gbkRepo = join(allowed, 'gbk-config');
    await mkdir(gbkRepo, { recursive: true });
    git(gbkRepo, 'init', '-q', '-b', 'main');
    await writeFile(join(gbkRepo, 'a.txt'), 'ok\n');
    git(gbkRepo, 'add', 'a.txt');
    git(gbkRepo, 'commit', '-qm', 'init');
    const rawCfg = await readFile(join(gbkRepo, '.git', 'config'));
    await writeFile(
      join(gbkRepo, '.git', 'config'),
      Buffer.concat([
        rawCfg,
        Buffer.from('\n[user]\n\tname = '),
        Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]),
      ]),
    );
    const gbkA = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: gbkRepo,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'status' },
      },
      allowedRoots: [allowed],
      clientVersion: '0.35.1',
    });
    expect(gbkA.body['git']).toMatchObject({
      operation: 'status',
      data: { branch: 'main' },
    });
    const gbkId = await workspaceIdentity(gbkRepo);
    const gbkB = await handleWorkspaceGit(
      {
        requestId: 'req-gbk',
        kind: 'WORKSPACE_GIT',
        method: 'POST',
        path: '/workspace-git',
        headers: {},
        body: JSON.stringify({
          path: gbkRepo,
          operation: 'status',
          markerId: gbkId.markerId,
        }),
      },
      [allowed],
    );
    expect(gbkB.status).toBe(200);
    expect(gbkB.body).toMatchObject({ branch: 'main' });
  });

  it('preserves base main-repo compatibility for >20,000 refs & loose objects on both paths and neutralized local config keys on Path A (pins F1/R1-2/R1-8/R1-11/M3)', async () => {
    const allowed = await realpath(
      await mkdtemp(join(tmpdir(), 'pw-git-compat-')),
    );
    deferredCleanup.push(allowed);
    const mainRepo = join(allowed, 'main');
    await mkdir(mainRepo, { recursive: true });
    git(mainRepo, 'init', '-q', '-b', 'main');
    await writeFile(join(mainRepo, 'README.md'), 'hello\n');
    git(mainRepo, 'add', 'README.md');
    git(mainRepo, 'commit', '-qm', 'initial');
    git(mainRepo, 'config', '--local', 'core.sshCommand', 'ssh -i ~/.ssh/id');
    git(mainRepo, 'config', '--local', 'core.pager', 'cat');
    git(mainRepo, 'config', '--local', 'core.askPass', '/bin/false');

    const headSha = git(mainRepo, 'rev-parse', 'HEAD').trim();
    const refsRoot = join(mainRepo, '.git', 'refs', 'heads');
    const logsRoot = join(mainRepo, '.git', 'logs', 'refs', 'heads');
    const refGroups = Array.from({ length: 32 }, (_, g) => `g${g}`);
    const buckets = Array.from({ length: 32 }, (_, b) =>
      b.toString(16).padStart(2, '0'),
    );
    await Promise.all([
      ...refGroups.map((g) => mkdir(join(refsRoot, g), { recursive: true })),
      ...refGroups.map((g) => mkdir(join(logsRoot, g), { recursive: true })),
      ...buckets.map((b) =>
        mkdir(join(mainRepo, '.git', 'objects', b), { recursive: true }),
      ),
    ]);
    const refLine = `${headSha}\n`;
    const logLine = `${'0'.repeat(40)} ${headSha} Test <t@e.com> 1700000000 +0000\tbranch: Created\n`;
    for (let i = 0; i < 10_050; i += 64) {
      const batch: Array<Promise<void>> = [];
      for (let j = i; j < Math.min(i + 64, 10_050); j += 1) {
        const g = refGroups[j & 31];
        batch.push(writeFile(join(refsRoot, g, `b-${j}`), refLine));
        batch.push(writeFile(join(logsRoot, g, `b-${j}`), logLine));
      }
      await Promise.all(batch);
    }
    for (let i = 0; i < 20_050; i += 64) {
      const batch: Array<Promise<void>> = [];
      for (let j = i; j < Math.min(i + 64, 20_050); j += 1) {
        const b = buckets[j & 31];
        batch.push(
          writeFile(
            join(
              mainRepo,
              '.git',
              'objects',
              b,
              `deadbeef${String(j).padStart(30, '0')}`,
            ),
            'x',
          ),
        );
      }
      await Promise.all(batch);
    }

    const pathA = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: mainRepo,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'status' },
      },
      allowedRoots: [allowed],
      clientVersion: '0.35.1',
    });
    expect(pathA.body['git']).toMatchObject({
      operation: 'status',
      data: { branch: 'main' },
    });

    git(mainRepo, 'config', '--local', '--unset', 'core.sshCommand');
    git(mainRepo, 'config', '--local', '--unset', 'core.pager');
    git(mainRepo, 'config', '--local', '--unset', 'core.askPass');
    const id = await workspaceIdentity(mainRepo);
    const pathB = await handleWorkspaceGit(
      {
        requestId: 'req-many-refs',
        kind: 'WORKSPACE_GIT',
        method: 'POST',
        path: '/workspace-git',
        headers: {},
        body: JSON.stringify({
          path: mainRepo,
          operation: 'status',
          markerId: id.markerId,
        }),
      },
      [allowed],
    );
    expect(pathB.status).toBe(200);
    expect(pathB.body).toMatchObject({ branch: 'main' });

    // mailmap.file in main repo config must be rejected on Path A (pins M3).
    git(mainRepo, 'config', '--local', 'log.mailmap', 'true');
    git(mainRepo, 'config', '--local', 'mailmap.file', '/dev/zero');
    const deniedMailmap = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: mainRepo,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'log', limit: 5 },
      },
      allowedRoots: [allowed],
      clientVersion: '0.35.1',
    });
    expect(deniedMailmap.body['git']).toMatchObject({
      error: { code: 'workspace_git_unavailable' },
    });
    git(mainRepo, 'config', '--local', '--unset', 'log.mailmap');
    git(mainRepo, 'config', '--local', '--unset', 'mailmap.file');

    if (process.platform !== 'win32') {
      const outside = await realpath(
        await mkdtemp(join(tmpdir(), 'pw-git-ref-sym-')),
      );
      deferredCleanup.push(outside);
      const target = join(outside, 'secret.txt');
      await writeFile(target, 'secret\n');
      for (const link of [
        join(refsRoot, 'g0', 'evil-link'),
        join(logsRoot, 'g0', 'evil-link'),
      ]) {
        await symlink(target, link);
        const denied = await runPersonalWorkerWorkspaceGit({
          body: {
            protocolVersion: 1,
            canonicalRoot: mainRepo,
            cwdRelative: '.',
            git: { protocolVersion: 1, operation: 'status' },
          },
          allowedRoots: [allowed],
          clientVersion: '0.35.1',
        });
        expect(denied.body['git']).toMatchObject({
          error: { code: 'workspace_git_scope_invalid' },
        });
        await rm(link);
      }
    }
  }, 60_000);
});
