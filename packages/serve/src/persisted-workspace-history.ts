/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionTranscriptChangedError } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  getHarnessProjectDir,
  readHarnessTranscriptMetaAsync,
} from '@qwen-code/qwen-code-core/services/harness-transcript-io.js';
import { sanitizeHarnessPath } from '@qwen-code/acp-protocol/transcript/index.js';
import {
  getProjectHash,
  sanitizeCwd,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import { readLinesWithIntegrity } from '@qwen-code/qwen-code-core/utils/jsonl-utils.js';
import { SESSION_FILE_PATTERN } from '@qwen-code/qwen-code-core/services/session-cursor-utils.js';
import {
  assertSessionArchiveReadIdentity,
  readSessionArchiveReadIdentity,
} from '@qwen-code/qwen-code-core/services/session-archive-write-fence.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import {
  evaluateDaemonWorkspaceTrust,
  readDaemonTrustPolicySnapshot,
} from './support/config/daemon-trust-policy.js';
import {
  SessionArchivedError,
  SessionConflictError,
  SessionNotFoundError,
} from './acp-session-bridge.js';
import {
  historyBinding,
  workspaceRegistrationId,
  type WorkspaceRegistrationStore,
} from './workspace-registration-store.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import {
  sendDaemonDrainingError,
  sendUntrustedWorkspaceResponse,
  sendWorkspaceMismatch,
} from './workspace-route-runtime.js';

export interface HistoryScope {
  skippedRegistrations: ReadonlyMap<string, string>;
  runtimeBaseDir: string;
  discoveryDir?: string;
}

export interface PersistedWorkspaceHistory {
  readonly trusted: true;
  workspaceId: string;
  workspaceCwd: string;
  sessionRuntimeBaseDir: string;
  discoveryDir?: string;
  chats: string;
  harness: string;
  assertAvailable(): void;
  assertCurrent(sessionId?: string): Promise<HistorySessionFile | undefined>;
}

export type ResolveHistory = ReturnType<typeof createHistoryResolver>;

export class UntrustedHistoryError extends Error {
  constructor() {
    super('Workspace is not trusted');
    this.name = 'UntrustedHistoryError';
  }
}

export class HistoryUnavailableError extends Error {
  constructor(message = 'Workspace history unavailable') {
    super(message);
    this.name = 'HistoryUnavailableError';
  }
}

function isDaemonDrainingError(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === 'daemon_draining'
  );
}

export function sendHistoryAccessError(
  res: Response,
  error: unknown,
  registry: WorkspaceRegistry,
): boolean {
  if (sendDaemonDrainingError(res, error)) return true;
  if (error instanceof UntrustedHistoryError) {
    sendUntrustedWorkspaceResponse(res);
    return true;
  }
  if (error instanceof HistoryUnavailableError) {
    sendWorkspaceMismatch(res, registry);
    return true;
  }
  return false;
}

function sameStorage(left: string, right: string): boolean {
  // Harness truncates long bucket names and appends a short hash.
  return (
    sanitizeCwd(left) === sanitizeCwd(right) ||
    sanitizeHarnessPath(left) === sanitizeHarnessPath(right)
  );
}

export function hasWorkspacePathConflict(left: string, right: string): boolean {
  return (
    sameStorage(left, right) ||
    isWithinRoot(left, right) ||
    isWithinRoot(right, left)
  );
}

function missingCheckout(cwd: string): boolean {
  if (path.resolve(cwd) !== cwd) return false;
  let current = path.parse(cwd).root;
  for (const part of cwd.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isDirectory()) return false;
  }
  return false;
}

export interface HistorySessionFile {
  storedId: string;
  state: 'active' | 'archived';
  root: string;
  shadowed: boolean;
}

type HistorySessionIndex = Map<string, HistorySessionFile | 'conflict'>;

const historyLayoutIndexes = new WeakMap<
  PersistedWorkspaceHistory,
  HistorySessionIndex
>();

