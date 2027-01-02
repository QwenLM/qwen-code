/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  DirectoryBackupStorage,
  repositoryRoot,
} from '@qwen-code/serve/backup/directory.js';
import type { BackupService } from '@qwen-code/serve/backup/engine.js';
import { diagnoseBackup } from './backup-doctor.js';
import { restoreMarker, restoreStagingPrefix } from './backup-restore.js';
import {
  repository,
  runBackup,
  setupBackup,
} from '../test-utils/backup-fixture.js';

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  return { ...os, homedir: vi.fn(os.homedir) };
});

/** Capture what a run writes to stderr alongside its JSON report. */
async function withStderr<T>(run: () => Promise<T>) {
  let errors = '';
  const spy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk, _encoding, callback) => {
      errors += String(chunk);
      callback?.();
      return true;
    });
  try {
    return { value: await run(), errors };
  } finally {
    spy.mockRestore();
  }
}

/** A snapshot set that verifies, without touching a real repository. */
const verifier = (): Pick<BackupService, 'snapshotIds' | 'restoreStream'> => ({
  async *snapshotIds() {
    yield '2'.repeat(32);
  },
  async *restoreStream() {},
});

async function fixture() {
  const previous = process.exitCode;
  onTestFinished(() => {
    process.exitCode = previous;
  });
  const { root, target, key, home } = await setupBackup();
  await runBackup(key, 'init', '--to', target);
  return {
    root,
    home,
    target,
    key,
    repo: repositoryRoot(target, repository),
    create: () => runBackup(key, 'create', '--to', target),
    doctor: (...args: string[]) =>
      runBackup(key, 'doctor', '--from', target, ...args),
  };
}

it.skipIf(process.platform !== 'linux')(
  'counts only unpublished block-only directories, without touching blocks',
  async () => {
    const { repo, create, doctor } = await fixture();
    const { snapshotId } = await create();
    const dir = (id: string) => path.join(repo, 'objects', id.repeat(32));
    const block = (id: string) => path.join(dir(id), '0'.repeat(32));
    for (const id of 'abcdef') {
      await fs.mkdir(dir(id));
      if (id !== 'f') await fs.writeFile(block(id), 'published');
    }
    await fs.writeFile(path.join(dir('a'), '1'.repeat(32)), 'second');
    await fs.writeFile(path.join(dir('b'), 'other'), 'unknown');
    await fs.symlink(block('a'), path.join(dir('c'), '1'.repeat(32)));
    await fs.link(block('d'), path.join(dir('d'), '1'.repeat(32)));
    expect(await doctor()).toMatchObject({
      ok: false,
      integrity: 'verified',
      publicationResidue: { candidates: 0, orphanCandidates: 2 },
    });
    expect(process.exitCode).toBe(1);
    const broken = `${'e'.repeat(32)}.enc`;
    await fs.writeFile(path.join(repo, 'snapshots', broken), 'broken');
    expect(await doctor()).toMatchObject({
      verified: 1,
      failedSnapshotIds: ['e'.repeat(32)],
      publicationResidue: { orphanCandidates: 1 },
    });
    const temp = path.join(
      dir('a'),
      '.pending-12345678-abcd-4567-8901-123456789abc',
    );
    await fs.writeFile(temp, 'active');
    expect((await doctor()).publicationResidue).toMatchObject({
      candidates: 1,
      orphanCandidates: 0,
    });
    expect(await fs.readFile(temp, 'utf8')).toBe('active');
    expect(await fs.readFile(block('a'), 'utf8')).toBe('published');
    expect(await fs.readlink(path.join(dir('c'), '1'.repeat(32)))).toBe(
      block('a'),
    );
    expect((await fs.readdir(path.join(repo, 'snapshots'))).sort()).toEqual(
      [`${snapshotId}.enc`, broken].sort(),
    );
  },
);

