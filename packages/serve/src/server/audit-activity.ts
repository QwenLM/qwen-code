/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipv4FromIpv4MappedAddress } from '../loopback-binds.js';
import type { AccessAuditRecord } from './access-audit.js';
import { detectFromLoopback } from './request-helpers.js';

interface Peer {
  seen: boolean;
  failures: number[];
  cooldown: number;
}

interface Alert {
  kind: 'new_remote' | 'auth_failures';
  sourceIp: string;
  timestamp: string;
}

function ipv4Prefix(ip: string): string | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) {
    return undefined;
  }
  return `${parts.slice(0, 3).join('.')}.0/24`;
}

function ipv6Prefix(ip: string): string | undefined {
  let address = ip;
  const zone = address.indexOf('%');
  if (zone >= 0) address = address.slice(0, zone);
  if (!address.includes(':')) return undefined;
  const halves = address.split('::');
  if (halves.length > 2) return undefined;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    if (left.length + right.length > 8) return undefined;
    groups = [
      ...left,
      ...Array.from({ length: 8 - left.length - right.length }, () => '0'),
      ...right,
    ];
  } else {
    groups = address.split(':');
  }
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g)))
    return undefined;
  return `${groups
    .slice(0, 4)
    .map((g) => g.padStart(4, '0'))
    .join(':')}::/64`;
}

function peerKey(sourceIp: string): string {
  const ip = sourceIp.toLowerCase();
  const mapped = ipv4FromIpv4MappedAddress(ip);
  if (mapped) return ipv4Prefix(mapped) ?? ip;
  return ipv4Prefix(ip) ?? ipv6Prefix(ip) ?? ip;
}

export class AuditActivity {
  readonly active = new Map<
    string,
    {
      sourceIp: string;
      transport: 'sse' | 'websocket';
      startedAt: string;
      remote: boolean;
    }
  >();
  readonly alerts: Alert[] = [];
  private readonly peers = new Map<string, Peer>();

  observe(record: AccessAuditRecord) {
    const { requestId, sourceIp, timestamp, auth, outcome, transport } = record;
    if (transport !== 'http' && outcome !== 'opened') {
      if (this.active.delete(requestId)) return;
    }
    if (!sourceIp) return;
    const remote = !detectFromLoopback({ socket: { remoteAddress: sourceIp } });
    if (transport !== 'http' && outcome === 'opened') {
      this.active.set(requestId, {
        sourceIp,
        transport,
        startedAt: timestamp,
        remote,
      });
    }
    if (!remote || !auth || auth === 'none' || auth === 'open-loopback') return;
    const key = peerKey(sourceIp);
    const failed = auth === 'rejected';
    if (!failed && outcome !== 'opened' && outcome !== 'allowed') {
      const existing = this.peers.get(key);
      if (existing) existing.failures = [];
      return;
    }
    const peer: Peer = this.peers.get(key) ?? {
      seen: false,
      failures: [],
      cooldown: 0,
    };
    this.peers.delete(key);
    this.peers.set(key, peer);
    if (this.peers.size > 1024)
      this.peers.delete(this.peers.keys().next().value!);
    if (failed) {
      const now = Date.parse(timestamp);
      if (now < peer.cooldown) return;
      peer.failures = peer.failures.filter((time) => now - time <= 60_000);
      peer.failures.push(now);
      if (peer.failures.length < 5) return;
      peer.cooldown = now + 600_000;
      peer.failures = [];
    } else {
      peer.failures = [];
      if (peer.seen) return;
      peer.seen = true;
    }
    this.alerts.unshift({
      kind: failed ? 'auth_failures' : 'new_remote',
      sourceIp,
      timestamp,
    });
    if (this.alerts.length > 20) this.alerts.pop();
  }
}
