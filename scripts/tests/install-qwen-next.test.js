/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const installer = path.resolve('scripts/installation/install-qwen-next.sh');
const target = `${process.platform}-${process.arch}`;
const supported = ['darwin-arm64', 'linux-x64', 'linux-arm64'].includes(target);

let root;
let home;
let dir;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'qwen-next-install-test-'));
  home = path.join(root, 'home');
  dir = path.join(home, '.qwen-next');
  mkdirSync(home);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The file that marks a staging directory as one of the script. */
const MARKER = '.created-by-install-qwen-next';
const sha256 = (file) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

/** A package whose `qwen` is a script that prints `version`. */
function pack(version, { script, extra, link, omit = [] } = {}) {
  const stage = mkdtempSync(path.join(root, 'pack-'));
  const files = {
    qwen: script ?? `#!/bin/sh\necho '${version}'\n`,
    LICENSE: 'license\n',
    'THIRD_PARTY_NOTICES.txt': 'notices\n',
    ...extra,
  };
  for (const name of omit) delete files[name];
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(path.join(stage, name), contents);
  }
  chmodSync(path.join(stage, 'qwen'), 0o755);
  if (link) {
    rmSync(path.join(stage, link));
    symlinkSync('/etc/hosts', path.join(stage, link));
  }
  const archive = path.join(root, `${path.basename(stage)}.tar.gz`);
  execFileSync('tar', ['-czf', archive, '-C', stage, ...readdirSync(stage)]);
  return archive;
}

function run(args, env = {}) {
  const result = spawnSync('sh', [installer, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: root, ...env },
  });
  return { ...result, output: result.stdout + result.stderr };
}
const install = (archive, ...args) =>
  run(['--archive', archive, '--sha256', sha256(archive), ...args]);

const versionIn = (slot) =>
  existsSync(path.join(dir, slot))
    ? execFileSync(path.join(dir, slot, 'qwen'), { encoding: 'utf8' }).trim()
    : undefined;
/** What is installed; also that nothing else is left behind. */
function installed() {
  const known = ['current', 'previous'];
  expect(readdirSync(dir).filter((name) => !known.includes(name))).toEqual([]);
  return known.map(versionIn);
}

