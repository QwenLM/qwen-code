/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import type { DaemonStatusIssue } from '../daemon-status.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { InboxEvents } from './events.js';

function restore(file: string): InboxEvents {
  try {
    const stat = lstatSync(file);
    if (
      stat.isFile() &&
      stat.size <= 1024 * 1024 &&
      (!process.getuid ||
        (stat.uid === process.getuid() && !(stat.mode & 0o077)))
    )
      return new InboxEvents(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    // Missing or damaged snapshots do not prevent daemon startup.
  }
  return new InboxEvents();
}

export function startInbox(
  registry: WorkspaceRegistry,
  base: string,
  port: number,
  health: () => Promise<readonly DaemonStatusIssue[]>,
  warn: () => void,
) {
  const scope = createHash('sha256')
    .update(JSON.stringify([registry.primary.workspaceCwd, port]))
    .digest('hex');
  const file = join(base, 'serve', 'inbox', `${scope}.json`);
  const events = restore(file);
  const observedSidecars = new WeakMap<WorkspaceRuntime, Set<string>>();
  let saved = 0;
  let stopped = false;
  let saving: Promise<void> | undefined;
  function flush() {
    if (saving || saved === events.revision) return saving;
    const revision = events.revision;
    const tmp = `${file}.${randomUUID()}`;
    const data = events.serialize();
    saving = mkdir(dirname(file), { recursive: true, mode: 0o700 })
      .then(() => writeFile(tmp, data, { flag: 'wx', mode: 0o600 }))
      .then(() => rename(tmp, file))
      .then(() => {
        saved = revision;
      })
      .catch(async () => {
        warn();
        await unlink(tmp).catch(() => undefined);
      })
      .finally(() => {
        saving = undefined;
      });
    return saving;
  }
  function sample() {
    for (const runtime of registry.list()) {
      if (!runtime.trusted) continue;
      try {
        for (const row of runtime.bridge.listWorkspaceSessions(
          runtime.workspaceCwd,
        )) {
          if (row.workspaceCwd !== runtime.workspaceCwd || row.isArchived)
            continue;
          events.session(runtime.workspaceId, row);
          if (row.prs) {
            const seen = observedSidecars.get(runtime);
            events.prs(
              runtime.workspaceId,
              row.sessionId,
              row.prs.filter((pr) => !seen?.has(`${row.sessionId}:${pr.url}`)),
            );
          }
        }
      } catch {
        // A retiring bridge cannot attest resolution or block another workspace.
      }
    }
    void flush();
  }
  async function sampleHealth() {
    try {
      const issues = await health();
      if (!stopped) events.issues(issues);
    } catch {
      // Keep previous issues until a successful health sample.
    }
  }
  const timer = setInterval(sample, 3000);
  const healthTimer = setInterval(() => void sampleHealth(), 30000);
  timer.unref();
  healthTimer.unref();
  sample();
  void sampleHealth();
  return {
    current: () =>
      events.current(
        new Set(
          registry
            .list()
            .filter((r) => r.trusted)
            .map((r) => r.workspaceId),
        ),
      ),
    observePrs(
      runtime: WorkspaceRuntime,
      sessionId: string,
      prs: readonly SessionPrInfo[],
    ) {
      if (
        stopped ||
        !runtime.trusted ||
        registry.getByWorkspaceId(runtime.workspaceId) !== runtime
      )
        return;
      // A live bridge can retain the original binding after a sidecar refresh.
      const seen = observedSidecars.get(runtime) ?? new Set<string>();
      for (const pr of prs) {
        seen.add(`${sessionId}:${pr.url}`);
        if (seen.size > 1000) seen.delete(seen.values().next().value!);
      }
      observedSidecars.set(runtime, seen);
      events.prs(runtime.workspaceId, sessionId, prs);
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      clearInterval(healthTimer);
      await saving;
      await flush();
    },
  };
}

export type DaemonInbox = ReturnType<typeof startInbox>;