async function scanLayout({
  chats,
  harness,
}: PersistedWorkspaceHistory): Promise<HistorySessionIndex> {
  const project = path.dirname(chats);
  const index: HistorySessionIndex = new Map();
  for (const dir of new Set([
    path.dirname(project),
    project,
    chats,
    path.join(chats, 'archive'),
    harness,
    path.join(harness, 'archive'),
  ])) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory())
      throw new HistoryUnavailableError('Invalid history directory');
    if (dir === path.dirname(project)) continue;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (
        entry.isSymbolicLink() ||
        (SESSION_FILE_PATTERN.test(entry.name) && !entry.isFile())
      ) {
        throw new HistoryUnavailableError('Invalid history entry');
      }
      if (
        (dir !== project || dir === harness) &&
        SESSION_FILE_PATTERN.test(entry.name)
      ) {
        const storedId = entry.name.slice(0, -'.jsonl'.length);
        const key = storedId.toLowerCase();
        const active = dir === chats || dir === harness;
        const root = active ? dir : path.dirname(dir);
        const state = active ? 'active' : 'archived';
        const prior = index.get(key);
        if (
          prior &&
          (prior === 'conflict' ||
            prior.shadowed ||
            prior.storedId !== storedId ||
            prior.state !== state ||
            prior.root === root)
        ) {
          index.set(key, 'conflict');
        } else {
          // Core prefers Harness for a same-state pair. Both must belong to this workspace.
          index.set(key, {
            storedId,
            state,
            root: prior ? harness : root,
            shadowed: !!prior,
          });
        }
      }
    }
  }
  return index;
}

function lookupHistorySession(
  index: HistorySessionIndex,
  sessionId: string,
): HistorySessionFile | undefined {
  const entry = index.get(sessionId.toLowerCase());
  if (entry === 'conflict') throw new SessionConflictError(sessionId);
  return entry;
}

export function createHistoryResolver(
  scope: HistoryScope,
  store: WorkspaceRegistrationStore,
  registry: WorkspaceRegistry,
  unavailable: (cwd: string) => boolean,
) {
  return async (
    selector: string,
    res: Response,
  ): Promise<PersistedWorkspaceHistory | null | undefined> => {
    // A path selector is a lookup key only. Storage always uses the saved cwd.
    const workspaceId = path.isAbsolute(selector)
      ? workspaceRegistrationId(path.resolve(selector))
      : selector;
    const cwd = scope.skippedRegistrations.get(workspaceId);
    if (!cwd) return undefined;
    if (registry.getManagedEntryByWorkspaceId(workspaceId)) return undefined;
    if (selector !== workspaceId && selector !== cwd) {
      sendWorkspaceMismatch(res, registry);
      return null;
    }
    const root = scope.runtimeBaseDir;
    const binding = historyBinding(cwd, root);
    const chats = path.join(new Storage(cwd, root).getProjectDir(), 'chats');
    const harness = getHarnessProjectDir(root, cwd);
    const assertAvailable = () => {
      if (
        !binding ||
        historyBinding(cwd, root) !== binding ||
        unavailable(cwd) ||
        !missingCheckout(cwd) ||
        registry
          .listAllEntries()
          .some(
            (entry) =>
              entry.workspaceId === workspaceId ||
              hasWorkspacePathConflict(entry.workspaceCwd, cwd),
          )
      ) {
        throw new HistoryUnavailableError('Workspace history unavailable');
      }
    };
    const assertCurrent = async (sessionId?: string) => {
      try {
        const snapshot = await store.read();
        const matches = snapshot.workspaces.filter(
          (dir) =>
            workspaceRegistrationId(dir) === workspaceId ||
            sameStorage(dir, cwd),
        );
        if (
          matches.length !== 1 ||
          matches[0] !== cwd ||
          workspaceRegistrationId(cwd) !== workspaceId ||
          snapshot.historyBindings?.[workspaceId] !== binding
        ) {
          throw new HistoryUnavailableError(
            'Unverified workspace registration',
          );
        }
        const policy = await readDaemonTrustPolicySnapshot();
        if (!evaluateDaemonWorkspaceTrust(policy, cwd).targetTrusted)
          throw new UntrustedHistoryError();
        assertAvailable();
        const index = await scanLayout(history);
        assertAvailable();
        historyLayoutIndexes.set(history, index);
        return sessionId ? lookupHistorySession(index, sessionId) : undefined;
      } catch (err) {
        historyLayoutIndexes.delete(history);
        if (
          err instanceof SessionConflictError ||
          err instanceof UntrustedHistoryError ||
          err instanceof HistoryUnavailableError ||
          isDaemonDrainingError(err)
        ) {
          throw err;
        }
        throw new HistoryUnavailableError();
      }
    };
    const history: PersistedWorkspaceHistory = {
      trusted: true,
      workspaceId,
      workspaceCwd: cwd,
      sessionRuntimeBaseDir: root,
      ...(scope.discoveryDir ? { discoveryDir: scope.discoveryDir } : {}),
      chats,
      harness,
      assertAvailable,
      assertCurrent,
    };
    try {
      await assertCurrent();
    } catch (err) {
      if (!sendHistoryAccessError(res, err, registry)) {
        sendWorkspaceMismatch(res, registry);
      }
      return null;
    }
    return history;
  };
}

