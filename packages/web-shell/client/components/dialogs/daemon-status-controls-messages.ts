/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { plural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive-only strings for the Daemon Status dialog toolbar controls and
 * sidebar daemon health indicator. Replaced with
 * `daemon-status-controls-messages.transcript-stub.ts` during
 * `--mode transcript` builds so `/export html` stays lean.
 */
export const DAEMON_STATUS_CONTROLS_MESSAGES_EN: Record<string, MessageEntry> =
  {
    'daemon.pauseRefresh': 'Pause refresh',
    'daemon.resumeRefresh': 'Resume refresh',
    'daemon.autoRefreshPaused': 'Auto-refresh paused',
    'daemon.copyDiagnostics': 'Copy diagnostics',
    'daemon.diagnosticsCopied': 'Copied',
    'sidebar.daemonStatusSummary': (v) =>
      `Daemon Status — ${v?.['status'] ?? ''} (${plural(v?.['count'], 'issue')})`,
    'sidebar.daemonStatusLevelOnly': (v) =>
      `Daemon Status — ${v?.['status'] ?? ''}`,
  };
export const DAEMON_STATUS_CONTROLS_MESSAGES_JA: Record<string, MessageEntry> =
  {
    'daemon.pauseRefresh': '更新を一時停止',
    'daemon.resumeRefresh': '更新を再開',
    'daemon.autoRefreshPaused': '自動更新を一時停止中',
    'daemon.copyDiagnostics': '診断情報をコピー',
    'daemon.diagnosticsCopied': 'コピーしました',
    'sidebar.daemonStatusSummary': (v) =>
      `デーモンの状態 — ${v?.['status'] ?? ''} (${`${v?.['count'] ?? 0} 問題`})`,
    'sidebar.daemonStatusLevelOnly': (v) =>
      `デーモンの状態 — ${v?.['status'] ?? ''}`,
  };

export const DAEMON_STATUS_CONTROLS_MESSAGES_ZH: Record<string, MessageEntry> =
  {
    'daemon.pauseRefresh': '暂停刷新',
    'daemon.resumeRefresh': '恢复刷新',
    'daemon.autoRefreshPaused': '已暂停自动刷新',
    'daemon.copyDiagnostics': '复制诊断',
    'daemon.diagnosticsCopied': '已复制',
    'sidebar.daemonStatusSummary': (v) =>
      `Daemon 状态 — ${v?.['status'] ?? ''}（${v?.['count'] ?? 0} 个问题）`,
    'sidebar.daemonStatusLevelOnly': (v) =>
      `Daemon 状态 — ${v?.['status'] ?? ''}`,
  };

export const DAEMON_STATUS_CONTROLS_MESSAGES_RU: Record<string, MessageEntry> =
  {
    'daemon.pauseRefresh': 'Приостановить',
    'daemon.resumeRefresh': 'Возобновить',
    'daemon.autoRefreshPaused': 'Автообновление приостановлено',
    'daemon.copyDiagnostics': 'Копировать диагностику',
    'daemon.diagnosticsCopied': 'Скопировано',
    'sidebar.daemonStatusSummary': (v) =>
      `Состояние демона — ${v?.['status'] ?? ''} (${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'проблема', 'проблемы', 'проблем')})`,
    'sidebar.daemonStatusLevelOnly': (v) =>
      `Состояние демона — ${v?.['status'] ?? ''}`,
  };
