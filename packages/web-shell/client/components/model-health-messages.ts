/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ModelHealthMessages {
  sortDefault: string;
  sortHealth: string;
  sortButtonAriaLabel: string;
  sourceProviderDetail: string;
  sourceLocalDetail: string;
  baselineOnlyDetail: string;
  baselineShort: string;
  localFaultOverrideDetail: string;
  statusHealthy: string;
  statusDegraded: string;
  statusUnhealthy: string;
  statusUnknown: string;
  tokPerSec: (value: number) => string;
  secondsShort: (sec: number) => string;
  ttftLabel: (sec: number) => string;
  ttftP50P95Label: (p50Sec: number, p95Sec: number) => string;
  ttftP95OnlyLabel: (p95Sec: number) => string;
  genSpeedLabel: (tps: number) => string;
  errorRateLabel: (errors: number, requests: number, pct: number) => string;
  errorRatePctOnly: (pct: number) => string;
  retryRateLabel: (retries: number, requests: number, pct: number) => string;
  retryRatePctOnly: (pct: number) => string;
  cacheReadRateLabel: (pct: number) => string;
  errorCountShort: (count: number) => string;
  errorPctShort: (pct: number) => string;
  activeSessionsShort: (count: number) => string;
  activeSessionsDetail: (count: number) => string;
  recentErrorDetail: (label: string, ago: string) => string;
  noteDetail: (note: string) => string;
  justNow: string;
  secondsAgo: (s: number) => string;
  minutesAgo: (m: number) => string;
  hoursAgo: (h: number) => string;
  reasonLabels: Record<string, string>;
}

const EN_MESSAGES: ModelHealthMessages = {
  sortDefault: 'Default',
  sortHealth: 'Health & speed',
  sortButtonAriaLabel:
    'Toggle model sort order between default and health/speed',
  sourceProviderDetail: 'Source: Model Provider',
  sourceLocalDetail: 'Source: Local 15m observation',
  baselineOnlyDetail: 'Historical baseline (24h) · No live traffic in last 15m',
  baselineShort: '24h',
  localFaultOverrideDetail: 'Local fault detected on this daemon',
  statusHealthy: 'Healthy',
  statusDegraded: 'Degraded',
  statusUnhealthy: 'Unhealthy',
  statusUnknown: 'No data',
  tokPerSec: (v) => `${v} tok/s`,
  secondsShort: (s) => `${s}s`,
  ttftLabel: (s) => `TTFT P50: ${s}s`,
  ttftP50P95Label: (p50, p95) => `TTFT P50: ${p50}s / P95: ${p95}s`,
  ttftP95OnlyLabel: (p95) => `TTFT P95: ${p95}s`,
  genSpeedLabel: (tps) => `Generation: ${tps} tok/s`,
  errorRateLabel: (errors, requests, pct) =>
    `Errors: ${errors}/${requests} (${pct}%)`,
  errorRatePctOnly: (pct) => `Error rate: ${pct}%`,
  retryRateLabel: (retries, requests, pct) =>
    `Retries: ${retries}/${requests} (${pct}%)`,
  retryRatePctOnly: (pct) => `Retry rate: ${pct}%`,
  cacheReadRateLabel: (pct) => `Cache read: ${pct}%`,
  errorCountShort: (count) => `err×${count}`,
  errorPctShort: (pct) => `err ${pct}%`,
  activeSessionsShort: (count) => `${count} active`,
  activeSessionsDetail: (count) => `Active sessions (5m): ${count}`,
  recentErrorDetail: (label, ago) => `Last error: ${label} (${ago})`,
  noteDetail: (note) => `Provider note: ${note}`,
  justNow: 'just now',
  secondsAgo: (s) => `${s}s ago`,
  minutesAgo: (m) => `${m}m ago`,
  hoursAgo: (h) => `${h}h ago`,
  reasonLabels: {
    rate_limited: 'rate limited',
    permission_denied: 'permission / quota',
    authentication_failed: 'auth failed',
    payment_required: 'billing required',
    quota_exceeded: 'quota exceeded',
    timeout: 'timeout',
    server_error: 'server error',
    overloaded: 'overloaded',
    network_error: 'network error',
    cancelled: 'cancelled',
    context_length_exceeded: 'context length exceeded',
    content_filtered: 'content filtered',
    not_found: 'not found',
    invalid_request: 'invalid request',
    service_unavailable: 'service unavailable',
    invalid_response: 'invalid response',
    unknown: 'unknown error',
  },
};
const JA_MESSAGES: ModelHealthMessages = {
  sortDefault: 'デフォルト',
  sortHealth: '健全性と速度',
  sortButtonAriaLabel: 'モデルの並び順をデフォルトと正常性/速度で切り替え',
  sourceProviderDetail: 'ソース: モデルプロバイダー',
  sourceLocalDetail: 'ソース: ローカル 15 分の観測',
  baselineOnlyDetail:
    '過去のベースライン (24時間) · 直近 15 分のライブトラフィックなし',
  baselineShort: '24時間',
  localFaultOverrideDetail: 'このデーモンでローカルの障害を検出しました',
  statusHealthy: '正常',
  statusDegraded: '機能低下',
  statusUnhealthy: '異常',
  statusUnknown: 'データなし',
  tokPerSec: (v) => `${v}tok/s`,
  secondsShort: (s) => `${s}s`,
  ttftLabel: (s) => `TTFT P50: ${s}s`,
  ttftP50P95Label: (p50Sec, p95Sec) => `TTFT P50: ${p50Sec}s / P95: ${p95Sec}s`,
  ttftP95OnlyLabel: (p95Sec) => `TTFT P95: ${p95Sec}s`,
  genSpeedLabel: (tps) => `生成: ${tps}tok/s`,
  errorRateLabel: (errors, requests, pct) =>
    `エラー: ${errors}/${requests} (${pct}%)`,
  errorRatePctOnly: (pct) => `エラー率: ${pct}%`,
  retryRateLabel: (retries, requests, pct) =>
    `リトライ: ${retries}/${requests} (${pct}%)`,
  retryRatePctOnly: (pct) => `リトライ率: ${pct}%`,
  cacheReadRateLabel: (pct) => `キャッシュ読み取り: ${pct}%`,
  errorCountShort: (count) => `err×${count}`,
  errorPctShort: (pct) => `err ${pct}%`,
  activeSessionsShort: (count) => `${count} アクティブ`,
  activeSessionsDetail: (count) => `アクティブなセッション (5分): ${count}`,
  recentErrorDetail: (label, ago) => `前回のエラー: ${label} (${ago})`,
  noteDetail: (note) => `プロバイダーからの注意: ${note}`,
  justNow: 'たった今',
  secondsAgo: (s) => `${s}秒前`,
  minutesAgo: (m) => `${m}分前`,
  hoursAgo: (h) => `${h}時間前`,
  reasonLabels: {
    rate_limited: 'レート制限中',
    permission_denied: '権限 / クォータ',
    authentication_failed: '認証に失敗しました',
    payment_required: '課金設定が必要',
    quota_exceeded: 'クォータ超過',
    timeout: 'タイムアウト',
    server_error: 'サーバーエラー',
    overloaded: '過負荷',
    network_error: 'ネットワークエラー',
    cancelled: 'キャンセル済み',
    context_length_exceeded: 'コンテキスト長を超過しました',
    content_filtered: 'コンテンツがフィルタリングされました',
    not_found: '見つかりません',
    invalid_request: '無効なリクエスト',
    service_unavailable: 'サービス利用不可',
    invalid_response: '無効なレスポンス',
    unknown: '不明なエラー',
  },
};

