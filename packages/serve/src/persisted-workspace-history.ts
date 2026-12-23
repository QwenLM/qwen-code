/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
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

export function hasWorkspacePathConflict(left: string, right: string): boolean {
  return (
    sanitizeCwd(left) === sanitizeCwd(right) ||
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

interface HistorySessionFile {
  storedId: string;
  state: 'active' | 'archived';
}

async function checkLayout(chats: string, sessionId?: string) {
  const project = path.dirname(chats);
  const fileName = sessionId && sessionId.toLowerCase() + '.jsonl';
  let match: HistorySessionFile | undefined;
  for (const dir of [
    path.dirname(project),
    project,
    chats,
    path.join(chats, 'archive'),
  ]) {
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
        sessionId &&
        dir !== project &&
        SESSION_FILE_PATTERN.test(entry.name) &&
        entry.name.toLowerCase() === fileName
      ) {
        if (match) throw new SessionConflictError(sessionId);
        match = {
          storedId: entry.name.slice(0, -'.jsonl'.length),
          state: dir === chats ? 'active' : 'archived',
        };
      }
    }
  }
  return match;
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
            sanitizeCwd(dir) === sanitizeCwd(cwd),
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
        const match = await checkLayout(chats, sessionId);
        assertAvailable();
        return match;
      } catch (err) {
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
    try {
      await assertCurrent();
    } catch (err) {
      if (!sendHistoryAccessError(res, err, registry)) {
        sendWorkspaceMismatch(res, registry);
      }
      return null;
    }
    return {
      trusted: true,
      workspaceId,
      workspaceCwd: cwd,
      sessionRuntimeBaseDir: root,
      ...(scope.discoveryDir ? { discoveryDir: scope.discoveryDir } : {}),
      chats,
      assertAvailable,
      assertCurrent,
    };
  };
}

export async function verifyHistorySession(
  history: PersistedWorkspaceHistory,
  id: string,
  state: 'active' | 'archived',
) {
  if (!SESSION_FILE_PATTERN.test(id + '.jsonl'))
    throw new SessionNotFoundError(id);
  const match = await checkLayout(history.chats, id);
  if (!match) throw new SessionNotFoundError(id);
  if (match.state !== state) {
    if (state === 'active') {
      await verifyHistorySession(history, match.storedId, 'archived');
      throw new SessionArchivedError(id);
    }
    throw new SessionNotFoundError(id);
  }
  if (match.storedId !== id) throw new SessionNotFoundError(id);
  const file =
    state === 'active'
      ? path.join(history.chats, id + '.jsonl')
      : path.join(history.chats, 'archive', id + '.jsonl');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new SessionNotFoundError(id);
  if (!stat.isFile() || stat.nlink !== 1) throw new SessionConflictError(id);
  const identity = readSessionArchiveReadIdentity(file, true);
  if (!identity) throw new SessionNotFoundError(id);
  const { records, complete } = await readLinesWithIntegrity<{
    sessionId: string;
    cwd: string;
  }>(file, 1);
  const head = records[0];
  if (
    !complete ||
    records.length !== 1 ||
    head?.sessionId !== id ||
    typeof head.cwd !== 'string'
  )
    throw new SessionNotFoundError(id);
  const worktree =
    getProjectHash(head.cwd) !== getProjectHash(history.workspaceCwd);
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
  return { file, identity, worktree };
}

export async function canReadHistorySession(
  history: PersistedWorkspaceHistory,
  id: string,
  state: 'active' | 'archived',
): Promise<boolean> {
  try {
    await verifyHistorySession(history, id, state);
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
  const visible: T[] = [];
  for (const row of rows) {
    if (await canReadHistorySession(history, id(row), state)) visible.push(row);
  }
  await history.assertCurrent();
  return visible;
}
