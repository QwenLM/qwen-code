/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addPersonalWorkerRoots,
  assertPersonalWorkerShellTransportSecure,
  canonicalizeAllowedRoots,
  deletePersonalWorkerConfig,
  evaluateDirectoryAccess,
  loadPersonalWorkerConfig,
  normalizeServerUrl,
  removePersonalWorkerRoots,
  resolvePersonalWorkerConfigPath,
  resolvePhysicalConfigPath,
  resolveRawConfigPath,
  savePersonalWorkerConfig,
  verifyContainedDirectory,
  type PersonalWorkerConfig,
} from './personal-worker-policy.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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

  it('rejects home ancestors, ~/.qwen, symlinked ~/.qwen parent, QWEN_HOME, and enforces requireAbsolute', async () => {
    const outer = await makeTempDir('qwen-pw-outer-');
    const fakeHome = path.join(outer, 'alice');
    const qwenDir = path.join(fakeHome, '.qwen');
    const nestedQwenDir = path.join(qwenDir, 'sub');
    const externalParent = await makeTempDir('qwen-pw-ext-parent-');
    const customQwenParent = await makeTempDir('qwen-pw-qwenhome-parent-');
    const customQwenHome = path.join(customQwenParent, 'qwen-state');
    const customQwenNested = path.join(customQwenHome, 'nested');
    const siblingRepo = path.join(outer, 'sibling-repo');
    await fs.mkdir(nestedQwenDir, { recursive: true });
    await fs.mkdir(customQwenNested, { recursive: true });
    await fs.mkdir(siblingRepo, { recursive: true });
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    vi.stubEnv('QWEN_HOME', customQwenHome);
    try {
      // Ancestor of home (e.g. /Users or /home) is rejected as a broad root.
      await expect(canonicalizeAllowedRoots([outer])).rejects.toThrow(
        /Refusing to authorize broad root/,
      );
      // Sibling of home is allowed.
      expect(await canonicalizeAllowedRoots([siblingRepo])).toEqual([
        siblingRepo,
      ]);

      // ~/.qwen and nested dirs are rejected as private Qwen state directories.
      await expect(canonicalizeAllowedRoots([qwenDir])).rejects.toThrow(
        /Refusing to authorize private Qwen state directory/,
      );
      await expect(canonicalizeAllowedRoots([nestedQwenDir])).rejects.toThrow(
        /Refusing to authorize private Qwen state directory/,
      );

      // QWEN_HOME, its children, and its ancestor are rejected.
      await expect(canonicalizeAllowedRoots([customQwenHome])).rejects.toThrow(
        /Refusing to authorize private Qwen state directory/,
      );
      await expect(
        canonicalizeAllowedRoots([customQwenNested]),
      ).rejects.toThrow(/Refusing to authorize private Qwen state directory/);
      await expect(
        canonicalizeAllowedRoots([customQwenParent]),
      ).rejects.toThrow(/Refusing to authorize private Qwen state directory/);

      // Parent of a symlinked ~/.qwen and symlinked ancestor of not-yet-created
      // QWEN_HOME (like macOS /tmp -> /private/tmp) are also rejected.
      if (process.platform !== 'win32') {
        const linkedTarget = path.join(externalParent, 'real-qwen');
        await fs.mkdir(linkedTarget, { recursive: true });
        await fs.rm(qwenDir, { recursive: true, force: true });
        await fs.symlink(linkedTarget, qwenDir);
        await expect(
          canonicalizeAllowedRoots([externalParent]),
        ).rejects.toThrow(/Refusing to authorize private Qwen state directory/);

        const realBase = await makeTempDir('qwen-pw-future-real-');
        const linkBase = path.join(outer, 'link-to-future-real');
        await fs.symlink(realBase, linkBase);
        vi.stubEnv('QWEN_HOME', path.join(linkBase, 'not-created', 'state'));
        await expect(canonicalizeAllowedRoots([realBase])).rejects.toThrow(
          /Refusing to authorize private Qwen state directory/,
        );
        const state = path.join(fakeHome, 'qwen', 'state');
        await fs.mkdir(state, { recursive: true });
        vi.stubEnv('HOME', fakeHome);
        vi.stubEnv('QWEN_HOME', '~\\qwen\\state');
        await expect(canonicalizeAllowedRoots([state])).rejects.toThrow(
          /private Qwen state/,
        );
        vi.stubEnv('QWEN_HOME', customQwenHome);
      }

      const allowedWithOptIn = await canonicalizeAllowedRoots(
        [customQwenHome],
        {
          allowUnsafeRoot: true,
          requireAbsolute: true,
        },
      );
      expect(allowedWithOptIn).toEqual([await fs.realpath(customQwenHome)]);

      await expect(
        canonicalizeAllowedRoots(['./relative-dir'], { requireAbsolute: true }),
      ).rejects.toThrow(/must be an absolute path/);
    } finally {
      vi.unstubAllEnvs();
      homeSpy.mockRestore();
    }
  });

  it('atomically adds and removes allowed roots while preserving credentials, 0600 permissions, and non-empty invariant', async () => {
    const base = await makeTempDir('qwen-pw-roots-');
    const rootA = path.join(base, 'repo-a');
    const rootB = path.join(base, 'repo-b');
    const rootC = path.join(base, 'repo-c');
    const fileEntry = path.join(base, 'not-a-dir.txt');
    await fs.mkdir(rootA);
    await fs.mkdir(rootB);
    await fs.mkdir(rootC);
    await fs.writeFile(fileEntry, 'hello', 'utf8');

    const configPath = path.join(base, 'personal-worker.json');
    const initial: PersonalWorkerConfig = {
      version: 1,
      serverUrl: 'http://127.0.0.1:8780',
      nodeId: 'pw_node_roots',
      deviceToken: 'qpw_keep_secret_intact',
      displayName: 'Mac Studio',
      allowedRoots: [rootA],
      allowShell: true,
    };
    await savePersonalWorkerConfig(initial, configPath);

    // Reject relative path, non-directory, and nonexistent path without mutating config.
    await expect(
      addPersonalWorkerRoots(['relative/path'], { configPath }),
    ).rejects.toThrow(/must be an absolute path/);
    await expect(
      addPersonalWorkerRoots([fileEntry], { configPath }),
    ).rejects.toThrow(/must be a directory/);
    await expect(
      addPersonalWorkerRoots([path.join(base, 'missing')], { configPath }),
    ).rejects.toThrow(/does not exist/);
    expect((await loadPersonalWorkerConfig(configPath))?.allowedRoots).toEqual([
      rootA,
    ]);

    // Add via symlink resolves to canonical path and deduplicates against existing roots.
    let targetForB = rootB;
    if (process.platform !== 'win32') {
      const linkToB = path.join(base, 'link-b');
      await fs.symlink(rootB, linkToB);
      targetForB = linkToB;
    }
    const added = await addPersonalWorkerRoots([rootA, targetForB, rootC], {
      configPath,
    });
    expect(added.added).toEqual([rootB, rootC]);
    expect(added.alreadyPresent).toEqual([rootA]);
    expect(added.allowedRoots).toEqual([rootA, rootB, rootC]);

    const afterAdd = await loadPersonalWorkerConfig(configPath);
    expect(afterAdd).toEqual({
      ...initial,
      allowedRoots: [rootA, rootB, rootC],
    });
    if (process.platform !== 'win32') {
      expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
    }

    // Remove a deleted root and an existing root (via symlink), report unknown root cleanly.
    await fs.rm(rootC, { recursive: true, force: true });
    const removed = await removePersonalWorkerRoots(
      [targetForB, rootC, path.join(base, 'unlisted')],
      { configPath },
    );
    expect(removed.removed).toEqual([rootB, rootC]);
    expect(removed.notFound).toEqual([path.join(base, 'unlisted')]);
    expect(removed.allowedRoots).toEqual([rootA]);

    // Refuse empty --config cleanly.
    await expect(
      addPersonalWorkerRoots([rootB], { configPath: '   ' }),
    ).rejects.toThrow(/--config path must be non-empty/);
    await expect(
      removePersonalWorkerRoots([rootA], { configPath: '' }),
    ).rejects.toThrow(/--config path must be non-empty/);

    // Refuse removing the last remaining root and keep config intact.
    await expect(
      removePersonalWorkerRoots([rootA], { configPath }),
    ).rejects.toThrow(/Refusing to remove the last allowed root/);
    const afterRefused = await loadPersonalWorkerConfig(configPath);
    expect(afterRefused).toEqual({
      ...initial,
      allowedRoots: [rootA],
    });
    if (process.platform !== 'win32') {
      expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
    }

    const emptyCfgDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-empty-roots-')),
    );
    try {
      const emptyCfg = path.join(emptyCfgDir, 'worker.json');
      await savePersonalWorkerConfig(
        {
          version: 1,
          serverUrl: 'http://127.0.0.1:8780',
          nodeId: 'pw_empty',
          deviceToken: 'tok_empty',
          displayName: 'Empty',
          allowedRoots: [],
          allowShell: false,
        },
        emptyCfg,
      );
      const noopRemove = await removePersonalWorkerRoots(
        [path.join(emptyCfgDir, 'not-configured')],
        { configPath: emptyCfg },
      );
      expect(noopRemove.removed).toEqual([]);
      expect(noopRemove.allowedRoots).toEqual([]);
      expect(noopRemove.notFound).toHaveLength(1);
    } finally {
      await fs.rm(emptyCfgDir, { recursive: true, force: true });
    }
  });

  it('protects a custom config file location from being included in allowed roots', async () => {
    const base = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-cfg-protect-')),
    );
    try {
      const customDir = path.join(base, 'custom-config-dir');
      const repoDir = path.join(base, 'repo');
      await fs.mkdir(customDir);
      await fs.mkdir(repoDir);
      const configPath = path.join(customDir, 'worker.json');
      await savePersonalWorkerConfig(
        {
          version: 1,
          serverUrl: 'http://127.0.0.1:8780',
          nodeId: 'pw_cfg_protect',
          deviceToken: 'tok_protect',
          displayName: 'Protect',
          allowedRoots: [repoDir],
          allowShell: false,
        },
        configPath,
      );

      await expect(
        addPersonalWorkerRoots([customDir], { configPath }),
      ).rejects.toThrow(/containing the personal worker config file/);
      await expect(
        addPersonalWorkerRoots([base], { configPath }),
      ).rejects.toThrow(/containing the personal worker config file/);
      await expect(
        canonicalizeAllowedRoots([customDir], { configPath }),
      ).rejects.toThrow(/containing the personal worker config file/);
      await expect(
        canonicalizeAllowedRoots([customDir], {
          configPath,
          allowUnsafeRoot: true,
        }),
      ).resolves.toEqual([await fs.realpath(customDir)]);

      const symlinkAlias = path.join(base, 'alias-to-config');
      await fs.symlink(customDir, symlinkAlias, 'junction');
      await expect(
        addPersonalWorkerRoots([symlinkAlias], { configPath }),
      ).rejects.toThrow(/containing the personal worker config file/);

      const added = await addPersonalWorkerRoots([repoDir], { configPath });
      expect(added.alreadyPresent).toHaveLength(1);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked config path placed inside an allowed root', async () => {
    const base = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-symlink-cfg-')),
    );
    try {
      const repo = path.join(base, 'repo');
      const outside = path.join(base, 'outside');
      await fs.mkdir(repo);
      await fs.mkdir(outside);
      const realCfg = path.join(outside, 'worker.json');
      await savePersonalWorkerConfig(
        {
          version: 1,
          serverUrl: 'http://127.0.0.1:8780',
          nodeId: 'pw_sym',
          deviceToken: 'tok_sym',
          displayName: 'Sym',
          allowedRoots: [repo],
          allowShell: false,
        },
        realCfg,
      );
      const alias = path.join(base, 'alias');
      await fs.symlink(repo, alias, 'junction');
      const linkCfg = path.join(alias, 'worker.json');
      await fs.symlink(realCfg, linkCfg);
      await expect(
        addPersonalWorkerRoots([repo], { configPath: linkCfg }),
      ).rejects.toThrow(/containing the personal worker config file/);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a config reached via directory symlink alias plus file symlink pointing outside',
    async () => {
      const base = await makeTempDir('qwen-pw-double-link-');
      const real = path.join(base, 'real');
      const realProject = path.join(real, 'project');
      const outside = path.join(base, 'outside');
      const alias = path.join(base, 'alias');
      await fs.mkdir(realProject, { recursive: true });
      await fs.mkdir(outside);
      const outsideConfig = path.join(outside, 'worker.json');
      await fs.writeFile(outsideConfig, '{"version":1}', 'utf8');
      await fs.symlink(outsideConfig, path.join(realProject, 'worker.json'));
      await fs.symlink(real, alias, 'dir');
      const aliasConfig = path.join(alias, 'project', 'worker.json');

      await expect(
        canonicalizeAllowedRoots([realProject], { configPath: aliasConfig }),
      ).rejects.toThrow(/containing the personal worker config file/);
      await expect(
        canonicalizeAllowedRoots([outside], { configPath: aliasConfig }),
      ).rejects.toThrow(/containing the personal worker config file/);
    },
  );

  it('reclaims stale locks, translates ELOCKED, and aborts compromised writes via lock options', async () => {
    const base = await makeTempDir('qwen-pw-lock-opts-');
    const root = path.join(base, 'repo-a');
    const next = path.join(base, 'repo-b');
    const third = path.join(base, 'repo-c');
    await fs.mkdir(root);
    await fs.mkdir(next);
    await fs.mkdir(third);
    const configPath = path.join(base, 'worker.json');
    await savePersonalWorkerConfig(
      {
        version: 1,
        serverUrl: 'https://gateway.example.com',
        nodeId: 'lock-opts',
        deviceToken: 'tok',
        displayName: 'Lock',
        allowedRoots: [root],
        allowShell: false,
      },
      configPath,
    );

    // A stale lock directory left by a SIGKILLed holder is reclaimed without ELOCKED.
    const lockDir = `${configPath}.lock`;
    await fs.mkdir(lockDir);
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockDir, old, old);
    await expect(
      addPersonalWorkerRoots([next], { configPath }),
    ).resolves.toMatchObject({ added: [next] });

    // ELOCKED is translated into an actionable error instead of raw library text.
    vi.spyOn(lockfile, 'lock').mockRejectedValueOnce(
      Object.assign(new Error('Lock file is already being held'), {
        code: 'ELOCKED',
      }),
    );
    await expect(
      addPersonalWorkerRoots([root], { configPath }),
    ).rejects.toThrow(/is locked by another process.*try again/);
    vi.restoreAllMocks();

    // onCompromised aborts the write signal rather than throwing from a timer.
    const originalLock = lockfile.lock;
    let lockOptions:
      | {
          stale?: number;
          retries?: { retries: number; minTimeout: number; maxTimeout: number };
          onCompromised?: (err: Error) => void;
        }
      | undefined;
    vi.spyOn(lockfile, 'lock').mockImplementationOnce(async (file, opts) => {
      lockOptions = opts as typeof lockOptions;
      const release = await originalLock(file, opts);
      opts?.onCompromised?.(
        new Error('Unable to update lock within the stale threshold'),
      );
      return release;
    });
    await expect(
      addPersonalWorkerRoots([third], { configPath }),
    ).rejects.toThrow(/Unable to update lock within the stale threshold/);
    expect(lockOptions?.onCompromised).toBeTypeOf('function');
    expect(lockOptions?.stale).toBe(10_000);
    const retryOpts = lockOptions?.retries;
    expect(retryOpts).toBeDefined();
    let totalRetryMs = 0;
    for (let i = 0; i < retryOpts!.retries; i++) {
      totalRetryMs += Math.min(
        retryOpts!.maxTimeout,
        retryOpts!.minTimeout * 2 ** i,
      );
    }
    expect(totalRetryMs).toBeGreaterThan(lockOptions?.stale ?? 10_000);
    expect((await loadPersonalWorkerConfig(configPath))?.allowedRoots).toEqual([
      root,
      next,
    ]);
  });

  it('reports a missing config even when its directory is absent', async () => {
    const base = await makeTempDir('pw-absent-');
    const configPath = path.join(base, 'absent', 'worker.json');
    await expect(
      addPersonalWorkerRoots([base], { configPath }),
    ).rejects.toThrow(/Run "qwen worker connect/);
    expect(await deletePersonalWorkerConfig(configPath)).toBe(false);
  });

  it.each(['disconnect', 'pair'])(
    'serializes %s with a pending roots write',
    async (action) => {
      const base = await makeTempDir('pw-serial-');
      const configPath = path.join(base, 'worker.json');
      const repo = path.join(base, 'repo');
      await fs.mkdir(repo);
      const config: PersonalWorkerConfig = {
        version: 1,
        serverUrl: 'https://gateway.example.com',
        nodeId: 'old',
        deviceToken: 'dummy-old',
        displayName: 'Test',
        allowedRoots: [path.join(base, 'original')],
        allowShell: false,
      };
      await savePersonalWorkerConfig(config, configPath);
      const replacement = {
        ...config,
        nodeId: 'new',
        deviceToken: 'dummy-new',
      };
      const rename = fs.rename;
      let resume!: () => void;
      const blocked = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const move = vi
        .spyOn(fs, 'rename')
        .mockImplementationOnce(async (...args) => {
          await blocked;
          await rename(...args);
        });
      const roots = addPersonalWorkerRoots([repo], { configPath });
      await vi.waitFor(() => expect(move).toHaveBeenCalled());
      const lock = vi.spyOn(lockfile, 'lock');
      const commit =
        action === 'disconnect'
          ? deletePersonalWorkerConfig(configPath)
          : savePersonalWorkerConfig(replacement, configPath);
      try {
        await vi.waitFor(() =>
          expect(lock).toHaveBeenCalledWith(configPath, expect.anything()),
        );
        expect(await loadPersonalWorkerConfig(configPath)).toEqual(config);
      } finally {
        resume();
        await Promise.all([roots, commit]);
      }
      expect(await loadPersonalWorkerConfig(configPath)).toEqual(
        action === 'disconnect' ? null : replacement,
      );
    },
  );

  it('serializes concurrent roots add calls so no root update is lost', async () => {
    const base = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-lock-')),
    );
    try {
      const r0 = path.join(base, 'r0');
      const rA = path.join(base, 'a');
      const rB = path.join(base, 'b');
      await Promise.all([fs.mkdir(r0), fs.mkdir(rA), fs.mkdir(rB)]);
      const cfg = path.join(base, 'worker.json');
      await savePersonalWorkerConfig(
        {
          version: 1,
          serverUrl: 'http://127.0.0.1:8780',
          nodeId: 'pw_lock',
          deviceToken: 'tok_lock',
          displayName: 'Lock',
          allowedRoots: [r0],
          allowShell: false,
        },
        cfg,
      );
      await Promise.all([
        addPersonalWorkerRoots([rA], { configPath: cfg }),
        addPersonalWorkerRoots([rB], { configPath: cfg }),
      ]);
      const reloaded = await loadPersonalWorkerConfig(cfg);
      expect(reloaded?.allowedRoots).toEqual(
        expect.arrayContaining([
          r0,
          await fs.realpath(rA),
          await fs.realpath(rB),
        ]),
      );
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects symlink-ancestor plus dot-dot config paths without lexical resolution split',
    async () => {
      const base = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-dotdot-')),
      );
      try {
        const realDir = path.join(base, 'real-dir');
        const sub = path.join(realDir, 'sub');
        await fs.mkdir(sub, { recursive: true });
        const realCfg = path.join(realDir, 'worker.json');
        await savePersonalWorkerConfig(
          {
            version: 1,
            serverUrl: 'http://127.0.0.1:8780',
            nodeId: 'pw_dotdot',
            deviceToken: 'tok_dotdot',
            displayName: 'DotDot',
            allowedRoots: [sub],
            allowShell: false,
          },
          realCfg,
        );
        const link = path.join(base, 'link-to-sub');
        await fs.symlink(sub, link);
        const rawCfg = `${link}/../worker.json`;
        const alias = path.join(base, 'worker-link.json');
        await fs.symlink(realCfg, alias);
        expect(
          resolvePhysicalConfigPath(`${base}/missing/../worker-link.json`),
        ).toBe(await fs.realpath(realCfg));
        await expect(
          addPersonalWorkerRoots([realDir], { configPath: rawCfg }),
        ).rejects.toThrow(/containing the personal worker config file/);
        const after = await loadPersonalWorkerConfig(realCfg);
        expect(after?.allowedRoots).toEqual([sub]);
      } finally {
        await fs.rm(base, { recursive: true, force: true });
      }
    },
  );

  it('serializes file-symlink config aliases to one lock and physical write target without losing updates', async () => {
    const base = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pw-alias-lock-'),
    );
    try {
      const realDir = path.join(base, 'real');
      await fs.mkdir(realDir);
      const realCfg = path.join(realDir, 'worker.json');
      const aliasCfg = path.join(base, 'alias.json');
      await savePersonalWorkerConfig(
        {
          version: 1,
          serverUrl: 'http://127.0.0.1:8780',
          nodeId: 'pw_alias',
          deviceToken: 'tok_alias',
          displayName: 'Alias',
          allowedRoots: [realDir],
          allowShell: false,
        },
        realCfg,
      );
      await fs.symlink(realCfg, aliasCfg);
      const dirs = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          const d = path.join(base, `proj-${i}`);
          await fs.mkdir(d);
          return d;
        }),
      );
      await Promise.all(
        dirs.map((d, i) =>
          addPersonalWorkerRoots([d], {
            configPath: i % 2 === 0 ? realCfg : aliasCfg,
          }),
        ),
      );
      const reloaded = await loadPersonalWorkerConfig(realCfg);
      expect(reloaded?.allowedRoots.length).toBe(9);
      for (const d of dirs) {
        expect(reloaded?.allowedRoots).toContain(await fs.realpath(d));
      }
      expect(await deletePersonalWorkerConfig(aliasCfg)).toBe(true);
      expect(await loadPersonalWorkerConfig(realCfg)).toBeNull();
      await savePersonalWorkerConfig(reloaded!, aliasCfg);
      expect(await loadPersonalWorkerConfig(realCfg)).toEqual(reloaded);
      expect((await fs.lstat(aliasCfg)).isSymbolicLink()).toBe(true);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it('preserves component order in physical config fallback for non-existent parent directories', async () => {
    const base = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-order-')),
    );
    try {
      if (process.platform !== 'win32') {
        const literal = `${base}/a\\b/worker.json`;
        expect(resolvePhysicalConfigPath(literal)).toBe(literal);
      }
      expect(resolvePhysicalConfigPath(`${base}/newdir/worker.json`)).toBe(
        path.join(base, 'newdir', 'worker.json'),
      );
      expect(resolvePhysicalConfigPath(`${base}/a/b/worker.json`)).toBe(
        path.join(base, 'a', 'b', 'worker.json'),
      );
      expect(resolvePhysicalConfigPath(`${base}/worker.json`)).toBe(
        path.join(base, 'worker.json'),
      );
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it('resolves explicit, env override, default, and physical paths via one helper', async () => {
    const base = await makeTempDir('qwen-pw-shared-resolve-');
    const sub = path.join(base, 'sub');
    await fs.mkdir(sub, { recursive: true });
    const alias = path.join(base, 'alias');
    await fs.symlink(sub, alias);
    const linkDotDot = `${base}/alias/../worker.json`;
    const expectedPhysical = path.join(base, 'worker.json');

    expect(resolvePersonalWorkerConfigPath(linkDotDot)).toBe(expectedPhysical);
    expect(resolvePersonalWorkerConfigPath(`  ${linkDotDot}  `)).toBe(
      expectedPhysical,
    );
    expect(resolvePersonalWorkerConfigPath(undefined, base, {})).toBe(
      resolvePhysicalConfigPath(
        path.join(base, '.qwen', 'personal-worker.json'),
      ),
    );
    const envOverride = `${base}/alias/custom.json`;
    expect(
      resolvePersonalWorkerConfigPath(undefined, base, {
        QWEN_PERSONAL_WORKER_CONFIG: envOverride,
      }),
    ).toBe(resolvePhysicalConfigPath(path.join(sub, 'custom.json')));
    expect(() => resolvePersonalWorkerConfigPath('   ')).toThrow(
      /--config path must be non-empty/,
    );
    expect(() => resolvePersonalWorkerConfigPath('/tmp/a\nb')).toThrow(
      /--config path contains invalid control characters/,
    );
  });

  it('composes the physical resolver from the shared raw explicit-or-default helper', async () => {
    const base = await makeTempDir('qwen-pw-raw-resolve-');
    const sub = path.join(base, 'sub');
    await fs.mkdir(sub, { recursive: true });
    await fs.symlink(sub, path.join(base, 'alias'), 'junction');
    const linkDotDot = `${base}/alias/../worker.json`;
    // The raw helper keeps the pre-physical spelling callers need for
    // containment checks: trimmed explicit wins over env override/default.
    expect(resolveRawConfigPath(`  ${linkDotDot}  `)).toBe(linkDotDot);
    expect(resolveRawConfigPath(undefined, base, {})).toBe(
      path.join(base, '.qwen', 'personal-worker.json'),
    );
    expect(
      resolveRawConfigPath(undefined, base, {
        QWEN_PERSONAL_WORKER_CONFIG: `${base}/alias/custom.json`,
      }),
    ).toBe(`${base}/alias/custom.json`);
    expect(() => resolveRawConfigPath('   ')).toThrow(
      /--config path must be non-empty/,
    );
    // Physical resolution is exactly the raw helper plus realpath semantics.
    expect(resolvePersonalWorkerConfigPath(linkDotDot)).toBe(
      resolvePhysicalConfigPath(resolveRawConfigPath(linkDotDot)),
    );
    expect(resolvePersonalWorkerConfigPath(linkDotDot)).toBe(
      path.join(base, 'worker.json'),
    );
  });
});
