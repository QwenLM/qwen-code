/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/atomicFileWrite';
import {
  DAEMON_LINK_LABEL,
  withDaemonLinkFileLock,
} from './daemon-link-grants.js';
import { resolveDaemonDiscoveryDir } from './daemon-discovery.js';
import { isLoopbackBind } from './loopback-binds.js';

/**
 * Another daemon this daemon's operator linked, with the secret its grant
 * printed. The model names it only by `name`; the URL and secret stay here.
 */
export interface DaemonLink {
  name: string;
  url: string;
  secret: string;
  /** The operator allowed plain HTTP to a host that is not loopback. */
  allowHttp?: true;
  createdAt: string;
}

interface LinksFile {
  schemaVersion: 1;
  links: DaemonLink[];
}

export function sessionTransferLinksPath(): string {
  return path.join(
    resolveDaemonDiscoveryDir(),
    'session-transfers',
    'links.json',
  );
}

export function daemonLinksPath(): string {
  return path.join(Storage.getGlobalQwenDir(), 'daemon-links.json');
}

/**
 * The link's base URL, or an error naming what is wrong. Checked when a link
 * is added and again before every request, since the file can be edited.
 */
export function daemonLinkUrl(
  link: Pick<DaemonLink, 'url' | 'allowHttp'>,
): URL {
  let url: URL;
  try {
    url = new URL(link.url);
  } catch {
    throw new Error('The link URL is not a valid URL.');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'The link URL must be http(s) without credentials, query or fragment.',
    );
  }
  if (
    url.protocol === 'http:' &&
    !isLoopbackBind(url.hostname) &&
    link.allowHttp !== true
  ) {
    throw new Error(
      'The link URL must use HTTPS outside loopback. Only sub-session links on trusted networks can use --allow-http.',
    );
  }
  return url;
}

function isLink(value: unknown): value is DaemonLink {
  if (typeof value !== 'object' || value === null) return false;
  const link = value as Record<string, unknown>;
  return (
    typeof link['name'] === 'string' &&
    DAEMON_LINK_LABEL.test(link['name']) &&
    typeof link['url'] === 'string' &&
    typeof link['secret'] === 'string' &&
    link['secret'].length > 0 &&
    (link['allowHttp'] === undefined || link['allowHttp'] === true) &&
    typeof link['createdAt'] === 'string'
  );
}

function parseLinks(text: string, filePath: string): DaemonLink[] {
  const data = JSON.parse(text) as Partial<LinksFile> | null;
  if (
    data?.schemaVersion !== 1 ||
    !Array.isArray(data.links) ||
    !data.links.every(isLink)
  ) {
    throw new Error(`${filePath} is not a valid daemon link file.`);
  }
  return data.links;
}

/** The links in the file; none when it does not exist. */
export function readDaemonLinks(filePath = daemonLinksPath()): DaemonLink[] {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return parseLinks(text, filePath);
}

function writeLinks(
  filePath: string,
  links: DaemonLink[],
  assertCanCommit: () => void,
): void {
  const file: LinksFile = { schemaVersion: 1, links };
  atomicWriteFileSync(filePath, JSON.stringify(file, null, 2), {
    mode: 0o600,
    forceMode: true,
    assertCanCommit,
  });
}

export async function addDaemonLink(
  filePath: string,
  input: { name: string; url: string; secret: string; allowHttp?: boolean },
): Promise<DaemonLink> {
  if (!DAEMON_LINK_LABEL.test(input.name)) {
    throw new Error(
      'A link name is 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit.',
    );
  }
  const secret = input.secret.trim();
  if (!/^[A-Za-z0-9_-]{16,512}$/.test(secret)) {
    throw new Error(
      'The secret must be the one `qwen daemon link grant` printed.',
    );
  }
  const url = daemonLinkUrl({
    url: input.url,
    ...(input.allowHttp ? { allowHttp: true } : {}),
  });
  const link: DaemonLink = {
    name: input.name,
    url: url.toString().replace(/\/$/, ''),
    secret,
    ...(input.allowHttp && url.protocol === 'http:'
      ? { allowHttp: true as const }
      : {}),
    createdAt: new Date().toISOString(),
  };
  await withDaemonLinkFileLock(filePath, async (assertCanCommit) => {
    const links = readDaemonLinks(filePath);
    if (links.some((existing) => existing.name === link.name)) {
      throw new Error(
        `A link named "${link.name}" already exists. Remove it first.`,
      );
    }
    writeLinks(filePath, [...links, link], assertCanCommit);
  });
  return link;
}

/** Returns false when no link has that name. */
export async function removeDaemonLink(
  filePath: string,
  name: string,
): Promise<boolean> {
  try {
    await fs.access(filePath);
  } catch {
    return false;
  }
  return withDaemonLinkFileLock(filePath, async (assertCanCommit) => {
    const links = readDaemonLinks(filePath);
    const remaining = links.filter((link) => link.name !== name);
    if (remaining.length === links.length) return false;
    writeLinks(filePath, remaining, assertCanCommit);
    return true;
  });
}
