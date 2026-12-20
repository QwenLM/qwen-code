/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonInboxAutopilotStatus,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

export function InboxAutopilotControl({
  client,
  initialStatus,
  onUpdated,
}: {
  client: DaemonClient;
  initialStatus?: DaemonInboxAutopilotStatus;
  onUpdated?: (status: DaemonInboxAutopilotStatus) => void;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState(initialStatus);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const savingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setStatus(initialStatus);
  }, [initialStatus]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  if (!status) return null;

  const canToggle = typeof client.setInboxAutopilot === 'function';

  async function toggle() {
    if (!status || !canToggle || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(false);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const response = await client.setInboxAutopilot!(
        { enabled: !status.enabled },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setStatus(response.autopilot);
        onUpdated?.(response.autopilot);
      }
    } catch {
      if (!controller.signal.aborted) {
        setError(true);
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div className="ms-auto flex min-w-0 items-center gap-1.5">
      {status.autoArchivedCount > 0 && (
        <span
          className="hidden text-xs text-muted-foreground sm:inline"
          data-testid="inbox-autopilot-count"
        >
          {t('eventInbox.agent.autopilotCount', {
            count: status.autoArchivedCount,
          })}
        </span>
      )}
      <Button
        type="button"
        variant={status.enabled ? 'secondary' : 'outline'}
        size="xs"
        aria-pressed={status.enabled}
        disabled={saving || !canToggle}
        data-testid="inbox-autopilot-toggle"
        title={t('eventInbox.agent.autopilotHint')}
        onClick={() => void toggle()}
      >
        {saving
          ? t('common.loading')
          : status.enabled
            ? t('eventInbox.agent.autopilotOn')
            : t('eventInbox.agent.autopilotOff')}
      </Button>
      {error && (
        <span
          role="alert"
          className="text-xs text-destructive"
          data-testid="inbox-autopilot-error"
        >
          {t('eventInbox.agent.autopilotFailed')}
        </span>
      )}
    </div>
  );
}
