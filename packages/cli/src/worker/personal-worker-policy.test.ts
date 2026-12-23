/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertPersonalWorkerShellTransportSecure,
  canonicalizeAllowedRoots,
  deletePersonalWorkerConfig,
  evaluateDirectoryAccess,
  loadPersonalWorkerConfig,
  normalizeServerUrl,
  savePersonalWorkerConfig,
  verifyContainedDirectory,
  type PersonalWorkerConfig,
} from './personal-worker-policy.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(dir);
  return dir;
}

describe('personal-worker-policy', () => {
  it('enforces HTTPS for non-loopback servers while allowing loopback HTTP', () => {
    expect(normalizeServerUrl('https://gateway.example.com/')).toBe(
      'https://gateway.example.com',
    );
    expect(normalizeServerUrl('http://127.0.0.1:8080/')).toBe(
      'http://127.0.0.1:8080',
    );
    expect(() => normalizeServerUrl('http://gateway.example.com')).toThrow(
      /Refusing plaintext http/,
    );
    expect(normalizeServerUrl('http://gateway.example.com', true)).toBe(
      'http://gateway.example.com',
    );
    expect(() =>
      normalizeServerUrl('https://user:pass@gateway.example.com'),
    ).toThrow(/credentials/);
    expect(() =>
      assertPersonalWorkerShellTransportSecure(
        'http://gateway.example.com',
        true,
      ),
    ).toThrow(/Shell execution requires HTTPS/);
    expect(() =>
      assertPersonalWorkerShellTransportSecure('http://127.0.0.1:8080', true),
    ).not.toThrow();
  });

  it('rejects broad roots unless explicitly opted in', async () => {
    const sub = await makeTempDir('qwen-pw-root-');
    expect(await canonicalizeAllowedRoots([sub])).toEqual([sub]);
    await expect(
      canonicalizeAllowedRoots([path.parse(sub).root]),
    ).rejects.toThrow(/Refusing to authorize broad root/);
    await expect(canonicalizeAllowedRoots([os.homedir()])).rejects.toThrow(
      /Refusing to authorize broad root/,
    );
  });

  it('blocks parent traversal, relative paths, outside directories, and symlink escapes', async () => {
    const allowedRoot = await makeTempDir('qwen-pw-allowed-');
    const outsideDir = await makeTempDir('qwen-pw-outside-');
    const insideChild = path.join(allowedRoot, 'repo');
    await fs.mkdir(insideChild);

    // Valid directory inside allowedRoot.
    const ok = await evaluateDirectoryAccess(insideChild, [allowedRoot]);
    expect(ok).toEqual({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: insideChild,
    });

    // Relative path rejected.
    expect(await evaluateDirectoryAccess('repo', [allowedRoot])).toMatchObject({
      allowed: false,
      reason: 'invalid_path',
    });

    // Parent traversal rejected even if resolving back inside.
    expect(
      await evaluateDirectoryAccess(`${insideChild}/../repo`, [allowedRoot]),
    ).toMatchObject({ allowed: false, reason: 'invalid_path' });

    // Parent traversal outside root rejected.
    expect(
      await evaluateDirectoryAccess(
        `${allowedRoot}/../${path.basename(outsideDir)}`,
        [allowedRoot],
      ),
    ).toMatchObject({ allowed: false, reason: 'invalid_path' });

    // Outside existing vs missing paths return byte-identical opaque responses (no existence oracle).
    const opaqueOutside = {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'outside_allowed_roots',
    };
    expect(await evaluateDirectoryAccess(outsideDir, [allowedRoot])).toEqual(
      opaqueOutside,
    );
    expect(
      await evaluateDirectoryAccess(`${outsideDir}-nonexistent`, [allowedRoot]),
    ).toEqual(opaqueOutside);

    // Ordinary missing child inside allowedRoot still reports path_not_found.
    expect(
      await evaluateDirectoryAccess(path.join(allowedRoot, 'missing-child'), [
        allowedRoot,
      ]),
    ).toEqual({
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'path_not_found',
    });

    // Control characters / NUL rejected.
    expect(
      await evaluateDirectoryAccess(`${insideChild}\0`, [allowedRoot]),
    ).toMatchObject({ allowed: false, reason: 'invalid_path' });

    if (process.platform !== 'win32') {
      const escapeLink = path.join(allowedRoot, 'escape-link');
      const danglingLink = path.join(allowedRoot, 'dangling-link');
      await fs.symlink(outsideDir, escapeLink);
      await fs.symlink(`${outsideDir}-missing`, danglingLink);
      expect(await evaluateDirectoryAccess(escapeLink, [allowedRoot])).toEqual(
        opaqueOutside,
      );
      expect(
        await evaluateDirectoryAccess(danglingLink, [allowedRoot]),
      ).toEqual(opaqueOutside);
      expect(
        await evaluateDirectoryAccess(path.join(escapeLink, 'nested-missing'), [
          allowedRoot,
        ]),
      ).toEqual(opaqueOutside);
      expect(
        await evaluateDirectoryAccess(
          path.join(danglingLink, 'nested-missing'),
          [allowedRoot],
        ),
      ).toEqual(opaqueOutside);
      expect(
        await verifyContainedDirectory(escapeLink, allowedRoot),
      ).toBeNull();
    }

    expect(await verifyContainedDirectory(insideChild, allowedRoot)).toBe(
      insideChild,
    );
    expect(await verifyContainedDirectory(outsideDir, allowedRoot)).toBeNull();
  });

  it('persists device config with 0600 permissions and loads/deletes cleanly', async () => {
    const dir = await makeTempDir('qwen-pw-cfg-');
    const configPath = path.join(dir, 'nested', 'personal-worker.json');
    const config: PersonalWorkerConfig = {
      version: 1,
      serverUrl: 'https://gateway.example.com',
      nodeId: 'pw_node_1',
      deviceToken: 'qpw_secret_token_never_logged',
      displayName: 'Dev Laptop',
      allowedRoots: [dir],
      allowShell: true,
    };

    await savePersonalWorkerConfig(config, configPath);
    if (process.platform !== 'win32') {
      const stat = await fs.stat(configPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const loaded = await loadPersonalWorkerConfig(configPath);
    expect(loaded).toEqual(config);

    expect(await deletePersonalWorkerConfig(configPath)).toBe(true);
    expect(await loadPersonalWorkerConfig(configPath)).toBeNull();
    expect(await deletePersonalWorkerConfig(configPath)).toBe(false);
  });
});
