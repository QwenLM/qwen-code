/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import fsSync, { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/atomicFileWrite';
import {
  resolveDaemonDiscoveryDir,
  type DaemonDiscoveryRecord,
} from './daemon-discovery.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';

/**
 * A secret this daemon's operator issued to another daemon, so that daemon
 * can start sub-sessions or transfer sessions, depending on the store.
 * Only the secret's hash is stored.
 */
export interface DaemonLinkGrant {
  id: string;
  label: string;
  secretHash: string;
  /** Canonical workspace paths or ids; absent means every trusted workspace. */
  workspaces?: string[];
  createdAt: string;
}

interface GrantsFile {
  schemaVersion: 1;
  grants: DaemonLinkGrant[];
}

/** A grant label or a link name: either can appear in permission rules. */
export const DAEMON_LINK_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const WORKSPACE_ID = /^[0-9a-f]{16}$/;
const LOCK_STALE_MS = 10_000;
// Refresh is asynchronous, and lock mtimes can have one-second precision.
const LOCK_HOLD_LIMIT_MS = LOCK_STALE_MS - 2_000;

type GrantDaemon = Pick<
  DaemonDiscoveryRecord,
  'port' | 'hostname' | 'primaryWorkspace'
>;

// Keep transfer grants out of the file read by older sub-session peers.
export function sessionTransferGrantsPath(
  daemon: GrantDaemon,
  discoveryDir = resolveDaemonDiscoveryDir(),
): string {
  return daemonLinkGrantsPath(
    daemon,
    path.join(discoveryDir, 'session-transfers'),
  );
}

export function daemonLinkGrantsPath(
  daemon: GrantDaemon,
  discoveryDir = resolveDaemonDiscoveryDir(),
): string {
  const binding = createHash('sha256')
    .update(JSON.stringify([daemon.hostname, daemon.primaryWorkspace]))
    .digest('hex');
  return path.join(
    discoveryDir,
    'link-grants',
    `${daemon.port}-${binding}.json`,
  );
}

function hashSecret(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

function isGrant(value: unknown): value is DaemonLinkGrant {
  if (typeof value !== 'object' || value === null) return false;
  const grant = value as Record<string, unknown>;
  return (
    typeof grant['id'] === 'string' &&
    typeof grant['label'] === 'string' &&
    typeof grant['secretHash'] === 'string' &&
    SHA256_HEX.test(grant['secretHash']) &&
    typeof grant['createdAt'] === 'string' &&
    (grant['workspaces'] === undefined ||
      (Array.isArray(grant['workspaces']) &&
        grant['workspaces'].every((entry) => typeof entry === 'string')))
  );
}

function parseGrants(text: string, filePath: string): DaemonLinkGrant[] {
  const data = JSON.parse(text) as Partial<GrantsFile> | null;
  if (
    data?.schemaVersion !== 1 ||
    !Array.isArray(data.grants) ||
    !data.grants.every(isGrant)
  ) {
    throw new Error(`${filePath} is not a valid daemon link grant file.`);
  }
  return data.grants;
}

export async function readDaemonLinkGrants(
  filePath: string,
): Promise<DaemonLinkGrant[]> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return parseGrants(text, filePath);
}

function writeGrants(
  filePath: string,
  grants: DaemonLinkGrant[],
  assertCanCommit: () => void,
): void {
  const file: GrantsFile = { schemaVersion: 1, grants };
  atomicWriteFileSync(filePath, JSON.stringify(file, null, 2), {
    mode: 0o600,
    forceMode: true,
    assertCanCommit,
  });
}

export async function withDaemonLinkFileLock<T>(
  filePath: string,
  update: (assertCanCommit: () => void) => Promise<T>,
): Promise<T> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  let acquiredAt: number | undefined;
  let compromised: Error | undefined;
  let owner: fsSync.Stats | undefined;
  const sameLock = () => {
    if (!owner) return false;
    const current = fsSync.lstatSync(lockPath, { throwIfNoEntry: false });
    return (
      current?.dev === owner.dev &&
      current.ino === owner.ino &&
      current.birthtimeMs === owner.birthtimeMs
    );
  };
  // Recheck staleness when removing an abandoned lock. A writer releasing
  // its lock may only remove the directory it created.
  const removeLock = (target: fsSync.PathLike) => {
    if (acquiredAt !== undefined) {
      if (sameLock()) {
        fsSync.rmdirSync(target);
        acquiredAt = undefined;
        owner = undefined;
      }
      return;
    }
    const current = fsSync.lstatSync(target, { throwIfNoEntry: false });
    if (!current) return;
    if (current.mtimeMs >= Date.now() - LOCK_STALE_MS) {
      throw Object.assign(new Error('The daemon link file lock is held.'), {
        code: 'ELOCKED',
      });
    }
    fsSync.rmdirSync(target);
  };
  const release = await lockfile.lock(filePath, {
    realpath: false,
    stale: LOCK_STALE_MS,
    retries: { retries: 30, minTimeout: 10, maxTimeout: 100, factor: 1.3 },
    onCompromised: (error) => {
      compromised = error;
    },
    fs: {
      ...fsSync,
      mkdir(
        target: fsSync.PathLike,
        callback: (error: NodeJS.ErrnoException | null) => void,
      ) {
        const startedAt = Date.now();
        try {
          fsSync.mkdirSync(target);
          acquiredAt = startedAt;
          owner = fsSync.lstatSync(target, { throwIfNoEntry: false });
          if (Date.now() - startedAt >= LOCK_HOLD_LIMIT_MS) {
            owner = undefined;
          }
        } catch (error) {
          callback(error as NodeJS.ErrnoException);
          return;
        }
        callback(null);
      },
      rmdirSync: removeLock,
      rmdir(
        target: fsSync.PathLike,
        callback: (error: NodeJS.ErrnoException | null) => void,
      ) {
        try {
          removeLock(target);
        } catch (error) {
          callback(error as NodeJS.ErrnoException);
          return;
        }
        callback(null);
      },
    },
  });
  try {
    return await update(() => {
      if (compromised) throw compromised;
      if (
        acquiredAt === undefined ||
        Date.now() - acquiredAt >= LOCK_HOLD_LIMIT_MS ||
        !sameLock()
      ) {
        throw new Error(
          'The daemon link file lock expired. Retry the command.',
        );
      }
    });
  } finally {
    if (!compromised) await release();
  }
}

