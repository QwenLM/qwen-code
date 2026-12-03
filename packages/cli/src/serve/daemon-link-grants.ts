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
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/atomicFileWrite';
import {
  resolveDaemonDiscoveryDir,
  type DaemonDiscoveryRecord,
} from './daemon-discovery.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

/**
 * A secret this daemon's operator issued to another daemon, so that daemon
 * can start sub-sessions here. Only the secret's hash is stored.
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

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const WORKSPACE_ID = /^[0-9a-f]{16}$/;

export function daemonLinkGrantsPath(
  daemon: Pick<DaemonDiscoveryRecord, 'port' | 'hostname' | 'primaryWorkspace'>,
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

async function writeGrants(
  filePath: string,
  grants: DaemonLinkGrant[],
): Promise<void> {
  const file: GrantsFile = { schemaVersion: 1, grants };
  await atomicWriteJSON(filePath, file, { mode: 0o600, forceMode: true });
}

async function withGrantLock<T>(
  filePath: string,
  update: () => Promise<T>,
): Promise<T> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(filePath, {
    realpath: false,
    retries: { retries: 30, minTimeout: 10, maxTimeout: 100, factor: 1.3 },
  });
  try {
    return await update();
  } finally {
    await release();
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
  if (!LABEL.test(label)) {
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
  await withGrantLock(filePath, async () => {
    const grants = await readDaemonLinkGrants(filePath);
    if (grants.some((existing) => existing.label === label)) {
      throw new Error(
        `A grant labelled "${label}" already exists. Revoke it first.`,
      );
    }
    await writeGrants(filePath, [...grants, grant]);
  });
  return { grant, secret };
}

/** Returns false when no grant has that label. */
export async function revokeDaemonLinkGrant(
  filePath: string,
  label: string,
): Promise<boolean> {
  return withGrantLock(filePath, async () => {
    const grants = await readDaemonLinkGrants(filePath);
    const remaining = grants.filter((grant) => grant.label !== label);
    if (remaining.length === grants.length) return false;
    await writeGrants(filePath, remaining);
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
