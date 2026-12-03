/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonLinkGrant,
  createDaemonLinkGrantAuthenticator,
  daemonLinkGrantsPath,
  readDaemonLinkGrants,
  revokeDaemonLinkGrant,
} from './daemon-link-grants.js';

vi.mock('../utils/stdioHelpers.js', () => ({ writeStderrLine: vi.fn() }));

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-link-grants-'));
  vi.stubEnv('QWEN_HOME', home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

describe('daemon link grants', () => {
  it('stores only the hash of a 256-bit secret, in a file only the owner can read', async () => {
    const { grant, secret } = await createDaemonLinkGrant('devbox');
    expect(Buffer.from(secret, 'base64url')).toHaveLength(32);
    const text = await fs.readFile(daemonLinkGrantsPath(), 'utf8');
    expect(text).not.toContain(secret);
    expect(text).toContain(grant.secretHash);
    if (process.platform !== 'win32') {
      expect((await fs.stat(daemonLinkGrantsPath())).mode & 0o777).toBe(0o600);
    }
    expect(await readDaemonLinkGrants()).toEqual([grant]);
  });

  it('keeps an id as given and stores a workspace path absolute', async () => {
    const { grant } = await createDaemonLinkGrant('scoped', [
      'ws-1234',
      './repo',
    ]);
    expect(grant.workspaces).toEqual(['ws-1234', path.resolve('repo')]);
  });

  it('refuses a duplicate or malformed label', async () => {
    await createDaemonLinkGrant('devbox');
    await expect(createDaemonLinkGrant('devbox')).rejects.toThrow(
      'already exists',
    );
    await expect(createDaemonLinkGrant('-bad label')).rejects.toThrow(
      'grant label',
    );
  });

  it('matches only a live grant and sees a revocation on the next request', async () => {
    const authenticator = createDaemonLinkGrantAuthenticator();
    const { grant, secret } = await createDaemonLinkGrant('devbox');
    const other = await createDaemonLinkGrant('laptop');
    expect(await authenticator.authenticate(secret)).toEqual(grant);
    expect(await authenticator.authenticate(other.secret)).toEqual(other.grant);
    expect(await authenticator.authenticate('not-a-secret')).toBeUndefined();

    expect(await revokeDaemonLinkGrant('devbox')).toBe(true);
    expect(await revokeDaemonLinkGrant('devbox')).toBe(false);
    expect(await authenticator.authenticate(secret)).toBeUndefined();
    expect(await authenticator.authenticate(other.secret)).toEqual(other.grant);
  });

  it('matches nothing when the store is missing or unreadable', async () => {
    const authenticator = createDaemonLinkGrantAuthenticator();
    expect(await authenticator.authenticate('anything')).toBeUndefined();
    const { secret } = await createDaemonLinkGrant('devbox');
    await fs.writeFile(daemonLinkGrantsPath(), '{"schemaVersion": 2}');
    expect(await authenticator.authenticate(secret)).toBeUndefined();
    await expect(readDaemonLinkGrants()).rejects.toThrow('not a valid');
  });
});
