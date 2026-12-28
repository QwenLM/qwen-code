/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import { requestHasOperatorAuthority } from '../auth.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { isLoopbackAddress } from '../loopback-binds.js';
import type { AccessAuditSink } from '../server/access-audit.js';
import { detectFromLoopback } from '../server/request-helpers.js';

function isLocalAuditHost(host: string): boolean {
  try {
    const parsed = new URL(`http://${host}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    )
      return false;
    return (
      parsed.hostname.toLowerCase() === 'localhost' ||
      isLoopbackAddress(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function registerDaemonAuditRoute(
  app: Application,
  sink: AccessAuditSink,
  trustedLoopbackMode: boolean,
) {
  app.get('/daemon/audit', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const host = req.headers.host ?? '';
    const site = req.headers['sec-fetch-site'];
    const origin = req.headers.origin;
    if (
      listenerIdentityOf(req).kind !== 'primary' ||
      !detectFromLoopback(req) ||
      !requestHasOperatorAuthority(req, trustedLoopbackMode) ||
      !isLocalAuditHost(host) ||
      (site !== undefined && site !== 'same-origin' && site !== 'none') ||
      (origin !== undefined && origin !== `${req.protocol}://${host}`) ||
      Object.keys(req.headers).some(
        (key) =>
          key === 'forwarded' ||
          key === 'x-real-ip' ||
          key.startsWith('x-forwarded-'),
      )
    ) {
      res.status(403).json({ error: 'local_operator_required' });
      return;
    }
    if (!sink.getPath()) {
      res.status(503).json({ error: 'audit_disabled' });
      return;
    }
    const { alerts, active } = sink.activity;
    if (req.query['alerts'] === '1') {
      res.json({ alerts });
      return;
    }
    const records = sink
      .recent()
      .map(
        ({
          timestamp,
          sourceIp,
          method,
          route,
          status,
          auth,
          transport,
          outcome,
          durationMs,
        }) => ({
          timestamp,
          sourceIp,
          method,
          route,
          status,
          auth,
          transport,
          outcome,
          durationMs,
          remote:
            Boolean(sourceIp) &&
            !detectFromLoopback({ socket: { remoteAddress: sourceIp } }),
        }),
      );
    res.json({
      records,
      active: [...active.values()],
      alerts,
      droppedRecords: sink.getStatus().droppedRecords,
    });
  });
}