it.skipIf(process.platform !== 'linux')(
  'makes no orphan judgment when a subsequent page fails',
  async () => {
    const { repo, create, doctor } = await fixture();
    const { snapshotId } = await create();
    const broken = 'e'.repeat(32);
    // A snapshot that fails to authenticate, examined before the page that
    // stops the listing: the user documents promise `failedSnapshotIds` holds
    // exactly those, and nothing about the ones never reached.
    await fs.writeFile(path.join(repo, 'snapshots', `${broken}.enc`), 'broken');
    await fs.cp(
      path.join(repo, 'objects', snapshotId),
      path.join(repo, 'objects', 'a'.repeat(32)),
      { recursive: true },
    );
    vi.spyOn(DirectoryBackupStorage.prototype, 'list')
      .mockResolvedValueOnce({
        keys: [`snapshots/${snapshotId}.enc`, `snapshots/${broken}.enc`],
        nextCursor: `snapshots/${broken}.enc`,
      })
      .mockRejectedValueOnce(new Error('incomplete'));
    const { value, errors } = await withStderr(() => doctor());
    expect(value).toMatchObject({
      ok: false,
      verified: 1,
      integrity: 'incomplete',
      failedSnapshotIds: [broken],
      publicationResidue: { orphanCandidates: 'unknown' },
    });
    expect(errors).toBe('Backup snapshot listing stopped early.\n');
  },
);

it('does not certify an empty repository', async () => {
  const { doctor } = await fixture();
  expect(await doctor()).toMatchObject({ ok: false, integrity: 'empty' });
  expect(process.exitCode).toBe(1);
});

it('refuses to report health without the right recovery key', async () => {
  const { root, target } = await fixture();
  const wrong = path.join(root, 'wrong-key');
  await fs.writeFile(wrong, randomBytes(32), { mode: 0o600 });
  await expect(runBackup(wrong, 'doctor', '--from', target)).rejects.toThrow(
    /^Backup failed to open repository with recovery key\./,
  );
});

it('keeps the verdict of a verified repository where residue scanning is unavailable', async () => {
  const { repo } = await fixture();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  for (const value of ['darwin', 'win32']) {
    Object.defineProperty(process, 'platform', { value, configurable: true });
    try {
      expect(await diagnoseBackup(verifier(), repo, repo)).toMatchObject({
        ok: true,
        integrity: 'verified',
        verified: 1,
        publicationResidue: 'unsupported-platform',
        restoreResidue: 'unsupported-platform',
      });
      // An unusable root is refused identically on every platform, so a bad
      // argument cannot exit 0 just because the scan is unavailable here.
      expect(await diagnoseBackup(verifier(), repo, '/')).toMatchObject({
        ok: false,
        restoreResidue: 'unsafe',
      });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  }
});

it.skipIf(process.platform !== 'linux')(
  'scans when the home directory cannot be determined at all',
  async () => {
    const { repo } = await fixture();
    // homedir() throws for an unset HOME with no passwd entry. Refusing every
    // root in that state would fail a healthy repository for a reason the
    // operator cannot act on.
    vi.mocked(homedir).mockImplementationOnce(() => {
      throw new Error('uv_os_homedir returned ENOENT');
    });
    expect(await diagnoseBackup(verifier(), repo)).toMatchObject({
      ok: true,
      publicationResidue: { candidates: 0, orphanCandidates: 0 },
    });
  },
);

it.skipIf(process.platform !== 'linux')(
  'refuses a relative HOME by its resolved form but never an empty one',
  async () => {
    const { root, repo } = await fixture();
    const parent = path.join(root, 'parent');
    await fs.mkdir(parent);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      // HOME="" is not a directory and must not become the working directory,
      // which would refuse every root the operator names from anywhere.
      vi.stubEnv('HOME', '');
      expect(await diagnoseBackup(verifier(), repo, parent)).toMatchObject({
        ok: true,
        restoreResidue: { candidates: 0 },
      });
      // Aimed at the working directory itself, which is exactly what resolving
      // an empty HOME would produce: still a scan, not a refusal.
      expect(await diagnoseBackup(verifier(), repo, root)).toMatchObject({
        ok: true,
        restoreResidue: { candidates: 0 },
      });
      // A relative spelling is still a home somewhere; resolving it against the
      // working directory refuses the directory it actually points at.
      for (const home of ['parent', './parent']) {
        vi.stubEnv('HOME', home);
        expect(await diagnoseBackup(verifier(), repo, parent)).toMatchObject({
          ok: false,
          integrity: 'verified',
          restoreResidue: 'unsafe',
        });
      }
      // The same relative HOME does not refuse an unrelated directory.
      const elsewhere = path.join(root, 'elsewhere');
      await fs.mkdir(elsewhere);
      vi.stubEnv('HOME', 'parent');
      expect(await diagnoseBackup(verifier(), repo, elsewhere)).toMatchObject({
        ok: true,
        restoreResidue: { candidates: 0 },
      });
    } finally {
      cwd.mockRestore();
    }
  },
);

