/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { cloneSkillConfig } from './bundled-skills-manifest.js';
import type { SkillConfig } from './types.js';

const debugLogger = createDebugLogger('SKILL_DISCOVERY_CACHE');

interface Snapshot {
  dirKey: string;
  stamps: Map<string, string>;
  skills: SkillConfig[];
}

interface InFlightScanResult {
  skills: SkillConfig[];
  errors: Array<{ error?: unknown; filePath?: string }>;
  stampsStable: boolean;
}

interface InFlightScanEntry {
  dirKey: string;
  promise: Promise<InFlightScanResult>;
}

const snapshots = new Map<string, Snapshot>();
const inFlightScans = new Map<string, InFlightScanEntry>();
const dirInvalidationEpochs = new Map<string, number>();
let cacheClearEpoch = 0;

function dirInvalidationEpoch(dirKey: string): number {
  return dirInvalidationEpochs.get(dirKey) ?? 0;
}

function canonicalDirKey(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fsSync.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

async function stamp(file: string): Promise<string | undefined> {
  try {
    const s = await fs.stat(file, { bigint: true });
    if (typeof s.ctimeNs !== 'bigint' || (!s.isDirectory() && !s.isFile())) {
      return undefined;
    }
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'missing'
      : undefined;
  }
}

async function unchanged(stamps: Map<string, string>): Promise<boolean> {
  const current = await Promise.all([...stamps.keys()].map(stamp));
  return [...stamps.values()].every((value, i) => value === current[i]);
}

function copySkills(skills: SkillConfig[]): SkillConfig[] {
  // structuredClone would also copy the large, immutable body strings, and
  // destructuring `body` would force lazy bundled skills to read from disk.
  return skills.map((skill) => cloneSkillConfig(skill));
}

export async function discoverWorkspaceSkills(
  key: string,
  dir: string,
  reuse: boolean,
  scan: (
    observe: (file: string) => Promise<void>,
    report: (error?: unknown, filePath?: string) => void,
  ) => Promise<SkillConfig[]>,
  onError: (error?: unknown, filePath?: string) => void,
): Promise<SkillConfig[]> {
  if (reuse) {
    while (true) {
      const previous = snapshots.get(key);
      if (
        previous &&
        (await unchanged(previous.stamps)) &&
        snapshots.get(key) === previous
      ) {
        snapshots.delete(key);
        snapshots.set(key, previous);
        debugLogger.debug(
          `Reusing ${previous.skills.length} skills from ${dir}`,
        );
        return copySkills(previous.skills);
      }
      const existingInFlight = inFlightScans.get(key);
      if (!existingInFlight) break;
      const result = await existingInFlight.promise;
      if (!result.stampsStable) {
        // The in-flight scan saw a file change and could not publish; run a
        // fresh scan instead of handing its stale result out.
        continue;
      }
      for (const { error, filePath } of result.errors) {
        if (filePath === undefined) onError(error);
        else onError(error, filePath);
      }
      return copySkills(result.skills);
    }
  } else {
    inFlightScans.delete(key);
  }
  snapshots.delete(key);

  const dirKey = canonicalDirKey(dir);
  const startDirEpoch = dirInvalidationEpoch(dirKey);
  const startClearEpoch = cacheClearEpoch;
  const runScan = async (): Promise<InFlightScanResult> => {
    const stamps = new Map<string, string>();
    const errors: Array<{ error?: unknown; filePath?: string }> = [];
    let failed = false;
    const observe = async (file: string) => {
      const value = await stamp(file);
      if (value === undefined) failed = true;
      else stamps.set(file, value);
    };
    await observe(dir);
    const skills = await scan(observe, (error, filePath) => {
      failed = true;
      errors.push({ error, filePath });
    });
    // Only publish a complete scan bracketed by matching metadata and no
    // intervening watcher invalidation, including absent manifests inside
    // already existing skill directories.
    const stampsStable =
      (await unchanged(stamps)) &&
      cacheClearEpoch === startClearEpoch &&
      dirInvalidationEpoch(dirKey) === startDirEpoch;
    if (!failed && stampsStable) {
      snapshots.set(key, {
        dirKey,
        stamps,
        skills: copySkills(skills),
      });
      if (snapshots.size > 64) {
        const evicted = snapshots.keys().next().value!;
        snapshots.delete(evicted);
        debugLogger.debug(`Evicted skill snapshot ${evicted}`);
      }
    } else {
      debugLogger.debug(`Not caching ${dir}: scan failed=${failed}`);
    }
    return { skills, errors, stampsStable };
  };

  if (!reuse) {
    const result = await runScan();
    for (const { error, filePath } of result.errors) {
      if (filePath === undefined) onError(error);
      else onError(error, filePath);
    }
    return result.skills;
  }

  const promise = runScan();
  const entry: InFlightScanEntry = { dirKey, promise };
  inFlightScans.set(key, entry);
  try {
    const result = await promise;
    for (const { error, filePath } of result.errors) {
      if (filePath === undefined) onError(error);
      else onError(error, filePath);
    }
    return result.skills;
  } finally {
    if (inFlightScans.get(key) === entry) {
      inFlightScans.delete(key);
    }
  }
}

export function invalidateWorkspaceSkillDir(dir: string): void {
  const targetDirKey = canonicalDirKey(dir);
  dirInvalidationEpochs.set(
    targetDirKey,
    dirInvalidationEpoch(targetDirKey) + 1,
  );
  for (const [key, snapshot] of snapshots) {
    if (snapshot.dirKey === targetDirKey) {
      snapshots.delete(key);
    }
  }
  for (const [key, entry] of inFlightScans) {
    if (entry.dirKey === targetDirKey) {
      inFlightScans.delete(key);
    }
  }
}

export function clearWorkspaceSkillDiscoveryCacheForTesting(): void {
  cacheClearEpoch += 1;
  dirInvalidationEpochs.clear();
  snapshots.clear();
  inFlightScans.clear();
}
