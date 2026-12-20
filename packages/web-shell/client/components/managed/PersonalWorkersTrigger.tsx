/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { Button } from '../ui/button';
import {
  createPersonalWorkerClient,
  type PersonalWorkerClient,
  type PersonalWorkerRegisteredWorkspaceView,
} from './personal-worker-client';
import { PersonalWorkersDialog } from './PersonalWorkersDialog';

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
