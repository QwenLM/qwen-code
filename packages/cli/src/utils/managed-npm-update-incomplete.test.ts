/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pruneManagedNpmUpdateVersions } from './managed-npm-update.js';

const LAUNCHER_ID = '574c8526593fb595';
const DAY_MS = 24 * 60 * 60 * 1000;

function seedLauncher(): { root: string; target: string } {
  // Prune removes the realpath-resolved directory; a symlinked os.tmpdir()
  // (macOS /var -> /private/var) would otherwise make the injected rm miss.
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), 'qwen-prune-incomplete-'),
  );
  const launcherRoot = path.join(root, LAUNCHER_ID);
  const versionsDir = path.join(launcherRoot, 'versions');
  // Newest-2 keeps 0.29.9/0.29.8; active.json keeps 0.29.4; 0.29.0 is prunable.
  for (const version of ['0.29.9', '0.29.8', '0.29.4', '0.29.0']) {
    const dir = path.join(versionsDir, version);
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'bundle.js'), 'payload');
    const old = new Date(Date.now() - 10 * DAY_MS);
    fs.utimesSync(dir, old, old);
  }
  fs.writeFileSync(
    path.join(launcherRoot, 'active.json'),
    JSON.stringify({ version: '0.29.4' }),
  );
  return { root, target: path.join(versionsDir, '0.29.0') };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pruneManagedNpmUpdateVersions incomplete reporting', () => {
  it('marks a per-version removal failure incomplete so the caller cannot stamp its marker', async () => {
    const { root, target } = seedLauncher();
    const actualRm = fs.promises.rm.bind(fs.promises);
    const rmSpy = vi
      .spyOn(fs.promises, 'rm')
      .mockImplementation(
        async (...args: Parameters<typeof fs.promises.rm>) => {
          if (String(args[0]) === target) {
            throw Object.assign(new Error('EACCES: permission denied'), {
              code: 'EACCES',
            });
          }
          return actualRm(...args);
        },
      );
    try {
      const res = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 2,
        minAgeMs: 0,
        pinned: null,
      });
      expect(rmSpy).toHaveBeenCalled();
      expect(res.removed).toBe(0);
      expect(res.errors).toBe(1);
      expect(res.incomplete).toBe(true);
      expect(res.incompleteReason).toBe('managed_updates_removal_failed');
      expect(fs.existsSync(target)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves a clean sweep complete (negative control)', async () => {
    const { root, target } = seedLauncher();
    try {
      const res = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 2,
        minAgeMs: 0,
        pinned: null,
      });
      expect(res.removed).toBe(1);
      expect(res.errors).toBe(0);
      expect(res.incomplete).toBeUndefined();
      expect(res.incompleteReason).toBeUndefined();
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('treats a launcher without a versions directory as an ordinary skip', async () => {
    const { root, target } = seedLauncher();
    // A launcher that never installed an update has no versions/ child. That
    // absence must not report errors or incomplete, or the throttle marker
    // would never be stamped and every tick would run a full sweep.
    const emptyLauncher = path.join(root, 'abcdef0123456789');
    fs.mkdirSync(emptyLauncher, { recursive: true });
    fs.writeFileSync(
      path.join(emptyLauncher, 'active.json'),
      JSON.stringify({ version: '0.29.4' }),
    );
    try {
      const res = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 2,
        minAgeMs: 0,
        pinned: null,
      });
      expect(res.removed).toBe(1);
      expect(fs.existsSync(target)).toBe(false);
      expect(res.errors).toBe(0);
      expect(res.incomplete).toBeUndefined();
      expect(res.incompleteReason).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'reports an unexamined launcher instead of certifying the sweep',
    async () => {
      const { root, target } = seedLauncher();
      // A second launcher whose versions directory cannot be stat'ed. The
      // readable sibling must still be pruned, but the pass is not complete.
      const blindRoot = path.join(root, 'abcdef0123456789');
      const blindVersions = path.join(blindRoot, 'versions');
      const blindTarget = path.join(blindVersions, '0.29.0');
      for (const version of ['0.29.9', '0.29.8', '0.29.4', '0.29.0']) {
        const dir = path.join(blindVersions, version);
        fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'node_modules', 'bundle.js'),
          'payload',
        );
        const old = new Date(Date.now() - 10 * DAY_MS);
        fs.utimesSync(dir, old, old);
      }
      fs.writeFileSync(
        path.join(blindRoot, 'active.json'),
        JSON.stringify({ version: '0.29.4' }),
      );
      fs.chmodSync(blindRoot, 0o000);
      try {
        const res = await pruneManagedNpmUpdateVersions({
          updateRoot: root,
          keepVersions: 2,
          minAgeMs: 0,
          pinned: null,
        });
        expect(res.removed).toBe(1);
        expect(fs.existsSync(target)).toBe(false);
        expect(res.errors).toBeGreaterThan(0);
        expect(res.incomplete).toBe(true);
        expect(res.incompleteReason).toBe('managed_updates_unreadable');
      } finally {
        fs.chmodSync(blindRoot, 0o700);
      }
      // Existence is only observable once the launcher is searchable again:
      // existsSync() reports false for EACCES as well as for a missing path.
      expect(fs.existsSync(blindTarget)).toBe(true);

      // Recovery: the previously unexamined launcher is reclaimed and the
      // sweep is complete again.
      const recovered = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 2,
        minAgeMs: 0,
        pinned: null,
      });
      expect(recovered.errors).toBe(0);
      expect(recovered.incomplete).toBeUndefined();
      expect(recovered.removed).toBe(1);
      expect(fs.existsSync(blindTarget)).toBe(false);
      fs.rmSync(root, { recursive: true, force: true });
    },
  );
});
