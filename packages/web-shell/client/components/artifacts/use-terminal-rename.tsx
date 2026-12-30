/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { useI18n } from '../../i18n';
import { SessionRenameDialog } from '../dialogs/SessionRenameDialog';
import type { ArtifactPanelTab } from './ArtifactPanel';

export function useTerminalRename(
  tab: ArtifactPanelTab | undefined,
  onRename?: (id: string, title: string) => void,
) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<{ id: string; value: string }>();
  if (tab?.kind !== 'terminal' || !onRename) return { items: [] };
  const label = t('terminal.tabs.rename');
  return {
    items: [
      {
        key: 'rename-terminal',
        label,
        onSelect: () => setDraft({ id: tab.id, value: tab.title }),
      },
    ],
    dialog: draft?.id === tab.id && (
      <SessionRenameDialog
        title={label}
        value={draft.value}
        busy={false}
        onChange={(value) => setDraft({ id: tab.id, value })}
        onSubmit={(title) => {
          if (title !== tab.title) onRename(tab.id, title);
          setDraft(undefined);
        }}
        onClose={() => setDraft(undefined)}
      />
    ),
  };
}
