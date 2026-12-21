/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { Button } from '../ui/button';
import type { ManagedSessionRecovery } from './managed-agent-provider';
import {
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

/**
 * Shown when a Personal NAT Worker device restarted while a tool execution was
 * in flight ({@code personal_worker_restarted_during_execution}).
 */
export function PersonalWorkerReattachBanner({
  sessionId,
  recovery,
  client,
  disabled,
  onConfirmed,
}: PersonalWorkerReattachBannerProps) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  if (
    recovery.state !== 'user_action_required' ||
    recovery.reasonCode !== 'personal_worker_restarted_during_execution'
  ) {
    return null;
  }

  const canConfirm =
    Boolean(recovery.actions.confirmPersonalWorkerReattach) &&
    typeof client?.confirmSessionReattach === 'function';

  const handleConfirm = async () => {
    if (!canConfirm || busy || !client?.confirmSessionReattach) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await client.confirmSessionReattach(sessionId);
      onConfirmed?.();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to confirm personal worker restart.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="alert"
      data-testid="personal-worker-reattach-banner"
      className="flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
    >
      <div className="font-medium">Personal Worker restarted mid-execution</div>
      <div className="text-xs text-muted-foreground">
        {recovery.interruptedToolSummary ||
          'The bound personal device restarted while a tool call was running. Confirm to abandon the uncertain call and reconnect a fresh runtime.'}
      </div>
      {error && <div className="text-xs text-destructive">{error}</div>}
      {canConfirm ? (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="default"
            disabled={disabled || busy}
            onClick={() => void handleConfirm()}
          >
            {busy ? 'Reconnecting...' : 'Confirm device restart & reconnect'}
          </Button>
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">
          Only the device owner can confirm restarting this personal worker.
        </div>
      )}
    </div>
  );
}

export interface PersonalWorkersTriggerProps {
  client: PersonalWorkerClient;
  serverOrigin?: string;
  disabled?: boolean;
  onWorkspaceRegistered?: (
    workspace: PersonalWorkerRegisteredWorkspaceView,
  ) => void;
}

/**
 * Toolbar button opening {@link PersonalWorkersDialog}. Mounts the dialog
 * lazily only when opened so the trigger performs zero network requests on
 * initial Managed Sessions page render.
 */
export function PersonalWorkersTrigger({
  client,
  serverOrigin,
  disabled,
  onWorkspaceRegistered,
}: PersonalWorkersTriggerProps) {
  const [open, setOpen] = React.useState(false);

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        data-testid="managed-personal-workers-trigger"
        onClick={() => setOpen(true)}
      >
        Personal Workers
      </Button>
      {open && (
        <PersonalWorkersDialog
          open={open}
          onOpenChange={setOpen}
          client={client}
          serverOrigin={serverOrigin}
          onWorkspaceRegistered={onWorkspaceRegistered}
        />
      )}
    </>
  );
}
