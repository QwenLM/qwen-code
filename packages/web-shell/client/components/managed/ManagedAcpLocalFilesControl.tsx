/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useId, useState } from 'react';
import { FolderOpenIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n } from '../../i18n';
import {
  ManagedAcpClientFilesBridge,
  type ManagedAcpMcpChannel,
} from '../../local-files/managed-acp-client-files-bridge';
import type { LocalFilesMcpServer } from '../../local-files/mcp-server';
import { useManagedLocalFilesBridge } from '../../local-files/useManagedLocalFilesBridge';
import { useWebShellPortalRoot } from '../../portalRoot';
import {
  LocalFilesPanel,
  getLocalFilesDotClass,
  getLocalFilesTooltip,
} from '../LocalFilesPanel';
import { requestToast } from '../ToastHost';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';

export interface ManagedAcpLocalFilesControlProps {
  channel: ManagedAcpMcpChannel;
  baseUrl: string;
  sessionId: string | undefined;
  connectionKey: number;
}

/**
 * Browser local-files entry for Managed ACP sessions running over a
 * ticket-authenticated `/acp` WebSocket whose server advertises
 * `agentCapabilities._meta.qwen.clientMcpOverWs: true`.
 */
export function ManagedAcpLocalFilesControl({
  channel,
  baseUrl,
  sessionId,
  connectionKey,
}: ManagedAcpLocalFilesControlProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const stateDescriptionId = useId();
  const toastScope = useWebShellPortalRoot();

  const createBridge = useCallback(
    ({
      sessionId: targetSessionId,
      server,
    }: {
      sessionId: string;
      server: LocalFilesMcpServer;
    }) =>
      new ManagedAcpClientFilesBridge({
        sessionId: targetSessionId,
        server,
        channel,
      }),
    [channel],
  );

  const { status, connect, disconnect } = useManagedLocalFilesBridge({
    sessionId,
    baseUrl,
    createBridge,
    connectionKey,
  });

  const dotClass = getLocalFilesDotClass(status);
  const stateDescription = getLocalFilesTooltip(status, t);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            'relative inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
          )}
          data-testid="managed-acp-local-files-trigger"
          aria-label={t('localFiles.trigger')}
          aria-describedby={stateDescriptionId}
          title={stateDescription}
        >
          <FolderOpenIcon size={14} strokeWidth={1.4} aria-hidden="true" />
          <span id={stateDescriptionId} className="sr-only">
            {stateDescription}
          </span>
          {dotClass ? (
            <span
              aria-hidden="true"
              className={cn(
                'absolute end-0.5 bottom-0.5 h-1.5 w-1.5 rounded-full',
                dotClass,
              )}
            />
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-80"
        data-web-shell-local-files-panel
      >
        <LocalFilesPanel
          status={status}
          onConnect={() => void connect()}
          onDisconnect={disconnect}
          onOpenInNewTab={() => {
            window.open(window.location.href, '_blank', 'noopener');
          }}
          onChangeDirectory={() => {
            void connect({ forcePicker: true }).then((result) => {
              if (result?.kind === 'repick-failed') {
                requestToast(
                  'error',
                  t('localFiles.changeDirectoryFailed'),
                  toastScope,
                );
              }
            });
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
