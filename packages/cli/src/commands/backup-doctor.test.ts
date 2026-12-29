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
import {
  restoreMarker,
  restoreStaging,
  restoreStagingPrefix,
} from './backup-restore.js';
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
      publication: { candidates: 0, orphanCandidates: 2 },
    });
    expect(process.exitCode).toBe(1);
    const broken = `${'e'.repeat(32)}.enc`;
    await fs.writeFile(path.join(repo, 'snapshots', broken), 'broken');
    expect(await doctor()).toMatchObject({
      verified: 1,
      failedSnapshotIds: ['e'.repeat(32)],
      publication: { orphanCandidates: 1 },
    });
    const temp = path.join(
      dir('a'),
      '.pending-12345678-abcd-4567-8901-123456789abc',
    );
    await fs.writeFile(temp, 'active');
    expect((await doctor()).publication).toMatchObject({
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
    const key = `snapshots/${snapshotId}.enc`;
    await fs.cp(
      path.join(repo, 'objects', snapshotId),
      path.join(repo, 'objects', 'a'.repeat(32)),
      { recursive: true },
    );
    vi.spyOn(DirectoryBackupStorage.prototype, 'list')
      .mockResolvedValueOnce({ keys: [key], nextCursor: key })
      .mockRejectedValueOnce(new Error('incomplete'));
    const { value, errors } = await withStderr(() => doctor());
    expect(value).toMatchObject({
      ok: false,
      verified: 1,
      integrity: 'incomplete',
      publication: { orphanCandidates: 'unknown' },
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
        publication: 'unsupported-platform',
        restore: 'unsupported-platform',
      });
      // An unusable root is refused identically on every platform, so a bad
      // argument cannot exit 0 just because the scan is unavailable here.
      expect(await diagnoseBackup(verifier(), repo, '/')).toMatchObject({
        ok: false,
        restore: 'unsafe',
      });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  }
});

it.skipIf(process.platform !== 'linux')(
  'scans a repository elsewhere when HOME does not exist',
  async () => {
    const { root, repo } = await fixture();
    expect((await diagnoseBackup(verifier(), repo)).ok).toBe(true);
    vi.stubEnv('HOME', path.join(root, 'no-such-home'));
    expect(await diagnoseBackup(verifier(), repo)).toMatchObject({
      ok: true,
      publication: { candidates: 0, orphanCandidates: 0 },
    });
  },
);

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
      publication: { candidates: 0, orphanCandidates: 0 },
    });
  },
);

it.skipIf(process.platform !== 'linux')(
  'does not resolve a missing or relative HOME against the working directory',
  async () => {
    const { root, repo } = await fixture();
    const parent = path.join(root, 'parent');
    await fs.mkdir(parent);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      // HOME="" is falsy, so only the absoluteness check below can stop
      // resolve() from turning it into the working directory; HOME="parent"
      // would resolve onto the very directory the operator named.
      for (const home of ['', 'parent', './parent']) {
        vi.stubEnv('HOME', home);
        expect(await diagnoseBackup(verifier(), repo, parent)).toMatchObject({
          ok: true,
          restore: { candidates: 0 },
        });
      }
      // A real absolute HOME is still refused by spelling.
      vi.stubEnv('HOME', parent);
      expect(await diagnoseBackup(verifier(), repo, parent)).toMatchObject({
        ok: false,
        restore: 'unsafe',
      });
    } finally {
      cwd.mockRestore();
    }
  },
);

it.skipIf(process.platform !== 'linux')(
  'reports only the counts each scan could have produced',
  async () => {
    const { repo, root } = await fixture();
    const parent = path.join(root, 'parent');
    await fs.mkdir(parent);
    const publication = (await diagnoseBackup(verifier(), repo, parent))
      .publication;
    const restore = (await diagnoseBackup(verifier(), repo, parent)).restore;
    // An INCOMPLETE marker can only sit inside a restore staging directory,
    // and an orphan directory only inside a repository's objects/ layer.
    expect(publication).toEqual({ candidates: 0, orphanCandidates: 0 });
    expect(restore).toEqual({ candidates: 0, incompleteMarkers: 0 });
  },
);

