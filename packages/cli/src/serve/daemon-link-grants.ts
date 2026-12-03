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
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/atomicFileWrite';
import { writeStderrLine } from '../utils/stdioHelpers.js';

/**
 * A secret this daemon's operator issued to another daemon, so that daemon
 * can start sub-sessions here. Only the secret's hash is stored.
 */
export interface DaemonLinkGrant {
  id: string;
  label: string;
  secretHash: string;
  /** Workspace paths or ids the grant reaches; absent means every trusted one. */
  workspaces?: string[];
  createdAt: string;
}

interface GrantsFile {
  schemaVersion: 1;
  grants: DaemonLinkGrant[];
}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function daemonLinkGrantsPath(): string {
  return path.join(Storage.getGlobalQwenDir(), 'daemon-link-grants.json');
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

function parseGrants(text: string): DaemonLinkGrant[] {
  const data = JSON.parse(text) as Partial<GrantsFile> | null;
  if (
    data?.schemaVersion !== 1 ||
    !Array.isArray(data.grants) ||
    !data.grants.every(isGrant)
  ) {
    throw new Error(
      `${daemonLinkGrantsPath()} is not a valid daemon link grant file.`,
    );
  }
  return data.grants;
}

export async function readDaemonLinkGrants(): Promise<DaemonLinkGrant[]> {
  let text: string;
  try {
    text = await fs.readFile(daemonLinkGrantsPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return parseGrants(text);
}

async function writeGrants(grants: DaemonLinkGrant[]): Promise<void> {
  const filePath = daemonLinkGrantsPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const file: GrantsFile = { schemaVersion: 1, grants };
  await atomicWriteJSON(filePath, file, { mode: 0o600, forceMode: true });
}

/** A workspace given by path is stored absolute; anything else is an id. */
export function normalizeGrantWorkspace(entry: string): string {
  return path.isAbsolute(entry) || /^\.|[\\/]/.test(entry)
    ? path.resolve(entry)
    : entry;
}

/** Creates a grant and returns its secret, which is never stored. */
export async function createDaemonLinkGrant(
  label: string,
  workspaces: readonly string[] = [],
): Promise<{ grant: DaemonLinkGrant; secret: string }> {
  if (!LABEL.test(label)) {
    throw new Error(
      'A grant label is 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit.',
    );
  }
  const grants = await readDaemonLinkGrants();
  if (grants.some((grant) => grant.label === label)) {
    throw new Error(
      `A grant labelled "${label}" already exists. Revoke it first.`,
    );
  }
  const secret = randomBytes(32).toString('base64url');
  const grant: DaemonLinkGrant = {
    id: randomUUID(),
    label,
    secretHash: hashSecret(secret).toString('hex'),
    ...(workspaces.length > 0
      ? { workspaces: workspaces.map(normalizeGrantWorkspace) }
      : {}),
    createdAt: new Date().toISOString(),
  };
  await writeGrants([...grants, grant]);
  return { grant, secret };
}

/** Returns false when no grant has that label. */
export async function revokeDaemonLinkGrant(label: string): Promise<boolean> {
  const grants = await readDaemonLinkGrants();
  const remaining = grants.filter((grant) => grant.label !== label);
  if (remaining.length === grants.length) return false;
  await writeGrants(remaining);
  return true;
}

/**
 * Matches a presented secret against the grant store. The store is reread
 * whenever the file changes, so a grant or revocation made with the CLI
 * applies to the next request. An unreadable store matches nothing.
 */
export function createDaemonLinkGrantAuthenticator() {
  let cachedKey: string | undefined;
  let cached: DaemonLinkGrant[] = [];
  const current = async (): Promise<DaemonLinkGrant[]> => {
    let key: string;
    try {
      const stat = await fs.stat(daemonLinkGrantsPath());
      key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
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
      cached = await readDaemonLinkGrants();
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
  };
}
