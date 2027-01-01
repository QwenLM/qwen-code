/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { SessionRenameDialog } from '../dialogs/SessionRenameDialog';
import type { ArtifactPanelTab } from './ArtifactPanel';

export function useTerminalRename(
  tab: ArtifactPanelTab | undefined,
  onRename?: (id: string, title: string) => boolean | void,
) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<{ id: string; value: string }>();
  const [error, setError] = useState<string>();
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    setDraft(undefined);
    setError(undefined);
  }, [tab?.id]);
  if (tab?.kind !== 'terminal' || !onRename)
    return { items: [], menuTriggerRef };
  const label = t('terminal.tabs.rename');
  const close = () => {
    setDraft(undefined);
    setError(undefined);
  };
  return {
    items: [
      {
        key: 'rename-terminal',
        label,
        onSelect: () => {
          setError(undefined);
          setDraft({ id: tab.id, value: tab.title });
        },
      },
    ],
    dialog: draft?.id === tab.id && (
      <SessionRenameDialog
        title={label}
        value={draft.value}
        busy={false}
        error={error}
        modalRestoreFocusRef={menuTriggerRef}
        onChange={(value) => {
          setError(undefined);
          setDraft({ id: tab.id, value });
        }}
        onSubmit={(title) => {
          if (title === tab.title) {
            close();
            return;
          }
          if (onRename(tab.id, title) === false) {
            setError(t('terminal.tabs.duplicateTitle'));
            return;
          }
          close();
        }}
        onClose={close}
      />
    ),
    menuTriggerRef,
  };
}
