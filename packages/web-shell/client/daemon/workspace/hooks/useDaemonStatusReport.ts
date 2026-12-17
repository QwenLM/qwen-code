/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';
import {
  useDaemonWorkspaceActions,
  useOptionalDaemonWorkspace,
} from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import {
  applyDaemonStatusMetricsResponse,
  createDaemonMetricsSeriesBuffer,
  getNextDaemonMetricsSince,
  resetDaemonMetricsSeriesBuffer,
} from './daemon-metrics-series-buffer.js';

const LIGHTWEIGHT_STATUS_FEATURE = 'daemon_status_lightweight';

export interface DaemonStatusReportOptions extends DaemonResourceOptions {
  /** Detail level to request; defaults to the cheap `summary` view. */
  detail?: 'summary' | 'full';
  /**
   * When true (with `detail: 'summary'`), sends `?metricsSince=<lastT>` on
   * subsequent polls when the daemon advertises `daemon_status_lightweight`
   * and merges incremental buckets into a local 180-bucket ring buffer.
   */
  incrementalMetrics?: boolean;
  /**
   * Target workspace id/path for `detail: 'full'` diagnostics. Changing it
   * reloads; omit to read the primary workspace without a `workspace` query.
   */
  workspaceId?: string;
}

export function useDaemonStatusReport(options: DaemonStatusReportOptions = {}) {
  const {
    detail = 'summary',
    incrementalMetrics = false,
    workspaceId,
    ...resourceOptions
  } = options;
  const workspaceActions = useDaemonWorkspaceActions();
  const workspace = useOptionalDaemonWorkspace();

  const bufferRef = useRef(createDaemonMetricsSeriesBuffer());
  const supportsIncrementalRef = useRef(false);
  supportsIncrementalRef.current =
    workspace?.capabilities?.features.includes(LIGHTWEIGHT_STATUS_FEATURE) ===
    true;
  const clientRef = useRef(workspace?.client);
  const loadSeqRef = useRef(0);
  if (clientRef.current !== workspace?.client) {
    clientRef.current = workspace?.client;
    loadSeqRef.current += 1;
    resetDaemonMetricsSeriesBuffer(bufferRef.current);
  }

  const load = useCallback(async () => {
    const useIncremental =
      incrementalMetrics &&
      detail === 'summary' &&
      supportsIncrementalRef.current;
    if (!useIncremental) {
      resetDaemonMetricsSeriesBuffer(bufferRef.current);
      if (detail === 'full' && workspaceId) {
        return await workspaceActions.loadDaemonStatus('full', {
          workspace: workspaceId,
        });
      }
      return await workspaceActions.loadDaemonStatus(detail);
    }
    const seq = ++loadSeqRef.current;
    const metricsSince = getNextDaemonMetricsSince(bufferRef.current);
    const sentIncremental = metricsSince !== undefined;
    const response = sentIncremental
      ? await workspaceActions.loadDaemonStatus('summary', { metricsSince })
      : await workspaceActions.loadDaemonStatus('summary', { metricsSince: 0 });
    if (seq !== loadSeqRef.current) {
      return response;
    }
    const applied = applyDaemonStatusMetricsResponse(
      bufferRef.current,
      response,
      sentIncremental,
    );
    if (applied.needsFullResync) {
      const fullResponse = await workspaceActions.loadDaemonStatus('summary', {
        metricsSince: 0,
      });
      if (seq !== loadSeqRef.current) {
        return fullResponse;
      }
      return applyDaemonStatusMetricsResponse(
        bufferRef.current,
        fullResponse,
        false,
      ).report;
    }
    return applied.report;
  }, [workspaceActions, detail, incrementalMetrics, workspaceId]);

  const result = useDaemonResource(load, resourceOptions);
  return {
    ...result,
    report: result.data,
  };
}
