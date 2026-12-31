/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { statPathFingerprint } from './memory-bootstrap-cache.js';
import { getAutoMemoryRoot, type ProjectMemoryOwner } from './paths.js';
import { readStateFile, trustedStateDirectory } from './project-commit.js';

export interface DreamDelta {
  changed: string[];
  removed: string[];
  transcripts: string[];
}
type Snapshot = ReadonlyMap<string, { content: string }>;
interface Baseline {
  version: 1;
  topics: Record<string, string>;
  sessions: Record<string, string>;
}
function hash(content: string) {
  return createHash('sha256').update(content).digest('hex');
}
function validMap(value: unknown) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v),
    )
  );
}
async function load(file: string) {
  try {
    const data = JSON.parse(
      (await readStateFile(file)).toString('utf8'),
    ) as Baseline;
    if (
      data?.version === 1 &&
      validMap(data.topics) &&
      validMap(data.sessions) &&
      Object.keys(data.topics).every(
        (key) =>
          key.endsWith('.md') &&
          !path.win32.isAbsolute(key) &&
          !key.split(/[\\/]/).includes('..'),
      ) &&
      Object.keys(data.sessions).every((key) =>
        /^[0-9a-fA-F-]{32,36}$/.test(key),
      )
    )
      return data;
  } catch {
    // A missing or unreadable baseline requires full discovery.
  }
  return undefined;
}
function active(key: string) {
  return (
    !/^(pinned|archive)\//i.test(key) &&
    path.posix.basename(key) !== 'MEMORY.md'
  );
}
export async function prepareDreamBaseline(
  projectRoot: string,
  owner: ProjectMemoryOwner | undefined,
  before: Snapshot,
  sessionIds: readonly string[],
) {
  const root = getAutoMemoryRoot(projectRoot, owner);
  const directory = await trustedStateDirectory(root, false, owner);
  const file = path.join(directory, 'dream-baseline.json');
  const previous = await load(file);
  const topics = new Map<string, string>();
  for (const [key, entry] of before)
    if (active(key)) topics.set(key, hash(entry.content));
  const sessions = new Map<string, string>(
    Object.entries(previous?.sessions ?? {}),
  );
  const transcripts: string[] = [];
  const dir = path.join(new Storage(projectRoot).getProjectDir(), 'chats');
  for (const id of [...new Set(sessionIds)].sort()) {
    if (!/^[0-9a-fA-F-]{32,36}$/.test(id)) return;
    const name = `${id}.jsonl`;
    const stat = await statPathFingerprint(path.join(dir, name)).catch(
      () => undefined,
    );
    if (!stat) return;
    if (!stat.exists) {
      sessions.delete(id);
      continue;
    }
    if (stat.isDirectory) return;
    const fingerprint = hash(
      [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'),
    );
    sessions.delete(id);
    sessions.set(id, fingerprint);
    if (previous?.sessions[id] !== fingerprint) transcripts.push(name);
  }
  const delta = previous
    ? {
        changed: [...topics.keys()]
          .filter((k) => topics.get(k) !== previous.topics[k])
          .sort(),
        removed: Object.keys(previous.topics)
          .filter((k) => active(k) && !topics.has(k))
          .sort(),
        transcripts,
      }
    : undefined;
  return {
    delta: delta && JSON.stringify(delta).length <= 16000 ? delta : undefined,
    async commit(written: Snapshot, reported: ReadonlySet<string>) {
      // Advance only our own writes. Concurrent changes stay visible to the next run.
      for (const key of reported) {
        if (!active(key)) continue;
        const doc = written.get(key);
        if (doc) topics.set(key, hash(doc.content));
        else topics.delete(key);
      }
      const state: Baseline = {
        version: 1,
        topics: Object.fromEntries(topics),
        sessions: Object.fromEntries([...sessions].slice(-256)),
      };
      if ((await trustedStateDirectory(root, false, owner)) !== directory)
        throw new Error('Dream state directory changed');
      await atomicWriteFile(file, JSON.stringify(state), {
        encoding: 'utf-8',
        noFollow: true,
      });
    },
  };
}