it.skipIf(process.platform !== 'linux')(
  'counts a stray entry under objects/ instead of losing the whole scan',
  async () => {
    const { repo, create, doctor } = await fixture();
    await create();
    const dir = (id: string) => path.join(repo, 'objects', id.repeat(32));
    await fs.mkdir(dir('a'));
    await fs.writeFile(path.join(dir('a'), '0'.repeat(32)), 'block');
    await fs.mkdir(dir('b'));
    await fs.writeFile(path.join(dir('b'), '1'.repeat(32)), 'block');
    expect((await doctor()).publicationResidue).toEqual({
      candidates: 0,
      orphanCandidates: 2,
    });
    // Storage never stats an object directory no manifest references, so this
    // entry is invisible to it: dropping it silently would clear the orphan
    // count, and descending into it aborts the scan and loses that count too.
    await fs.writeFile(dir('c'), 'stray');
    expect((await doctor()).publicationResidue).toEqual({
      candidates: 1,
      orphanCandidates: 2,
    });
    await fs.unlink(dir('c'));
    await fs.symlink(dir('a'), dir('c'));
    expect((await doctor()).publicationResidue).toEqual({
      candidates: 1,
      orphanCandidates: 2,
    });
    await fs.unlink(dir('c'));
    expect((await doctor()).publicationResidue).toEqual({
      candidates: 0,
      orphanCandidates: 2,
    });
  },
);

it.skipIf(process.platform !== 'linux')(
  'reports only the counts each scan could have produced',
  async () => {
    const { repo, root } = await fixture();
    const parent = path.join(root, 'parent');
    await fs.mkdir(parent);
    const report = await diagnoseBackup(verifier(), repo, parent);
    // An INCOMPLETE marker can only sit inside a restore staging directory,
    // and an orphan directory only inside a repository's objects/ layer.
    expect(report.publicationResidue).toEqual({
      candidates: 0,
      orphanCandidates: 0,
    });
    expect(report.restoreResidue).toEqual({
      candidates: 0,
      incompleteMarkers: 0,
    });
  },
);

it.skipIf(process.platform !== 'linux')(
  'counts staging leftovers by the prefix the operator is told to inspect',
  async () => {
    const { root, repo } = await fixture();
    const parent = path.join(root, 'parent');
    await fs.mkdir(parent);
    // The restore advice, the cleanup warning and the user documentation all
    // say ".qwen-restore-*", so a leftover renamed by hand, shortened, or left
    // bare still has to count. An exact mkdtemp shape would report these as
    // healthy, which is the narrow side of the residue contract.
    for (const name of [
      `${restoreStagingPrefix}abcdefg`,
      `${restoreStagingPrefix}abcd_ef`,
      `${restoreStagingPrefix}12345`,
      restoreStagingPrefix,
    ])
      await fs.mkdir(path.join(parent, name));
    await fs.writeFile(
      path.join(parent, restoreStagingPrefix, restoreMarker),
      'interrupted',
    );
    await fs.writeFile(
      path.join(parent, `${restoreStagingPrefix}notadir`),
      'f',
    );
    expect(await diagnoseBackup(verifier(), repo, parent)).toMatchObject({
      ok: false,
      integrity: 'verified',
      restoreResidue: { candidates: 5, incompleteMarkers: 1 },
    });
  },
);

