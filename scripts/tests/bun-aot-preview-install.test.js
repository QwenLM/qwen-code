/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const installer = path.resolve(
  'scripts/installation/install-bun-aot-preview.sh',
);
const hostTarget = `${process.platform}-${process.arch}`;
const supportsHostTarget =
  hostTarget === 'linux-x64' ||
  hostTarget === 'linux-arm64' ||
  hostTarget === 'darwin-arm64';
const hash = (data) => createHash('sha256').update(data).digest('hex');

const roots = [];
afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop(), { recursive: true, force: true });
  }
});

function makeRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'qwen-aot-preview-test-'));
  roots.push(root);
  return root;
}

function put(file, content, executable = false) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (executable) chmodSync(file, 0o755);
}

function tree(root) {
  if (!existsSync(root)) return null;
  const entries = {};
  const visit = (file) => {
    const stat = lstatSync(file);
    const row = { mode: stat.mode & 0o777 };
    if (stat.isSymbolicLink()) row.link = readlinkSync(file);
    else if (stat.isDirectory()) {
      row.directory = true;
      for (const child of readdirSync(file).sort()) {
        visit(path.join(file, child));
      }
    } else {
      row.sha256 = hash(readFileSync(file));
    }
    entries[path.relative(root, file)] = row;
  };
  visit(root);
  return entries;
}

function buildArchive(
  root,
  name,
  {
    version = '0.30.8-preview.0',
    target = supportsHostTarget ? hostTarget : 'linux-x64',
    runtime = 'bun',
    flavor = 'bun-aot-preview',
    packageName = '@qwen-code/qwen-code',
    reportedVersion = version,
    exitCode = 0,
    omit = [],
    symlinkEntry = false,
  } = {},
) {
  const pkgBase = path.join(root, `stage-${name}`);
  const pkg = path.join(pkgBase, 'qwen-code');
  const manifest = {
    name: packageName,
    version,
    target,
    runtime,
    ...(flavor ? { flavor } : {}),
  };
  const omitSet = new Set(omit);
  if (!omitSet.has('manifest.json')) {
    put(path.join(pkg, 'manifest.json'), JSON.stringify(manifest, null, 2));
  }
  if (!omitSet.has('lib/package.json')) {
    put(
      path.join(pkg, 'lib/package.json'),
      JSON.stringify({ name: packageName, version }),
    );
  }
  if (!omitSet.has('lib/cli.js')) {
    put(path.join(pkg, 'lib/cli.js'), 'export {};\n');
  }
  if (!omitSet.has('lib/cli-entry.js')) {
    put(path.join(pkg, 'lib/cli-entry.js'), 'export {};\n');
  }
  if (!omitSet.has('lib/qwen-aot')) {
    put(path.join(pkg, 'lib/qwen-aot'), '#!/usr/bin/env sh\nexit 0\n', true);
  }
  if (!omitSet.has('bun/bin/bun')) {
    put(path.join(pkg, 'bun/bin/bun'), '#!/usr/bin/env sh\nexit 0\n', true);
  }
  if (!omitSet.has('bin/qwen')) {
    put(
      path.join(pkg, 'bin/qwen'),
      `#!/usr/bin/env sh\nif [ "$1" = "--version" ]; then printf '%s\\n' ${JSON.stringify(reportedVersion)}; exit ${exitCode}; fi\nprintf 'aot-%s\\n' ${JSON.stringify(version)}\n`,
      true,
    );
  }
  if (symlinkEntry) {
    symlinkSync('/etc/hosts', path.join(pkg, 'lib/escape'));
  }

  const archivePath = path.join(root, `${name}.tar.gz`);
  execFileSync('tar', ['-czf', archivePath, '-C', pkgBase, 'qwen-code'], {
    env: { ...process.env, LC_ALL: 'C' },
    stdio: 'ignore',
  });
  return archivePath;
}

function runShell(argv, envOverrides = {}) {
  const result = spawnSync('sh', argv, {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH,
      HOME: envOverrides.HOME ?? tmpdir(),
      LC_ALL: 'C',
      ...envOverrides,
    },
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.signal, null, result.stderr);
  return result;
}

function runInstaller(args, envOverrides = {}) {
  return runShell([installer, ...args], envOverrides);
}

// The installer prints the commands a user is meant to copy, so the cases below
// run those lines verbatim instead of re-deriving their arguments.
function runPrinted(stdout, prefix, suffix = '', envOverrides = {}) {
  const line = stdout.split('\n').find((l) => l.startsWith(prefix));
  assert.ok(line, `installer printed no "${prefix}" command`);
  return runShell(
    ['-c', `${line.slice(prefix.length)}${suffix}`],
    envOverrides,
  );
}

