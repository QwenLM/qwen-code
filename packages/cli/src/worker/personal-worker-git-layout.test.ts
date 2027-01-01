/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { devNull, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PersonalWorkerGitBudgetError,
  PersonalWorkerGitConfigError,
  resolvePersonalWorkerGitLayout,
  scanPersonalWorkerGitConfig,
} from './personal-worker-git-layout.js';

const tempDirs: string[] = [];
const toGitPath = (p: string): string => p.replaceAll('\\', '/');

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test Author',
      '-c',
      'user.email=test@example.com',
      '-c',
      `core.hooksPath=${devNull}`,
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        ...(process.env['SYSTEMROOT']
          ? { SYSTEMROOT: process.env['SYSTEMROOT'] }
          : {}),
        HOME: devNull,
        XDG_CONFIG_HOME: devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: devNull,
        GIT_AUTHOR_DATE: '1700000000 +0000',
        GIT_COMMITTER_DATE: '1700000000 +0000',
      },
    },
  );
}

function initMainWithWorktree(
  parent: string,
  wtPath = join(parent, '.qwen-worker-worktrees', 'main', 'wt-1'),
  branch = 'feat-wt-1',
) {
  const mainRepo = join(parent, 'main');
  mkdirSync(mainRepo, { recursive: true });
  git(mainRepo, 'init', '-q', '-b', 'main');
  writeFileSync(join(mainRepo, 'README.md'), 'hello\n');
  git(mainRepo, 'add', 'README.md');
  git(mainRepo, 'commit', '-qm', 'initial');
  mkdirSync(join(wtPath, '..'), { recursive: true });
  git(mainRepo, 'worktree', 'add', '-q', '-b', branch, wtPath, 'HEAD');
  return {
    mainRepo,
    wtPath,
    commonDir: join(mainRepo, '.git'),
    gitDir: join(mainRepo, '.git', 'worktrees', wtPath.split(/[\\/]/).at(-1)!),
  };
}