it.skipIf(process.platform !== 'linux')(
  'keeps the counts it already has when residue is not a regular file',
  async () => {
    const { root, repo, create, doctor } = await fixture();
    await create();
    const dir = (id: string) => path.join(repo, 'objects', id.repeat(32));
    await fs.mkdir(dir('a'));
    await fs.writeFile(path.join(dir('a'), '0'.repeat(32)), 'block');
    // A staging name that is a directory, and a marker that is a directory:
    // both are residue-shaped and worth reporting, and neither may abort the
    // scan and discard the orphan directory already counted.
    await fs.mkdir(path.join(repo, 'snapshots', `.pending-${'0'.repeat(36)}`));
    const parent = path.join(root, 'parent');
    await fs.mkdir(parent);
    const staging = path.join(parent, `${restoreStagingPrefix}abc123`);
    await fs.mkdir(staging);
    await fs.mkdir(path.join(staging, restoreMarker));
    expect((await doctor()).publicationResidue).toEqual({
      candidates: 1,
      orphanCandidates: 1,
    });
    expect((await doctor('--restore-parent', parent)).restoreResidue).toEqual({
      candidates: 1,
      incompleteMarkers: 1,
    });
  },
);

it.skipIf(process.platform !== 'linux')(
  'refuses a root that is a file or is missing',
  async () => {
    const { root, repo, key } = await fixture();
    // An argument to fix, not a run to repeat: both must be "unsafe", not the
    // "incomplete" that the first open's ENOTDIR or ENOENT would produce.
    for (const bad of [key, path.join(root, 'gone')])
      expect(await diagnoseBackup(verifier(), repo, bad)).toMatchObject({
        ok: false,
        integrity: 'verified',
        restoreResidue: 'unsafe',
      });
  },
);

it.skipIf(process.platform !== 'linux')(
  'refuses the canonical target of a HOME that is itself a symlink',
  async () => {
    const { root, repo } = await fixture();
    const real = path.join(root, 'realhome');
    await fs.mkdir(real);
    await fs.symlink(real, path.join(root, 'homelink'));
    vi.stubEnv('HOME', path.join(root, 'homelink'));
    // Comparing spellings alone lets the real home be scanned here, and this
    // needs no privileges to construct.
    expect(await diagnoseBackup(verifier(), repo, real)).toMatchObject({
      ok: false,
      restoreResidue: 'unsafe',
    });
  },
);

it.skipIf(process.platform !== 'linux')(
  'refuses a root that is relative, parent-traversing or absent',
  async () => {
    const { root, repo } = await fixture();
    // Built by concatenation: path.join() would normalize ".." away and the
    // scanner would never see a parent-directory segment.
    for (const bad of ['parent', `${root}/a/../parent`, `${root}/not-there`])
      expect(await diagnoseBackup(verifier(), repo, bad)).toMatchObject({
        ok: false,
        restoreResidue: 'unsafe',
      });
    // A repository elsewhere still scans.
    expect((await diagnoseBackup(verifier(), repo)).ok).toBe(true);
  },
);

/** Stable fingerprint of a whole tree: names, kinds, sizes, link counts, modes
 *  and mtime. Reading a file updates atime but not mtime, so mtime is safe to
 *  include and catches a same-size overwrite that size alone would miss. */
async function fingerprint(dir: string) {
  const entries: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const name of (await fs.readdir(current)).sort()) {
      const p = path.join(current, name);
      const stat = await fs.lstat(p);
      entries.push(
        `${p.slice(dir.length)} ${
          stat.isDirectory() ? 'd' : stat.isFile() ? 'f' : 'l'
        } ${stat.size} ${stat.nlink} ${stat.mode} ${stat.mtimeMs}`,
      );
      if (stat.isDirectory()) await walk(p);
    }
  }
  await walk(dir);
  return entries.join('\n');
}

it.skipIf(process.platform !== 'linux')(
  'says on stderr which arm stopped, and carries its own coverage statement',
  async () => {
    const { root } = await fixture();
    // The repository path is derived from --from, so naming the fixture root as
    // the repository exercises the publication arm's disclosure rather than the
    // restore arm's, which the other cases already pin.
    const refused = await withStderr(() => diagnoseBackup(verifier(), root));
    expect(refused.value.publicationResidue).toBe('unsafe');
    expect(refused.value.ok).toBe(false);
    expect(refused.errors).toBe(
      'Backup publication residue scan refused its root.\n',
    );
    // The user documents name `scope` as the authority on what the residue arms
    // cover, so it has to keep naming every arm value and count a consumer can
    // meet. This pins the vocabulary, not the prose's accuracy — a sentence
    // reversed in meaning would still contain these tokens.
    for (const field of [
      'publicationResidue',
      'restoreResidue',
      'candidates',
      'orphanCandidates',
      'incompleteMarkers',
      'unsupported-oss',
      'unsupported-platform',
      'not-requested',
      'unsafe',
      'incomplete',
      '"unknown"',
      '--restore-parent',
      'Linux',
      'OSS',
      'safe deletion',
    ])
      expect(refused.value.scope).toContain(field);
  },
);

