/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { Button } from '../ui/button';
import type { ManagedSessionRecovery } from './managed-agent-provider';
import { useManagedRecoveryText } from './managed-recovery-messages';
import {
  createPersonalWorkerClient,
  type PersonalWorkerClient,
  type PersonalWorkerRegisteredWorkspaceView,
} from './personal-worker-client';
import { PersonalWorkersDialog } from './PersonalWorkersDialog';

export interface PersonalWorkerReattachBannerProps {
  sessionId: string;
  recovery: ManagedSessionRecovery;
  client?: PersonalWorkerClient;
  disabled?: boolean;
  onConfirmed?: () => void;
}

export function PersonalWorkerReattachBanner({
  sessionId,
  recovery,
  client,
  disabled = false,
  onConfirmed,
}: PersonalWorkerReattachBannerProps) {
  const recoveryText = useManagedRecoveryText();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const inFlightRef = React.useRef(false);

  if (recovery.state !== 'user_action_required') {
    return null;
  }

  const canConfirm =
    recovery.actions.confirmPersonalWorkerReattach === true &&
    typeof client?.confirmSessionReattach === 'function';

  const handleConfirm = async () => {
    if (!canConfirm || !client?.confirmSessionReattach || inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await client.confirmSessionReattach(sessionId);
      onConfirmed?.();
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : recoveryText('managed.recovery.confirmReattachError'),
      );
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div
      role="alert"
      data-managed-personal-worker-reattach-banner
      className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm"
    >
      <div className="font-medium">
        {recoveryText('managed.recovery.state.user_action_required')}
      </div>
      <p className="text-muted-foreground">
        {recoveryText('managed.recovery.explanation.user_action_required')}
      </p>
      {recovery.interruptedToolSummary && (
        <p
          className="text-xs text-muted-foreground"
          data-managed-personal-worker-interrupted-summary
        >
          {recovery.interruptedToolSummary}
        </p>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
      {canConfirm && (
        <div>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={disabled || busy}
            data-managed-personal-worker-confirm-reattach
            onClick={() => void handleConfirm()}
          >
            {busy
              ? recoveryText('managed.recovery.confirmReattachBusy')
              : recoveryText('managed.recovery.confirmReattach')}
          </Button>
        </div>
      )}
    </div>
  );
}

export interface PersonalWorkersTriggerProps {
  apiBaseUrl?: string;
  serverOrigin?: string;
  client?: PersonalWorkerClient;
  disabled?: boolean;
  onWorkspaceRegistered?: (
    workspace: PersonalWorkerRegisteredWorkspaceView,
  ) => void;
}

export function PersonalWorkersTrigger({
  apiBaseUrl = '/api/agent/web-shell/v1',
  serverOrigin,
  client,
  disabled = false,
  onWorkspaceRegistered,
}: PersonalWorkersTriggerProps) {
  const [open, setOpen] = React.useState(false);
  const resolvedClient = React.useMemo(
    () => client ?? createPersonalWorkerClient({ apiBaseUrl }),
    [client, apiBaseUrl],
  );

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={disabled}
        data-managed-personal-workers-trigger
        onClick={() => setOpen(true)}
      >
        Personal Workers
      </Button>
      {open && (
        <PersonalWorkersDialog
          open={open}
          onOpenChange={setOpen}
          client={resolvedClient}
          serverOrigin={serverOrigin}
          onWorkspaceRegistered={onWorkspaceRegistered}
        />
      )}
    </>
  );
}
