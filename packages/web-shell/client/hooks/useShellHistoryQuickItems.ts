/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useState } from 'react';
import type { DaemonInputHistoryKind } from '../daemon/workspace/types';
import type { InputHistoryItem } from '../utils/inputHistoryTypes';
import { selectShellHistoryQuickCommands } from '../utils/shellHistoryQuick';

export function useShellHistoryQuickItems({
  history,
  historyKey,
  shellModeEnabled,
  shellMode,
  hasContent,
  onHistoryChanged,
}: {
  history: { getItems: () => InputHistoryItem[] };
  historyKey?: string;
  shellModeEnabled: boolean;
  shellMode: boolean;
  hasContent: boolean;
  onHistoryChanged: (kind: DaemonInputHistoryKind) => void;
}) {
  const [revision, setRevision] = useState(0);
  const getItems = history.getItems;
  const quickItems = useMemo(
    () =>
      shellModeEnabled && shellMode && !hasContent
        ? selectShellHistoryQuickCommands(getItems())
        : [],
    // Revision is the invalidation token for the mutable ref-backed store;
    // getItems is identity-stable and cannot trigger this memo on its own.
    // historyKey invalidates it when the composer scope switches stores.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getItems, hasContent, historyKey, revision, shellMode, shellModeEnabled],
  );
  const handleHistoryChanged = useCallback(
    (kind: DaemonInputHistoryKind) => {
      if (kind === 'shell') setRevision((value) => value + 1);
      onHistoryChanged(kind);
    },
    [onHistoryChanged],
  );
  return { quickItems, handleHistoryChanged };
}
