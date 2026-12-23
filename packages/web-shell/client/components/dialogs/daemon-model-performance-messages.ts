/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type ModelPerfSortKey =
  | 'status'
  | 'speed'
  | 'ttft'
  | 'errorRate'
  | 'activeSessions';

export interface DaemonModelPerformanceMessages {
  title: string;
  subtitle: (routeCount: number) => string;
  refresh: string;
  refreshing: string;
  loading: string;
  loadFailed: string;
  empty: string;
  sortLabel: string;
  sortOptions: Record<ModelPerfSortKey, string>;
  columns: {
    model: string;
    status: string;
    speed: string;
    ttft: string;
    errorRetry: string;
    cacheRead: string;
    activeSessions: string;
  };
  sourceProvider: string;
  sourceLocal: string;
  sourceBaseline: string;
  localFaultBadge: string;
  baselineTooltip: string;
  statusLabels: {
    healthy: string;
    degraded: string;
    unhealthy: string;
    unknown: string;
  };
  baselineSpeedTitle: string;
  baselineTtftTitle: string;
  baselineRateTitle: string;
  baselineCacheTitle: string;
  requestsTooltip: (
    requests: number,
    errors: number,
    retries: number,
  ) => string;
}

const EN_MESSAGES: DaemonModelPerformanceMessages = {
  title: 'Model route performance',
  subtitle: (count) =>
    count === 1
      ? '1 route tracked (15m live / 24h baseline)'
      : `${count} routes tracked (15m live / 24h baseline)`,
  refresh: 'Refresh',
  refreshing: 'Refreshing…',
  loading: 'Loading model route performance…',
  loadFailed: 'Failed to load model route performance',
  empty:
    'No model routes recorded yet. Send a prompt or push provider telemetry to compare route speed, TTFT, retries, and cache hit rate.',
  sortLabel: 'Sort by',
  sortOptions: {
    status: 'Status & speed',
    speed: 'Speed',
    ttft: 'TTFT',
    errorRate: 'Error rate',
    activeSessions: 'Active sessions',
  },
  columns: {
    model: 'Model / Endpoint',
    status: 'Status',
    speed: 'Speed',
    ttft: 'TTFT P50 / P95',
    errorRetry: 'Error / Retry',
    cacheRead: 'Cache hit',
    activeSessions: 'Active',
  },
  sourceProvider: 'Provider',
  sourceLocal: 'Local',
  sourceBaseline: '24h baseline',
  localFaultBadge: 'Local fault',
  baselineTooltip: 'Historical 24h baseline (no live traffic in last 15m)',
  statusLabels: {
    healthy: 'Healthy',
    degraded: 'Degraded',
    unhealthy: 'Unhealthy',
    unknown: 'No live data',
  },
  baselineSpeedTitle: '24h historical average speed (no live 15m samples)',
  baselineTtftTitle: '24h historical TTFT P50 / P95 (no live 15m samples)',
  baselineRateTitle: '24h historical error / retry rate (no live 15m samples)',
  baselineCacheTitle: '24h historical cache hit rate (no live 15m samples)',
  requestsTooltip: (requests, errors, retries) =>
    `${requests} req · ${errors} err · ${retries} retry`,
};

const ZH_CN_MESSAGES: DaemonModelPerformanceMessages = {
  title: '模型路由性能对比',
  subtitle: (count) => `已跟踪 ${count} 条路由（近 15 分钟实时 / 24h 基线）`,
  refresh: '刷新',
  refreshing: '刷新中…',
  loading: '正在加载模型路由性能数据…',
  loadFailed: '加载模型路由性能数据失败',
  empty:
    '暂无模型路由性能记录。发送对话请求或推送 Provider 健康数据后，可在此横向对比速度、首字延迟、重试率与缓存命中率。',
  sortLabel: '排序',
  sortOptions: {
    status: '状态与速度',
    speed: '速度',
    ttft: '首字延迟',
    errorRate: '错误率',
    activeSessions: '活跃会话',
  },
  columns: {
    model: '模型 / 端点主机',
    status: '状态',
    speed: '速度',
    ttft: 'TTFT P50 / P95',
    errorRetry: '错误 / 重试率',
    cacheRead: '缓存命中',
    activeSessions: '活跃会话',
  },
  sourceProvider: 'Provider',
  sourceLocal: '本地',
  sourceBaseline: '24h 基线',
  localFaultBadge: '本机故障',
  baselineTooltip: '历史基线 (24h)，暂无近 15 分钟实时流量',
  statusLabels: {
    healthy: '正常',
    degraded: '较慢/波动',
    unhealthy: '异常',
    unknown: '暂无实时',
  },
  baselineSpeedTitle: '24h 历史参考速度（暂无近 15 分钟实时流量）',
  baselineTtftTitle: '24h 历史参考 TTFT P50 / P95（暂无近 15 分钟实时流量）',
  baselineRateTitle: '24h 历史参考错误 / 重试率（暂无近 15 分钟实时流量）',
  baselineCacheTitle: '24h 历史参考缓存命中率（暂无近 15 分钟实时流量）',
  requestsTooltip: (requests, errors, retries) =>
    `请求 ${requests} · 错误 ${errors} · 重试 ${retries}`,
};

const ZH_TW_MESSAGES: DaemonModelPerformanceMessages = {
  title: '模型路由效能對比',
  subtitle: (count) => `已追蹤 ${count} 條路由（近 15 分鐘即時 / 24h 基線）`,
  refresh: '重新整理',
  refreshing: '重新整理中…',
  loading: '正在載入模型路由效能資料…',
  loadFailed: '載入模型路由效能資料失敗',
  empty:
    '尚無模型路由效能記錄。發送對話請求或推送 Provider 健康資料後，可在此橫向對比速度、首字延遲、重試率與快取命中率。',
  sortLabel: '排序',
  sortOptions: {
    status: '狀態與速度',
    speed: '速度',
    ttft: '首字延遲',
    errorRate: '錯誤率',
    activeSessions: '活躍工作階段',
  },
  columns: {
    model: '模型 / 端點主機',
    status: '狀態',
    speed: '速度',
    ttft: 'TTFT P50 / P95',
    errorRetry: '錯誤 / 重試率',
    cacheRead: '快取命中',
    activeSessions: '活躍工作階段',
  },
  sourceProvider: 'Provider',
  sourceLocal: '本機',
  sourceBaseline: '24h 基線',
  localFaultBadge: '本機故障',
  baselineTooltip: '歷史基線 (24h)，暫無近 15 分鐘即時流量',
  statusLabels: {
    healthy: '正常',
    degraded: '較慢/波動',
    unhealthy: '異常',
    unknown: '暫無即時',
  },
  baselineSpeedTitle: '24h 歷史參考速度（暫無近 15 分鐘即時流量）',
  baselineTtftTitle: '24h 歷史參考 TTFT P50 / P95（暫無近 15 分鐘即時流量）',
  baselineRateTitle: '24h 歷史參考錯誤 / 重試率（暫無近 15 分鐘即時流量）',
  baselineCacheTitle: '24h 歷史參考快取命中率（暫無近 15 分鐘即時流量）',
  requestsTooltip: (requests, errors, retries) =>
    `請求 ${requests} · 錯誤 ${errors} · 重試 ${retries}`,
};

export function getDaemonModelPerformanceMessages(
  locale?: string,
): DaemonModelPerformanceMessages {
  const lower = typeof locale === 'string' ? locale.toLowerCase() : '';
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk')) {
    return ZH_TW_MESSAGES;
  }
  if (lower.startsWith('zh')) {
    return ZH_CN_MESSAGES;
  }
  return EN_MESSAGES;
}
