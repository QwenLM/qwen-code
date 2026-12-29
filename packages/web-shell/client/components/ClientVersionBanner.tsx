/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useEffect, useState } from 'react';
import { RefreshCwIcon, XIcon } from 'lucide-react';
import {
  getDaemonToken,
  hasReloadSurvivableDaemonToken,
  isPageOriginDaemon,
} from '../config/daemon';
import { StandaloneContext } from '../config/standalone';
import { useDaemonAvailability } from '../daemon/availability-context.js';
import { useOptionalDaemonWorkspace } from '../daemon/workspace/DaemonWorkspaceProvider';
import { useI18n } from '../i18n';
import { isDesktopShell } from '../utils/externalOpen';
import { clientVersionMessages } from './client-version-messages';
import {
  detectClientVersionMismatch,
  formatVersionBadge,
  getBakedWebShellVersion,
  normalizeVersionString,
} from './client-version-mismatch';
import { Button } from './ui/button';

export interface ClientVersionBannerProps {
  managedMode?: boolean;
  fallbackDaemonVersion?: string;
  onReload?: () => void;
}

function resolveDaemonOrigin(baseUrl: string | undefined): string {
  if (typeof window === 'undefined') return baseUrl ?? '';
  try {
    return new URL(baseUrl || window.location.origin, window.location.origin)
      .origin;
  } catch {
    return baseUrl ?? '';
  }
}

function reloadCurrentPage(): void {
  if (typeof window !== 'undefined') {
    window.location.reload();
  }
}

export function ClientVersionBanner({
  managedMode = false,
  fallbackDaemonVersion,
  onReload = reloadCurrentPage,
}: ClientVersionBannerProps) {
  const { language } = useI18n();
  const availability = useDaemonAvailability();
  const workspace = useOptionalDaemonWorkspace();
  const standaloneShell = useContext(StandaloneContext);

  const desktopShell = isDesktopShell();
  const effectiveBaseUrl = workspace?.baseUrl;
  const sameOriginDaemon = isPageOriginDaemon(effectiveBaseUrl);
  const daemonOrigin = resolveDaemonOrigin(effectiveBaseUrl);

  const rawDaemonVersion =
    workspace?.capabilities?.qwenCodeVersion ?? fallbackDaemonVersion;
  const normalizedDaemonVersion = normalizeVersionString(rawDaemonVersion);

  const eligible =
    standaloneShell && !desktopShell && !managedMode && sameOriginDaemon;

  const [baselineByOrigin, setBaselineByOrigin] = useState<
    Record<string, string>
  >({});
  const [dismissedByOrigin, setDismissedByOrigin] = useState<
    Record<string, string>
  >({});

  useEffect(() => {
    if (!eligible || !normalizedDaemonVersion || !daemonOrigin) return;
    setBaselineByOrigin((prev) =>
      prev[daemonOrigin]
        ? prev
        : { ...prev, [daemonOrigin]: normalizedDaemonVersion },
    );
  }, [eligible, normalizedDaemonVersion, daemonOrigin]);

  if (availability !== 'available') return null;

  const mismatch = detectClientVersionMismatch({
    standaloneShell,
    desktopShell,
    managedMode,
    sameOriginDaemon,
    developmentMode: import.meta.env?.MODE === 'development',
    daemonVersion: normalizedDaemonVersion,
    baselineDaemonVersion: daemonOrigin
      ? baselineByOrigin[daemonOrigin]
      : undefined,
    clientVersion: getBakedWebShellVersion(),
  });

  if (!mismatch) return null;
  if (
    daemonOrigin &&
    dismissedByOrigin[daemonOrigin] === mismatch.daemonVersion
  ) {
    return null;
  }

  const canReload =
    !(workspace?.token || getDaemonToken(effectiveBaseUrl)) ||
    hasReloadSurvivableDaemonToken();
  const messages = clientVersionMessages[language] ?? clientVersionMessages.en;
  const daemonLabel = formatVersionBadge(mismatch.daemonVersion);
  const pageLabel = formatVersionBadge(mismatch.pageVersion);

  return (
    <div
      role="status"
      data-testid="client-version-banner"
      data-daemon-version={mismatch.daemonVersion}
      data-page-version={mismatch.pageVersion}
      data-mismatch-reason={mismatch.reason}
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border bg-muted/45 px-3 py-1.5 text-xs text-foreground sm:flex-nowrap sm:px-4"
    >
      <span className="min-w-0 flex-1">
        {messages.updated(daemonLabel, pageLabel)}
        {!canReload ? ` ${messages.reopenHint}` : ''}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        {canReload && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="client-version-reload"
            className="min-h-11 shrink-0 px-2.5 sm:min-h-7"
            onClick={onReload}
          >
            <RefreshCwIcon className="size-3.5" aria-hidden="true" />
            <span>{messages.reload}</span>
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={messages.dismiss}
          title={messages.dismiss}
          data-testid="client-version-dismiss"
          className="min-h-11 min-w-11 shrink-0 sm:min-h-7 sm:min-w-7"
          onClick={() => {
            if (!daemonOrigin) return;
            setDismissedByOrigin((prev) => ({
              ...prev,
              [daemonOrigin]: mismatch.daemonVersion,
            }));
          }}
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