// The installer only ever activates a build for the platform it runs on, so
// the behavioral cases below need a host the preview actually supports.
describe.skipIf(process.platform === 'win32' || !supportsHostTarget)(
  'install-bun-aot-preview.sh',
  () => {
    it('installs side-by-side, upgrades A -> B, rolls back B -> A, and leaves Node/HOME untouched', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const classic = path.join(root, 'classic-node');
      const installDir = path.join(root, 'prefix with spaces');
      put(path.join(home, '.profile'), 'export PATH="/usr/local/bin:$PATH"\n');
      put(path.join(home, '.qwen/settings.json'), '{"theme":"default"}\n');
      put(
        path.join(classic, 'bin/qwen'),
        '#!/usr/bin/env sh\necho node-cli\n',
        true,
      );

      const beforeHome = tree(home);
      const beforeClassic = tree(classic);
      const target = supportsHostTarget ? hostTarget : 'linux-x64';
      const archiveA = buildArchive(root, 'aot-a', {
        version: '0.30.8-preview.0',
        target,
      });
      const archiveB = buildArchive(root, 'aot-b', {
        version: '0.30.9-preview.0',
        target,
      });

      const installA = runInstaller(
        [
          '--archive',
          archiveA,
          '--sha256',
          hash(readFileSync(archiveA)),
          '--target',
          target,
          '--dir',
          installDir,
        ],
        { HOME: home },
      );
      expect(installA.status, installA.stderr).toBe(0);
      expect(installA.stdout).toContain('0.30.8-preview.0');
      expect(
        execFileSync(
          path.join(installDir, 'qwen-code/bin/qwen'),
          ['--version'],
          {
            encoding: 'utf8',
          },
        ).trim(),
      ).toBe('0.30.8-preview.0');

      const installB = runInstaller(
        [
          '--archive',
          archiveB,
          '--sha256',
          hash(readFileSync(archiveB)),
          '--target',
          target,
          '--dir',
          installDir,
        ],
        { HOME: home },
      );
      expect(installB.status, installB.stderr).toBe(0);
      expect(existsSync(path.join(installDir, 'qwen-code.previous'))).toBe(
        true,
      );
      // A spaced prefix is a supported install location, so the commands the
      // installer prints have to survive being pasted into a shell.
      expect(
        runPrinted(installB.stdout, 'run: ', ' --version', {
          HOME: home,
        }).stdout.trim(),
      ).toBe('0.30.9-preview.0');

      const rolledBack = runPrinted(installB.stdout, 'rollback: ', '', {
        HOME: home,
      });
      expect(rolledBack.status, rolledBack.stderr).toBe(0);
      expect(rolledBack.stdout).toContain('0.30.8-preview.0');
      expect(
        runPrinted(rolledBack.stdout, 'run: ', ' --version', {
          HOME: home,
        }).stdout.trim(),
      ).toBe('0.30.8-preview.0');

      expect(tree(home)).toEqual(beforeHome);
      expect(tree(classic)).toEqual(beforeClassic);
    });

    it('refuses to roll back to a snapshot that fails the smoke test and keeps the live build', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-dir');
      const target = supportsHostTarget ? hostTarget : 'linux-x64';

      const archiveA = buildArchive(root, 'aot-a', {
        version: '0.30.8-preview.0',
        target,
      });
      expect(
        runInstaller(
          ['--archive', archiveA, '--target', target, '--dir', installDir],
          { HOME: home },
        ).status,
      ).toBe(0);
      const archiveB = buildArchive(root, 'aot-b', {
        version: '0.30.9-preview.0',
        target,
      });
      expect(
        runInstaller(
          ['--archive', archiveB, '--target', target, '--dir', installDir],
          { HOME: home },
        ).status,
      ).toBe(0);

      const snapshot = path.join(installDir, 'qwen-code.previous');
      const liveBefore = tree(path.join(installDir, 'qwen-code'));

      // Still a real executable file, so layout and manifest validation pass;
      // only the smoke test can see that it no longer runs.
      put(
        path.join(snapshot, 'bin/qwen'),
        '#!/usr/bin/env sh\nexit 70\n',
        true,
      );
      const crashing = runInstaller(['--rollback', '--dir', installDir], {
        HOME: home,
      });
      expect(crashing.status).not.toBe(0);
      expect(crashing.stderr).toContain('rollback aborted');
      expect(tree(path.join(installDir, 'qwen-code'))).toEqual(liveBefore);

      put(
        path.join(snapshot, 'bin/qwen'),
        "#!/usr/bin/env sh\nprintf '%s\\n' 0.0.0-stale\n",
        true,
      );
      const stale = runInstaller(['--rollback', '--dir', installDir], {
        HOME: home,
      });
      expect(stale.status).not.toBe(0);
      expect(stale.stderr).toContain('rollback aborted');
      expect(tree(path.join(installDir, 'qwen-code'))).toEqual(liveBefore);
      expect(existsSync(snapshot)).toBe(true);
    });

    it('rejects bad SHA256, wrong flavor, wrong target, symlink entries, and failing smoke tests without corrupting an existing install', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-dir');
      const target = supportsHostTarget ? hostTarget : 'linux-x64';
      const otherTarget = target === 'linux-x64' ? 'darwin-arm64' : 'linux-x64';

      const good = buildArchive(root, 'good', {
        version: '0.30.8-preview.0',
        target,
      });
      expect(
        runInstaller(
          ['--archive', good, '--target', target, '--dir', installDir],
          { HOME: home },
        ).status,
      ).toBe(0);
      const liveBefore = tree(path.join(installDir, 'qwen-code'));

      const badHash = runInstaller(
        [
          '--archive',
          good,
          '--sha256',
          '0'.repeat(64),
          '--target',
          target,
          '--dir',
          installDir,
        ],
        { HOME: home },
      );
      expect(badHash.status).not.toBe(0);
      expect(badHash.stderr).toContain('SHA256 mismatch');

      // An explicitly supplied but empty digest must not fall through to the
      // no-checksum path, which would activate an unverified archive.
      const emptyHash = runInstaller(
        [
          '--archive',
          good,
          '--sha256',
          '',
          '--target',
          target,
          '--dir',
          installDir,
        ],
        { HOME: home },
      );
      expect(emptyHash.status).not.toBe(0);
      expect(emptyHash.stderr).toContain('--sha256 requires a value');

      const wrongFlavor = buildArchive(root, 'opentui', {
        version: '0.30.9-preview.0',
        target,
        flavor: '',
      });
      const flavorRes = runInstaller(
        ['--archive', wrongFlavor, '--target', target, '--dir', installDir],
        { HOME: home },
      );
      expect(flavorRes.status).not.toBe(0);
      expect(flavorRes.stderr).toContain('flavor mismatch');

      const wrongPlatform = buildArchive(root, 'other-platform', {
        version: '0.30.9-preview.0',
        target: otherTarget,
      });
      const platformRes = runInstaller(
        ['--archive', wrongPlatform, '--target', target, '--dir', installDir],
        { HOME: home },
      );
      expect(platformRes.status).not.toBe(0);
      expect(platformRes.stderr).toContain('target mismatch');

      const missingCliEntry = buildArchive(root, 'missing-cli-entry', {
        version: '0.30.9-preview.0',
        target,
        omit: ['lib/cli-entry.js'],
      });
      const cliEntryRes = runInstaller(
        ['--archive', missingCliEntry, '--target', target, '--dir', installDir],
        { HOME: home },
      );
      expect(cliEntryRes.status).not.toBe(0);
      expect(cliEntryRes.stderr).toContain('lib/cli-entry.js');

      const symlinkArchive = buildArchive(root, 'symlink', {
        version: '0.30.9-preview.0',
        target,
        symlinkEntry: true,
      });
      const symlinkRes = runInstaller(
        ['--archive', symlinkArchive, '--target', target, '--dir', installDir],
        { HOME: home },
      );
      expect(symlinkRes.status).not.toBe(0);
      expect(symlinkRes.stderr).toContain('link or special entry');

      if (supportsHostTarget) {
        const badSmoke = buildArchive(root, 'bad-smoke', {
          version: '0.30.9-preview.0',
          reportedVersion: '0.0.0-stale',
          target,
        });
        const smokeRes = runInstaller(
          ['--archive', badSmoke, '--target', target, '--dir', installDir],
          { HOME: home },
        );
        expect(smokeRes.status).not.toBe(0);
        expect(smokeRes.stderr).toContain('smoke test failed');
      }

      expect(tree(path.join(installDir, 'qwen-code'))).toEqual(liveBefore);
    });

    it('downloads by --tag, verifies SHA256SUMS, and rejects mismatched release checksums', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'release-dir');
      const target = supportsHostTarget ? hostTarget : 'linux-x64';
      const version = '0.30.8-preview.0';
      const archiveName = `qwen-code-${target}-bun-aot-preview.tar.gz`;
      const built = buildArchive(root, 'release-pkg', { version, target });
      const digest = hash(readFileSync(built));
      const releaseDir = path.join(root, 'mock-release');
      mkdirSync(releaseDir, { recursive: true });
      writeFileSync(path.join(releaseDir, archiveName), readFileSync(built));
      writeFileSync(
        path.join(releaseDir, 'SHA256SUMS'),
        `${digest}  ${archiveName}\n`,
      );

      const fakeBin = path.join(root, 'fake-bin');
      put(
        path.join(fakeBin, 'curl'),
        `#!/usr/bin/env sh
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
name=$(basename "$url")
cp "${releaseDir}/$name" "$out"
`,
        true,
      );

      const env = { HOME: home, PATH: `${fakeBin}:${process.env.PATH}` };
      const ok = runInstaller(
        ['--tag', `v${version}`, '--target', target, '--dir', installDir],
        env,
      );
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toContain(`version ${version}`);

      writeFileSync(
        path.join(releaseDir, 'SHA256SUMS'),
        `${'f'.repeat(64)}  ${archiveName}\n`,
      );
      const bad = runInstaller(
        ['--tag', `v${version}`, '--target', target, '--dir', installDir],
        env,
      );
      expect(bad.status).not.toBe(0);
      expect(bad.stderr).toContain('SHA256 mismatch');
    });

    it('refuses to move or delete a destination tree that is not an AOT preview', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-dir');
      const target = supportsHostTarget ? hostTarget : 'linux-x64';
      const archive = buildArchive(root, 'aot', {
        version: '0.30.8-preview.0',
        target,
      });
      const live = path.join(installDir, 'qwen-code');
      const snapshot = path.join(installDir, 'qwen-code.previous');
      // A classic Node.js standalone tree: the same layout, but its manifest
      // carries no flavor field.
      const putClassic = (dest) => {
        put(
          path.join(dest, 'manifest.json'),
          JSON.stringify(
            {
              name: '@qwen-code/qwen-code',
              version: '0.30.7',
              target,
              runtime: 'node',
            },
            null,
            2,
          ),
        );
        put(
          path.join(dest, 'bin/qwen'),
          '#!/usr/bin/env sh\necho node-cli\n',
          true,
        );
      };
      const refused = (args) => {
        const before = tree(installDir);
        const res = runInstaller(args, { HOME: home });
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('not a Bun AOT preview tree');
        expect(tree(installDir)).toEqual(before);
      };

      putClassic(live);
      refused(['--archive', archive, '--target', target, '--dir', installDir]);

      // The snapshot path is what an upgrade deletes when it rotates.
      rmSync(live, { recursive: true, force: true });
      putClassic(snapshot);
      refused(['--archive', archive, '--target', target, '--dir', installDir]);

      // --rollback moves the live tree aside and then deletes it.
      putClassic(live);
      refused(['--rollback', '--dir', installDir]);
    });

    it('rejects a --target for another platform before activation and on rollback', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-dir');
      const target = supportsHostTarget ? hostTarget : 'linux-x64';
      const otherTarget = target === 'linux-x64' ? 'darwin-arm64' : 'linux-x64';
      const hostArchive = buildArchive(root, 'host', {
        version: '0.30.8-preview.0',
        target,
      });
      expect(
        runInstaller(
          ['--archive', hostArchive, '--target', target, '--dir', installDir],
          { HOME: home },
        ).status,
      ).toBe(0);
      const liveBefore = tree(path.join(installDir, 'qwen-code'));

      const foreign = buildArchive(root, 'foreign', {
        version: '0.30.9-preview.0',
        target: otherTarget,
      });
      const foreignInstall = runInstaller(
        ['--archive', foreign, '--target', otherTarget, '--dir', installDir],
        { HOME: home },
      );
      expect(foreignInstall.status).not.toBe(0);
      expect(foreignInstall.stderr).toContain('does not match this host');
      expect(tree(path.join(installDir, 'qwen-code'))).toEqual(liveBefore);
      expect(existsSync(path.join(installDir, 'qwen-code.previous'))).toBe(
        false,
      );

      // A foreign snapshot must not be restored into the live path either.
      const foreignRoot = path.join(root, 'foreign-tree');
      mkdirSync(foreignRoot, { recursive: true });
      execFileSync('tar', ['-xzf', foreign, '-C', foreignRoot]);
      renameSync(
        path.join(foreignRoot, 'qwen-code'),
        path.join(installDir, 'qwen-code.previous'),
      );

      // An explicit --target must be rejected, not silently ignored: the
      // rollback path validates the snapshot against the host, so a
      // conflicting --target would otherwise roll back and exit 0.
      const targetedRollback = runInstaller(
        ['--rollback', '--target', otherTarget, '--dir', installDir],
        { HOME: home },
      );
      expect(targetedRollback.status).not.toBe(0);
      expect(targetedRollback.stderr).toContain(
        '--rollback cannot be combined with',
      );
      expect(tree(path.join(installDir, 'qwen-code'))).toEqual(liveBefore);
      expect(existsSync(path.join(installDir, 'qwen-code.previous'))).toBe(
        true,
      );

      const foreignRollback = runInstaller(
        ['--rollback', '--dir', installDir],
        { HOME: home },
      );
      expect(foreignRollback.status).not.toBe(0);
      expect(foreignRollback.stderr).toContain('target mismatch');
      expect(tree(path.join(installDir, 'qwen-code'))).toEqual(liveBefore);
    });

    it('names the displaced build left by an interrupted activation', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      // A spaced prefix is a supported install location, so the recovery
      // command the installer prints has to survive being pasted into a shell.
      const installDir = path.join(root, 'prefix with spaces');
      const target = supportsHostTarget ? hostTarget : 'linux-x64';
      const archive = buildArchive(root, 'aot', {
        version: '0.30.8-preview.0',
        target,
      });
      const lock = path.join(installDir, '.qwen-aot-preview.lock');
      const stage = path.join(installDir, '.qwen-aot-stage.aborted');
      const displaced = path.join(stage, 'previous');

      // What a kill between the two activation renames leaves behind: no live
      // tree, the build it displaced under a staging directory, lock still held.
      mkdirSync(lock, { recursive: true });
      mkdirSync(stage, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', stage]);
      renameSync(path.join(stage, 'qwen-code'), displaced);
      const before = tree(installDir);

      let restore = '';
      for (const args of [
        ['--archive', archive, '--target', target, '--dir', installDir],
        ['--rollback', '--dir', installDir],
      ]) {
        const res = runInstaller(args, { HOME: home });
        expect(res.status, res.stderr).not.toBe(0);
        expect(res.stderr).toContain(
          'another AOT preview operation is in progress',
        );
        expect(res.stderr).toContain('this activation was interrupted');
        restore = res.stderr
          .split('\n')
          .find((line) => line.startsWith('  mv '))
          .trim();
        expect(tree(installDir)).toEqual(before);
      }

      // The printed command is the only way out of this state, so it has to
      // actually work rather than merely look right.
      execFileSync('sh', ['-c', restore]);
      expect(existsSync(path.join(installDir, 'qwen-code'))).toBe(true);
      expect(existsSync(lock)).toBe(false);

      // The same lock held over a live tree is a plain concurrent operation:
      // a kill during the rollback's post-activation cleanup looks like this,
      // and claiming the tree is missing there would be a false diagnosis.
      mkdirSync(lock, { recursive: true });
      mkdirSync(path.join(stage, 'replaced'), { recursive: true });
      const live = runInstaller(['--rollback', '--dir', installDir], {
        HOME: home,
      });
      expect(live.status).not.toBe(0);
      expect(live.stderr).toContain(
        'another AOT preview operation is in progress',
      );
      expect(live.stderr).not.toContain('this activation was interrupted');
    });

    it('refuses --rollback against a stale snapshot when A -> B -> C rotation fails', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-dir');
      const target = hostTarget;
      const archiveA = buildArchive(root, 'rot-a', {
        version: '0.30.8-preview.0',
        target,
      });
      const archiveB = buildArchive(root, 'rot-b', {
        version: '0.30.9-preview.0',
        target,
      });
      const archiveC = buildArchive(root, 'rot-c', {
        version: '0.30.10-preview.0',
        target,
      });

      expect(
        runInstaller(
          ['--archive', archiveA, '--target', target, '--dir', installDir],
          { HOME: home },
        ).status,
      ).toBe(0);
      expect(
        runInstaller(
          ['--archive', archiveB, '--target', target, '--dir', installDir],
          { HOME: home },
        ).status,
      ).toBe(0);

      // Simulate snapshot-rotation failure while installing C: both mv and rm
      // reject touching qwen-code.previous, leaving A there while B stays in
      // staging and C activates.
      const failBin = path.join(root, 'fail-rot-bin');
      const realMv = execFileSync('sh', ['-c', 'command -v mv'], {
        encoding: 'utf8',
      }).trim();
      const realRm = execFileSync('sh', ['-c', 'command -v rm'], {
        encoding: 'utf8',
      }).trim();
      put(
        path.join(failBin, 'mv'),
        `#!/usr/bin/env sh
for arg in "$@"; do
  case "$arg" in
    *qwen-code.previous) exit 1 ;;
  esac
done
exec "${realMv}" "$@"
`,
        true,
      );
      put(
        path.join(failBin, 'rm'),
        `#!/usr/bin/env sh
for arg in "$@"; do
  case "$arg" in
    *qwen-code.previous) exit 1 ;;
  esac
done
exec "${realRm}" "$@"
`,
        true,
      );

      const installC = runInstaller(
        ['--archive', archiveC, '--target', target, '--dir', installDir],
        { HOME: home, PATH: `${failBin}:${process.env.PATH}` },
      );
      expect(installC.status, installC.stderr).toBe(0);
      expect(installC.stderr).toContain(
        'could not preserve the previous build',
      );
      expect(installC.stdout).not.toContain('--rollback');
      expect(
        execFileSync(
          path.join(installDir, 'qwen-code/bin/qwen'),
          ['--version'],
          {
            encoding: 'utf8',
          },
        ).trim(),
      ).toBe('0.30.10-preview.0');
      expect(
        existsSync(path.join(installDir, '.qwen-aot-rollback-stale')),
      ).toBe(true);

      // A subsequent --rollback must refuse the stale snapshot A and keep C intact.
      const rb = runInstaller(['--rollback', '--dir', installDir], {
        HOME: home,
      });
      expect(rb.status).not.toBe(0);
      expect(rb.stderr).toContain('stale after a failed snapshot rotation');
      expect(
        execFileSync(
          path.join(installDir, 'qwen-code/bin/qwen'),
          ['--version'],
          {
            encoding: 'utf8',
          },
        ).trim(),
      ).toBe('0.30.10-preview.0');
    });
  },
);

