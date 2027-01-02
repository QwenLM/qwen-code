/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonLogsQuery } from './logs-types.js';
import type {
  DaemonChannelEventsQuery,
  DaemonSessionListPageOptions,
  DaemonSessionTranscriptPageOptions,
  DaemonSessionTurnIndexPageOptions,
  DaemonStatusReportDetail,
} from './types.js';

/** Request options accepted by `GET /daemon/status`. */
export interface DaemonStatusRequestOptions {
  /** Include `runtime.metrics` (`series` and `slowRoutes`). Defaults to `true`. */
  includeMetrics?: boolean;
  /**
   * Optional non-negative safe integer timestamp (ms). Returns only
   * `runtime.metrics.series` buckets with `t > metricsSince`. Ignored when
   * `detail === 'health'` or `includeMetrics === false`.
   */
  metricsSince?: number;
  /**
   * Workspace id or absolute path for `detail=full` workspace diagnostics.
   * Ignored for other detail levels; omit to read the primary workspace.
   */
  workspace?: string;
}

export function sessionSortCapability(
  sortBy: NonNullable<DaemonSessionListPageOptions['sortBy']>,
): string {
  if (sortBy === 'archivedAt' || sortBy === 'alphabetical') {
    return 'session_archived_at_sort';
  }
  if (sortBy === 'createdAt') return 'session_created_at_sort';
  if (sortBy === 'recencyAt') return 'session_recency_sort';
  // Explicit updatedAt also needs a daemon that accepts the sortBy parameter.
  return 'session_last_user_prompt_sort';
}

export function sessionListPageSuffix(
  options: DaemonSessionListPageOptions | undefined,
  defaultPageSize: number,
): string {
  const requestedPageSize = options?.pageSize ?? defaultPageSize;
  const pageSize = Math.max(
    1,
    Math.min(
      1000,
      Math.round(
        Number.isFinite(requestedPageSize)
          ? requestedPageSize
          : defaultPageSize,
      ),
    ),
  );
  const query = new URLSearchParams({ size: String(pageSize) });
  if (options?.sortBy !== undefined) query.set('sortBy', options.sortBy);
  if (options?.groupByParent) query.set('groupByParent', 'true');
  if (options?.cursor !== undefined) query.set('cursor', options.cursor);
  if (options?.archiveState !== undefined) {
    query.set('archiveState', options.archiveState);
  }
  if (options?.view !== undefined) query.set('view', options.view);
  if (options?.group !== undefined) query.set('group', options.group);
  if (options?.parentSessionId !== undefined) {
    query.set('parentSessionId', options.parentSessionId);
  }
  if (options?.sourceType !== undefined) {
    query.set('sourceType', options.sourceType);
  }
  if (options?.sourceId !== undefined) query.set('sourceId', options.sourceId);
  if (options?.liveOnly === true) query.set('liveOnly', '1');
  return `?${query.toString()}`;
}

export function daemonStatusQuerySuffix(
  detail: DaemonStatusReportDetail = 'summary',
  options?: DaemonStatusRequestOptions,
): string {
  if (detail === 'health') return '?detail=health';
  const params = new URLSearchParams();
  if (detail !== 'summary') params.set('detail', detail);
  if (options?.includeMetrics === false) {
    params.set('metrics', '0');
  } else if (
    options?.metricsSince !== undefined &&
    Number.isSafeInteger(options.metricsSince) &&
    options.metricsSince >= 0
  ) {
    params.set('metricsSince', String(options.metricsSince));
  }
  if (
    detail === 'full' &&
    typeof options?.workspace === 'string' &&
    options.workspace.length > 0
  ) {
    params.set('workspace', options.workspace);
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

export function daemonLogsQuerySuffix(
  query: DaemonLogsQuery | undefined,
): string {
  const params = new URLSearchParams();
  if (query?.tailLines !== undefined) {
    params.set('tailLines', String(query.tailLines));
  }
  if (query?.level !== undefined) {
    params.set('level', query.level);
  }
  if (query?.search !== undefined && query.search.length > 0) {
    params.set('search', query.search);
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

export function channelEventsQuerySuffix(
  query: DaemonChannelEventsQuery | undefined,
): string {
  const params = new URLSearchParams();
  if (query?.limit !== undefined) params.set('limit', String(query.limit));
  if (query?.types?.length) params.set('type', query.types.join(','));
  // One parameter per name: a Channel name may contain a comma, so a joined
  // list could not be split back into the names the caller asked for.
  for (const channel of query?.channels ?? [])
    params.append('channel', channel);
  if (query?.since !== undefined) params.set('since', query.since);
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

export function transcriptPageSuffix(
  opts: DaemonSessionTranscriptPageOptions,
): string {
  const query = new URLSearchParams();
  if (opts.compactedReplayMode !== undefined)
    query.set('compactedReplayMode', opts.compactedReplayMode);
  if (opts.cursor !== undefined) query.set('cursor', opts.cursor);
  if (opts.direction !== undefined) query.set('direction', opts.direction);
  if (opts.atRecordId !== undefined) query.set('atRecordId', opts.atRecordId);
  if (opts.snapshot !== undefined) query.set('snapshot', opts.snapshot);
  if (opts.beforeRecordId !== undefined) {
    query.set('beforeRecordId', opts.beforeRecordId);
  }
  if (opts.limit !== undefined) query.set('limit', String(opts.limit));
  const value = query.toString();
  return value ? `?${value}` : '';
}

export function turnIndexPageSuffix(
  opts: DaemonSessionTurnIndexPageOptions,
): string {
  const query = new URLSearchParams();
  if (opts.snapshot !== undefined) query.set('snapshot', opts.snapshot);
  if (opts.start !== undefined) query.set('start', String(opts.start));
  if (opts.limit !== undefined) query.set('limit', String(opts.limit));
  if (opts.chapterTimeZone !== undefined)
    query.set('chapterTimeZone', opts.chapterTimeZone);
  if (opts.includeBookmarks) query.set('includeBookmarks', '1');
  const value = query.toString();
  return value ? `?${value}` : '';
}

export interface DaemonSessionTasksOptions {
  includeSubSessions?: boolean;
  /** Also list launches on linked daemons; see `daemonLink`. */
  includeRemoteSubSessions?: boolean;
  includeManagedSubSessions?: boolean;
  /** Include bounded recent event buffers for monitor tasks. */
  includeMonitorEvents?: boolean;
}

export function sessionTasksSuffix(opts: DaemonSessionTasksOptions): string {
  const query = new URLSearchParams();
  if (opts.includeSubSessions) {
    query.set('includeSubSessions', 'true');
    if (opts.includeManagedSubSessions)
      query.set('includeManagedSubSessions', 'true');
    if (opts.includeRemoteSubSessions) {
      query.set('includeRemoteSubSessions', 'true');
    }
  }
  if (opts.includeMonitorEvents) {
    query.set('includeMonitorEvents', 'true');
  }
  const value = query.toString();
  return value ? `?${value}` : '';
}