async function verifyHistorySessionWithIndex(
  history: PersistedWorkspaceHistory,
  id: string,
  state: 'active' | 'archived',
  index: HistorySessionIndex,
) {
  const match = lookupHistorySession(index, id);
  if (!match) throw new SessionNotFoundError(id);
  if (match.state !== state) {
    if (state === 'active') {
      await verifyHistorySessionWithIndex(
        history,
        match.storedId,
        'archived',
        index,
      );
      throw new SessionArchivedError(id);
    }
    throw new SessionNotFoundError(id);
  }
  if (match.storedId !== id) throw new SessionNotFoundError(id);
  const legacy = match.shadowed
    ? await verifyHistoryFile(history, id, state, history.chats)
    : undefined;
  const selected = await verifyHistoryFile(history, id, state, match.root);
  if (legacy && legacy.owner !== selected.owner)
    throw new SessionNotFoundError(id);
  return {
    ...selected,
    legacyShadow: legacy,
    assertUnchanged() {
      assertSessionArchiveReadIdentity(selected.file, selected.identity, true);
      if (legacy)
        assertSessionArchiveReadIdentity(legacy.file, legacy.identity, true);
    },
  };
}

async function readLegacyHead(file: string) {
  const { records, complete } = await readLinesWithIntegrity<{
    sessionId: string;
    cwd: string;
  }>(file, 1);
  return complete && records.length === 1 ? records[0] : undefined;
}

export function readHistoryFileStat(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1n)
    throw new SessionTranscriptChangedError();
  return stat;
}

async function verifyHistoryFile(
  history: PersistedWorkspaceHistory,
  id: string,
  state: 'active' | 'archived',
  root: string,
) {
  const file =
    state === 'active'
      ? path.join(root, id + '.jsonl')
      : path.join(root, 'archive', id + '.jsonl');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new SessionNotFoundError(id);
  if (!stat.isFile() || stat.nlink !== 1) throw new SessionConflictError(id);
  const identity = readSessionArchiveReadIdentity(file, true);
  if (!identity) throw new SessionNotFoundError(id);
  const head =
    root === history.harness
      ? await readHarnessTranscriptMetaAsync(file)
      : await readLegacyHead(file);
  if (head?.sessionId !== id || typeof head.cwd !== 'string' || !head.cwd)
    throw new SessionNotFoundError(id);
  const owner = getProjectHash(head.cwd);
  const worktree = owner !== getProjectHash(history.workspaceCwd);
  if (worktree) {
    const trees = path.join(history.workspaceCwd, '.qwen', 'worktrees');
    const service = new SessionService(history.workspaceCwd, {
      runtimeBaseDir: history.sessionRuntimeBaseDir,
    });
    if (
      path.resolve(head.cwd) !== head.cwd ||
      !isWithinRoot(head.cwd, trees) ||
      !(await service.readSessionHeadOwnership(id, state))
    )
      throw new SessionNotFoundError(id);
  }
  assertSessionArchiveReadIdentity(file, identity, true);
  return { file, identity, worktree, root, owner };
}

export async function verifyHistorySession(
  history: PersistedWorkspaceHistory,
  id: string,
  state: 'active' | 'archived',
) {
  if (!SESSION_FILE_PATTERN.test(id + '.jsonl'))
    throw new SessionNotFoundError(id);
  return verifyHistorySessionWithIndex(
    history,
    id,
    state,
    await scanLayout(history),
  );
}

export async function canReadHistorySession(
  history: PersistedWorkspaceHistory,
  id: string,
  state: 'active' | 'archived',
): Promise<boolean> {
  if (!SESSION_FILE_PATTERN.test(id + '.jsonl')) return false;
  try {
    const index =
      historyLayoutIndexes.get(history) ?? (await scanLayout(history));
    await verifyHistorySessionWithIndex(history, id, state, index);
    return true;
  } catch {
    // A missing, ambiguous or unreadable row cannot authorize any result.
    return false;
  }
}

export async function recheckHistoryRows<T>(
  history: PersistedWorkspaceHistory,
  rows: T[],
  id: (row: T) => string,
  state: 'active' | 'archived',
) {
  await history.assertCurrent();
  const visible: T[] = [];
  for (const row of rows) {
    if (await canReadHistorySession(history, id(row), state)) visible.push(row);
  }
  history.assertAvailable();
  return visible;
}
