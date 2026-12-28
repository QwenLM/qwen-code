/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat } from 'node:fs/promises';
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

const snapshotBytes = 2 * 1024 * 1024;

function restore(file: string) {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { events: new InboxEvents(), writable: true };
    if (
      stat.isFile() &&
      stat.size <= snapshotBytes &&
      (!process.getuid ||
        (stat.uid === process.getuid() && !(stat.mode & 0o077)))
    ) {
      const events = new InboxEvents(JSON.parse(readFileSync(file, 'utf8')));
      return { events, writable: events.restored };
    }
  } catch {
    // Never overwrite an unknown high-water mark with a fresh sequence.
  }
  return { events: new InboxEvents(), writable: false };
}

function restoreSidecar(file: string): {
  loaded: boolean;
  value?: unknown;
  raw?: string;
} {
  try {
    const stat = lstatSync(file);
    if (
      stat.isFile() &&
      stat.size <= 256 * 1024 &&
      (!process.getuid ||
        (stat.uid === process.getuid() && !(stat.mode & 0o077)))
    ) {
      const raw = readFileSync(file, 'utf8');
      return { loaded: true, value: JSON.parse(raw), raw };
    }
  } catch {
    // Missing or damaged sidecars do not prevent daemon startup.
  }
  return { loaded: false };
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
  const resolvedFile = `${file}.resolved-pr.json`;
  const initial = restore(file);
  const { events } = initial;
  let writable = initial.writable;
  const { restored } = events;
  let published = events.revision === 0 ? events.highWater : 0;
  if (!writable) warn();
  const sidecar = restoreSidecar(resolvedFile);
  events.restoreResolvedPrAttention(sidecar.value);
  let savedResolvedJson: string | undefined = sidecar.loaded
    ? sidecar.raw
    : undefined;
  const observedSidecars = new WeakMap<WorkspaceRuntime, Set<string>>();
  const owners = new WeakMap<WorkspaceRuntime, object>();
  function owner(runtime: WorkspaceRuntime) {
    if (!owners.has(runtime)) owners.set(runtime, {});
    return owners.get(runtime)!;
  }
  const listeners = new Set<() => void>();
  const trustedIds = () =>
    registry
      .list()
      .filter((r) => r.trusted)
      .map((r) => r.workspaceId);
  const visibility = () => JSON.stringify(trustedIds().sort());
  let visible = '';
  let notified = '';
  let saved = 0;
  let stopped = false;
  let reconciling: Promise<void> | undefined;
  function durable() {
    return writable && saved === events.revision;
  }
  function notify(checkTrust = false) {
    if (!listeners.size) return;
    const next = checkTrust ? visibility() : visible;
    const state = `${events.revision}:${durable() ? 1 : 0}:${next}`;
    if (notified === state) return;
    visible = next;
    notified = state;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        warn();
      }
    }
  }
  function persistAndNotify(checkTrust = false, forceFlush = false) {
    if (forceFlush || listeners.size > 0) flush();
    notify(checkTrust);
  }
  function flush(): boolean {
    if (!writable) {
      try {
        // Recover a blocked parent directory only if no snapshot is at risk.
        if (lstatSync(file, { throwIfNoEntry: false })) return false;
        writable = true;
      } catch {
        return false;
      }
    }
    // Persist resolution tombstones before removing their rows so a crash in
    // between cannot lose the resolution; restore skips ids still in rows.
    const resolvedJson = events.serializeResolvedPrAttention();
    if (
      resolvedJson !== savedResolvedJson &&
      (resolvedJson !== '[]' || savedResolvedJson !== undefined)
    ) {
      const tmp = `${resolvedFile}.${randomUUID()}`;
      try {
        mkdirSync(dirname(resolvedFile), { recursive: true, mode: 0o700 });
        writeFileSync(tmp, resolvedJson, { flag: 'wx', mode: 0o600 });
        renameSync(tmp, resolvedFile);
        savedResolvedJson = resolvedJson;
      } catch {
        warn();
        try {
          unlinkSync(tmp);
        } catch {
          // The temporary file may not have been created.
        }
        return false;
      }
    }
    if (saved === events.revision) return true;
    const revision = events.revision;
    const tmp = `${file}.${randomUUID()}`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const json = events.serialize();
      if (Buffer.byteLength(json) > snapshotBytes)
        throw new Error('Inbox snapshot too large');
      writeFileSync(tmp, json, { flag: 'wx', mode: 0o600 });
      renameSync(tmp, file);
      published = events.highWater;
      saved = revision;
      return true;
    } catch {
      warn();
      try {
        unlinkSync(tmp);
      } catch {
        // The temporary file may not have been created.
      }
      return false;
    }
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
    persistAndNotify(true, true);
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
              persistAndNotify();
            }
          }
        }
      }
      if (!stopped) {
        flush();
        notify();
      }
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
        persistAndNotify();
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
    restored,
    durable,
    subscribe(listener: () => void) {
      if (!listeners.size) {
        flush();
        visible = visibility();
        notified = `${events.revision}:${durable() ? 1 : 0}:${visible}`;
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    current: () => events.current(new Set(trustedIds()), published),
    lookup(eventNumber: number) {
      if (stopped || eventNumber > published) return undefined;
      return events.lookup(eventNumber, new Set(trustedIds()));
    },
    prBinding(event: InboxEvent) {
      const runtime =
        event.workspaceId && registry.getByWorkspaceId(event.workspaceId);
      if (!stopped && runtime && runtime.trusted)
        return events.prBinding(event, owner(runtime));
      return undefined;
    },
    fingerprint: (id: string) => events.fingerprintOf(id),
    refs: () => events.refs(),
    closedIds: () => events.closedIds(),
    resolvedPrAttention: () => events.resolvedPrAttention(),
    forgetResolvedPrAttention: (ids: readonly string[]) =>
      events.forgetResolvedPrAttention(ids),
    hasEventRow: (id: string) => events.hasRow(id),
    livePrAttention: () =>
      events.livePrAttention().filter((p) => {
        const runtime = registry.getByWorkspaceId(p.workspaceId);
        return !stopped && !!runtime && runtime.trusted;
      }),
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
          persistAndNotify();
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
      persistAndNotify();
    },
    async stop() {
      stopped = true;
      listeners.clear();
      clearInterval(timer);
      clearInterval(healthTimer);
      clearInterval(reconcileTimer);
      await reconciling;
      flush();
    },
  };
}

export type DaemonInbox = ReturnType<typeof startInbox>;