const ZH_CN_MESSAGES: ModelHealthMessages = {
  sortDefault: '默认顺序',
  sortHealth: '按状态与速度',
  sortButtonAriaLabel: '切换模型列表排序（默认顺序 / 按状态与速度）',
  sourceProviderDetail: '来源：Model Provider 提供',
  sourceLocalDetail: '来源：本机近 15 分钟观测',
  baselineOnlyDetail: '历史基线 (24h)，暂无近 15 分钟实时流量',
  baselineShort: '24h',
  localFaultOverrideDetail: '本机近期检测到故障（已覆盖状态）',
  statusHealthy: '正常',
  statusDegraded: '较慢/波动',
  statusUnhealthy: '异常',
  statusUnknown: '暂无数据',
  tokPerSec: (v) => `${v} tok/s`,
  secondsShort: (s) => `${s}s`,
  ttftLabel: (s) => `首字 TTFT P50：${s}s`,
  ttftP50P95Label: (p50, p95) => `首字 TTFT P50：${p50}s / P95：${p95}s`,
  ttftP95OnlyLabel: (p95) => `首字 TTFT P95：${p95}s`,
  genSpeedLabel: (tps) => `纯生成速度：${tps} tok/s`,
  errorRateLabel: (errors, requests, pct) =>
    `错误：${errors}/${requests} (${pct}%)`,
  errorRatePctOnly: (pct) => `错误率：${pct}%`,
  retryRateLabel: (retries, requests, pct) =>
    `重试：${retries}/${requests} (${pct}%)`,
  retryRatePctOnly: (pct) => `重试率：${pct}%`,
  cacheReadRateLabel: (pct) => `缓存命中率：${pct}%`,
  errorCountShort: (count) => `错×${count}`,
  errorPctShort: (pct) => `错 ${pct}%`,
  activeSessionsShort: (count) => `${count}活跃`,
  activeSessionsDetail: (count) => `近 5 分钟活跃会话：${count}`,
  recentErrorDetail: (label, ago) => `最近报错：${label}（${ago}）`,
  noteDetail: (note) => `提供方说明：${note}`,
  justNow: '刚刚',
  secondsAgo: (s) => `${s}秒前`,
  minutesAgo: (m) => `${m}分钟前`,
  hoursAgo: (h) => `${h}小时前`,
  reasonLabels: {
    rate_limited: '限流',
    permission_denied: '无权限/额度',
    authentication_failed: '鉴权失败',
    payment_required: '余额不足',
    quota_exceeded: '额度耗尽',
    timeout: '超时',
    server_error: '服务端错误',
    overloaded: '过载',
    network_error: '网络错误',
    cancelled: '已取消',
    context_length_exceeded: '上下文超长',
    content_filtered: '内容被过滤',
    not_found: '未找到',
    invalid_request: '请求无效',
    service_unavailable: '服务不可用',
    invalid_response: '响应无效',
    unknown: '未知错误',
  },
};

