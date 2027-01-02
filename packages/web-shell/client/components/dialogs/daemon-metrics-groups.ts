/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonMetricsChartId =
  | 'concurrency'
  | 'requests'
  | 'apiLatency'
  | 'llmLatency'
  | 'apiHealth'
  | 'promptLatency'
  | 'eventLoop'
  | 'cpu'
  | 'memory'
  | 'pipe'
  | 'connections'
  | 'tokens';

export type DaemonMetricsGroupId =
  | 'all'
  | 'latency'
  | 'resources'
  | 'connections';

export interface DaemonMetricsGroup {
  id: DaemonMetricsGroupId;
  labelKey: string;
  chartIds: readonly DaemonMetricsChartId[];
}

export const DAEMON_METRICS_GROUP_LABEL_KEYS: Readonly<
  Record<DaemonMetricsGroupId, string>
> = {
  all: 'daemon.charts.group.all',
  latency: 'daemon.charts.group.latency',
  resources: 'daemon.charts.group.resources',
  connections: 'daemon.charts.group.connections',
};

const LATENCY_CHART_IDS: readonly DaemonMetricsChartId[] = [
  'concurrency',
  'eventLoop',
  'apiLatency',
  'promptLatency',
  'llmLatency',
];

const RESOURCE_CHART_IDS: readonly DaemonMetricsChartId[] = [
  'cpu',
  'memory',
  'tokens',
];

const CONNECTION_CHART_IDS: readonly DaemonMetricsChartId[] = [
  'requests',
  'apiHealth',
  'connections',
  'pipe',
];

export const DAEMON_METRICS_GROUPS: readonly DaemonMetricsGroup[] = [
  {
    id: 'all',
    labelKey: DAEMON_METRICS_GROUP_LABEL_KEYS.all,
    chartIds: [
      ...LATENCY_CHART_IDS,
      ...RESOURCE_CHART_IDS,
      ...CONNECTION_CHART_IDS,
    ],
  },
  {
    id: 'latency',
    labelKey: DAEMON_METRICS_GROUP_LABEL_KEYS.latency,
    chartIds: LATENCY_CHART_IDS,
  },
  {
    id: 'resources',
    labelKey: DAEMON_METRICS_GROUP_LABEL_KEYS.resources,
    chartIds: RESOURCE_CHART_IDS,
  },
  {
    id: 'connections',
    labelKey: DAEMON_METRICS_GROUP_LABEL_KEYS.connections,
    chartIds: CONNECTION_CHART_IDS,
  },
];

const CHART_IDS_BY_GROUP: Readonly<
  Record<DaemonMetricsGroupId, ReadonlySet<DaemonMetricsChartId>>
> = {
  all: new Set(DAEMON_METRICS_GROUPS[0]!.chartIds),
  latency: new Set(LATENCY_CHART_IDS),
  resources: new Set(RESOURCE_CHART_IDS),
  connections: new Set(CONNECTION_CHART_IDS),
};

export function isDaemonMetricsChartVisible(
  group: DaemonMetricsGroupId,
  chartId: DaemonMetricsChartId,
): boolean {
  return CHART_IDS_BY_GROUP[group].has(chartId);
}

export function countDaemonMetricsGroupCharts(
  group: DaemonMetricsGroupId,
): number {
  return CHART_IDS_BY_GROUP[group].size;
}
