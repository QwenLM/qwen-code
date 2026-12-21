/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import type { DaemonStatusIssue } from '../daemon-status.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { InboxEvents, type InboxEvent } from './events.js';

const SAFE_SESSION_ID = /^(?!\.\.?$)[\w.-]{1,160}$/;
const RECONCILE_INTERVAL_MS = 60_000;

function isRegularActiveTranscriptSync(
  runtime: WorkspaceRuntime,
  sessionId: string,
): boolean {
  if (!runtime.sessionRuntimeBaseDir) return true;
  if (!SAFE_SESSION_ID.test(sessionId)) return false;
  try {
    return runWithWorkspaceRuntimeStorage(runtime, () => {
      const path =
        createWorkspaceRuntimeSessionService(runtime).getSessionTranscriptPath(
          sessionId,
        );
      const st = lstatSync(path, { throwIfNoEntry: false });
      return Boolean(st && !st.isSymbolicLink() && st.isFile() && st.size > 0);
    });
  } catch {
    return true;
  }
}

async function inspectActiveTranscriptPresence(
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<'present' | 'absent' | 'unknown'> {
  if (!runtime.sessionRuntimeBaseDir) return 'unknown';
  if (!SAFE_SESSION_ID.test(sessionId)) return 'absent';
  try {
    const transcriptPath = runWithWorkspaceRuntimeStorage(runtime, () =>
      createWorkspaceRuntimeSessionService(runtime).getSessionTranscriptPath(
        sessionId,
      ),
    );
    const st = await lstat(transcriptPath);
    return !st.isSymbolicLink() && st.isFile() && st.size > 0
      ? 'present'
      : 'absent';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unknown';
  }
}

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
  const owners = new WeakMap<WorkspaceRuntime, object>();
  function owner(runtime: WorkspaceRuntime) {
    if (!owners.has(runtime)) owners.set(runtime, {});
    return owners.get(runtime)!;
  }
  const listeners = new Set<() => void>();
  const visibility = () =>
    JSON.stringify(
      registry
        .list()
        .filter((r) => r.trusted)
        .map((r) => r.workspaceId)
        .sort(),
    );
  let visible = '';
  let notified = 0;
  function notify(checkTrust = false) {
    if (!listeners.size) return;
    const next = checkTrust ? visibility() : visible;
    if (notified === events.revision && visible === next) return;
    visible = next;
    notified = events.revision;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        warn();
      }
    }
  }
  let saved = 0;
  let stopped = false;
  let saving: Promise<void> | undefined;
  let reconciling: Promise<void> | undefined;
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
  function removeSession(runtime: WorkspaceRuntime, sessionId: string) {
    events.removeSession(runtime.workspaceId, sessionId);
    const seen = observedSidecars.get(runtime);
    if (!seen) return;
    const prefix = `${sessionId}:`;
    for (const key of seen) {
      if (key.startsWith(prefix)) seen.delete(key);
    }
  }
  function sample() {
    for (const runtime of registry.list()) {
      if (!runtime.trusted) continue;
      try {
        for (const row of runtime.bridge.listWorkspaceSessions(
          runtime.workspaceCwd,
        )) {
          if (row.workspaceCwd !== runtime.workspaceCwd) continue;
          if (row.isArchived) {
            removeSession(runtime, row.sessionId);
            continue;
          }
          events.session(runtime.workspaceId, row);
          if (row.prs) {
            const seen = observedSidecars.get(runtime);
            events.prs(
              runtime.workspaceId,
              row.sessionId,
              row.prs.filter((pr) => !seen?.has(`${row.sessionId}:${pr.url}`)),
              owner(runtime),
            );
          }
        }
      } catch {
        // A retiring bridge cannot attest resolution or block another workspace.
      }
    }
    events.pruneCompleted();
    notify(true);
    void flush();
  }
  async function reconcileDiskSessions() {
    if (stopped || reconciling) return reconciling;
    reconciling = (async () => {
      for (const runtime of registry.list()) {
        if (stopped) return;
        if (!runtime.trusted || !runtime.sessionRuntimeBaseDir) continue;
        let liveActiveIds: Set<string>;
        try {
          liveActiveIds = new Set(
            runtime.bridge
              .listWorkspaceSessions(runtime.workspaceCwd)
              .filter(
                (row) =>
                  row.workspaceCwd === runtime.workspaceCwd && !row.isArchived,
              )
              .map((row) => row.sessionId),
          );
        } catch {
          continue;
        }
        for (const sessionId of events.sessionIdsForWorkspace(
          runtime.workspaceId,
        )) {
          if (stopped) return;
          if (liveActiveIds.has(sessionId)) continue;
          const presence = await inspectActiveTranscriptPresence(
            runtime,
            sessionId,
          );
          if (stopped) return;
          if (presence === 'absent') {
            let nowLiveActive = false;
            try {
              nowLiveActive = runtime.bridge
                .listWorkspaceSessions(runtime.workspaceCwd)
                .some(
                  (row) =>
                    row.sessionId === sessionId &&
                    row.workspaceCwd === runtime.workspaceCwd &&
                    !row.isArchived,
                );
            } catch {
              continue;
            }
            if (!nowLiveActive) {
              removeSession(runtime, sessionId);
              notify();
            }
          }
        }
      }
      if (!stopped) void flush();
    })().finally(() => {
      reconciling = undefined;
    });
    return reconciling;
  }
  async function sampleHealth() {
    try {
      const issues = await health();
      if (!stopped) {
        events.issues(issues);
        notify();
      }
    } catch {
      // Keep previous issues until a successful health sample.
    }
  }
  const timer = setInterval(sample, 3000);
  const healthTimer = setInterval(() => void sampleHealth(), 30000);
  const reconcileTimer = setInterval(
    () => void reconcileDiskSessions(),
    RECONCILE_INTERVAL_MS,
  );
  timer.unref();
  healthTimer.unref();
  reconcileTimer.unref();
  sample();
  void sampleHealth();
  void reconcileDiskSessions();
  return {
    subscribe(listener: () => void) {
      if (!listeners.size) {
        visible = visibility();
        notified = events.revision;
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    current: () =>
      events.current(
        new Set(
          registry
            .list()
            .filter((r) => r.trusted)
            .map((r) => r.workspaceId),
        ),
      ),
    prBinding(event: InboxEvent) {
      const runtime =
        event.workspaceId && registry.getByWorkspaceId(event.workspaceId);
      if (!stopped && runtime && runtime.trusted)
        return events.prBinding(event, owner(runtime));
      return undefined;
    },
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
      if (runtime.sessionRuntimeBaseDir) {
        let isLiveActive: boolean;
        try {
          isLiveActive = runtime.bridge
            .listWorkspaceSessions(runtime.workspaceCwd)
            .some(
              (row) =>
                row.sessionId === sessionId &&
                row.workspaceCwd === runtime.workspaceCwd &&
                !row.isArchived,
            );
        } catch {
          return;
        }
        if (
          !isLiveActive &&
          !isRegularActiveTranscriptSync(runtime, sessionId)
        ) {
          removeSession(runtime, sessionId);
          notify();
          return;
        }
      }
      // A live bridge can retain the original binding after a sidecar refresh.
      const seen = observedSidecars.get(runtime) ?? new Set<string>();
      for (const pr of prs) {
        seen.add(`${sessionId}:${pr.url}`);
        if (seen.size > 1000) seen.delete(seen.values().next().value!);
      }
      observedSidecars.set(runtime, seen);
      events.prs(runtime.workspaceId, sessionId, prs, owner(runtime));
      notify();
    },
    async stop() {
      stopped = true;
      listeners.clear();
      clearInterval(timer);
      clearInterval(healthTimer);
      clearInterval(reconcileTimer);
      await reconciling;
      await saving;
      await flush();
    },
  };
}

export type DaemonInbox = ReturnType<typeof startInbox>;