describe.skipIf(process.platform === 'win32')(
  'install-bun-aot-preview.sh host preflight',
  () => {
    it('rejects unsupported targets and non-glibc Linux before downloading', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');

      const badTarget = runInstaller(
        ['--tag', 'v0.30.8-preview.0', '--target', 'darwin-x64'],
        { HOME: home },
      );
      expect(badTarget.status).not.toBe(0);
      expect(badTarget.stderr).toContain('unsupported --target');

      // linux-arm64 is a supported target; mismatch against a linux-x64 host
      // must report a host mismatch rather than unsupported --target.
      const x64Bin = path.join(root, 'x64-bin');
      put(
        path.join(x64Bin, 'uname'),
        `#!/usr/bin/env sh
if [ "$1" = "-s" ]; then echo Linux; else echo x86_64; fi
`,
        true,
      );
      const mismatchTarget = runInstaller(
        ['--tag', 'v0.30.8-preview.0', '--target', 'linux-arm64'],
        { HOME: home, PATH: `${x64Bin}:${process.env.PATH}` },
      );
      expect(mismatchTarget.status).not.toBe(0);
      expect(mismatchTarget.stderr).toContain(
        '--target linux-arm64 does not match this host (linux-x64)',
      );

      for (const arch of ['x86_64', 'aarch64']) {
        const muslBin = path.join(root, `musl-bin-${arch}`);
        put(
          path.join(muslBin, 'uname'),
          `#!/usr/bin/env sh
if [ "$1" = "-s" ]; then echo Linux; else echo ${arch}; fi
`,
          true,
        );
        put(path.join(muslBin, 'getconf'), '#!/usr/bin/env sh\nexit 1\n', true);
        put(
          path.join(muslBin, 'ldd'),
          `#!/usr/bin/env sh\necho "musl libc (${arch})" >&2\nexit 1\n`,
          true,
        );
        const muslRes = runInstaller(['--tag', 'v0.30.8-preview.0'], {
          HOME: home,
          PATH: `${muslBin}:${process.env.PATH}`,
        });
        expect(muslRes.status).not.toBe(0);
        expect(muslRes.stderr).toContain('requires glibc');
      }
    });

    it.each(['aarch64', 'arm64'])(
      'detects Linux %s glibc hosts as linux-arm64 for install and rollback',
      (unameArch) => {
        const root = makeRoot();
        const home = path.join(root, 'home');
        const installDir = path.join(root, `aot-arm64-${unameArch}`);
        const fixtureDir = path.join(root, `fixtures-${unameArch}`);
        mkdirSync(fixtureDir, { recursive: true });

        const archiveV1 = buildArchive(root, `arm64-v1-${unameArch}`, {
          version: '0.30.8-preview.0',
          target: 'linux-arm64',
        });
        const archiveV2 = buildArchive(root, `arm64-v2-${unameArch}`, {
          version: '0.30.9-preview.0',
          target: 'linux-arm64',
        });
        const archiveName = 'qwen-code-linux-arm64-bun-aot-preview.tar.gz';
        const v1Sha = hash(readFileSync(archiveV1));
        writeFileSync(
          path.join(fixtureDir, archiveName),
          readFileSync(archiveV1),
        );
        put(path.join(fixtureDir, 'SHA256SUMS'), `${v1Sha}  ${archiveName}\n`);

        const fakeBin = path.join(root, `arm64-bin-${unameArch}`);
        put(
          path.join(fakeBin, 'uname'),
          `#!/usr/bin/env sh
if [ "$1" = "-s" ]; then echo Linux; else echo ${unameArch}; fi
`,
          true,
        );
        put(
          path.join(fakeBin, 'getconf'),
          `#!/usr/bin/env sh
if [ "$1" = "GNU_LIBC_VERSION" ]; then echo "glibc 2.39"; else exit 1; fi
`,
          true,
        );
        put(
          path.join(fakeBin, 'curl'),
          `#!/usr/bin/env sh
set -eu
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --connect-timeout|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> '${fixtureDir}/curl-calls.log'
file=$(basename "$url")
cp '${fixtureDir}'/"$file" "$out"
`,
          true,
        );

        const env = { HOME: home, PATH: `${fakeBin}:${process.env.PATH}` };
        const res1 = runInstaller(
          ['--tag', 'bun-aot-preview-v0.30.8-preview.0', '--dir', installDir],
          env,
        );
        expect(res1.status, res1.stderr).toBe(0);
        const downloadedUrls = readFileSync(
          path.join(fixtureDir, 'curl-calls.log'),
          'utf8',
        );
        expect(downloadedUrls).toContain(
          '/releases/qwen-code/bun-aot-preview-v0.30.8-preview.0/qwen-code-linux-arm64-bun-aot-preview.tar.gz',
        );

        const v2Sha = hash(readFileSync(archiveV2));
        const res2 = runInstaller(
          [
            '--archive',
            archiveV2,
            '--sha256',
            v2Sha,
            '--target',
            'linux-arm64',
            '--dir',
            installDir,
          ],
          env,
        );
        expect(res2.status, res2.stderr).toBe(0);
        expect(
          execFileSync(
            path.join(installDir, 'qwen-code/bin/qwen'),
            ['--version'],
            { encoding: 'utf8' },
          ).trim(),
        ).toBe('0.30.9-preview.0');

        const rb = runInstaller(['--rollback', '--dir', installDir], env);
        expect(rb.status, rb.stderr).toBe(0);
        expect(
          execFileSync(
            path.join(installDir, 'qwen-code/bin/qwen'),
            ['--version'],
            { encoding: 'utf8' },
          ).trim(),
        ).toBe('0.30.8-preview.0');
      },
    );

    it('rejects --rollback on a host the preview does not support', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-dir');

      // A complete, runnable snapshot: with no host preflight on the rollback
      // path this tree is activated and the displaced build is deleted.
      const snapshot = buildArchive(root, 'rollback-snapshot', {
        version: '0.30.8-preview.0',
        target: 'linux-x64',
      });
      mkdirSync(installDir, { recursive: true });
      execFileSync('tar', ['-xzf', snapshot, '-C', installDir]);
      renameSync(
        path.join(installDir, 'qwen-code'),
        path.join(installDir, 'qwen-code.previous'),
      );
      const before = tree(installDir);

      const unknownBin = path.join(root, 'unknown-bin');
      put(
        path.join(unknownBin, 'uname'),
        `#!/usr/bin/env sh
if [ "$1" = "-s" ]; then echo FreeBSD; else echo armv7l; fi
`,
        true,
      );
      const unknownRes = runInstaller(['--rollback', '--dir', installDir], {
        HOME: home,
        PATH: `${unknownBin}:${process.env.PATH}`,
      });
      expect(unknownRes.status).not.toBe(0);
      expect(unknownRes.stderr).toContain('unsupported platform');
      expect(tree(installDir)).toEqual(before);

      for (const arch of ['x86_64', 'aarch64']) {
        const muslBin = path.join(root, `musl-bin-${arch}`);
        put(
          path.join(muslBin, 'uname'),
          `#!/usr/bin/env sh
if [ "$1" = "-s" ]; then echo Linux; else echo ${arch}; fi
`,
          true,
        );
        put(path.join(muslBin, 'getconf'), '#!/usr/bin/env sh\nexit 1\n', true);
        put(
          path.join(muslBin, 'ldd'),
          `#!/usr/bin/env sh\necho "musl libc (${arch})" >&2\nexit 1\n`,
          true,
        );
        const muslRes = runInstaller(['--rollback', '--dir', installDir], {
          HOME: home,
          PATH: `${muslBin}:${process.env.PATH}`,
        });
        expect(muslRes.status).not.toBe(0);
        expect(muslRes.stderr).toContain('requires glibc');
        expect(tree(installDir)).toEqual(before);
      }
    });
  },
);

