/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { isLoopbackHostname } from '../config/daemon';
import { createDaemonRestRequest } from '../daemon/rest-request.js';
import { useI18n } from '../i18n';

export interface AuditAlert {
  kind: 'new_remote' | 'auth_failures';
  sourceIp: string;
  timestamp: string;
}

export function isLocalAuditTarget(baseUrl: string) {
  if (typeof baseUrl !== 'string') return false;
  try {
    return isLoopbackHostname(
      new URL(baseUrl, window.location.origin).hostname,
    );
  } catch {
    return false;
  }
}

export function InboxAuditAlerts() {
  const { baseUrl, token, client } = useWorkspace();
  const [alerts, setAlerts] = useState<AuditAlert[]>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setAlerts(undefined);
    const request = createDaemonRestRequest(baseUrl, token, client);
    void request('/daemon/audit?alerts=1', { signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok || signal.aborted) return;
        const data = await response.json();
        if (!signal.aborted && Array.isArray(data.alerts))
          setAlerts(data.alerts);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [baseUrl, token, client]);
  return <DaemonAuditAlerts alerts={alerts} />;
}

export function DaemonAuditAlerts({ alerts }: { alerts?: AuditAlert[] }) {
  const { t, language } = useI18n();
  if (!alerts?.length) return null;
  return (
    <aside className="max-h-36 shrink-0 overflow-auto rounded-md bg-muted p-2 text-xs">
      <strong>
        {t('daemon.audit.alerts')} ({alerts.length})
      </strong>
      <ul>
        {alerts.map((alert, index) => (
          <li key={index} className="flex flex-wrap gap-x-2 py-0.5">
            <span>
              {t(
                alert.kind === 'new_remote'
                  ? 'daemon.audit.newRemote'
                  : 'daemon.audit.failures',
              )}
            </span>
            <bdi dir="ltr" className="break-all font-mono">
              {alert.sourceIp}
            </bdi>
            <time className="text-muted-foreground" dateTime={alert.timestamp}>
              {new Date(alert.timestamp).toLocaleString(language)}
            </time>
          </li>
        ))}
      </ul>
    </aside>
  );
}
