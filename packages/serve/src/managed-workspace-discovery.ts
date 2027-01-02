/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import {
  QWEN_DIR,
  SKILL_PROVIDER_CONFIG_DIRS,
} from '@qwen-code/qwen-code-core/config/storage.js';
import { parseSkillContent } from '@qwen-code/qwen-code-core/skills/skill-load.js';
import {
  isSkippedInstructionDir,
  isWorkspaceFilePath,
  openPinnedDirectory,
  signature,
} from './managed-workspace-files.js';

const MAX_MANIFEST_BYTES = 24 * 1024;

async function optionalStat(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

interface Directory {
  dir: string;
  verify: () => Promise<void>;
}

// Keep ancestors open during descent. On systems without /proc, check the
// complete chain before reading from a newly opened handle and after use.
async function descend(
  parent: Directory,
  name: string,
  visit: (child: Directory) => Promise<void>,
) {
  const target = path.join(parent.dir, name);
  const stat = await optionalStat(target);
  if (!stat?.isDirectory()) return;
  const version = signature(stat);
  const verify = async () => {
    await parent.verify();
    if (signature(await fs.lstat(target, { bigint: true })) !== version)
      throw new Error('Directory changed');
  };
  if (process.platform !== 'linux') {
    await verify();
    await visit({ dir: target, verify });
  } else {
    const handle = await openPinnedDirectory(target, version, parent.verify);
    try {
      await visit({ dir: `/proc/self/fd/${handle.fd}`, verify });
    } finally {
      await handle.close();
    }
  }
  await verify();
}

async function manifestName({ dir, verify }: Directory) {
  const file = path.join(dir, 'SKILL.md');
  const stat = await optionalStat(file);
  if (!stat?.isFile()) return;
  if (stat.size > MAX_MANIFEST_BYTES) throw new Error('Manifest too large');
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    await verify();
    const version = signature(stat);
    if (signature(await handle.stat({ bigint: true })) !== version)
      throw new Error('Manifest changed');
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) throw new Error('Incomplete manifest');
      offset += bytesRead;
    }
    if (
      signature(await handle.stat({ bigint: true })) !== version ||
      signature(await fs.lstat(file, { bigint: true })) !== version
    )
      throw new Error('Manifest changed');
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return parseSkillContent(text, 'SKILL.md').name;
    } catch {
      // An invalid manifest does not shadow a lower-priority valid skill.
      return undefined;
    }
  } finally {
    await handle.close();
  }
}

async function countSkills(base: Directory, check: () => void) {
  const names = new Set<string>();
  for (const provider of SKILL_PROVIDER_CONFIG_DIRS) {
    await descend(base, provider, (config) =>
      descend(config, 'skills', async (skills) => {
        for await (const entry of await fs.opendir(skills.dir)) {
          check();
          if (
            !entry.isDirectory() ||
            !isWorkspaceFilePath(entry.name) ||
            /\.backup-\d+-\d+$/.test(entry.name) ||
            /\.installing-\d+-\d+$/.test(entry.name)
          )
            continue;
          await descend(skills, entry.name, async (child) => {
            const name = await manifestName(child);
            if (name) names.add(name);
          });
        }
      }),
    );
  }
  return names.size;
}

async function countRules(base: Directory, check: () => void) {
  let count = 0;
  async function visit(parent: Directory, depth = 0) {
    if (depth > 32) throw new Error('Rule depth exceeded');
    for await (const entry of await fs.opendir(parent.dir)) {
      check();
      if (!isWorkspaceFilePath(entry.name)) continue;
      if (entry.isDirectory()) {
        if (isSkippedInstructionDir(entry.name)) continue;
        await descend(parent, entry.name, (child) => visit(child, depth + 1));
      } else if (entry.isFile() && entry.name.endsWith('.md')) count++;
    }
  }
  await descend(base, '.qwen', (config) => descend(config, 'rules', visit));
  return count;
}

async function countContext(base: Directory, check: () => void) {
  let count = 0;
  for (const name of ['QWEN.md', 'AGENTS.md']) {
    check();
    if ((await optionalStat(path.join(base.dir, name)))?.isFile()) count++;
  }
  const git = await optionalStat(path.join(base.dir, '.git'));
  if (git?.isDirectory() || git?.isFile()) {
    await descend(base, QWEN_DIR, async (config) => {
      check();
      if (
        (await optionalStat(path.join(config.dir, 'QWEN.local.md')))?.isFile()
      )
        count++;
    });
  }
  return count;
}

export async function discoverWorkspace(
  cwd: string,
  version: string,
  verify: () => Promise<void>,
) {
  const handle =
    process.platform === 'linux'
      ? await openPinnedDirectory(cwd, version, verify)
      : undefined;
  try {
    const base = { dir: handle ? `/proc/self/fd/${handle.fd}` : cwd, verify };
    const result: Record<string, number> = {};
    await Promise.all(
      Object.entries({
        discoveredSkills: countSkills,
        contextFiles: countContext,
        rules: countRules,
      }).map(async ([key, scan]) => {
        const deadline = Date.now() + 2000;
        let scanned = 0;
        try {
          const count = await scan(base, () => {
            if (++scanned > 4096 || Date.now() > deadline)
              throw new Error('Scan limit exceeded');
          });
          if (Date.now() <= deadline) result[key] = count;
        } catch {
          // Only complete scans may report a count, including zero.
        }
      }),
    );
    return result;
  } finally {
    await handle?.close();
  }
}
