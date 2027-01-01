/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';

/** The host slot the Managed navigation renders into while it is not interleaved. */
export function ManagedWorkspaceHost({
  homeRef,
  hostRef,
  hidden,
  children,
}: {
  homeRef: (node: HTMLDivElement | null) => void;
  hostRef: (node: HTMLDivElement | null) => void;
  hidden: boolean;
  children: ReactNode;
}) {
  return (
    <div ref={homeRef} hidden={hidden}>
      <div ref={hostRef}>{children}</div>
    </div>
  );
}

/** Kept outside the workspace disclosure so collapsing the list cannot hide it. */
export function ManagedWorkspaceImportButton({
  onOpen,
}: {
  onOpen: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="mx-2 mb-1.5 flex w-[calc(100%-1rem)] items-center justify-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
      data-testid="sidebar-managed-local-import-trigger"
      onClick={onOpen}
    >
      {t('managedImport.sidebar.openDialog')}
    </button>
  );
}
