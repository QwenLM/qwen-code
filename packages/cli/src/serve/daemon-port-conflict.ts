/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isIPv4 } from 'node:net';
import {
  listenerIdentityVerified,
  readDaemonDiscoveryRecord,
} from './daemon-discovery.js';
import { canonicalIpLiteral } from './loopback-binds.js';

function bindIp(host: string): string | undefined {
  const ip = canonicalIpLiteral(host);
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(ip ?? '');
  if (!mapped) return ip;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

function bindAddressesMayOverlap(host: string, holderHost: string): boolean {
  const requested = bindIp(host);
  const holder = bindIp(holderHost);
  // A non-literal spelling (`localhost`, a DNS name) hides which family the
  // socket bound and process identity cannot supply it, so overlap is unproven:
  // keep the port-bump fallback rather than blame a possibly unrelated holder.
  if (requested === undefined || holder === undefined) return false;
  // Node listens on both families for :: by default. An IPv4 wildcard
  // (including its mapped spelling) can only occupy IPv4 addresses.
  return (
    requested === holder ||
    requested === '::' ||
    holder === '::' ||
    (requested === '0.0.0.0' && isIPv4(holder)) ||
    (holder === '0.0.0.0' && isIPv4(requested))
  );
}

export function getDaemonPortConflictError(
  port: number,
  host: string,
): Error | undefined {
  const holder = readDaemonDiscoveryRecord(port);
  if (
    !holder ||
    !bindAddressesMayOverlap(host, holder.hostname) ||
    !listenerIdentityVerified(holder)
  ) {
    return undefined;
  }

  // Normalize the verified date before displaying text read from disk.
  const startedAt = new Date(Date.parse(holder.startedAt)).toISOString();
  const stopCommand =
    process.platform === 'win32'
      ? `qwen daemon stop --port ${port} --force`
      : `qwen daemon stop --port ${port}`;
  return new Error(
    `port ${port} is held by a live qwen serve daemon ` +
      `(pid ${holder.pid}, started at ${startedAt}). ` +
      `Stop it with '${stopCommand}' or choose a different --port.`,
  );
}
