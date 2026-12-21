/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonInboxAuditEntry,
  DaemonInboxAutopilotStatus,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

function activeAutoArchiveIds(
  audit?: readonly DaemonInboxAuditEntry[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!audit) return ids;
  for (const entry of audit) {
    if (
      entry.source === 'autopilot' &&
      entry.kind === 'archive_session' &&
      entry.status === 'succeeded'
    ) {
      ids.add(entry.executionId);
    }
  }
  return ids;
}

export function InboxAutopilotControl({
  client,
  initialStatus,
  audit,
  onUpdated,
}: {
  client: DaemonClient;
  initialStatus?: DaemonInboxAutopilotStatus;
  audit?: readonly DaemonInboxAuditEntry[];
  onUpdated?: (status: DaemonInboxAutopilotStatus) => void;
}) {
  const { t } = useI18n();
  const auditRef = useRef(audit);
  auditRef.current = audit;
  const [snapshot, setSnapshot] = useState<{
    status: DaemonInboxAutopilotStatus | undefined;
    activeIds: ReadonlySet<string>;
  }>(() => ({
    status: initialStatus,
    activeIds: activeAutoArchiveIds(audit),
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<false | 'failed' | 'overridden'>(false);
  const savingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setSnapshot({
      status: initialStatus,
      activeIds: activeAutoArchiveIds(auditRef.current),
    });
  }, [initialStatus]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const status = snapshot.status;
  if (!status) return null;

  let undoneSinceStatus = 0;
  if (audit && snapshot.activeIds.size > 0) {
    for (const entry of audit) {
      if (
        entry.status === 'undone' &&
        snapshot.activeIds.has(entry.executionId)
      ) {
        undoneSinceStatus++;
      }
    }
  }
  const displayCount = Math.max(
    0,
    status.autoArchivedCount - undoneSinceStatus,
  );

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
        setSnapshot({
          status: response.autopilot,
          activeIds: activeAutoArchiveIds(auditRef.current),
        });
        onUpdated?.(response.autopilot);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(
          (err as { status?: number } | null)?.status === 409
            ? 'overridden'
            : 'failed',
        );
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      savingRef.current = false;
      if (!controller.signal.aborted) {
        setSaving(false);
      }
    }
  }

  return (
    <div className="ms-auto flex min-w-0 items-center gap-1.5">
      {displayCount > 0 && (
        <span
          className="hidden text-xs text-muted-foreground sm:inline"
          data-testid="inbox-autopilot-count"
        >
          {t('eventInbox.agent.autopilotCount', {
            count: displayCount,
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
          {error === 'overridden'
            ? t('eventInbox.agent.autopilotOverridden')
            : t('eventInbox.agent.autopilotFailed')}
        </span>
      )}
    </div>
  );
}
