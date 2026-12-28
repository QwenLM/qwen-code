/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
    const failed = auth === 'rejected';
    if (!failed && outcome !== 'opened' && outcome !== 'allowed') {
      const existing = this.peers.get(sourceIp);
      if (existing && transport === 'http') existing.failures = [];
      return;
    }
    const peer: Peer = this.peers.get(sourceIp) ?? {
      seen: false,
      failures: [],
      cooldown: 0,
    };
    this.peers.delete(sourceIp);
    this.peers.set(sourceIp, peer);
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