it.skipIf(process.platform !== 'linux')(
  'refuses a root that is not an absolute canonical path',
  async () => {
    const { root, repo } = await fixture();
    // Built by concatenation: path.join() would normalize ".." away and the
    // scanner would never see a parent-directory segment.
    for (const bad of ['parent', `${root}/a/../parent`])
      expect(await diagnoseBackup(verifier(), repo, bad)).toMatchObject({
        ok: false,
        restore: 'unsafe',
      });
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

it.skipIf(process.platform !== 'linux')(
  'recognizes every staging name storage accepts, and keeps a refused root distinct',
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
      publication: { candidates: 1, orphanCandidates: 0 },
    });
    await fs.unlink(loose);
    // A staging name directly under objects/ is residue too.
    const nested = path.join(repo, 'objects', `.pending-${'f'.repeat(36)}`);
    await fs.writeFile(nested, 'staged');
    expect((await doctor()).publication).toMatchObject({ candidates: 1 });
    await fs.unlink(nested);
    expect((await doctor()).publication).toMatchObject({ candidates: 0 });
    // The repository directory is never a refused root.
    expect((await doctor('--restore-parent', repo)).restore).toMatchObject({
      candidates: 0,
    });
  },
);

it.skipIf(process.platform !== 'linux')(
  'refuses the home directory by spelling even when it cannot be resolved',
  async () => {
    const { root, repo } = await fixture();
    const missing = path.join(root, 'no-such-home');
    vi.stubEnv('HOME', missing);
    expect(await diagnoseBackup(verifier(), repo, missing)).toMatchObject({
      ok: false,
      integrity: 'verified',
      restore: 'unsafe',
    });
    // A repository elsewhere still scans.
    expect((await diagnoseBackup(verifier(), repo)).ok).toBe(true);
  },
);

it.skipIf(process.platform !== 'linux')(
  'continues past linked and corrupt manifests and detects a damaged last block',
  async () => {
    const { repo, home, create, doctor } = await fixture();
    await fs.writeFile(
      path.join(home, 'QWEN.md'),
      Buffer.alloc(5 * 1024 * 1024),
    );
    await create();
    await create();
    const [bad, good] = (await fs.readdir(path.join(repo, 'objects'))).sort();
    const objects = path.join(repo, 'objects', bad);
    const blocks = await fs.readdir(objects);
    const last = [];
    for (const name of blocks) {
      const file = path.join(objects, name);
      const { size } = await fs.stat(file);
      if (size > 1024 * 1024 && size < 2 * 1024 * 1024) last.push(file);
    }
    expect(last).toHaveLength(1);
    await fs.truncate(last[0], 1);
    const linked = '0'.repeat(32);
    const corrupt = '1'.repeat(32);
    const manifest = (id: string) => path.join(repo, 'snapshots', `${id}.enc`);
    await fs.symlink(manifest(good), manifest(linked));
    await fs.writeFile(manifest(corrupt), 'private text');
    const report = await doctor();
    expect(report).toMatchObject({
      ok: false,
      integrity: 'failed',
      verified: 1,
      failedSnapshotIds: [linked, corrupt, bad].sort(),
      applicationRestart: 'not-checked',
      restore: 'not-requested',
    });
    expect(process.exitCode).toBe(1);
    expect(await fs.readlink(manifest(linked))).toBe(manifest(good));
    expect((await fs.stat(last[0])).size).toBe(1);
    expect(JSON.stringify(report)).not.toContain('private text');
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
      restore: 'not-requested',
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
        restore: { candidates: 0, incompleteMarkers: 0 },
      });
      expect(process.exitCode ?? 0).toBe(0);
    }
    // Created the way a real restore creates it, so the doctor's pattern is
    // pinned to Node's suffix and to the producer's prefix, not to a literal.
    const staging = await fs.mkdtemp(path.join(parent, restoreStagingPrefix));
    expect(restoreStaging.test(path.basename(staging))).toBe(true);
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
      publication: { candidates: 1 },
      restore: { candidates: 2, incompleteMarkers: 1 },
    });
    expect(await fs.readFile(marker, 'utf8')).toBe('secret destination');
    expect(await fs.readFile(pending, 'utf8')).toBe('pending');
    expect(await fs.readdir(fresh)).toEqual([]);
    // A refused root is an operator mistake ('unsafe'), distinct from a scan
    // that could not finish ('incomplete'), even though both fail closed. Each
    // also says so on stderr, because the JSON cannot carry a reason.
    const refused = await withStderr(() => check(root));
    expect(refused.value.restore).toBe('unsafe');
    expect(refused.errors).toBe(
      'Backup restore parent residue scan refused its root.\n',
    );
    await fs.symlink(
      staging,
      path.join(parent, `${restoreStagingPrefix}def456`),
    );
    const unfinished = await withStderr(() => check(parent));
    expect(unfinished.value.restore).toBe('incomplete');
    expect(unfinished.errors).toBe(
      'Backup restore parent residue scan did not finish.\n',
    );
    await fs.symlink(parent, path.join(root, 'alias'));
    // A symlinked start is refused by the command layer with a reason, rather
    // than reaching the scan and coming back as a bare "incomplete".
    await expect(check(path.join(root, 'alias'))).rejects.toThrow(
      /Restore parent must be a canonical path without symlinks: /,
    );
  },
);