describe.skipIf(!supportsHostTarget)(
  'install-bun-aot-preview.sh isolated bun-aot-preview-v* tags',
  () => {
    it('reads -r<N> as the revision, verifies the manifest version, and rejects malformed tags before fetching', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-tag-dir');
      const fixtureDir = path.join(root, 'release-fixtures');
      mkdirSync(fixtureDir, { recursive: true });

      // A prerelease version, so a trailing -r<N> in the tag can only be the
      // revision: the workflow refuses versions that end in -r<digits>.
      const archive = buildArchive(root, 'isolated-tag', {
        version: '0.30.8-alpha',
      });
      const archiveName = `qwen-code-${hostTarget}-bun-aot-preview.tar.gz`;
      const archiveSha = hash(readFileSync(archive));
      const servedArchive = path.join(fixtureDir, archiveName);
      writeFileSync(servedArchive, readFileSync(archive));
      put(
        path.join(fixtureDir, 'SHA256SUMS'),
        `${archiveSha}  ${archiveName}\n`,
      );

      const fakeBin = path.join(root, 'fake-curl-bin');
      put(
        path.join(fakeBin, 'curl'),
        `#!/usr/bin/env sh
set -eu
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --connect-timeout|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> '${fixtureDir}/curl-calls.log'
file=$(basename "$url")
cp '${fixtureDir}'/"$file" "$out"
`,
        true,
      );
      const envWithFakeCurl = {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
      };
      const curlCallLog = path.join(fixtureDir, 'curl-calls.log');
      const curlCalls = () =>
        existsSync(curlCallLog)
          ? readFileSync(curlCallLog, 'utf8').split('\n').filter(Boolean)
          : [];

      // Isolated tag without a revision suffix
      const res1 = runInstaller(
        ['--tag', 'bun-aot-preview-v0.30.8-alpha', '--dir', installDir],
        envWithFakeCurl,
      );
      expect(res1.status, res1.stderr).toBe(0);
      expect(
        execFileSync(
          path.join(installDir, 'qwen-code/bin/qwen'),
          ['--version'],
          { encoding: 'utf8' },
        ).trim(),
      ).toBe('0.30.8-alpha');

      // -r2 is the revision, so the expected manifest version stays 0.30.8-alpha
      const res2 = runInstaller(
        ['--tag', 'bun-aot-preview-v0.30.8-alpha-r2', '--dir', installDir],
        envWithFakeCurl,
      );
      expect(res2.status, res2.stderr).toBe(0);

      // Version mismatch must fail closed
      const mismatch = runInstaller(
        ['--tag', 'bun-aot-preview-v0.30.8-r2', '--dir', installDir],
        envWithFakeCurl,
      );
      expect(mismatch.status).not.toBe(0);
      expect(mismatch.stderr).toContain('archive version mismatch');

      // A nonzero exit alone would also be produced by a later download or
      // manifest failure, so assert no fetch was attempted for any of them.
      const callsBefore = curlCalls().length;
      for (const badTag of [
        'bun-aot-preview-v',
        'bun-aot-preview-v1',
        'bun-aot-preview-v0.30.8-r0',
        'bun-aot-preview-v0.30.8-r01',
        'bun-aot-preview-v0.30.8-r',
        'bun-aot-preview-v0.30.8-alpha-r2-r3',
        'v0.30.8/../evil',
        '0.30.8',
      ]) {
        const bad = runInstaller(
          ['--tag', badTag, '--dir', installDir],
          envWithFakeCurl,
        );
        expect(bad.status, `expected ${badTag} to fail`).not.toBe(0);
      }
      expect(
        curlCalls().length,
        'malformed tags must be rejected before any download is attempted',
      ).toBe(callsBefore);
    });

    it('prefers the isolated Aliyun OSS mirror first and falls back cleanly to GitHub when OSS fails', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-oss-fallback-dir');
      const fixtureDir = path.join(root, 'release-fixtures');
      mkdirSync(fixtureDir, { recursive: true });

      const archive = buildArchive(root, 'oss-fallback', {
        version: '0.32.0',
      });
      const archiveName = `qwen-code-${hostTarget}-bun-aot-preview.tar.gz`;
      const archiveSha = hash(readFileSync(archive));
      writeFileSync(path.join(fixtureDir, archiveName), readFileSync(archive));
      put(
        path.join(fixtureDir, 'SHA256SUMS'),
        `${archiveSha}  ${archiveName}\n`,
      );

      const fakeBin = path.join(root, 'fake-curl-bin');
      const curlCallLog = path.join(fixtureDir, 'curl-calls.log');
      put(
        path.join(fakeBin, 'curl'),
        `#!/usr/bin/env sh
set -eu
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --connect-timeout|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> '${curlCallLog}'
case "\${FAKE_CURL_MODE:-oss-ok}:$url" in
  oss-404:https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/*)
    exit 22
    ;;
  oss-partial-archive:https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/*/${archiveName})
    printf 'corrupt-partial' > "$out"
    exit 18
    ;;
esac
file=$(basename "$url")
cp '${fixtureDir}'/"$file" "$out"
`,
        true,
      );

      const tag = 'bun-aot-preview-v0.32.0';
      const ossPrefix = `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/${tag}`;
      const ghPrefix = `https://github.com/QwenLM/qwen-code/releases/download/${tag}`;
      const readCalls = () =>
        readFileSync(curlCallLog, 'utf8').split('\n').filter(Boolean);

      // 1) OSS succeeds: GitHub is never contacted
      const resOss = runInstaller(['--tag', tag, '--dir', installDir], {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
        FAKE_CURL_MODE: 'oss-ok',
      });
      expect(resOss.status, resOss.stderr).toBe(0);
      expect(readCalls()).toEqual([
        `${ossPrefix}/SHA256SUMS`,
        `${ossPrefix}/${archiveName}`,
      ]);

      // 2) OSS returns 404 on SHA256SUMS: skips OSS archive and falls back to GitHub
      writeFileSync(curlCallLog, '');
      const res404 = runInstaller(['--tag', tag, '--dir', installDir], {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
        FAKE_CURL_MODE: 'oss-404',
      });
      expect(res404.status, res404.stderr).toBe(0);
      expect(readCalls()).toEqual([
        `${ossPrefix}/SHA256SUMS`,
        `${ghPrefix}/SHA256SUMS`,
        `${ghPrefix}/${archiveName}`,
      ]);

      // 3) OSS archive fails mid-transfer: wipes partial file and falls back to GitHub cleanly
      writeFileSync(curlCallLog, '');
      const resPartial = runInstaller(['--tag', tag, '--dir', installDir], {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
        FAKE_CURL_MODE: 'oss-partial-archive',
      });
      expect(resPartial.status, resPartial.stderr).toBe(0);
      expect(readCalls()).toEqual([
        `${ossPrefix}/SHA256SUMS`,
        `${ossPrefix}/${archiveName}`,
        `${ghPrefix}/SHA256SUMS`,
        `${ghPrefix}/${archiveName}`,
      ]);
    });

    it('auto-resolves the latest published bun-aot-preview-v* tag across pages when --tag is omitted and preserves --rollback', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-auto-latest-dir');
      const fixtureDir = path.join(root, 'release-fixtures');
      mkdirSync(fixtureDir, { recursive: true });

      const archiveName = `qwen-code-${hostTarget}-bun-aot-preview.tar.gz`;
      const otherTarget =
        hostTarget === 'linux-x64' ? 'linux-arm64' : 'linux-x64';
      const otherArchiveName = `qwen-code-${otherTarget}-bun-aot-preview.tar.gz`;

      // Seed an existing 0.32.0 install first so we verify --rollback after auto-resolve upgrade.
      const prevArchive = buildArchive(root, 'prev-0320', {
        version: '0.32.0',
      });
      const seedRes = runInstaller(
        [
          '--archive',
          prevArchive,
          '--sha256',
          hash(readFileSync(prevArchive)),
          '--dir',
          installDir,
        ],
        { HOME: home },
      );
      expect(seedRes.status, seedRes.stderr).toBe(0);

      const latestArchive = buildArchive(root, 'latest-0350', {
        version: '0.35.0',
      });
      const latestSha = hash(readFileSync(latestArchive));
      writeFileSync(
        path.join(fixtureDir, archiveName),
        readFileSync(latestArchive),
      );
      put(
        path.join(fixtureDir, 'SHA256SUMS'),
        `${latestSha}  ${archiveName}\n`,
      );

      const page1 = [
        // Draft release with higher version must be skipped.
        {
          tag_name: 'bun-aot-preview-v0.99.0',
          draft: true,
          assets: [
            { name: archiveName, state: 'uploaded' },
            { name: 'SHA256SUMS', state: 'uploaded' },
          ],
        },
        // Non-AOT v* release must be ignored even if it has spoofed JSON inside body.
        {
          tag_name: 'v1.0.0',
          draft: false,
          body:
            'fake: {"tag_name":"bun-aot-preview-v9.9.9","draft":false,"assets":[{"name":"' +
            archiveName +
            '","state":"uploaded"},{"name":"SHA256SUMS","state":"uploaded"}]}',
          assets: [
            { name: archiveName, state: 'uploaded' },
            { name: 'SHA256SUMS', state: 'uploaded' },
          ],
        },
        // Asset still in "starter" state (not uploaded) and nested uploader named SHA256SUMS must be ignored.
        {
          tag_name: 'bun-aot-preview-v0.36.0',
          draft: false,
          assets: [
            {
              name: archiveName,
              state: 'starter',
              uploader: { name: 'SHA256SUMS', state: 'uploaded' },
            },
            { name: 'SHA256SUMS', state: 'uploaded' },
          ],
        },
        // Missing host archive (only another platform).
        {
          tag_name: 'bun-aot-preview-v0.35.1',
          draft: false,
          assets: [
            { name: otherArchiveName, state: 'uploaded' },
            { name: 'SHA256SUMS', state: 'uploaded' },
          ],
        },
        // Valid prerelease and base release on page 1.
        {
          tag_name: 'bun-aot-preview-v0.35.0-preview.1',
          draft: false,
          assets: [
            { name: archiveName, state: 'uploaded' },
            { name: 'SHA256SUMS', state: 'uploaded' },
          ],
        },
        {
          tag_name: 'bun-aot-preview-v0.35.0',
          draft: false,
          assets: [
            { name: archiveName, state: 'uploaded' },
            { name: 'SHA256SUMS', state: 'uploaded' },
          ],
        },
      ];
      // Page 2 has revisions -r2 and -r10 (numeric comparison must pick -r10 over -r2)
      // plus malformed/reserved tags that must be ignored.
      const page2 = [
        {
          tag_name: 'bun-aot-preview-v0.35.0-r2',
          draft: false,
          assets: [
            { name: archiveName, state: 'uploaded' },
            { name: 'SHA256SUMS', state: 'uploaded' },
          ],
        },
        {
          assets: [
            { state: 'uploaded', name: 'SHA256SUMS' },
            { name: archiveName },
          ],
          draft: false,
          tag_name: 'bun-aot-preview-v0.35.0-r10',
        },
        {
          tag_name: 'bun-aot-preview-v0.99.0-r0',
          draft: false,
          assets: [
            { name: archiveName, state: 'uploaded' },
            { name: 'SHA256SUMS', state: 'uploaded' },
          ],
        },
      ];
      writeFileSync(path.join(fixtureDir, 'page1.json'), JSON.stringify(page1));
      writeFileSync(path.join(fixtureDir, 'page2.json'), JSON.stringify(page2));

      const fakeBin = path.join(root, 'fake-curl-bin');
      const curlCallLog = path.join(fixtureDir, 'curl-calls.log');
      put(
        path.join(fakeBin, 'curl'),
        `#!/usr/bin/env sh
set -eu
out=""
hdr=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -D) hdr="$2"; shift 2 ;;
    -H|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> '${curlCallLog}'
case "$url" in
  "https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100")
    if [ -n "$hdr" ]; then
      printf 'HTTP/2 200\\r\\nlink: <https://api.github.com/repositories/985660889/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/985660889/releases?per_page=100&page=2>; rel="last"\\r\\n\\r\\n' > "$hdr"
    fi
    cp '${fixtureDir}/page1.json' "$out"
    ;;
  "https://api.github.com/repositories/985660889/releases?per_page=100&page=2")
    if [ -n "$hdr" ]; then
      printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"
    fi
    cp '${fixtureDir}/page2.json' "$out"
    ;;
  *)
    file=$(basename "$url")
    cp '${fixtureDir}'/"$file" "$out"
    ;;
esac
`,
        true,
      );

      const env = { HOME: home, PATH: `${fakeBin}:${process.env.PATH}` };
      const res = runInstaller(['--dir', installDir], env);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('resolved: bun-aot-preview-v0.35.0-r10');
      expect(res.stdout).toContain('version 0.35.0');
      expect(
        execFileSync(
          path.join(installDir, 'qwen-code/bin/qwen'),
          ['--version'],
          { encoding: 'utf8' },
        ).trim(),
      ).toBe('0.35.0');

      const calls = readFileSync(curlCallLog, 'utf8')
        .split('\n')
        .filter(Boolean);
      expect(calls).toEqual([
        'https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100',
        'https://api.github.com/repositories/985660889/releases?per_page=100&page=2',
        `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/bun-aot-preview-v0.35.0-r10/SHA256SUMS`,
        `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/bun-aot-preview-v0.35.0-r10/${archiveName}`,
      ]);

      // Rollback must restore the pre-upgrade 0.32.0 build cleanly.
      const rb = runInstaller(['--rollback', '--dir', installDir], env);
      expect(rb.status, rb.stderr).toBe(0);
      expect(
        execFileSync(
          path.join(installDir, 'qwen-code/bin/qwen'),
          ['--version'],
          { encoding: 'utf8' },
        ).trim(),
      ).toBe('0.32.0');
    });

    it('rejects empty --tag, untrusted pagination links, API errors, and unsupported hosts before auto-resolving', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-auto-errors-dir');
      const fixtureDir = path.join(root, 'release-fixtures');
      mkdirSync(fixtureDir, { recursive: true });

      const archiveName = `qwen-code-${hostTarget}-bun-aot-preview.tar.gz`;
      const archive = buildArchive(root, 'auto-err', { version: '0.35.0' });
      const archiveSha = hash(readFileSync(archive));
      writeFileSync(path.join(fixtureDir, archiveName), readFileSync(archive));
      put(
        path.join(fixtureDir, 'SHA256SUMS'),
        `${archiveSha}  ${archiveName}\n`,
      );
      writeFileSync(
        path.join(fixtureDir, 'one-valid.json'),
        JSON.stringify([
          {
            tag_name: 'bun-aot-preview-v0.35.0',
            draft: false,
            assets: [
              { name: archiveName, state: 'uploaded' },
              { name: 'SHA256SUMS', state: 'uploaded' },
            ],
          },
        ]),
      );
      writeFileSync(path.join(fixtureDir, 'empty.json'), '[]');
      writeFileSync(
        path.join(fixtureDir, 'rate-limit.json'),
        JSON.stringify({ message: 'API rate limit exceeded' }),
      );

      const fakeBin = path.join(root, 'fake-curl-bin');
      const curlCallLog = path.join(fixtureDir, 'curl-calls.log');
      put(
        path.join(fakeBin, 'curl'),
        `#!/usr/bin/env sh
set -eu
out=""
hdr=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -D) hdr="$2"; shift 2 ;;
    -H|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> '${curlCallLog}'
case "\${FAKE_API_MODE:-ok}:$url" in
  http-fail:https://api.github.com/*)
    exit 22
    ;;
  non-array:https://api.github.com/*)
    cp '${fixtureDir}/rate-limit.json' "$out"
    ;;
  empty:https://api.github.com/*)
    cp '${fixtureDir}/empty.json' "$out"
    ;;
  evil-next:https://api.github.com/*)
    if [ -n "$hdr" ]; then
      printf 'HTTP/2 200\\r\\nlink: <https://evil.example/repos/QwenLM/qwen-code/releases?page=2>; rel="next"\\r\\n\\r\\n' > "$hdr"
    fi
    cp '${fixtureDir}/one-valid.json' "$out"
    ;;
  cap-pages:https://api.github.com/*)
    if [ -n "$hdr" ]; then
      printf 'HTTP/2 200\\r\\nlink: <https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100&page=next>; rel="next"\\r\\n\\r\\n' > "$hdr"
    fi
    cp '${fixtureDir}/empty.json' "$out"
    ;;
  *)
    file=$(basename "$url")
    cp '${fixtureDir}'/"$file" "$out"
    ;;
esac
`,
        true,
      );
      const readCalls = () =>
        existsSync(curlCallLog)
          ? readFileSync(curlCallLog, 'utf8').split('\n').filter(Boolean)
          : [];

      // 1) Explicit empty --tag "" must fail closed without touching the network.
      const emptyTag = runInstaller(['--tag', '', '--dir', installDir], {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
      });
      expect(emptyTag.status).not.toBe(0);
      expect(emptyTag.stderr).toContain('--tag requires a value');
      expect(readCalls()).toEqual([]);

      // 2) Unsupported host without --tag must fail before any API request.
      const badHostBin = path.join(root, 'bad-host-bin');
      put(
        path.join(badHostBin, 'uname'),
        `#!/usr/bin/env sh
if [ "$1" = "-s" ]; then echo FreeBSD; else echo x86_64; fi
`,
        true,
      );
      const badHost = runInstaller(['--dir', installDir], {
        HOME: home,
        PATH: `${badHostBin}:${fakeBin}:${process.env.PATH}`,
      });
      expect(badHost.status).not.toBe(0);
      expect(badHost.stderr).toContain('unsupported platform');
      expect(readCalls()).toEqual([]);

      // 3) API HTTP failure fails closed and guides the user to --tag.
      const httpFail = runInstaller(['--dir', installDir], {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
        FAKE_API_MODE: 'http-fail',
      });
      expect(httpFail.status).not.toBe(0);
      expect(httpFail.stderr).toContain('--tag');

      // 4) Non-array JSON response fails closed cleanly.
      const nonArray = runInstaller(['--dir', installDir], {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
        FAKE_API_MODE: 'non-array',
      });
      expect(nonArray.status).not.toBe(0);
      expect(nonArray.stderr).toContain('invalid GitHub releases response');

      // 5) No matching published release fails closed.
      const emptyRes = runInstaller(['--dir', installDir], {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
        FAKE_API_MODE: 'empty',
      });
      expect(emptyRes.status).not.toBe(0);
      expect(emptyRes.stderr).toContain('no published Bun AOT preview release');

      // 6) Untrusted Link rel="next" origin is ignored and never contacted.
      writeFileSync(curlCallLog, '');
      const evilNext = runInstaller(['--dir', installDir], {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
        FAKE_API_MODE: 'evil-next',
      });
      expect(evilNext.status, evilNext.stderr).toBe(0);
      expect(
        readCalls().some((u) => u.includes('evil.example')),
        'untrusted pagination host must never be contacted',
      ).toBe(false);

      // 7) Pagination stops at 3 pages even if Link rel="next" keeps pointing to api.github.com.
      writeFileSync(curlCallLog, '');
      const capped = runInstaller(['--dir', installDir], {
        HOME: home,
        PATH: `${fakeBin}:${process.env.PATH}`,
        FAKE_API_MODE: 'cap-pages',
      });
      expect(capped.status).not.toBe(0);
      expect(readCalls()).toHaveLength(3);
      expect(capped.stderr).toContain('checked 3 GitHub Releases page(s)');
    });

    it('auto-resolves across pages using wget -S headers when curl is unavailable', () => {
      const root = makeRoot();
      const home = path.join(root, 'home');
      const installDir = path.join(root, 'aot-wget-dir');
      const fixtureDir = path.join(root, 'release-fixtures');
      mkdirSync(fixtureDir, { recursive: true });

      const archiveName = `qwen-code-${hostTarget}-bun-aot-preview.tar.gz`;
      const archive = buildArchive(root, 'wget-0350', { version: '0.35.0' });
      const archiveSha = hash(readFileSync(archive));
      writeFileSync(path.join(fixtureDir, archiveName), readFileSync(archive));
      put(
        path.join(fixtureDir, 'SHA256SUMS'),
        `${archiveSha}  ${archiveName}\n`,
      );
      writeFileSync(
        path.join(fixtureDir, 'page1.json'),
        JSON.stringify([
          {
            tag_name: 'bun-aot-preview-v0.32.0',
            draft: false,
            assets: [
              { name: archiveName, state: 'uploaded' },
              { name: 'SHA256SUMS', state: 'uploaded' },
            ],
          },
        ]),
      );
      writeFileSync(
        path.join(fixtureDir, 'page2.json'),
        JSON.stringify([
          {
            tag_name: 'bun-aot-preview-v0.35.0',
            draft: false,
            assets: [
              { name: archiveName, state: 'uploaded' },
              { name: 'SHA256SUMS', state: 'uploaded' },
            ],
          },
        ]),
      );

      // Build a minimal PATH without curl so the installer exercises wget.
      const wgetBin = path.join(root, 'wget-only-bin');
      mkdirSync(wgetBin, { recursive: true });
      for (const tool of [
        'sh',
        'uname',
        'getconf',
        'ldd',
        'grep',
        'awk',
        'tr',
        'cut',
        'mktemp',
        'mkdir',
        'rmdir',
        'mv',
        'rm',
        'cat',
        'tar',
        'gzip',
        'env',
        'timeout',
        'sha256sum',
        'shasum',
        'basename',
        'cp',
      ]) {
        const found = spawnSync('sh', ['-c', `command -v ${tool}`], {
          encoding: 'utf8',
        });
        if (found.status === 0 && found.stdout.trim()) {
          symlinkSync(found.stdout.trim(), path.join(wgetBin, tool));
        }
      }
      const wgetCallLog = path.join(fixtureDir, 'wget-calls.log');
      put(
        path.join(wgetBin, 'wget'),
        `#!/usr/bin/env sh
set -eu
out=""
server_resp=0
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -O) out="$2"; shift 2 ;;
    -S) server_resp=1; shift ;;
    --timeout=*|--max-redirect=*|--header=*) shift ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> '${wgetCallLog}'
case "$url" in
  "https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100")
    if [ "$server_resp" -eq 1 ]; then
      printf '  HTTP/1.1 301 Moved Permanently\\n  Link: <https://api.github.com/repositories/1/releases?page=99>; rel="next"\\n  HTTP/1.1 200 OK\\n  Link: <https://api.github.com/repositories/985660889/releases?per_page=100&page=2>; rel="next"\\n' >&2
    fi
    cp '${fixtureDir}/page1.json' "$out"
    ;;
  "https://api.github.com/repositories/985660889/releases?per_page=100&page=2")
    if [ "$server_resp" -eq 1 ]; then
      printf '  HTTP/1.1 200 OK\\n' >&2
    fi
    cp '${fixtureDir}/page2.json' "$out"
    ;;
  *)
    file=$(basename "$url")
    cp '${fixtureDir}'/"$file" "$out"
    ;;
esac
`,
        true,
      );

      const res = runInstaller(['--dir', installDir], {
        HOME: home,
        PATH: wgetBin,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('resolved: bun-aot-preview-v0.35.0');
      expect(
        execFileSync(
          path.join(installDir, 'qwen-code/bin/qwen'),
          ['--version'],
          { encoding: 'utf8' },
        ).trim(),
      ).toBe('0.35.0');
      expect(
        readFileSync(wgetCallLog, 'utf8').split('\n').filter(Boolean),
      ).toEqual([
        'https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100',
        'https://api.github.com/repositories/985660889/releases?per_page=100&page=2',
        `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/bun-aot-preview-v0.35.0/SHA256SUMS`,
        `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/bun-aot-preview-v0.35.0/${archiveName}`,
      ]);
    });
  },
);
