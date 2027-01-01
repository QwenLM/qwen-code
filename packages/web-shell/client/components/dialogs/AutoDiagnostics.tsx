/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type {
  DaemonAutoDiagnostics,
  DaemonClient,
} from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../../daemon/session/types';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { autoDiagnosticsMessages } from './auto-diagnostics-messages';

type Reader = Pick<DaemonClient, 'sessionAutoDiagnostics'>;

export function AutoDiagnostics({
  client,
  connection,
}: {
  client: Reader;
  connection: Pick<
    DaemonConnectionState,
    | 'sessionId'
    | 'clientId'
    | 'workspaceCwd'
    | 'currentModel'
    | 'currentMode'
    | 'status'
    | 'catchingUp'
    | 'loadingTranscript'
  >;
}) {
  const { sessionId, clientId, workspaceCwd, currentModel, currentMode } =
    connection;
  const live =
    connection.status === 'connected' &&
    !connection.catchingUp &&
    !connection.loadingTranscript;
  if (!live || !sessionId) return null;
  return (
    <Snapshot
      key={JSON.stringify([
        sessionId,
        clientId,
        workspaceCwd,
        currentModel,
        currentMode,
      ])}
      sessionId={sessionId}
      client={client}
    />
  );
}

function Snapshot({
  client,
  sessionId,
}: {
  client: Reader;
  sessionId?: string;
}) {
  const { t, language } = useI18n();
  const labels = autoDiagnosticsMessages(language);
  const [request, setRequest] = useState(0);
  const [result, setResult] = useState<DaemonAutoDiagnostics | null>();
  useEffect(() => {
    if (!request || !sessionId || !client.sessionAutoDiagnostics) return;
    let active = true;
    void client.sessionAutoDiagnostics(sessionId).then(
      (data) => {
        if (active) setResult(data ?? null);
      },
      () => {
        if (active) setResult(null);
      },
    );
    return () => {
      active = false;
    };
  }, [client, sessionId, request]);
  const loading = request > 0 && result === undefined;
  return (
    <section
      className="border-t px-2 py-1 text-xs leading-5 [overflow-wrap:anywhere]"
      data-web-shell-auto-diagnostics
    >
      <Button
        type="button"
        variant="ghost"
        className="w-full justify-between gap-2 px-0 text-xs pointer-coarse:min-h-11"
        aria-disabled={loading}
        onClick={() => {
          if (loading) return;
          if (!sessionId || !client.sessionAutoDiagnostics) {
            setResult(null);
            return;
          }
          setResult(undefined);
          setRequest((n) => n + 1);
        }}
      >
        {labels.title}
        {request > 0 && (
          <span className="text-muted-foreground">
            {t(loading ? 'common.loading' : 'common.refresh')}
          </span>
        )}
      </Button>
      <div role="status" aria-busy={loading}>
        {result === null && labels.unavailable}
        {result && (
          <>
            <p className="font-medium tabular-nums">
              {
                labels[
                  result.health.state === 'unavailable'
                    ? 'noHealth'
                    : result.health.state
                ]
              }{' '}
              {result.health.state === 'cooldown' &&
                new Date(result.health.retryAt).toLocaleString(language)}
            </p>
            {(['stage1', 'stage2', 'mainFallback'] as const).map((key) => {
              const stage = result[key];
              return (
                <p key={key}>
                  <span className="text-muted-foreground">
                    {labels[key]} ·{' '}
                  </span>
                  {stage
                    ? `${stage.model ?? labels.hidden} (${stage.source})`
                    : labels.disabled}
                </p>
              );
            })}
            {result.findings.map(({ stage, code, severity }, i) => (
              <p key={i} className="mt-1">
                <strong>
                  {labels[severity]}
                  {stage && ` · ${labels[stage]}`}
                </strong>{' '}
                — {labels[code]}
              </p>
            ))}
          </>
        )}
      </div>
    </section>
  );
}
