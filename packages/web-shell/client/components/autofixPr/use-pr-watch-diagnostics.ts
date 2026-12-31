/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useWorkspaceActions,
  type DaemonPrWatchDiagnosticsSnapshot,
} from '@qwen-code/web-shell/daemon-react-sdk';

export interface UsePrWatchDiagnosticsState {
  snapshot: DaemonPrWatchDiagnosticsSnapshot | null;
  reload: () => Promise<void>;
}

export function usePrWatchDiagnostics(
  enabled: boolean,
  reloadSignal?: unknown,
): UsePrWatchDiagnosticsState {
  const actions = useWorkspaceActions();
  const [snapshot, setSnapshot] =
    useState<DaemonPrWatchDiagnosticsSnapshot | null>(null);
  const seqRef = useRef(0);

  const reload = useCallback(async () => {
    const fetchDiagnostics = actions.getPrWatchDiagnostics;
    if (!fetchDiagnostics) {
      seqRef.current += 1;
      setSnapshot(null);
      return;
    }
    const seq = ++seqRef.current;
    try {
      const next = await fetchDiagnostics.call(actions);
      if (seqRef.current === seq) setSnapshot(next);
    } catch {
      // Diagnostics are optional telemetry: a failed read leaves the previous
      // snapshot (or nothing) on screen without failing the PR Watches page.
    }
  }, [actions]);

  useEffect(() => {
    if (!enabled) {
      seqRef.current += 1;
      setSnapshot(null);
      return;
    }
    void reload();
  }, [enabled, reload, reloadSignal]);

  return { snapshot, reload };
}