const ZH_TW_MESSAGES: ModelHealthMessages = {
  sortDefault: '預設順序',
  sortHealth: '依狀態與速度',
  sortButtonAriaLabel: '切換模型清單排序（預設順序 / 依狀態與速度）',
  sourceProviderDetail: '來源：Model Provider 提供',
  sourceLocalDetail: '來源：本機近 15 分鐘觀測',
  baselineOnlyDetail: '歷史基線 (24h)，暫無近 15 分鐘即時流量',
  baselineShort: '24h',
  localFaultOverrideDetail: '本機近期偵測到故障（已覆寫狀態）',
  statusHealthy: '正常',
  statusDegraded: '較慢/波動',
  statusUnhealthy: '異常',
  statusUnknown: '暫無資料',
  tokPerSec: (v) => `${v} tok/s`,
  secondsShort: (s) => `${s}s`,
  ttftLabel: (s) => `首字 TTFT P50：${s}s`,
  ttftP50P95Label: (p50, p95) => `首字 TTFT P50：${p50}s / P95：${p95}s`,
  ttftP95OnlyLabel: (p95) => `首字 TTFT P95：${p95}s`,
  genSpeedLabel: (tps) => `純生成速度：${tps} tok/s`,
  errorRateLabel: (errors, requests, pct) =>
    `錯誤：${errors}/${requests} (${pct}%)`,
  errorRatePctOnly: (pct) => `錯誤率：${pct}%`,
  retryRateLabel: (retries, requests, pct) =>
    `重試：${retries}/${requests} (${pct}%)`,
  retryRatePctOnly: (pct) => `重試率：${pct}%`,
  cacheReadRateLabel: (pct) => `快取命中率：${pct}%`,
  errorCountShort: (count) => `錯×${count}`,
  errorPctShort: (pct) => `錯 ${pct}%`,
  activeSessionsShort: (count) => `${count}活躍`,
  activeSessionsDetail: (count) => `近 5 分鐘活躍工作階段：${count}`,
  recentErrorDetail: (label, ago) => `最近錯誤：${label}（${ago}）`,
  noteDetail: (note) => `提供方說明：${note}`,
  justNow: '剛剛',
  secondsAgo: (s) => `${s}秒前`,
  minutesAgo: (m) => `${m}分鐘前`,
  hoursAgo: (h) => `${h}小時前`,
  reasonLabels: {
    rate_limited: '限流',
    permission_denied: '無權限/額度',
    authentication_failed: '驗證失敗',
    payment_required: '餘額不足',
    quota_exceeded: '額度耗盡',
    timeout: '逾時',
    server_error: '伺服器錯誤',
    overloaded: '過載',
    network_error: '網路錯誤',
    cancelled: '已取消',
    context_length_exceeded: '上下文過長',
    content_filtered: '內容被過濾',
    not_found: '找不到',
    invalid_request: '請求無效',
    service_unavailable: '服務無法使用',
    invalid_response: '回應無效',
    unknown: '未知錯誤',
  },
};

export function getModelHealthMessages(locale?: string): ModelHealthMessages {
  const lower = typeof locale === 'string' ? locale.toLowerCase() : '';
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk')) {
    return ZH_TW_MESSAGES;
  }
  if (lower.startsWith('zh')) {
    return ZH_CN_MESSAGES;
  }
  if (lower.startsWith('ja')) {
    return JA_MESSAGES;
  }
  return EN_MESSAGES;
}