it.skipIf(process.platform !== 'linux')(
  'changes nothing anywhere in the tree while reporting residue',
  async () => {
    const { root, repo, create, doctor } = await fixture();
    await create();
    const parent = path.join(root, 'parent');
    await fs.mkdir(parent);
    const staging = await fs.mkdtemp(path.join(parent, restoreStagingPrefix));
    await fs.writeFile(path.join(staging, restoreMarker), 'interrupted');
    await fs.writeFile(
      path.join(repo, 'snapshots', `.pending-${'0'.repeat(36)}`),
      'staged',
    );
    const before = await fingerprint(root);
    await doctor();
    await doctor('--restore-parent', parent);
    // root is the stubbed HOME, so the scan refuses it: a verdict, not a throw.
    expect(await doctor('--restore-parent', root)).toMatchObject({
      ok: false,
      restoreResidue: 'unsafe',
    });
    expect(await fingerprint(root)).toBe(before);
  },
);

it('rejects a relative --restore-parent before reading the repository', async () => {
  const { doctor } = await fixture();
  // The name promises ordering, so assert it: moving this check after the
  // verification pass would keep the message identical and the test green.
  const list = vi.spyOn(DirectoryBackupStorage.prototype, 'list');
  await expect(doctor('--restore-parent', 'parent')).rejects.toThrow(
    /^Backup failed to validate --restore-parent\. \(Path must be absolute and contain no "\.\." segments: parent\)$/,
  );
  expect(list).not.toHaveBeenCalled();
});

it('asks for a single --restore-parent', async () => {
  const { doctor } = await fixture();
  const list = vi.spyOn(DirectoryBackupStorage.prototype, 'list');
  await expect(
    doctor('--restore-parent', '/tmp/a', '--restore-parent', '/tmp/b'),
  ).rejects.toThrow(
    /^Backup failed to validate --restore-parent\. \(pass --restore-parent once\.\)$/,
  );
  expect(list).not.toHaveBeenCalled();
});

