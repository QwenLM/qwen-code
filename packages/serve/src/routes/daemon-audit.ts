/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import { requestHasOperatorAuthority } from '../auth.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import type { AccessAuditSink } from '../server/access-audit.js';
import { detectFromLoopback } from '../server/request-helpers.js';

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
      !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host) ||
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
