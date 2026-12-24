/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionStore,
  type ExtensionStoreSnapshot,
} from './extension-store.js';
import {
  ExtensionManager,
  UnsupportedTurnExtensionComponentError,
} from './extensionManager.js';
import {
  prepareTurnSkillSnapshot,
  type TurnSkillSnapshotLease,
} from '../skills/turn-skill-snapshot.js';

const runFile = promisify(execFile);

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return {
    ...actual,
    homedir: () => path.join(actual.tmpdir(), 'qwen-ext-pkg-snap-home'),
  };
});

const tempDirs: string[] = [];
const activeLeases: TurnSkillSnapshotLease[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createExtensionSource(
  root: string,
  name: string,
  version: string,
  commonValue: string,
): Promise<string> {
  const dir = path.join(root, `${name}-${version}`);
  await fs.mkdir(path.join(dir, 'skills', 'report'), { recursive: true });
  await fs.mkdir(path.join(dir, 'common'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'qwen-extension.json'),
    JSON.stringify({ name, version }, null, 2),
  );
  await fs.writeFile(
    path.join(dir, 'skills', 'report', 'SKILL.md'),
    '---\nname: report\ndescription: Report skill\n---\nRun report.\n',
  );
  await fs.writeFile(
    path.join(dir, 'skills', 'report', 'run.cjs'),
    "const fmt = require('../../common/format.cjs');\nprocess.stdout.write(fmt.value);\n",
  );
  await fs.writeFile(
    path.join(dir, 'common', 'format.cjs'),
    `module.exports = { value: ${JSON.stringify(commonValue)} };\n`,
  );
  return dir;
}

afterEach(async () => {
  while (activeLeases.length > 0) {
    await activeLeases.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('ExtensionManager managed package snapshots across workspaces and versions', () => {
  async function setupHarness() {
    const root = await makeTempDir('qwen-ext-pkg-mgr-');
    const qwenHome = path.join(root, '.qwen');
    const extensionsDir = path.join(qwenHome, 'extensions');
    const versionsDir = path.join(qwenHome, 'extension-versions');
    const storeDir = path.join(qwenHome, 'extension-store');
    const sourcesDir = path.join(root, 'sources');
    const wsA = path.join(root, 'ws-a');
    const wsB = path.join(root, 'ws-b');
    const snapshotsDir = path.join(root, 'snapshots');
    const cacheDir = path.join(root, 'pkg-cache');
    await Promise.all(
      [
        extensionsDir,
        versionsDir,
        storeDir,
        sourcesDir,
        wsA,
        wsB,
        snapshotsDir,
        cacheDir,
      ].map((dir) => fs.mkdir(dir, { recursive: true })),
    );
    const store = new ExtensionStore({ extensionsDir, storeDir, versionsDir });
    const makeManager = async (workspaceDir: string) => {
      const manager = new ExtensionManager({
        workspaceDir,
        isWorkspaceTrusted: true,
        extensionStore: store,
        requestConsent: async () => {},
      });
      await manager.refreshCache();
      return manager;
    };
    return {
      sourcesDir,
      wsA,
      wsB,
      snapshotsDir,
      cacheDir,
      makeManager,
    };
  }

  async function installVersioned(
    manager: ExtensionManager,
    sourceDir: string,
    workspacePath: string,
    type: 'local' | 'link' = 'local',
  ) {
    await manager.installExtension(
      { source: sourceDir, type },
      undefined,
      undefined,
      workspacePath,
      undefined,
      {
        scope: 'workspace',
        workspacePath,
        versioned: true,
        skipManifestWrite: true,
      },
    );
  }

  it('keeps an active v1 turn on v1 while another workspace uses v2 and after upgrading', async () => {
    const { sourcesDir, wsA, wsB, snapshotsDir, cacheDir, makeManager } =
      await setupHarness();
    const srcV1 = await createExtensionSource(
      sourcesDir,
      'suite',
      '1.0.0',
      'v1',
    );
    const srcV2 = await createExtensionSource(
      sourcesDir,
      'suite',
      '2.0.0',
      'v2',
    );

    const mgrA = await makeManager(wsA);
    await installVersioned(mgrA, srcV1, wsA);
    const snapA: ExtensionStoreSnapshot =
      await mgrA.getExtensionStoreSnapshot();
    const extA = mgrA.getLoadedExtensions().find((e) => e.name === 'suite')!;
    expect(extA.skills?.[0]?.extensionPackageRoot).toBe(extA.path);

    const releaseExtA = await mgrA.acquireTurnExtensionLease(snapA.generation);
    let leaseA: TurnSkillSnapshotLease;
    try {
      leaseA = await prepareTurnSkillSnapshot(extA.skills!, {
        baseDirectory: snapshotsDir,
        packageCacheDirectory: cacheDir,
        pinExtensionPackages: true,
      });
      activeLeases.push(leaseA);

      // Workspace B installs and runs v2 while Workspace A holds its v1 lease.
      const mgrB = await makeManager(wsB);
      await installVersioned(mgrB, srcV2, wsB);
      const snapB = await mgrB.getExtensionStoreSnapshot();
      const extB = mgrB.getLoadedExtensions().find((e) => e.name === 'suite')!;
      expect(extB.skills?.[0]?.extensionPackageRoot).toBe(extB.path);

      const releaseExtB = await mgrB.acquireTurnExtensionLease(
        snapB.generation,
      );
      try {
        const leaseB = await prepareTurnSkillSnapshot(extB.skills!, {
          baseDirectory: snapshotsDir,
          packageCacheDirectory: cacheDir,
          pinExtensionPackages: true,
        });
        activeLeases.push(leaseB);

        const [outA, outB] = await Promise.all([
          runFile(process.execPath, [
            path.join(leaseA.snapshot.skills[0]!.skillRoot!, 'run.cjs'),
          ]),
          runFile(process.execPath, [
            path.join(leaseB.snapshot.skills[0]!.skillRoot!, 'run.cjs'),
          ]),
        ]);
        expect(outA.stdout).toBe('v1');
        expect(outB.stdout).toBe('v2');
        expect(leaseA.snapshot.digest).not.toBe(leaseB.snapshot.digest);
      } finally {
        await releaseExtB();
      }
    } finally {
      await releaseExtA();
    }

    // Upgrade Workspace A to v2 after releasing the Store lease: the still-open
    // turn snapshot leaseA continues reading v1, while a new turn reads v2.
    await installVersioned(mgrA, srcV2, wsA);
    const upgradedOutA = await runFile(process.execPath, [
      path.join(leaseA.snapshot.skills[0]!.skillRoot!, 'run.cjs'),
    ]);
    expect(upgradedOutA.stdout).toBe('v1');

    const extAUpgraded = mgrA
      .getLoadedExtensions()
      .find((e) => e.name === 'suite')!;
    const leaseA2 = await prepareTurnSkillSnapshot(extAUpgraded.skills!, {
      baseDirectory: snapshotsDir,
      packageCacheDirectory: cacheDir,
      pinExtensionPackages: true,
    });
    activeLeases.push(leaseA2);
    const outA2 = await runFile(process.execPath, [
      path.join(leaseA2.snapshot.skills[0]!.skillRoot!, 'run.cjs'),
    ]);
    expect(outA2.stdout).toBe('v2');
  });

  it('treats linked extensions as mutable: omits extensionPackageRoot and rejects extension turn leases', async () => {
    const { sourcesDir, wsA, makeManager } = await setupHarness();
    const srcLinked = await createExtensionSource(
      sourcesDir,
      'linked-suite',
      '1.0.0',
      'mutable',
    );

    const mgrA = await makeManager(wsA);
    await installVersioned(mgrA, srcLinked, wsA, 'link');
    const ext = mgrA
      .getLoadedExtensions()
      .find((e) => e.name === 'linked-suite')!;
    expect(ext.skills?.[0]?.extensionPackageRoot).toBeUndefined();

    const snap = await mgrA.getExtensionStoreSnapshot();
    await expect(
      mgrA.acquireTurnExtensionLease(snap.generation),
    ).rejects.toThrow(UnsupportedTurnExtensionComponentError);
  });
});