it('names a restore parent that has not been created yet', async () => {
  // A fresh restore host has no parent directory yet, so this is the most
  // likely unusable argument; it must read as advice, not as Node's errno.
  const { root, key, doctor } = await fixture();
  const list = vi.spyOn(DirectoryBackupStorage.prototype, 'list');
  await expect(
    doctor('--restore-parent', path.join(root, 'not-created')),
  ).rejects.toThrow(
    /^Backup failed to validate --restore-parent\. \(Restore parent must be an existing directory: /,
  );
  expect(list).not.toHaveBeenCalled();
  // A file is not a directory either, and says so the same way.
  await expect(doctor('--restore-parent', key)).rejects.toThrow(
    /Restore parent must be an existing directory: /,
  );
  // A dangling symlink names nothing that exists, so it gets the same message
  // rather than the canonical-path one reserved for a live link.
  const dangling = path.join(root, 'dangling');
  await fs.symlink(path.join(root, 'never'), dangling);
  await expect(doctor('--restore-parent', dangling)).rejects.toThrow(
    /Restore parent must be an existing directory: /,
  );
  // A path the system cannot even name is not a shape the operator can fix by
  // creating a directory: lstat fails with ENAMETOOLONG, which must fall
  // through to the errno rather than be reported as "does not exist".
  const tooLong = path.join(root, 'a'.repeat(5000));
  await expect(doctor('--restore-parent', tooLong)).rejects.toThrow(
    /name too long|ENAMETOOLONG/,
  );
  await expect(doctor('--restore-parent', tooLong)).rejects.not.toThrow(
    /Restore parent must be an existing directory/,
  );
});

it('names which segment resolved when a restore parent ancestor is a symlink', async () => {
  // outsideRoots runs before the canonical-self check, so an ancestor link
  // still gets the message that identifies the segment, rather than a message
  // about the argument itself.
  const { root, doctor } = await fixture();
  const inner = path.join(root, 'parent', 'inner');
  await fs.mkdir(inner, { recursive: true });
  await fs.symlink(root, path.join(root, 'aliasdir'));
  await expect(
    doctor('--restore-parent', path.join(root, 'aliasdir', 'parent', 'inner')),
  ).rejects.toThrow(
    /Parent directory resolves through a symlink rather than a canonical path: /,
  );
});

it.skipIf(process.platform !== 'linux')(
  'recognizes every staging name storage accepts, at every publication layer',
  async () => {
    const { repo, create, doctor } = await fixture();
    const { snapshotId } = await create();
    const dir = path.join(repo, 'objects', snapshotId);
    const [block] = (await fs.readdir(dir)).sort();
    // Storage tolerates nlink=2 while a sibling staging name points at the same
    // inode, so a residue pattern narrower than storage's would call that
    // state healthy forever.
    const loose = path.join(dir, `.pending-${'0'.repeat(36)}`);
    await fs.link(path.join(dir, block), loose);
    expect(await doctor()).toMatchObject({
      ok: false,
      integrity: 'verified',
      verified: 1,
      publicationResidue: { candidates: 1, orphanCandidates: 0 },
    });
    await fs.unlink(loose);
    // A staging name directly under objects/ is residue too.
    const nested = path.join(repo, 'objects', `.pending-${'f'.repeat(36)}`);
    await fs.writeFile(nested, 'staged');
    expect((await doctor()).publicationResidue).toMatchObject({
      candidates: 1,
    });
    await fs.unlink(nested);
    expect((await doctor()).publicationResidue).toMatchObject({
      candidates: 0,
    });
    // The repository directory is never a refused root.
    expect(
      (await doctor('--restore-parent', repo)).restoreResidue,
    ).toMatchObject({
      candidates: 0,
    });
  },
);

it('reports a corrupt snapshot without certifying the repository', async () => {
  // No platform gate: snapshot verification is promised on every platform, so
  // the macOS and Windows lanes must see it fail closed too.
  const { repo, home, create, doctor } = await fixture();
  await fs.writeFile(path.join(home, 'QWEN.md'), Buffer.alloc(5 * 1024 * 1024));
  await create();
  await create();
  const [bad, good] = (await fs.readdir(path.join(repo, 'objects'))).sort();
  const objects = path.join(repo, 'objects', bad);
  const last: string[] = [];
  for (const name of await fs.readdir(objects)) {
    const file = path.join(objects, name);
    const { size } = await fs.stat(file);
    if (size > 1024 * 1024 && size < 2 * 1024 * 1024) last.push(file);
  }
  expect(last).toHaveLength(1);
  await fs.truncate(last[0], 1);
  const corrupt = '1'.repeat(32);
  const manifest = (id: string) => path.join(repo, 'snapshots', `${id}.enc`);
  await fs.writeFile(manifest(corrupt), 'private text');
  const report = await doctor();
  expect(report).toMatchObject({
    ok: false,
    integrity: 'failed',
    verified: 1,
    failedSnapshotIds: [bad, corrupt].sort(),
    applicationRestart: 'not-checked',
    restoreResidue: 'not-requested',
  });
  expect(process.exitCode).toBe(1);
  expect((await fs.stat(last[0])).size).toBe(1);
  expect(await fs.readFile(manifest(good), 'utf8')).not.toBe('private text');
  expect(JSON.stringify(report)).not.toContain('private text');
});

it.skipIf(process.platform !== 'linux')(
  'keeps enumerating past a manifest that is a symlink',
  async () => {
    const { repo, home, create, doctor } = await fixture();
    await fs.writeFile(
      path.join(home, 'QWEN.md'),
      Buffer.alloc(5 * 1024 * 1024),
    );
    await create();
    const [only] = (await fs.readdir(path.join(repo, 'objects'))).sort();
    const linked = '0'.repeat(32);
    const corrupt = '1'.repeat(32);
    const manifest = (id: string) => path.join(repo, 'snapshots', `${id}.enc`);
    await fs.symlink(manifest(only), manifest(linked));
    await fs.writeFile(manifest(corrupt), 'private text');
    expect(await doctor()).toMatchObject({
      ok: false,
      integrity: 'failed',
      verified: 1,
      failedSnapshotIds: [corrupt, linked].sort(),
    });
    // Enumeration survived a linked manifest, and nothing was repaired.
    expect(await fs.readlink(manifest(linked))).toBe(manifest(only));
  },
);

it.skipIf(process.platform !== 'linux')(
  'limits residue hints to explicit directories without following links or removing files',
  async () => {
    const { root, repo, create, doctor } = await fixture();
    await create();
    const parent = path.join(root, 'parent');
    await fs.mkdir(parent);
    const check = (dir: string) => doctor('--restore-parent', dir);
    expect(await doctor()).toMatchObject({
      ok: true,
      restoreResidue: 'not-requested',
    });
    // The exit code is the command's contract for scripts and CI gates, so it
    // is pinned in the clean direction too: an unconditional failure would
    // keep every other assertion here green.
    expect(process.exitCode ?? 0).toBe(0);
    // A clean parent passes the restore arm, and a harmless spelling of the
    // same directory must not fail the whole diagnosis.
    for (const dir of [parent, `${parent}/`, `${parent}//`, `${parent}/.`]) {
      expect(await check(dir)).toMatchObject({
        ok: true,
        restoreResidue: { candidates: 0, incompleteMarkers: 0 },
      });
      expect(process.exitCode ?? 0).toBe(0);
    }
    // Created the way a real restore creates it, so the doctor's pattern is
    // pinned to Node's suffix and to the producer's prefix, not to a literal.
    const staging = await fs.mkdtemp(path.join(parent, restoreStagingPrefix));
    const marker = path.join(staging, restoreMarker);
    await fs.writeFile(marker, 'secret destination');
    // A staging directory with no marker is still residue, just less far gone.
    const fresh = await fs.mkdtemp(path.join(parent, restoreStagingPrefix));
    const pending = path.join(
      repo,
      'snapshots',
      '.pending-12345678-abcd-4567-8901-123456789abc',
    );
    await fs.writeFile(pending, 'pending');
    expect(await check(parent)).toMatchObject({
      ok: false,
      integrity: 'verified',
      publicationResidue: { candidates: 1 },
      restoreResidue: { candidates: 2, incompleteMarkers: 1 },
    });
    expect(await fs.readFile(marker, 'utf8')).toBe('secret destination');
    expect(await fs.readFile(pending, 'utf8')).toBe('pending');
    expect(await fs.readdir(fresh)).toEqual([]);
    // A refused root is an operator mistake ('unsafe'), distinct from a scan
    // that could not finish ('incomplete'), even though both fail closed. Each
    // also says so on stderr, because the JSON cannot carry a reason.
    const refused = await withStderr(() => check(root));
    expect(refused.value.restoreResidue).toBe('unsafe');
    expect(refused.errors).toBe(
      'Backup restore parent residue scan refused its root.\n',
    );
    // A residue-shaped symlink is counted, not descended into: aborting here
    // would discard every count this scan already made.
    await fs.symlink(
      staging,
      path.join(parent, `${restoreStagingPrefix}def456`),
    );
    expect((await check(parent)).restoreResidue).toEqual({
      candidates: 3,
      incompleteMarkers: 1,
    });
    // An intermediate symlinked component is a scan that genuinely cannot
    // finish, so it keeps the "incomplete" label and its stderr line. The
    // command layer refuses that argument first, so this drives the module.
    await fs.symlink(root, path.join(root, 'aliasdir'));
    const unfinished = await withStderr(() =>
      diagnoseBackup(verifier(), repo, path.join(root, 'aliasdir', 'parent')),
    );
    expect(unfinished.value.restoreResidue).toBe('incomplete');
    expect(unfinished.errors).toBe(
      'Backup restore parent residue scan did not finish.\n',
    );
    await fs.symlink(parent, path.join(root, 'alias'));
    // A symlinked root is an argument to fix: refused by the command layer with
    // a message, and "unsafe" rather than "incomplete" at the module boundary.
    await expect(check(path.join(root, 'alias'))).rejects.toThrow(
      /Restore parent must be a canonical path without symlinks: /,
    );
    expect(
      (await diagnoseBackup(verifier(), repo, path.join(root, 'alias')))
        .restoreResidue,
    ).toBe('unsafe');
  },
);