function deadline(): number {
  return Date.now() + 15_000;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('personal-worker-git-layout', () => {
  it('resolves main repositories, same-root linked worktrees, cross-root worktrees, and relative pointers', async () => {
    const rootA = createTempDir('pw-layout-a-');
    const rootB = createTempDir('pw-layout-b-');
    const { mainRepo, wtPath, commonDir, gitDir } = initMainWithWorktree(rootA);

    const mainLayout = await resolvePersonalWorkerGitLayout(
      mainRepo,
      [rootA],
      deadline(),
    );
    expect(mainLayout).toMatchObject({
      kind: 'main-repo',
      repoRoot: mainRepo,
      mainRepoRoot: mainRepo,
      gitDir: commonDir,
      commonDir,
      commonReftableDir: undefined,
      worktreeReftableDir: undefined,
    });

    const wtLayout = await resolvePersonalWorkerGitLayout(
      wtPath,
      [rootA],
      deadline(),
    );
    expect(wtLayout).toMatchObject({
      kind: 'linked-worktree',
      repoRoot: wtPath,
      mainRepoRoot: mainRepo,
      gitDir,
      commonDir,
      commonReftableDir: undefined,
      worktreeReftableDir: undefined,
    });

    // Cross-allowedRoots linked worktree: main under rootA, worktree under rootB.
    const crossWt = join(rootB, 'wt-cross');
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat-cross', crossWt, 'HEAD');
    const crossLayout = await resolvePersonalWorkerGitLayout(
      crossWt,
      [rootA, rootB],
      deadline(),
    );
    expect(crossLayout).toMatchObject({
      kind: 'linked-worktree',
      repoRoot: crossWt,
      mainRepoRoot: mainRepo,
      commonDir,
    });
    // Missing rootA from allowedRoots rejects crossWt fail-closed.
    await expect(
      resolvePersonalWorkerGitLayout(crossWt, [rootB], deadline()),
    ).rejects.toThrow();

    // Relative pointers (as written by git worktree add --relative-paths).
    const relWt = join(rootA, 'wt-rel');
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat-rel', relWt, 'HEAD');
    const relGitDir = join(commonDir, 'worktrees', 'wt-rel');
    writeFileSync(
      join(relWt, '.git'),
      'gitdir: ../main/.git/worktrees/wt-rel\n',
    );
    writeFileSync(join(relGitDir, 'gitdir'), '../../../../wt-rel/.git\n');
    const relLayout = await resolvePersonalWorkerGitLayout(
      relWt,
      [rootA],
      deadline(),
    );
    expect(relLayout).toMatchObject({
      kind: 'linked-worktree',
      repoRoot: relWt,
      gitDir: relGitDir,
      commonDir,
    });
  });

  it('keeps identity stable across sibling worktree commits and tolerates fsmonitor socket, worktree modules, and loose-object bucket entries', async () => {
    // Use short /tmp path on POSIX so Unix socket sun_path stays well under macOS 104-byte limit.
    const parent =
      process.platform === 'win32'
        ? createTempDir('pw-layout-concurrent-')
        : realpathSync(mkdtempSync('/tmp/pw-git-'));
    if (process.platform !== 'win32') tempDirs.push(parent);
    const { mainRepo, wtPath, commonDir, gitDir } =
      initMainWithWorktree(parent);
    const siblingWt = join(parent, 'wt-2');
    git(
      mainRepo,
      'worktree',
      'add',
      '-q',
      '-b',
      'feat-wt-2',
      siblingWt,
      'HEAD',
    );

    // Seed a loose-object bucket with regular entries to verify benign bucket entries pass.
    const bucketDir = join(commonDir, 'objects', 'ab');
    mkdirSync(bucketDir, { recursive: true });
    for (let i = 0; i < 300; i++) {
      writeFileSync(
        join(bucketDir, `deadbeef${String(i).padStart(4, '0')}`),
        'x',
      );
    }

    // Legitimate linked worktree with initialized submodule (>2,000 files or symlink inside gitDir/modules)
    // and optional Git fsmonitor--daemon Unix socket must be accepted (pins C4).
    const modDir = join(gitDir, 'modules', 'sub', 'objects');
    mkdirSync(modDir, { recursive: true });
    for (let i = 0; i < 2050; i++) {
      writeFileSync(join(modDir, `f${i}`), 'x');
    }
    if (process.platform !== 'win32') {
      symlinkSync(
        join(modDir, 'f0'),
        join(gitDir, 'modules', 'sub', 'hook-link'),
      );
    }
    const ipcPath = join(gitDir, 'fsmonitor--daemon.ipc');
    let ipcServer: ReturnType<typeof createServer> | undefined;
    if (process.platform !== 'win32') {
      ipcServer = createServer();
      await new Promise<void>((resolve, reject) => {
        ipcServer!.once('error', reject);
        ipcServer!.listen(ipcPath, () => resolve());
      });
    }

    try {
      const before = await resolvePersonalWorkerGitLayout(
        wtPath,
        [parent],
        deadline(),
      );

      // Sibling worktree and main repo both commit, mutating commonDir mtimes (structure only).
      writeFileSync(join(siblingWt, 'sibling.txt'), 'sibling commit\n');
      git(siblingWt, 'add', 'sibling.txt');
      git(siblingWt, 'commit', '-qm', 'sibling commit');
      writeFileSync(join(mainRepo, 'main.txt'), 'main commit\n');
      git(mainRepo, 'add', 'main.txt');
      git(mainRepo, 'commit', '-qm', 'main commit');

      const after = await resolvePersonalWorkerGitLayout(
        wtPath,
        [parent],
        deadline(),
      );
      expect(after.identity).toBe(before.identity);

      // Security-critical file changes DO invalidate identity.
      writeFileSync(join(commonDir, 'info', 'exclude'), '*.tmp\n');
      const afterExclude = await resolvePersonalWorkerGitLayout(
        wtPath,
        [parent],
        deadline(),
      );
      expect(afterExclude.identity).not.toBe(before.identity);

      // Concurrent `git pack-refs` creating packed-refs after the read must also invalidate identity (pins R4-M2).
      rmSync(join(commonDir, 'info', 'exclude'), { force: true });
      const baseline = await resolvePersonalWorkerGitLayout(
        wtPath,
        [parent],
        deadline(),
      );
      git(mainRepo, 'pack-refs', '--all');
      const afterPackRefs = await resolvePersonalWorkerGitLayout(
        wtPath,
        [parent],
        deadline(),
      );
      expect(afterPackRefs.identity).not.toBe(baseline.identity);
    } finally {
      if (ipcServer) {
        await new Promise<void>((resolve) => ipcServer!.close(() => resolve()));
      }
    }
  });

  it('throws PersonalWorkerGitBudgetError on expired deadlines', async () => {
    const parent = createTempDir('pw-layout-deadline-');
    const { wtPath } = initMainWithWorktree(parent);
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [parent], Date.now() - 1),
    ).rejects.toBeInstanceOf(PersonalWorkerGitBudgetError);
  });

  it('rejects topology escapes: outside allowedRoots, back-pointer spoofing, bare repos, submodules, chaining, uppercase object buckets, and alternates', async () => {
    const allowed = createTempDir('pw-layout-allow-');
    const outside = createTempDir('pw-layout-out-');
    const { mainRepo, wtPath, commonDir, gitDir } =
      initMainWithWorktree(allowed);

    // 1. Worktree pointing to an outside repo's worktree dir.
    const outSetup = initMainWithWorktree(outside);
    const escapingWt = join(allowed, 'escaping-wt');
    mkdirSync(escapingWt, { recursive: true });
    writeFileSync(
      join(escapingWt, '.git'),
      `gitdir: ${toGitPath(outSetup.gitDir)}\n`,
    );
    await expect(
      resolvePersonalWorkerGitLayout(escapingWt, [allowed], deadline()),
    ).rejects.toThrow();

    // 2. Relative escape pointing to a real outside worktree gitDir (not ENOENT).
    const relEscape = join(allowed, 'rel-escape');
    mkdirSync(relEscape, { recursive: true });
    writeFileSync(
      join(relEscape, '.git'),
      `gitdir: ${toGitPath(relative(relEscape, outSetup.gitDir))}\n`,
    );
    await expect(
      resolvePersonalWorkerGitLayout(relEscape, [allowed], deadline()),
    ).rejects.toThrow();

    // 3. Only mainRepo/.git or worktree gitDir (not mainRepoRoot) in allowedRoots.
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [commonDir, wtPath], deadline()),
    ).rejects.toThrow();
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [wtPath, gitDir], deadline()),
    ).rejects.toThrow();

    // 4. Back-pointer spoofing: fake worktree points at wtPath's legitimate gitDir.
    const spoofedWt = join(allowed, 'spoofed-wt');
    mkdirSync(spoofedWt, { recursive: true });
    writeFileSync(join(spoofedWt, '.git'), `gitdir: ${toGitPath(gitDir)}\n`);
    await expect(
      resolvePersonalWorkerGitLayout(spoofedWt, [allowed], deadline()),
    ).rejects.toThrow();

    // 5. Tampered <gitDir>/gitdir pointing elsewhere.
    const origGitdir = readFileSync(join(gitDir, 'gitdir'), 'utf8');
    writeFileSync(join(gitDir, 'gitdir'), `${toGitPath(spoofedWt)}/.git\n`);
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [allowed], deadline()),
    ).rejects.toThrow();
    writeFileSync(join(gitDir, 'gitdir'), origGitdir);
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [allowed], deadline()),
    ).resolves.toMatchObject({ kind: 'linked-worktree' });

    // 6. Bare repo worktree (basename(commonDir) !== '.git').
    const bare = join(allowed, 'mirror.git');
    git(allowed, 'init', '-q', '--bare', bare);
    git(mainRepo, 'push', '-q', bare, 'HEAD:refs/heads/main');
    const bareWt = join(allowed, 'bare-wt');
    git(bare, 'worktree', 'add', '-q', bareWt, 'main');
    await expect(
      resolvePersonalWorkerGitLayout(bareWt, [allowed], deadline()),
    ).rejects.toThrow();

    // 7. Submodule layout (.git/modules/<name>).
    const subModDir = join(commonDir, 'modules', 'sub');
    mkdirSync(join(subModDir, 'objects'), { recursive: true });
    mkdirSync(join(subModDir, 'refs'), { recursive: true });
    writeFileSync(join(subModDir, 'HEAD'), 'ref: refs/heads/main\n');
    const subWork = join(allowed, 'sub');
    mkdirSync(subWork, { recursive: true });
    writeFileSync(join(subWork, '.git'), `gitdir: ${toGitPath(subModDir)}\n`);
    await expect(
      resolvePersonalWorkerGitLayout(subWork, [allowed], deadline()),
    ).rejects.toThrow();

    // 8. .git file pointing directly to another repo's .git directory.
    const directAlias = join(allowed, 'direct-alias');
    mkdirSync(directAlias, { recursive: true });
    writeFileSync(
      join(directAlias, '.git'),
      `gitdir: ${toGitPath(commonDir)}\n`,
    );
    await expect(
      resolvePersonalWorkerGitLayout(directAlias, [allowed], deadline()),
    ).rejects.toThrow();

    // 9. commonDir/commondir chaining.
    writeFileSync(join(commonDir, 'commondir'), `${toGitPath(bare)}\n`);
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [allowed], deadline()),
    ).rejects.toThrow();
    await expect(
      resolvePersonalWorkerGitLayout(mainRepo, [allowed], deadline()),
    ).rejects.toThrow();
    rmSync(join(commonDir, 'commondir'));

    // 9b. Uppercase loose-object bucket directory (objects/EF) rejected to prevent case-insensitive FS bypass (pins C2).
    const upperBucketName =
      ['AB', 'CD', 'EF', 'FA', 'FB'].find(
        (b) =>
          !existsSync(join(commonDir, 'objects', b.toLowerCase())) &&
          !existsSync(join(commonDir, 'objects', b)),
      ) ?? 'FE';
    const upperBucket = join(commonDir, 'objects', upperBucketName);
    mkdirSync(upperBucket, { recursive: true });
    writeFileSync(
      join(upperBucket, '0123456789abcdef0123456789abcdef012345'),
      'x',
    );
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [allowed], deadline()),
    ).rejects.toThrow();
    rmSync(upperBucket, { recursive: true, force: true });

    // 10. Alternates / http-alternates on both commonDir and gitDir.
    for (const altName of ['alternates', 'http-alternates']) {
      const commonAlt = join(commonDir, 'objects', 'info', altName);
      mkdirSync(join(commonDir, 'objects', 'info'), { recursive: true });
      writeFileSync(commonAlt, `${outside}\n`);
      await expect(
        resolvePersonalWorkerGitLayout(wtPath, [allowed], deadline()),
      ).rejects.toThrow();
      rmSync(commonAlt);

      const wtAltDir = join(gitDir, 'objects', 'info');
      mkdirSync(wtAltDir, { recursive: true });
      writeFileSync(join(wtAltDir, altName), `${outside}\n`);
      await expect(
        resolvePersonalWorkerGitLayout(wtPath, [allowed], deadline()),
      ).rejects.toThrow();
      rmSync(join(gitDir, 'objects'), { recursive: true, force: true });
    }

    // 11. Fabricated worktree gitdir outside <commonDir>/worktrees/<name> even with valid commondir & back-pointer (pins M3/M16).
    const fakeGitDir = join(allowed, 'fake-gitdir', 'worktrees', 'evil');
    const fakeWt = join(allowed, 'fake-wt');
    mkdirSync(fakeGitDir, { recursive: true });
    mkdirSync(fakeWt, { recursive: true });
    writeFileSync(join(fakeWt, '.git'), `gitdir: ${toGitPath(fakeGitDir)}\n`);
    writeFileSync(join(fakeGitDir, 'commondir'), `${toGitPath(commonDir)}\n`);
    writeFileSync(join(fakeGitDir, 'gitdir'), `${toGitPath(fakeWt)}/.git\n`);
    writeFileSync(join(fakeGitDir, 'HEAD'), 'ref: refs/heads/main\n');
    await expect(
      resolvePersonalWorkerGitLayout(fakeWt, [allowed], deadline()),
    ).rejects.toThrow();
  });

  it('rejects pointer syntax smuggling and oversized or invalid UTF-8 pointer files', async () => {
    const parent = createTempDir('pw-layout-syntax-');
    const { wtPath, gitDir } = initMainWithWorktree(parent);
    const gitDirPosix = toGitPath(gitDir);
    const parentPosix = toGitPath(parent);
    const badPointers = [
      '',
      'gitdir: ',
      `gitdir: ${gitDirPosix}\nextra\n`,
      `gitdir: ${gitDirPosix}\rextra`,
      `gitdir: ${gitDirPosix}\0extra`,
      `gitdir: ${gitDirPosix.replaceAll('/', '\\')}`,
      `gitdir: ${parentPosix}/main/../main/.git/worktrees/wt-1`,
      'gitdir: ./../../../main/.git/worktrees/wt-1',
      `gitdir: ${gitDirPosix}/`,
      `gitdir: ${'a'.repeat(9000)}`,
    ];
    const orig = `gitdir: ${gitDirPosix}\n`;
    for (const bad of badPointers) {
      writeFileSync(join(wtPath, '.git'), bad);
      await expect(
        resolvePersonalWorkerGitLayout(wtPath, [parent], deadline()),
      ).rejects.toThrow();
    }
    writeFileSync(join(wtPath, '.git'), Buffer.from([0xff, 0xfe, 0x0a]));
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [parent], deadline()),
    ).rejects.toThrow();
    writeFileSync(join(wtPath, '.git'), orig);
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [parent], deadline()),
    ).resolves.toMatchObject({ kind: 'linked-worktree' });
  });

  it.skipIf(process.platform === 'win32')(
    'rejects symlinks planted anywhere in worktree gitDir or commonDir metadata',
    async () => {
      const parent = createTempDir('pw-layout-sym-');
      const outside = createTempDir('pw-layout-sym-out-');
      const secretFile = join(outside, 'secret.txt');
      writeFileSync(secretFile, 'secret\n');
      const secretDir = join(outside, 'dir');
      mkdirSync(secretDir, { recursive: true });

      // Build one template checkout with relative pointers so cpSync clones it in <2ms per case.
      const templateDir = join(parent, 'template');
      mkdirSync(templateDir, { recursive: true });
      const tpl = initMainWithWorktree(templateDir, join(templateDir, 'wt-1'));
      writeFileSync(
        join(tpl.wtPath, '.git'),
        'gitdir: ../main/.git/worktrees/wt-1\n',
      );
      writeFileSync(join(tpl.gitDir, 'gitdir'), '../../../../wt-1/.git\n');

      const cloneCase = (name: string) => {
        const sub = join(parent, name);
        cpSync(templateDir, sub, { recursive: true });
        return {
          sub,
          mainRepo: join(sub, 'main'),
          wtPath: join(sub, 'wt-1'),
          commonDir: join(sub, 'main', '.git'),
          gitDir: join(sub, 'main', '.git', 'worktrees', 'wt-1'),
        };
      };

      // Positive control: unmutated cloned template resolves cleanly.
      const control = cloneCase('control');
      await expect(
        resolvePersonalWorkerGitLayout(
          control.wtPath,
          [control.sub],
          deadline(),
        ),
      ).resolves.toMatchObject({ kind: 'linked-worktree' });

      const cases: Array<(ctx: ReturnType<typeof cloneCase>) => void> = [
        // Symlink .git file pointing to an otherwise valid gitfile inside allowedRoots.
        ({ sub, wtPath, gitDir }) => {
          const real = join(sub, 'real-gitfile');
          writeFileSync(real, `gitdir: ${gitDir}\n`);
          rmSync(join(wtPath, '.git'));
          symlinkSync(real, join(wtPath, '.git'));
        },
        ({ wtPath, commonDir, gitDir }) => {
          const alias = join(commonDir, 'worktrees', 'wt-link');
          symlinkSync(gitDir, alias);
          writeFileSync(join(wtPath, '.git'), `gitdir: ${alias}\n`);
        },
        ({ sub, gitDir }) => {
          const target = join(sub, 'real-commondir');
          writeFileSync(target, '../..\n');
          rmSync(join(gitDir, 'commondir'));
          symlinkSync(target, join(gitDir, 'commondir'));
        },
        ({ sub, wtPath, gitDir }) => {
          const target = join(sub, 'real-gitdir');
          writeFileSync(target, `${wtPath}/.git\n`);
          rmSync(join(gitDir, 'gitdir'));
          symlinkSync(target, join(gitDir, 'gitdir'));
        },
        ({ sub, gitDir }) => {
          const validHead = join(sub, 'real-head');
          writeFileSync(validHead, 'ref: refs/heads/feat-wt-1\n');
          rmSync(join(gitDir, 'HEAD'));
          symlinkSync(validHead, join(gitDir, 'HEAD'));
        },
        ({ gitDir }) => {
          symlinkSync(secretFile, join(gitDir, 'config.worktree'));
        },
        ({ commonDir }) => {
          rmSync(join(commonDir, 'config'));
          symlinkSync(secretFile, join(commonDir, 'config'));
        },
        ({ commonDir }) => {
          rmSync(join(commonDir, 'info', 'exclude'), { force: true });
          symlinkSync(secretFile, join(commonDir, 'info', 'exclude'));
        },
        ({ commonDir }) => {
          symlinkSync(secretFile, join(commonDir, 'info', 'attributes'));
        },
        ({ commonDir }) => {
          symlinkSync(secretFile, join(commonDir, 'shallow'));
        },
        ({ commonDir }) => {
          mkdirSync(join(commonDir, 'logs', 'refs'), { recursive: true });
          symlinkSync(secretFile, join(commonDir, 'logs', 'refs', 'stash'));
        },
        ({ commonDir }) => {
          symlinkSync(secretFile, join(commonDir, 'refs', 'heads', 'evil'));
        },
        ({ commonDir }) => {
          rmSync(join(commonDir, 'objects', 'pack'), {
            recursive: true,
            force: true,
          });
          symlinkSync(secretDir, join(commonDir, 'objects', 'pack'));
        },
        ({ commonDir }) => {
          rmSync(join(commonDir, 'info'), { recursive: true, force: true });
          symlinkSync(secretDir, join(commonDir, 'info'));
        },
        ({ commonDir }) => {
          rmSync(join(commonDir, 'logs'), { recursive: true, force: true });
          symlinkSync(secretDir, join(commonDir, 'logs'));
        },
        ({ commonDir }) => {
          mkdirSync(join(commonDir, 'objects', 'pack'), { recursive: true });
          symlinkSync(
            secretFile,
            join(commonDir, 'objects', 'pack', 'evil.pack'),
          );
        },
        ({ gitDir }) => {
          rmSync(join(gitDir, 'index'), { force: true });
          symlinkSync(secretFile, join(gitDir, 'index'));
        },
        ({ commonDir }) => {
          symlinkSync(secretFile, join(commonDir, 'packed-refs'));
        },
        ({ commonDir }) => {
          rmSync(join(commonDir, 'objects', 'ab'), {
            recursive: true,
            force: true,
          });
          symlinkSync(secretDir, join(commonDir, 'objects', 'ab'));
        },
        ({ commonDir }) => {
          mkdirSync(join(commonDir, 'objects', 'ab'), { recursive: true });
          symlinkSync(
            secretFile,
            join(
              commonDir,
              'objects',
              'ab',
              '0123456789abcdef0123456789abcdef012345',
            ),
          );
        },
      ];

      for (const [idx, mutate] of cases.entries()) {
        const ctx = cloneCase(`case-${idx}`);
        mutate(ctx);
        await expect(
          resolvePersonalWorkerGitLayout(ctx.wtPath, [ctx.sub], deadline()),
        ).rejects.toThrow();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects FIFOs planted at pointer or config files without blocking',
    async (testCtx) => {
      const mkfifoProbe = spawnSync('mkfifo', ['--help']);
      if (mkfifoProbe.error !== undefined) testCtx.skip('mkfifo unavailable');
      const parent = createTempDir('pw-layout-fifo-');
      const templateDir = join(parent, 'template');
      mkdirSync(templateDir, { recursive: true });
      const tpl = initMainWithWorktree(templateDir, join(templateDir, 'wt-1'));
      writeFileSync(
        join(tpl.wtPath, '.git'),
        'gitdir: ../main/.git/worktrees/wt-1\n',
      );
      writeFileSync(join(tpl.gitDir, 'gitdir'), '../../../../wt-1/.git\n');

      const cloneCase = (name: string) => {
        const sub = join(parent, name);
        cpSync(templateDir, sub, { recursive: true });
        return {
          sub,
          wtPath: join(sub, 'wt-1'),
          commonDir: join(sub, 'main', '.git'),
          gitDir: join(sub, 'main', '.git', 'worktrees', 'wt-1'),
        };
      };

      for (const [idx, target] of [
        (c: ReturnType<typeof cloneCase>) => join(c.wtPath, '.git'),
        (c: ReturnType<typeof cloneCase>) => join(c.gitDir, 'commondir'),
        (c: ReturnType<typeof cloneCase>) => join(c.commonDir, 'config'),
      ].entries()) {
        const ctx = cloneCase(`fifo-${idx}`);
        const fifoPath = target(ctx);
        rmSync(fifoPath, { force: true });
        execFileSync('mkfifo', [fifoPath]);
        await expect(
          resolvePersonalWorkerGitLayout(ctx.wtPath, [ctx.sub], deadline()),
        ).rejects.toThrow();
      }

      const cfgCtx = cloneCase('fifo-cfg');
      const validLayout = await resolvePersonalWorkerGitLayout(
        cfgCtx.wtPath,
        [cfgCtx.sub],
        deadline(),
      );
      execFileSync('mkfifo', [join(cfgCtx.gitDir, 'config.worktree')]);
      await expect(
        scanPersonalWorkerGitConfig(validLayout, deadline()),
      ).rejects.toBeInstanceOf(PersonalWorkerGitConfigError);
    },
  );

  it('validates reftable tables.list in both commonDir and gitDir for reftable linked worktrees', async (ctx) => {
    const help = spawnSync('git', ['init', '-h'], { encoding: 'utf8' });
    if (!(help.stdout + help.stderr).includes('--ref-format'))
      ctx.skip('git init lacks --ref-format');
    const parent = createTempDir('pw-layout-reftable-');
    const mainRepo = join(parent, 'main');
    const wtPath = join(parent, 'wt-rt');
    mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, 'init', '-q', '-b', 'main', '--ref-format=reftable');
    writeFileSync(join(mainRepo, 'a.txt'), 'hi\n');
    git(mainRepo, 'add', 'a.txt');
    git(mainRepo, 'commit', '-qm', 'init');
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat-rt', wtPath, 'HEAD');

    const layout = await resolvePersonalWorkerGitLayout(
      wtPath,
      [parent],
      deadline(),
    );
    expect(layout.kind).toBe('linked-worktree');
    expect(layout.commonReftableDir).toBe(join(layout.commonDir, 'reftable'));
    expect(layout.worktreeReftableDir).toBe(join(layout.gitDir, 'reftable'));

    // Tampered gitDir/reftable/tables.list fails closed.
    const wtTables = join(layout.gitDir, 'reftable', 'tables.list');
    const origWtTables = readFileSync(wtTables, 'utf8');
    writeFileSync(wtTables, '../escape.ref\n');
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [parent], deadline()),
    ).rejects.toThrow();
    writeFileSync(wtTables, origWtTables);

    // Tampered commonDir/reftable/tables.list also fails closed.
    const commonTables = join(layout.commonDir, 'reftable', 'tables.list');
    writeFileSync(commonTables, '../escape.ref\n');
    await expect(
      resolvePersonalWorkerGitLayout(wtPath, [parent], deadline()),
    ).rejects.toThrow();
  });

  it('scans both commonDir/config and gitDir/config.worktree, allowing Husky in commonDir but rejecting unsafe keys in config.worktree', async () => {
    const parent = createTempDir('pw-layout-cfg-');
    const { mainRepo, wtPath, gitDir } = initMainWithWorktree(parent);
    git(mainRepo, 'config', '--local', 'core.hooksPath', '.husky/_');
    git(mainRepo, 'config', '--local', 'extensions.worktreeConfig', 'true');
    writeFileSync(
      join(gitDir, 'config.worktree'),
      '[core]\n\tautocrlf = false\n',
    );

    const layout = await resolvePersonalWorkerGitLayout(
      wtPath,
      [parent],
      deadline(),
    );
    await expect(
      scanPersonalWorkerGitConfig(layout, deadline()),
    ).resolves.toBeUndefined();

    const unsafeEntries = [
      '[core]\n\tfsmonitor = echo pwned\n',
      '[core]\n\tsshCommand = echo pwned\n',
      '[core]\n\thooksPath = /tmp/evil-hooks\n',
      '[core]\n\tworktree = /tmp/outside\n',
      '[core]\n\tattributesfile = /tmp/attrs\n',
      '[core]\n\texcludesfile = /tmp/excl\n',
      '[filter "evil"]\n\tclean = echo pwned\n',
      '[include]\n\tpath = /tmp/other\n',
      '[includeIf "gitdir:/tmp/"]\n\tpath = /tmp/other\n',
      '[diff]\n\texternal = echo pwned\n',
      '[diff "x"]\n\ttextconv = echo pwned\n',
      '[merge "evil"]\n\tdriver = echo pwned\n',
      '[mailmap]\n\tfile = /dev/zero\n',
      '[hook "evil"]\n\tcommand = echo pwned\n',
      '[extensions]\n\trefStorage = files:///tmp/outside\n',
      '[extensions]\n\tobjectFormat = custom\n',
    ];
    for (const content of unsafeEntries) {
      writeFileSync(join(gitDir, 'config.worktree'), content);
      await expect(
        scanPersonalWorkerGitConfig(layout, deadline()),
      ).rejects.toBeInstanceOf(PersonalWorkerGitConfigError);
    }

    // Path A allows neutralized keys in commonDir/config.worktree while still blocking filters (pins R1-6 & Low #4).
    writeFileSync(
      join(gitDir, 'config.worktree'),
      '[core]\n\tautocrlf = false\n',
    );
    writeFileSync(
      join(layout.commonDir, 'config.worktree'),
      '[core]\n\tsshCommand = ssh -i ~/.ssh/key\n\thooksPath = .husky/_\n',
    );
    await expect(
      scanPersonalWorkerGitConfig(layout, deadline(), undefined, {
        worktreeFilesOnly: true,
        allowNeutralizedCommonWorktreeKeys: true,
      }),
    ).resolves.toBeUndefined();

    writeFileSync(
      join(layout.commonDir, 'config.worktree'),
      '[filter "evil"]\n\tsmudge = echo pwned\n',
    );
    await expect(
      scanPersonalWorkerGitConfig(layout, deadline()),
    ).rejects.toBeInstanceOf(PersonalWorkerGitConfigError);
    await expect(
      scanPersonalWorkerGitConfig(layout, deadline(), undefined, {
        worktreeFilesOnly: true,
        allowNeutralizedCommonWorktreeKeys: true,
      }),
    ).rejects.toBeInstanceOf(PersonalWorkerGitConfigError);
  });
});
