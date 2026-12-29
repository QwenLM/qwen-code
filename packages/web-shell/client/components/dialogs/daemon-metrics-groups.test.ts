/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DAEMON_METRICS_GROUPS,
  countDaemonMetricsGroupCharts,
  isDaemonMetricsChartVisible,
  type DaemonMetricsChartId,
  type DaemonMetricsGroupId,
} from './daemon-metrics-groups';

const ALL_CHART_IDS: readonly DaemonMetricsChartId[] = [
  'concurrency',
  'requests',
  'apiLatency',
  'llmLatency',
  'apiHealth',
  'promptLatency',
  'eventLoop',
  'cpu',
  'memory',
  'pipe',
  'connections',
  'tokens',
];

function group(id: DaemonMetricsGroupId) {
  const found = DAEMON_METRICS_GROUPS.find((g) => g.id === id);
  if (!found) throw new Error(`missing group ${id}`);
  return found;
}

describe('daemon-metrics-groups', () => {
  it('partitions all 12 charts into latency, resources, and connections with no gaps or overlaps', () => {
    const latency = group('latency').chartIds;
    const resources = group('resources').chartIds;
    const connections = group('connections').chartIds;
    const combined = [...latency, ...resources, ...connections];

    expect(latency).toEqual([
      'concurrency',
      'eventLoop',
      'apiLatency',
      'promptLatency',
      'llmLatency',
    ]);
    expect(resources).toEqual(['cpu', 'memory', 'tokens']);
    expect(connections).toEqual([
      'requests',
      'apiHealth',
      'connections',
      'pipe',
    ]);
    expect(combined).toHaveLength(12);
    expect(new Set(combined).size).toBe(12);
    expect([...combined].sort()).toEqual([...ALL_CHART_IDS].sort());
  });

  it('all covers exactly the 12 chart ids in group order', () => {
    expect(group('all').chartIds).toHaveLength(12);
    expect(new Set(group('all').chartIds).size).toBe(12);
    for (const id of ALL_CHART_IDS) {
      expect(isDaemonMetricsChartVisible('all', id)).toBe(true);
    }
    expect(
      group('all').chartIds.filter(
        (id) =>
          isDaemonMetricsChartVisible('latency', id) ||
          isDaemonMetricsChartVisible('resources', id) ||
          isDaemonMetricsChartVisible('connections', id),
      ),
    ).toHaveLength(12);
  });

  it('reports each group chart count and visibility', () => {
    expect(countDaemonMetricsGroupCharts('all')).toBe(12);
    expect(countDaemonMetricsGroupCharts('latency')).toBe(5);
    expect(countDaemonMetricsGroupCharts('resources')).toBe(3);
    expect(countDaemonMetricsGroupCharts('connections')).toBe(4);
    expect(isDaemonMetricsChartVisible('latency', 'concurrency')).toBe(true);
    expect(isDaemonMetricsChartVisible('resources', 'concurrency')).toBe(false);
    expect(isDaemonMetricsChartVisible('connections', 'requests')).toBe(true);
    expect(isDaemonMetricsChartVisible('resources', 'requests')).toBe(false);
  });
});
