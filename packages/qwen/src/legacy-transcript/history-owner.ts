/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getProjectHash, sanitizeLegacyCwd } from './legacy-paths.js';

// Match Core's history-ownership marker without loading the daemon or 0.x
// Core into the standalone CLI. Only Core decides whether a claim is stale.
function ownerDomain(): string {
  let boot: string | null = null;
  let namespace: number | null = null;
  if (process.platform === 'linux') {
    try {
      boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      namespace = fs.statSync('/proc/self/ns/pid').ino;
      if (!/^[0-9a-f-]+$/i.test(boot) || !namespace) return 'unknown';
    } catch {
      return 'unknown';
    }
  }
  return getProjectHash(JSON.stringify([os.hostname(), boot, namespace]));
}

export function holdCliHistoryOwner(root: string, cwd: string): void {
  try {
    const keys = new Set([sanitizeLegacyCwd(path.resolve(cwd))]);
    try {
      keys.add(sanitizeLegacyCwd(fs.realpathSync.native(cwd)));
    } catch {
      // A disappearing checkout still needs the plain workspace claim.
    }
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = fs.realpathSync.native(root);
    const suffix = '.owner-' + ownerDomain() + '-' + process.pid + '-';
    for (const key of keys) {
      const marker = fs.mkdtempSync(
        path.join(dir, '.history-' + getProjectHash(key) + suffix),
      );
      const original = fs.lstatSync(marker, { bigint: true });
      process.once('exit', () => {
        try {
          const current = fs.lstatSync(marker, { bigint: true });
          if (
            current.isDirectory() &&
            current.ino !== 0n &&
            original.dev === current.dev &&
            original.ino === current.ino
          )
            fs.rmdirSync(marker);
        } catch {
          // A leftover claim can be reclaimed after this process exits.
        }
      });
    }
  } catch {
    // Foreground startup is best effort, as for the legacy recorder.
  }
}
