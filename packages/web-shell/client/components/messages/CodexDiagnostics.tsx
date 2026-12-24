/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { useWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

const STATUS_KEYS = {
  missing: 'codexDiagnostics.missing',
  outdated: 'codexDiagnostics.outdated',
  version_failed: 'codexDiagnostics.versionFailed',
  failed: 'codexDiagnostics.failed',
  signed_in: 'codexDiagnostics.signedIn',
  signed_out: 'codexDiagnostics.signedOut',
  unknown: 'codexDiagnostics.unknown',
} as const;

type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

function version(value: unknown) {
  return typeof value === 'string' &&
    /^\d{1,16}\.\d{1,16}\.\d{1,16}$/.test(value)
    ? value
    : '';
}

function resultText(t: Translator, data: unknown) {
  const result = data as {
    status?: unknown;
    version?: unknown;
    minimum?: unknown;
  } | null;
  const status = result?.status;
  if (typeof status !== 'string' || !Object.hasOwn(STATUS_KEYS, status))
    return t('codexDiagnostics.unavailable');
  return [
    version(result?.version),
    t(STATUS_KEYS[status as keyof typeof STATUS_KEYS], {
      minimum: version(result?.minimum),
    }),
  ]
    .filter(Boolean)
    .join(' ');
}

export function CodexDiagnostics({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n();
  const { testCodexConnection } = useWorkspaceActions();
  const [result, setResult] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  if (!testCodexConnection) return null;
  const test = async () => {
    setBusy(true);
    try {
      setResult((await testCodexConnection(workspaceId)) ?? null);
    } catch {
      setResult(null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="min-w-0 flex-1 basis-48">
        <div className="text-sm font-medium">{t('codexDiagnostics.title')}</div>
        <div
          role="status"
          className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
        >
          {busy
            ? t('codexDiagnostics.checking')
            : result === undefined
              ? t('codexDiagnostics.description')
              : resultText(t, result)}
        </div>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => void test()}
      >
        {t('codexDiagnostics.test')}
      </Button>
    </div>
  );
}
