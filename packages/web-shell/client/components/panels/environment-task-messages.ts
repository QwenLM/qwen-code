/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const ENVIRONMENT_TASK_MESSAGES_EN: Record<string, MessageEntry> = {
  'environment.tasksCountRunningAria': (v) =>
    `${v?.['running'] ?? 0} running of ${v?.['total'] ?? 0} total`,
  'environment.tasksCountTotalAria': (v) => `${v?.['total'] ?? 0} total`,
  'environment.tasksSettledGroup': (v) => `Completed (${v?.['count'] ?? 0})`,
  'environment.taskMeta.exitCode': (v) => `exit ${v?.['code'] ?? 0}`,
  'environment.taskMeta.events': (v) =>
    Number(v?.['count'] ?? 0) === 1 ? '1 event' : `${v?.['count'] ?? 0} events`,
  'environment.taskMeta.dropped': (v) => `${v?.['count'] ?? 0} dropped`,
  'environment.taskMeta.tools': (v) =>
    Number(v?.['count'] ?? 0) === 1 ? '1 tool' : `${v?.['count'] ?? 0} tools`,
};
export const ENVIRONMENT_TASK_MESSAGES_JA: Record<string, MessageEntry> = {
  'environment.tasksCountRunningAria': (v) =>
    `${v?.['running'] ?? 0} 件実行中 / 全 ${v?.['total'] ?? 0} 合計`,
  'environment.tasksCountTotalAria': (v) => `${v?.['total'] ?? 0} 合計`,
  'environment.tasksSettledGroup': (v) => `完了 (${v?.['count'] ?? 0})`,
  'environment.taskMeta.exitCode': (v) => `終了コード ${v?.['code'] ?? 0}`,
  'environment.taskMeta.events': (v) =>
    Number(v?.['count'] ?? 0) === 1
      ? '1 件のイベント'
      : `${v?.['count'] ?? 0} 件のイベント`,
  'environment.taskMeta.dropped': (v) => `${v?.['count'] ?? 0} 破棄済み`,
  'environment.taskMeta.tools': (v) =>
    Number(v?.['count'] ?? 0) === 1
      ? '1 件のツール'
      : `${v?.['count'] ?? 0} ツール`,
};

export const ENVIRONMENT_TASK_MESSAGES_ZH: Record<string, MessageEntry> = {
  'environment.tasksCountRunningAria': (v) =>
    `${v?.['running'] ?? 0} 个运行中，共 ${v?.['total'] ?? 0} 项`,
  'environment.tasksCountTotalAria': (v) => `共 ${v?.['total'] ?? 0} 项`,
  'environment.tasksSettledGroup': (v) => `已完成 ${v?.['count'] ?? 0} 项`,
  'environment.taskMeta.exitCode': (v) => `退出码 ${v?.['code'] ?? 0}`,
  'environment.taskMeta.events': (v) => `${v?.['count'] ?? 0} 条事件`,
  'environment.taskMeta.dropped': (v) => `丢弃 ${v?.['count'] ?? 0} 行`,
  'environment.taskMeta.tools': (v) => `${v?.['count'] ?? 0} 次工具`,
};

export const ENVIRONMENT_TASK_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'environment.tasksCountRunningAria': (v) =>
    `${v?.['running'] ?? 0} 個執行中，共 ${v?.['total'] ?? 0} 項`,
  'environment.tasksCountTotalAria': (v) => `共 ${v?.['total'] ?? 0} 項`,
  'environment.tasksSettledGroup': (v) => `已完成 ${v?.['count'] ?? 0} 項`,
  'environment.taskMeta.exitCode': (v) => `結束碼 ${v?.['code'] ?? 0}`,
  'environment.taskMeta.events': (v) => `${v?.['count'] ?? 0} 筆事件`,
  'environment.taskMeta.dropped': (v) => `略過 ${v?.['count'] ?? 0} 行`,
  'environment.taskMeta.tools': (v) => `${v?.['count'] ?? 0} 次工具`,
};

export const ENVIRONMENT_TASK_MESSAGES_RU: Record<string, MessageEntry> = {
  'environment.tasksCountRunningAria': (v) =>
    `Выполняется ${v?.['running'] ?? 0} из ${v?.['total'] ?? 0}`,
  'environment.tasksCountTotalAria': (v) => `Всего: ${v?.['total'] ?? 0}`,
  'environment.tasksSettledGroup': (v) => `Завершённые (${v?.['count'] ?? 0})`,
  'environment.taskMeta.exitCode': (v) => `код ${v?.['code'] ?? 0}`,
  'environment.taskMeta.events': (v) => `Событий: ${v?.['count'] ?? 0}`,
  'environment.taskMeta.dropped': (v) => `Пропущено: ${v?.['count'] ?? 0}`,
  'environment.taskMeta.tools': (v) => `Инструментов: ${v?.['count'] ?? 0}`,
};

export const ENVIRONMENT_TASK_MESSAGES_AR: Record<string, MessageEntry> = {
  'environment.tasksCountRunningAria': (v) =>
    `${v?.['running'] ?? 0} قيد التشغيل من إجمالي ${v?.['total'] ?? 0}`,
  'environment.tasksCountTotalAria': (v) => `الإجمالي ${v?.['total'] ?? 0}`,
  'environment.tasksSettledGroup': (v) => `المكتملة (${v?.['count'] ?? 0})`,
  'environment.taskMeta.exitCode': (v) => `رمز الخروج ${v?.['code'] ?? 0}`,
  'environment.taskMeta.events': (v) => {
    const count = v?.['count'] ?? 0;
    return arPlural(
      count,
      '0 أحداث',
      'حدث واحد',
      'حدثان',
      `${count} أحداث`,
      `${count} حدثًا`,
      `${count} حدث`,
    );
  },
  'environment.taskMeta.dropped': (v) => {
    const count = v?.['count'] ?? 0;
    return arPlural(
      count,
      'تم تجاهل 0 سطر',
      'تم تجاهل سطر واحد',
      'تم تجاهل سطرين',
      `تم تجاهل ${count} أسطر`,
      `تم تجاهل ${count} سطرًا`,
      `تم تجاهل ${count} سطر`,
    );
  },
  'environment.taskMeta.tools': (v) => {
    const count = v?.['count'] ?? 0;
    return arPlural(
      count,
      '0 أدوات',
      'أداة واحدة',
      'أداتان',
      `${count} أدوات`,
      `${count} أداة`,
      `${count} أداة`,
    );
  },
};
