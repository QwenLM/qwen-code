/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Messages, WebShellLanguage } from '../../i18n.js';

export const LIVE_COMMAND_MESSAGES = {
  en: {
    'toolGroup.live.running': 'Running',
    'toolGroup.live.waiting': 'Waiting',
    'runningCommands.live.running': 'Running',
    'runningCommands.live.waiting': 'Waiting',
    'runningCommands.live.remaining': (v) => `${v?.time} left`,
  },
  'zh-CN': {
    'toolGroup.live.running': '正在执行',
    'toolGroup.live.waiting': '等待中',
    'runningCommands.live.running': '正在执行',
    'runningCommands.live.waiting': '等待中',
    'runningCommands.live.remaining': (v) => `剩余 ${v?.time}`,
  },
  'zh-TW': {
    'toolGroup.live.running': '正在執行',
    'toolGroup.live.waiting': '等待中',
    'runningCommands.live.running': '正在執行',
    'runningCommands.live.waiting': '等待中',
    'runningCommands.live.remaining': (v) => `剩餘 ${v?.time}`,
  },
  ru: {
    'toolGroup.live.running': 'Выполняется',
    'toolGroup.live.waiting': 'Ожидание',
    'runningCommands.live.running': 'Выполняется',
    'runningCommands.live.waiting': 'Ожидание',
    'runningCommands.live.remaining': (v) => `Осталось ${v?.time}`,
  },
  ar: {
    'toolGroup.live.running': 'قيد التنفيذ',
    'toolGroup.live.waiting': 'قيد الانتظار',
    'runningCommands.live.running': 'قيد التنفيذ',
    'runningCommands.live.waiting': 'قيد الانتظار',
    'runningCommands.live.remaining': (v) => `المتبقي ${v?.time}`,
  },
  ja: {
    'toolGroup.live.running': '実行中',
    'toolGroup.live.waiting': '待機中',
    'runningCommands.live.running': '実行中',
    'runningCommands.live.waiting': '待機中',
    'runningCommands.live.remaining': (v) => `${v?.time} 残り`,
  },
} satisfies Record<WebShellLanguage, Messages>;
