/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, renameSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/atomicFileWrite';
import {
  createDaemonLinkGrant,
  createDaemonLinkGrantAuthenticator,
  daemonLinkGrantsPath,
  readDaemonLinkGrants,
  revokeDaemonLinkGrant,
  sessionTransferGrantsPath,
} from './daemon-link-grants.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/atomicFileWrite', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/qwen-code-core/atomicFileWrite')
    >();
  return { ...actual, atomicWriteFileSync: vi.fn(actual.atomicWriteFileSync) };
});

let home: string;
let filePath: string;
const daemon = {
  port: 4170,
  hostname: '127.0.0.1',
  primaryWorkspace: '/workspace',
};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-link-grants-'));
  vi.stubEnv('QWEN_HOME', home);
  vi.stubEnv('QWEN_RUNTIME_DIR', undefined);
  filePath = daemonLinkGrantsPath(daemon);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

describe('daemon link grants', () => {
  it('stores only the hash of a 256-bit secret, in a file only the owner can read', async () => {
    const { grant, secret } = await createDaemonLinkGrant(filePath, 'devbox');
    expect(Buffer.from(secret, 'base64url')).toHaveLength(32);
    const text = await fs.readFile(filePath, 'utf8');
    expect(text).not.toContain(secret);
    expect(text).toContain(grant.secretHash);
    if (process.platform !== 'win32') {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    }
    expect(await readDaemonLinkGrants(filePath)).toEqual([grant]);
  });

  it('keeps grants for transfers and sub-sessions independent on the same daemon', async () => {
    const transfers = sessionTransferGrantsPath(daemon);
    const linked = await createDaemonLinkGrant(filePath, 'peer');
    const scoped = await createDaemonLinkGrant(transfers, 'peer', [
      '0123456789abcdef',
    ]);
    const subSessions = createDaemonLinkGrantAuthenticator(() => filePath);
    const receiver = createDaemonLinkGrantAuthenticator(() => transfers);
    expect(await subSessions.authenticate(scoped.secret)).toBeUndefined();
    expect(await receiver.authenticate(linked.secret)).toBeUndefined();
    expect(await receiver.authenticate(scoped.secret)).toEqual(scoped.grant);
    await revokeDaemonLinkGrant(transfers, 'peer');
    expect(receiver.currentGrant(scoped.grant)).toBeUndefined();
    expect(subSessions.currentGrant(linked.grant)).toEqual(linked.grant);
  });

  it('stores a workspace id or its canonical path at issuance', async () => {
    const repo = path.join(home, 'repo');
    const other = path.join(home, 'other');
    const alias = path.join(home, 'current');
    await fs.mkdir(repo);
    await fs.mkdir(other);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(repo, alias, linkType);
    const { grant, secret } = await createDaemonLinkGrant(filePath, 'scoped', [
      '0123456789abcdef',
      alias,
    ]);
    await fs.unlink(alias);
    await fs.symlink(other, alias, linkType);
    const authenticator = createDaemonLinkGrantAuthenticator(() => filePath);
    expect((await authenticator.authenticate(secret))?.workspaces).toEqual([
      '0123456789abcdef',
      await fs.realpath(repo),
    ]);
    expect(authenticator.currentGrant(grant)).toEqual(grant);
  });

  it('refuses a duplicate or malformed label', async () => {
    await createDaemonLinkGrant(filePath, 'devbox');
    await expect(createDaemonLinkGrant(filePath, 'devbox')).rejects.toThrow(
      'already exists',
    );
    await expect(createDaemonLinkGrant(filePath, '-bad label')).rejects.toThrow(
      'grant label',
    );
  });

  it('matches only a live grant and sees a revocation on the next request', async () => {
    const authenticator = createDaemonLinkGrantAuthenticator(() => filePath);
    const { grant, secret } = await createDaemonLinkGrant(filePath, 'devbox');
    const other = await createDaemonLinkGrant(filePath, 'laptop');
    expect(await authenticator.authenticate(secret)).toEqual(grant);
    expect(await authenticator.authenticate(other.secret)).toEqual(other.grant);
    expect(await authenticator.authenticate('not-a-secret')).toBeUndefined();

    expect(await revokeDaemonLinkGrant(filePath, 'devbox')).toBe(true);
    expect(authenticator.currentGrant(grant)).toBeUndefined();
    expect(await revokeDaemonLinkGrant(filePath, 'devbox')).toBe(false);
    expect(await authenticator.authenticate(secret)).toBeUndefined();
    expect(await authenticator.authenticate(other.secret)).toEqual(other.grant);
  });

  it('preserves concurrent grants and revocations in the same store', async () => {
    await createDaemonLinkGrant(filePath, 'old');
    const [first, revoked, second] = await Promise.all([
      createDaemonLinkGrant(filePath, 'first'),
      revokeDaemonLinkGrant(filePath, 'old'),
      createDaemonLinkGrant(filePath, 'second'),
    ]);
    expect(revoked).toBe(true);
    expect(await readDaemonLinkGrants(filePath)).toEqual(
      expect.arrayContaining([first.grant, second.grant]),
    );
    expect(await readDaemonLinkGrants(filePath)).toHaveLength(2);
  });

  it('can write after recovering an abandoned lock', async () => {
    const lockPath = `${filePath}.lock`;
    await fs.mkdir(lockPath, { recursive: true });
    const oldTime = new Date(Date.now() - 30_000);
    await fs.utimes(lockPath, oldTime, oldTime);

    const { grant } = await createDaemonLinkGrant(filePath, 'next');
    expect(await readDaemonLinkGrants(filePath)).toEqual([grant]);
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['expired', 'replaced'] as const)(
    'keeps the stored grants unchanged when the commit lock has %s',
    async (lockState) => {
      const { grant } = await createDaemonLinkGrant(filePath, 'original');
      const actual = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/atomicFileWrite')
      >('@qwen-code/qwen-code-core/atomicFileWrite');
      const lockPath = `${filePath}.lock`;
      vi.mocked(atomicWriteFileSync).mockImplementationOnce(
        (target, value, options) => {
          if (lockState === 'replaced') {
            renameSync(lockPath, `${lockPath}.old`);
            mkdirSync(lockPath);
          }
          actual.atomicWriteFileSync(target, value, {
            ...options,
            assertCanCommit: () => {
              const now = Date.now();
              const clock =
                lockState === 'expired'
                  ? vi.spyOn(Date, 'now').mockReturnValue(now + 15_000)
                  : undefined;
              try {
                options?.assertCanCommit?.();
              } finally {
                clock?.mockRestore();
              }
            },
          });
        },
      );

      await expect(createDaemonLinkGrant(filePath, 'next')).rejects.toThrow(
        'file lock expired',
      );
      expect(await readDaemonLinkGrants(filePath)).toEqual([grant]);
      if (lockState === 'replaced') {
        expect((await fs.stat(lockPath)).isDirectory()).toBe(true);
      }
    },
  );

  it('keeps grants in the selected daemon namespace under a shared home', async () => {
    const { secret } = await createDaemonLinkGrant(filePath, 'devbox');
    const anotherPort = daemonLinkGrantsPath({ ...daemon, port: 4171 });
    const anotherWorkspace = daemonLinkGrantsPath({
      ...daemon,
      primaryWorkspace: '/other-workspace',
    });
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(home, 'other-runtime'));
    const anotherRuntime = daemonLinkGrantsPath(daemon);
    for (const target of [anotherPort, anotherWorkspace, anotherRuntime]) {
      const authenticator = createDaemonLinkGrantAuthenticator(() => target);
      expect(await authenticator.authenticate(secret)).toBeUndefined();
    }
    const original = createDaemonLinkGrantAuthenticator(() => filePath);
    expect(await original.authenticate(secret)).toMatchObject({
      label: 'devbox',
    });
  });

  it('matches nothing when the store is missing or unreadable', async () => {
    const authenticator = createDaemonLinkGrantAuthenticator(() => filePath);
    expect(await authenticator.authenticate('anything')).toBeUndefined();
    const { grant, secret } = await createDaemonLinkGrant(filePath, 'devbox');
    await fs.writeFile(filePath, '{"schemaVersion": 2}');
    expect(await authenticator.authenticate(secret)).toBeUndefined();
    expect(authenticator.currentGrant(grant)).toBeUndefined();
    await expect(readDaemonLinkGrants(filePath)).rejects.toThrow('not a valid');
  });
});