describe.skipIf(!supported)('install-qwen-next.sh', () => {
  it('installs, upgrades and rolls back without touching anything else', () => {
    writeFileSync(path.join(home, '.zshrc'), 'mine\n');

    const first = install(pack('1.0.0-beta.1'));
    expect(first.output).toContain('installed 1.0.0-beta.1');
    expect(first.status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.1', undefined]);
    expect(readdirSync(path.join(dir, 'current')).sort()).toEqual([
      'LICENSE',
      'THIRD_PARTY_NOTICES.txt',
      'qwen',
    ]);

    expect(install(pack('1.0.0-beta.2')).status).toBe(0);
    expect(install(pack('1.0.0-beta.10')).status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.10', '1.0.0-beta.2']);

    expect(run(['--rollback']).output).toContain('installed 1.0.0-beta.2');
    expect(installed()).toEqual(['1.0.0-beta.2', '1.0.0-beta.10']);
    expect(run(['--rollback']).status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.10', '1.0.0-beta.2']);

    expect(readdirSync(home).sort()).toEqual(['.qwen-next', '.zshrc']);
    expect(readFileSync(path.join(home, '.zshrc'), 'utf8')).toBe('mine\n');
  });

  it('installs into another directory, with spaces in it', () => {
    dir = path.join(root, 'my apps');
    expect(install(pack('1.0.0-beta.1'), '--dir', dir).status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.1', undefined]);
    expect(readdirSync(home)).toEqual([]);
  });

  it.each([
    [
      'has another checksum',
      () =>
        run(['--archive', pack('1.0.0-beta.2'), '--sha256', sha256(installer)]),
      'SHA256 mismatch',
    ],
    [
      'comes without a checksum',
      () => run(['--archive', pack('1.0.0-beta.2')]),
      '--archive requires --sha256',
    ],
    [
      'has other files',
      () => install(pack('1.0.0-beta.2', { extra: { more: 'x' } })),
      'unexpected contents',
    ],
    [
      'lacks the notices',
      () =>
        install(pack('1.0.0-beta.2', { omit: ['THIRD_PARTY_NOTICES.txt'] })),
      'unexpected contents',
    ],
    [
      'has a file named like two of the three',
      () =>
        install(
          pack('1.0.0-beta.2', {
            extra: { 'LICENSE THIRD_PARTY_NOTICES.txt': 'x' },
            omit: ['LICENSE', 'THIRD_PARTY_NOTICES.txt'],
          }),
        ),
      'unexpected contents',
    ],
    [
      'contains a link',
      () => install(pack('1.0.0-beta.2', { link: 'LICENSE' })),
      'other than regular files',
    ],
    [
      'does not start',
      () => install(pack('1.0.0-beta.2', { script: '#!/bin/sh\nexit 3\n' })),
      'nothing was changed',
    ],
    [
      'is another product',
      () => install(pack('0.31.1')),
      'nothing was changed',
    ],
  ])('keeps the installed version when the archive %s', (_, act, message) => {
    install(pack('1.0.0-beta.0'));
    install(pack('1.0.0-beta.1'));
    const result = act();
    expect(result.output).toContain(message);
    expect(result.status).not.toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.1', '1.0.0-beta.0']);
  });

  // Starts while it is checked, but not from the place it is installed to.
  const onlyStaged = (version) =>
    `#!/bin/sh\ncase "$0" in */current/qwen) exit 1 ;; esac\necho '${version}'\n`;

  it('restores both versions when the new one fails after the switch', () => {
    const broken = pack('1.0.0-beta.2', { script: onlyStaged('1.0.0-beta.2') });
    const fresh = install(broken);
    expect(fresh.output).toContain('everything was put back');
    expect(fresh.status).toBe(1);
    expect(installed()).toEqual([undefined, undefined]);

    install(pack('1.0.0-beta.0'));
    install(pack('1.0.0-beta.1'));
    expect(install(broken).status).toBe(1);
    expect(installed()).toEqual(['1.0.0-beta.1', '1.0.0-beta.0']);
  });

  it('restores both versions when a rollback fails', () => {
    expect(run(['--rollback']).output).toContain('no previous version');
    install(pack('1.0.0-beta.0'));
    install(pack('1.0.0-beta.1'));
    const previous = path.join(dir, 'previous', 'qwen');

    writeFileSync(previous, onlyStaged('1.0.0-beta.0'));
    expect(run(['--rollback']).output).toContain('everything was put back');
    expect(installed()).toEqual(['1.0.0-beta.1', '1.0.0-beta.0']);

    writeFileSync(previous, '#!/bin/sh\nexit 1\n');
    expect(run(['--rollback']).output).toContain('nothing was changed');
    expect(versionIn('current')).toBe('1.0.0-beta.1');
  });

  it('keeps the previous version when none is installed', () => {
    install(pack('1.0.0-beta.0'));
    install(pack('1.0.0-beta.1'));
    // As after a crash between the two moves of an upgrade.
    rmSync(path.join(dir, 'current'), { recursive: true });
    const broken = pack('1.0.0-beta.2', { script: onlyStaged('1.0.0-beta.2') });
    expect(install(broken).status).toBe(1);
    expect(installed()).toEqual([undefined, '1.0.0-beta.0']);
    expect(install(pack('1.0.0-beta.2')).status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.2', '1.0.0-beta.0']);

    rmSync(path.join(dir, 'current'), { recursive: true });
    expect(run(['--rollback']).status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.0', undefined]);
  });

  it.each([
    ['SIGHUP', 129],
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ])('leaves nothing behind when %s stops it', async (signal, code) => {
    const started = path.join(root, 'started');
    const archive = pack('1.0.0-beta.1', {
      script: `#!/bin/sh\n: > '${started}'\nsleep 1\necho 1.0.0-beta.1\n`,
    });
    // On Linux `sh` is often dash, which skips the EXIT trap on a signal that
    // has no trap of its own.
    const shell = existsSync('/bin/dash') ? '/bin/dash' : 'sh';
    const child = spawn(
      shell,
      [installer, '--archive', archive, '--sha256', sha256(archive)],
      {
        stdio: 'ignore',
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: root },
      },
    );
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), 10_000);
    child.kill(signal);
    expect(await exited).toBe(code);
    expect(installed()).toEqual([undefined, undefined]);
  });

  /** A PATH on which shell stubs come first. */
  function stub(commands) {
    const bin = path.join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    for (const [name, body] of Object.entries(commands)) {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, {
        mode: 0o755,
      });
    }
    return { PATH: `${bin}:${process.env.PATH}` };
  }

  it('does not take the owner of the files from the archive', () => {
    const log = path.join(root, 'tar.log');
    const tar = execFileSync('sh', ['-c', 'command -v tar'], {
      encoding: 'utf8',
    }).trim();
    const archive = pack('1.0.0-beta.1');
    const result = run(
      ['--archive', archive, '--sha256', sha256(archive)],
      stub({ tar: `echo "$1" >> '${log}'\nexec '${tar}' "$@"` }),
    );
    expect(result.status).toBe(0);
    expect(readFileSync(log, 'utf8')).toMatch(/^-xzof$/m);
  });

  it('installs the bytes it checked when the archive is replaced', () => {
    const which = execFileSync(
      'sh',
      ['-c', 'command -v shasum; command -v sha256sum; true'],
      { encoding: 'utf8' },
    );
    const ran = path.join(root, 'ran');
    const other = pack('1.0.0-beta.2', {
      script: `#!/bin/sh\ntouch '${ran}'\necho 1.0.0-beta.2\n`,
    });
    const archive = pack('1.0.0-beta.1');
    const tools = which.trim().split('\n');
    const replace = (tool) =>
      `'${tool}' "$@" || exit\ncp '${other}' '${archive}'`;
    const result = run(
      ['--archive', archive, '--sha256', sha256(archive)],
      stub(
        Object.fromEntries(
          tools.map((tool) => [path.basename(tool), replace(tool)]),
        ),
      ),
    );
    expect(sha256(archive)).toBe(sha256(other));
    expect(result.status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.1', undefined]);
    expect(existsSync(ran)).toBe(false);
  });

  // After the switch, a version that hangs inherits an ignored TERM.
  it('kills a version check that takes too long', () => {
    const log = path.join(root, 'timeout.log');
    const archive = pack('1.0.0-beta.1');
    const result = run(
      ['--archive', archive, '--sha256', sha256(archive)],
      stub({ timeout: `echo "$1 $2 $3" >> '${log}'\nshift 3\nexec "$@"` }),
    );
    expect(result.status).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('-k 5 60\n-k 5 60\n');
  });

  it('kills it without timeout, too, which macOS lacks', () => {
    const which = (name) =>
      ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
        .map((entry) => path.join(entry, name))
        .find(existsSync);
    const log = path.join(root, 'perl.log');
    // One second instead of 60.
    const { PATH } = stub({
      perl: `echo "$2" >> '${log}'\nshift 2\nexec '${which('perl')}' -e 'alarm(1);exec(@ARGV)' "$@"`,
    });
    const bin = PATH.split(':')[0];
    for (const name of [
      ...['awk', 'cat', 'cp', 'cut', 'env', 'getconf', 'grep', 'ldd', 'mkdir'],
      ...['mktemp', 'mv', 'rm', 'rmdir', 'sha256sum', 'shasum', 'sort', 'tar'],
      ...['gzip', 'tr', 'uname'],
    ]) {
      if (which(name)) symlinkSync(which(name), path.join(bin, name));
    }
    const archive = pack('1.0.0-beta.1', {
      script: `#!/bin/sh\ncase "$0" in */current/qwen) exec sleep 30 ;; esac\necho 1.0.0-beta.1\n`,
    });
    const result = spawnSync(
      '/bin/sh',
      [installer, '--archive', archive, '--sha256', sha256(archive)],
      { encoding: 'utf8', env: { PATH: bin, HOME: home, TMPDIR: root } },
    );
    expect(result.stderr).toContain('everything was put back');
    expect(result.status).toBe(1);
    expect(installed()).toEqual([undefined, undefined]);
    expect(readFileSync(log, 'utf8')).toBe('alarm(60);exec(@ARGV)\n'.repeat(2));
  });

  it('is not stopped by a signal after the switch', async () => {
    const started = path.join(root, 'started');
    const archive = pack('1.0.0-beta.1', {
      script: `#!/bin/sh\ncase "$0" in */current/qwen) : > '${started}'; sleep 1 ;; esac\necho 1.0.0-beta.1\n`,
    });
    const child = spawn(
      existsSync('/bin/dash') ? '/bin/dash' : 'sh',
      [installer, '--archive', archive, '--sha256', sha256(archive)],
      {
        stdio: 'ignore',
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: root },
      },
    );
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), 10_000);
    child.kill('SIGINT');
    expect(await exited).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.1', undefined]);
  });

  it('leaves no lock when a signal arrives while it is taken', () => {
    const archive = pack('1.0.0-beta.1');
    run(
      ['--archive', archive, '--sha256', sha256(archive)],
      stub({
        mkdir: `/bin/mkdir "$@" || exit\ncase "$*" in */.lock) kill -INT "$PPID" ;; esac`,
      }),
    );
    expect(installed()).toEqual(['1.0.0-beta.1', undefined]);
  });

  it('finishes cleaning up when a second signal arrives', async () => {
    const started = path.join(root, 'started');
    const cleaning = path.join(root, 'cleaning');
    const archive = pack('1.0.0-beta.1', {
      script: `#!/bin/sh\n: > '${started}'\nsleep 1\necho 1.0.0-beta.1\n`,
    });
    const env = stub({
      rm: `case "$*" in */home) ;; *) : > '${cleaning}'; sleep 1 ;; esac\nexec /bin/rm "$@"`,
    });
    const child = spawn(
      existsSync('/bin/dash') ? '/bin/dash' : 'sh',
      [installer, '--archive', archive, '--sha256', sha256(archive)],
      { stdio: 'ignore', env: { ...env, HOME: home, TMPDIR: root } },
    );
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), 10_000);
    child.kill('SIGINT');
    await vi.waitFor(() => expect(existsSync(cleaning)).toBe(true), 10_000);
    child.kill('SIGINT');
    expect(await exited).toBe(130);
    expect(installed()).toEqual([undefined, undefined]);
  });

  it.skipIf(process.getuid?.() === 0)(
    'succeeds when a temporary file cannot be removed',
    () => {
      const script = `#!/bin/sh\nmkdir -p "$TMPDIR/locked/x"\nchmod 500 "$TMPDIR/locked"\necho 1.0.0-beta.1\n`;
      const result = install(pack('1.0.0-beta.1', { script }));
      execFileSync('chmod', ['-R', 'u+w', root]);
      expect(result.output).toContain('installed 1.0.0-beta.1');
      expect(result.status).toBe(0);
      expect(readdirSync(dir)).toEqual(['current']);
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    'says so when it cannot write to the directory',
    () => {
      mkdirSync(dir);
      chmodSync(dir, 0o500);
      const result = install(pack('1.0.0-beta.1'));
      chmodSync(dir, 0o700);
      expect(result.output).toContain('cannot write to');
      expect(result.output).not.toContain('another installation');
      expect(result.status).toBe(1);
    },
  );

  it('takes the previous version back from a rollback that was killed', () => {
    install(pack('1.0.0-beta.0'));
    install(pack('1.0.0-beta.1'));
    const stage = path.join(dir, '.qwen-next-stage.killed');
    const makeStage = () => {
      mkdirSync(stage);
      writeFileSync(path.join(stage, MARKER), '');
    };
    makeStage();
    renameSync(path.join(dir, 'previous'), path.join(stage, 'previous'));
    expect(run(['--rollback']).status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.0', '1.0.0-beta.1']);

    // Killed between the two moves of a rollback to beta.1.
    makeStage();
    renameSync(path.join(dir, 'previous'), path.join(stage, 'previous'));
    renameSync(path.join(dir, 'current'), path.join(dir, 'previous'));
    expect(run(['--rollback']).status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.1', '1.0.0-beta.0']);
  });

  /** Leaves what an upgrade killed after `moves` of its moves does. */
  function killUpgrade(moves) {
    const stage = path.join(dir, '.qwen-next-stage.killed');
    mkdirSync(path.join(stage, 'incoming'), { recursive: true });
    writeFileSync(path.join(stage, MARKER), '');
    const all = [
      [path.join(dir, 'previous'), path.join(stage, 'previous')],
      [path.join(dir, 'current'), path.join(dir, 'previous')],
    ].filter(([from]) => existsSync(from));
    for (const [from, to] of all.slice(0, moves)) renameSync(from, to);
  }

  it.each([
    ['0 of 2', 0, true],
    ['1 of 2', 1, true],
    ['2 of 2', 2, true],
    ['0 of 1', 0, false],
    ['1 of 1', 1, false],
  ])('undoes an upgrade killed after %s moves', (_, moves, hasPrevious) => {
    if (hasPrevious) install(pack('1.0.0-beta.0'));
    install(pack('1.0.0-beta.1'));
    const before = ['1.0.0-beta.1', hasPrevious ? '1.0.0-beta.0' : undefined];

    killUpgrade(moves);
    expect(run(['--rollback']).output).toContain('undid an upgrade');
    expect(installed()).toEqual(before);

    killUpgrade(moves);
    const broken = pack('1.0.0-beta.2', { script: '#!/bin/sh\nexit 1\n' });
    expect(install(broken).output).toContain('nothing was changed');
    expect(installed()).toEqual(before);

    killUpgrade(moves);
    expect(install(pack('1.0.0-beta.2')).status).toBe(0);
    expect(installed()).toEqual(['1.0.0-beta.2', '1.0.0-beta.1']);
  });

  it('has nothing to roll back to after a killed first install', () => {
    mkdirSync(dir);
    killUpgrade(0);
    expect(run(['--rollback']).output).toContain('no previous version');
    expect(installed()).toEqual([undefined, undefined]);
  });

  it('removes what a run that was really killed left behind', async () => {
    install(pack('1.0.0-beta.1'));
    const started = path.join(root, 'started');
    const script = `#!/bin/sh\ntouch '${started}'\nexec sleep 5\n`;
    const archive = pack('1.0.0-beta.2', { script });
    const child = spawn(
      'sh',
      [installer, '--archive', archive, '--sha256', sha256(archive)],
      { env: { PATH: process.env.PATH, HOME: home, TMPDIR: root } },
    );
    const exited = new Promise((resolve) => child.on('exit', resolve));
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), 10_000);
    child.kill('SIGKILL');
    await exited;
    expect(readdirSync(dir)).toHaveLength(3);
    rmSync(path.join(dir, '.lock'), { recursive: true });
    expect(install(pack('1.0.0-beta.2')).status).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['current', 'previous']);
  });

  it('leaves a directory with the name of a staging directory alone', () => {
    install(pack('1.0.0-beta.0'));
    install(pack('1.0.0-beta.1'));
    const notes = path.join(dir, '.qwen-next-stage.notes');
    mkdirSync(path.join(notes, 'previous'), { recursive: true });
    writeFileSync(path.join(notes, 'mine'), '');
    expect(install(pack('1.0.0-beta.2')).status).toBe(0);
    expect(run(['--rollback']).status).toBe(0);
    expect(readdirSync(notes).sort()).toEqual(['mine', 'previous']);
  });

  it.each(['qwen', 'LICENSE', 'THIRD_PARTY_NOTICES.txt'])(
    'refuses an installed version whose %s is a link',
    (file) => {
      install(pack('1.0.0-beta.0'));
      install(pack('1.0.0-beta.1'));
      const ran = path.join(root, 'ran');
      const other = path.join(root, 'other');
      writeFileSync(other, `#!/bin/sh\ntouch '${ran}'\necho 1.0.0-beta.0\n`, {
        mode: 0o755,
      });
      rmSync(path.join(dir, 'previous', file));
      symlinkSync(other, path.join(dir, 'previous', file));
      const result = run(['--rollback']);
      expect(result.output).toContain('was not created by this script');
      expect(result.status).toBe(1);
      expect(existsSync(ran)).toBe(false);
    },
  );

  it('recovers nothing from what a killed run cannot have left', () => {
    install(pack('1.0.0-beta.1'));
    const other = path.join(root, 'other');
    mkdirSync(path.join(other, 'previous'), { recursive: true });
    const ran = path.join(root, 'ran');
    for (const target of [other, path.join(other, 'previous')]) {
      writeFileSync(path.join(target, 'qwen'), `#!/bin/sh\ntouch '${ran}'\n`, {
        mode: 0o755,
      });
      writeFileSync(path.join(target, 'LICENSE'), '');
      writeFileSync(path.join(target, 'THIRD_PARTY_NOTICES.txt'), '');
    }
    mkdirSync(path.join(dir, '.stage.notes'));
    symlinkSync(other, path.join(dir, '.qwen-next-stage.link'));
    for (const target of [other, path.join(dir, '.qwen-next-stage.dir')]) {
      mkdirSync(target, { recursive: true });
      writeFileSync(path.join(target, MARKER), '');
    }
    symlinkSync(other, path.join(dir, '.qwen-next-stage.dir', 'previous'));

    const result = run(['--rollback']);
    expect(result.output).toContain('there is no previous version');
    expect(result.status).toBe(1);
    expect(existsSync(ran)).toBe(false);
    expect(readdirSync(other).sort()).toEqual([
      MARKER,
      'LICENSE',
      'THIRD_PARTY_NOTICES.txt',
      'previous',
      'qwen',
    ]);
    expect(readdirSync(path.join(other, 'previous'))).toHaveLength(3);
    expect(readdirSync(dir).sort()).toEqual([
      '.qwen-next-stage.link',
      '.stage.notes',
      'current',
    ]);
  });

  describe('platforms', () => {
    const NONE = 'exit 1';
    it.each([
      ['Darwin', 'x86_64', NONE, NONE, 'unsupported platform: Darwin x86_64'],
      ['Linux', 'riscv64', NONE, NONE, 'unsupported platform: Linux riscv64'],
      ['Linux', 'x86_64', NONE, 'echo "musl libc"; exit 1', 'musl is not'],
      ['Linux', 'x86_64', 'echo glibc 2.36', NONE, 'no previous version'],
      ['Linux', 'aarch64', NONE, 'echo "GNU libc"', 'no previous version'],
    ])('%s %s, getconf: %s, ldd: %s', (os, arch, getconf, ldd, message) => {
      const uname = `[ "$1" = -s ] && echo ${os} || echo ${arch}`;
      const result = run(['--rollback'], stub({ uname, getconf, ldd }));
      expect(result.output).toContain(message);
      expect(result.status).toBe(1);
    });
  });

  it.each(['qwen', 'LICENSE', 'THIRD_PARTY_NOTICES.txt'])(
    'leaves a directory it did not create alone, which lacks only %s',
    (missing) => {
      mkdirSync(path.join(dir, 'current'), { recursive: true });
      writeFileSync(path.join(dir, 'current', 'mine'), '');
      for (const file of ['qwen', 'LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
        if (file === missing) continue;
        writeFileSync(path.join(dir, 'current', file), '');
      }
      expect(install(pack('1.0.0-beta.1')).output).toContain(
        'was not created by this script',
      );
      expect(readdirSync(dir)).toEqual(['current']);
      expect(existsSync(path.join(dir, 'current', 'mine'))).toBe(true);
    },
  );

  it('installs to a relative directory whatever CDPATH is', () => {
    const elsewhere = path.join(root, 'elsewhere');
    mkdirSync(path.join(elsewhere, 'beta'), { recursive: true });
    const archive = pack('1.0.0-beta.1');
    const result = spawnSync(
      'sh',
      [
        ...[installer, '--dir', 'beta'],
        ...['--archive', archive, '--sha256', sha256(archive)],
      ],
      {
        cwd: home,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: root,
          CDPATH: elsewhere,
        },
      },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(readdirSync(path.join(home, 'beta'))).toEqual(['current']);
    expect(readdirSync(path.join(elsewhere, 'beta'))).toEqual([]);
  });

  it('leaves a running installation alone', () => {
    mkdirSync(path.join(dir, '.lock'), { recursive: true });
    expect(install(pack('1.0.0-beta.1')).output).toContain(
      'another installation is running',
    );
    expect(readdirSync(dir)).toEqual(['.lock']);
  });

  describe('--tag', () => {
    /** Serves a release from a directory, through a `curl` on the PATH. */
    function release(version, { sums, reports = version } = {}) {
      const assets = path.join(root, 'assets', `qwen-next-v${version}`);
      const bin = path.join(root, 'bin');
      mkdirSync(assets, { recursive: true });
      mkdirSync(bin, { recursive: true });
      const name = `qwen-${target}.tar.gz`;
      const archive = path.join(assets, name);
      execFileSync('cp', [pack(reports), archive]);
      writeFileSync(
        path.join(assets, 'SHA256SUMS'),
        sums?.(name) ??
          `${'0'.repeat(64)}  qwen-other.tar.gz\n${sha256(archive)}  ${name}\n`,
      );
      writeFileSync(
        path.join(bin, 'curl'),
        `#!/bin/sh
for arg; do
  case "$arg" in https://*) url="$arg" ;; esac
  out="$arg"
done
prefix='https://github.com/QwenLM/qwen-code/releases/download/'
cp "${path.join(root, 'assets')}/\${url#"$prefix"}" "$out" 2>/dev/null
`,
        { mode: 0o755 },
      );
      return run(['--tag', `qwen-next-v${version}`], {
        PATH: `${bin}:${process.env.PATH}`,
      });
    }

    it('downloads the archive for this platform and checks it', () => {
      const result = release('1.0.0-beta.3');
      expect(result.output).toContain('installed 1.0.0-beta.3');
      expect(result.status).toBe(0);
      expect(installed()).toEqual(['1.0.0-beta.3', undefined]);
    });

    it.each([
      [
        'the checksum differs',
        { sums: (name) => `${'0'.repeat(64)}  ${name}\n` },
        'SHA256 mismatch',
      ],
      [
        'it is not listed',
        { sums: () => `${'0'.repeat(64)}  qwen-other.tar.gz\n` },
        'does not list',
      ],
      [
        'it is listed twice',
        { sums: (name) => `${'0'.repeat(64)}  ${name}\n`.repeat(2) },
        'does not list',
      ],
      [
        'it reports another version',
        { reports: '1.0.0-beta.4' },
        'nothing was changed',
      ],
    ])('refuses the archive when %s', (_, options, message) => {
      const result = release('1.0.0-beta.3', options);
      expect(result.output).toContain(message);
      expect(result.status).not.toBe(0);
      expect(existsSync(path.join(dir, 'current'))).toBe(false);
    });

    it.each([
      'v1.0.0-beta.1',
      'bun-aot-preview-v0.31.1',
      'qwen-next-v1.0.0',
      'qwen-next-v1.0.0-beta.01',
      'qwen-next-v1.0.0-beta.1/../x',
      'qwen-next-v1.0.0-beta.1\nx',
    ])('refuses the tag %j', (tag) => {
      const result = run(['--tag', tag]);
      expect(result.output).toContain('--tag must look like');
      expect(result.status).toBe(1);
      expect(readdirSync(home)).toEqual([]);
    });
  });

  it.each([
    [[], 'pass --tag, --archive or --rollback'],
    [['--sha256'], '--sha256 requires a value'],
    [['--dir', ''], '--dir requires a value'],
    [['--archive', 'x', '--sha256', 'abc'], '64-character'],
    [['--rollback', '--tag', 'x'], 'can only be combined with --dir'],
    [
      ['--tag', 'x', '--archive', 'y'],
      '--tag cannot be combined with --archive',
    ],
    [['--force'], 'unknown argument'],
  ])('refuses %j', (args, message) => {
    const result = run(args);
    expect(result.output).toContain(message);
    expect(result.status).toBe(1);
    expect(readdirSync(home)).toEqual([]);
  });
});
