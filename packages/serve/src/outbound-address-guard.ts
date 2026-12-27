/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isIP, type LookupFunction } from 'node:net';
import {
  expandIPv6Groups,
  extractMappedIPv4,
  isBlockedAddress,
} from '@qwen-code/qwen-code-core/hooks/ssrfGuard.js';

export interface PinnedTarget {
  hostname: string;
  addresses: Array<{ address: string; family: number }>;
}

/**
 * Returns true if `address` is not a globally routable unicast IP (or is not a
 * valid IP literal at all). Delegates core's private/CGNAT/link-local ranges to
 * `ssrfGuard.isBlockedAddress` so new core ranges propagate, and rejects
 * loopback, metadata, NAT64, 6to4, Teredo, documentation, multicast, and
 * reserved blocks.
 */
export function isPrivateOutboundAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    if (isBlockedAddress(address)) return true;
    const [a, b, c] = address.split('.').map(Number);
    // Keep 192.0.0.0/24 narrow (Oracle Cloud metadata 192.0.0.192, NAT64
    // discovery 192.0.0.170) so public 192.0.64.0/18 hosts stay reachable.
    return (
      a === 127 ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (kind === 6) {
    const lower = address.toLowerCase();
    const mappedV4 = extractMappedIPv4(lower);
    if (mappedV4 !== null) return isPrivateOutboundAddress(mappedV4);
    if (isBlockedAddress(lower)) return true;
    const groups = expandIPv6Groups(lower);
    if (!groups) return true;
    const g0 = groups[0]!;
    const g1 = groups[1]!;
    // Allow only Global Unicast (2000::/3). This rejects ::/96 (unspecified,
    // loopback, deprecated IPv4-compatible), NAT64 (64:ff9b::/96 &
    // 64:ff9b:1::/48), discard (100::/64), ULA (fc00::/7), link-local
    // (fe80::/10), site-local (fec0::/10), and multicast (ff00::/8) numerically.
    if ((g0 & 0xe000) !== 0x2000) return true;
    // Exclude IPv4-embedding tunnels and reserved/documentation ranges inside
    // 2000::/3, mirroring packages/network-policy: 6to4 (2002::/16), the
    // 2001::/23 reserved block (Teredo 2001::/32, benchmarking 2001:2::/48,
    // ORCHID 2001:10::/28 & 2001:20::/28, 2001:1::/32, 2001:3::/32 — numeric so
    // WHATWG's `2001::` canonicalization cannot slip past), documentation
    // (2001:db8::/32), and 3fff::/20.
    if (g0 === 0x2002) return true;
    if (g0 === 0x2001 && g1 <= 0x01ff) return true;
    if (g0 === 0x2001 && g1 === 0x0db8) return true;
    if (g0 === 0x3fff && g1 <= 0x0fff) return true;
    return false;
  }
  return true;
}

type PinnedLookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

// Mirrors packages/network-policy's resolveNetworkTarget pinned lookup: the
// connect-time lookup only ever yields addresses validated for this hop, so a
// second DNS answer (a TTL-0 rebinding responder) cannot steer the socket
// elsewhere. The `options.all` branch yields the full validated set so
// happy-eyeballs fallback to a later reachable answer still works.
function normalizePinnedHostname(hostname: string): string {
  return hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
}

export function createPinnedLookup(pin: PinnedTarget): LookupFunction {
  const expectedHost = normalizePinnedHostname(pin.hostname);
  const lookup = (
    requestedHostname: string,
    // dns.lookup-compatible: callers may omit options and pass the callback
    // second, as the two-argument overload does.
    optionsOrCallback: { all?: boolean } | PinnedLookupCallback,
    maybeCallback?: PinnedLookupCallback,
  ): void => {
    const callback =
      typeof optionsOrCallback === 'function'
        ? optionsOrCallback
        : maybeCallback!;
    const options =
      typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
    if (normalizePinnedHostname(requestedHostname) !== expectedHost) {
      const error = Object.assign(
        new Error('pinned lookup hostname mismatch'),
        {
          code: 'ENOTFOUND',
        },
      );
      callback(error, '', 0);
      return;
    }
    if (options.all) {
      callback(null, pin.addresses);
    } else {
      const selected = pin.addresses[0]!;
      callback(null, selected.address, selected.family);
    }
  };
  return lookup as LookupFunction;
}
