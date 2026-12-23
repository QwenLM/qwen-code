/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { createDebugLogger } from '../utils/debugLogger.js';
import { cloneSkillConfig } from './bundled-skills-manifest.js';
import type { SkillConfig } from './types.js';

const debugLogger = createDebugLogger('SKILL_DISCOVERY_CACHE');

interface Snapshot {
  stamps: Map<string, string>;
  skills: SkillConfig[];
}

const snapshots = new Map<string, Snapshot>();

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
    report: (error?: unknown) => void,
  ) => Promise<SkillConfig[]>,
  onError: (error?: unknown) => void,
): Promise<SkillConfig[]> {
  const previous = snapshots.get(key);
  if (
    reuse &&
    previous &&
    (await unchanged(previous.stamps)) &&
    snapshots.get(key) === previous
  ) {
    snapshots.delete(key);
    snapshots.set(key, previous);
    debugLogger.debug(`Reusing ${previous.skills.length} skills from ${dir}`);
    return copySkills(previous.skills);
  }
  snapshots.delete(key);
  const stamps = new Map<string, string>();
  let failed = false;
  const observe = async (file: string) => {
    const value = await stamp(file);
    if (value === undefined) failed = true;
    else stamps.set(file, value);
  };
  await observe(dir);
  const skills = await scan(observe, (error) => {
    failed = true;
    onError(error);
  });
  // Only publish a complete scan bracketed by matching metadata, including
  // absent manifests inside already existing skill directories.
  if (!failed && (await unchanged(stamps))) {
    snapshots.set(key, { stamps, skills: copySkills(skills) });
    if (snapshots.size > 64) {
      const evicted = snapshots.keys().next().value!;
      snapshots.delete(evicted);
      debugLogger.debug(`Evicted skill snapshot ${evicted}`);
    }
  } else {
    debugLogger.debug(`Not caching ${dir}: scan failed=${failed}`);
  }
  return skills;
}