async function normalizeGrantWorkspace(entry: string): Promise<string> {
  if (!entry.trim()) throw new Error('A workspace selector cannot be empty.');
  if (WORKSPACE_ID.test(entry)) return entry;
  const canonical = canonicalizeWorkspace(entry);
  if (!(await fs.stat(canonical)).isDirectory()) {
    throw new Error(`Workspace "${entry}" is not a directory.`);
  }
  return canonical;
}

/** Creates a grant and returns its secret, which is never stored. */
export async function createDaemonLinkGrant(
  filePath: string,
  label: string,
  workspaces: readonly string[] = [],
): Promise<{ grant: DaemonLinkGrant; secret: string }> {
  if (!DAEMON_LINK_LABEL.test(label)) {
    throw new Error(
      'A grant label is 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit.',
    );
  }
  const scope = await Promise.all(workspaces.map(normalizeGrantWorkspace));
  const secret = randomBytes(32).toString('base64url');
  const grant: DaemonLinkGrant = {
    id: randomUUID(),
    label,
    secretHash: hashSecret(secret).toString('hex'),
    ...(scope.length > 0 ? { workspaces: scope } : {}),
    createdAt: new Date().toISOString(),
  };
  await withDaemonLinkFileLock(filePath, async (assertCanCommit) => {
    const grants = await readDaemonLinkGrants(filePath);
    if (grants.some((existing) => existing.label === label)) {
      throw new Error(
        `A grant labelled "${label}" already exists. Revoke it first.`,
      );
    }
    writeGrants(filePath, [...grants, grant], assertCanCommit);
  });
  return { grant, secret };
}

/** Returns false when no grant has that label. */
export async function revokeDaemonLinkGrant(
  filePath: string,
  label: string,
): Promise<boolean> {
  return withDaemonLinkFileLock(filePath, async (assertCanCommit) => {
    const grants = await readDaemonLinkGrants(filePath);
    const remaining = grants.filter((grant) => grant.label !== label);
    if (remaining.length === grants.length) return false;
    writeGrants(filePath, remaining, assertCanCommit);
    return true;
  });
}

/**
 * Matches a presented secret against the grant store. The store is reread
 * whenever the file changes, so a grant or revocation made with the CLI
 * applies to the next request. An unreadable store matches nothing.
 */
export function createDaemonLinkGrantAuthenticator(getFilePath: () => string) {
  let cachedKey: string | undefined;
  let cached: DaemonLinkGrant[] = [];
  const current = async (): Promise<DaemonLinkGrant[]> => {
    const filePath = getFilePath();
    let key: string;
    try {
      const stat = await fs.stat(filePath);
      key = `${filePath}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        writeStderrLine(
          `qwen serve: daemon link grants unreadable: ${(error as Error).message}`,
        );
      }
      cachedKey = undefined;
      cached = [];
      return cached;
    }
    if (key === cachedKey) return cached;
    try {
      cached = await readDaemonLinkGrants(filePath);
    } catch (error) {
      writeStderrLine(
        `qwen serve: daemon link grants unreadable: ${(error as Error).message}`,
      );
      cached = [];
    }
    cachedKey = key;
    return cached;
  };
  return {
    async authenticate(secret: string): Promise<DaemonLinkGrant | undefined> {
      const presented = hashSecret(secret);
      let match: DaemonLinkGrant | undefined;
      for (const grant of await current()) {
        if (timingSafeEqual(Buffer.from(grant.secretHash, 'hex'), presented)) {
          match = grant;
        }
      }
      return match;
    },
    currentGrant(grant: DaemonLinkGrant): DaemonLinkGrant | undefined {
      // The bridge's final dispatch check is synchronous and must see a
      // revocation even when the authentication cache has not refreshed yet.
      const filePath = getFilePath();
      try {
        return parseGrants(readFileSync(filePath, 'utf8'), filePath).find(
          (entry) =>
            entry.id === grant.id && entry.secretHash === grant.secretHash,
        );
      } catch {
        return undefined;
      }
    },
  };
}
