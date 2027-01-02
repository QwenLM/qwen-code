/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliFrameworkFactory } from '@qwen-code/cli';
import { getConfigHomeDir, HookRunner } from '@qwen-code/core';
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

const claims = new Set<() => void>();

function releaseAll() {
  for (const release of claims) release();
}

export function holdCliHistoryOwner(root: string, cwd: string) {
  const cleanups: Array<() => void> = [];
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
      cleanups.push(() => {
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
  if (!cleanups.length) return undefined;
  const release = () => {
    if (!claims.delete(release)) return;
    for (const cleanup of cleanups) cleanup();
    if (!claims.size) process.off('exit', releaseAll);
  };
  if (!claims.size) process.once('exit', releaseAll);
  claims.add(release);
  return release;
}

type FrameworkInput = Parameters<CliFrameworkFactory>[3];

export function withHistoryOwners(
  input: FrameworkInput,
  startup?: string,
): FrameworkInput {
  let releaseStartup =
    startup && input.argv?.sessionPersistence !== false
      ? holdCliHistoryOwner(getConfigHomeDir(), startup)
      : undefined;
  return {
    ...input,
    // Harness constructs the runner once per session Config, before opening
    // its writer. Config disposal follows the final transcript flush.
    createHookRunner(config) {
      const runner = input.createHookRunner?.(config) ?? new HookRunner(config);
      if (config.getSessionPersistence()) {
        const session = config.getBuiltinSessionContext();
        const release = holdCliHistoryOwner(
          getConfigHomeDir(),
          session.projectRoot,
        );
        if (release) {
          session.onDispose(release);
          releaseStartup?.();
          releaseStartup = undefined;
        }
      }
      return runner;
    },
  };
}
