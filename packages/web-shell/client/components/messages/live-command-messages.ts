/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Messages, WebShellLanguage } from '../../i18n.js';

export const LIVE_COMMAND_MESSAGES = {
  en: {
    'runningCommands.live.running': 'Running',
    'runningCommands.live.waiting': 'Waiting',
    'runningCommands.live.remaining': (v) => `${v?.time} left`,
  },
  'zh-CN': {
    'runningCommands.live.running': '正在执行',
    'runningCommands.live.waiting': '定时等待',
    'runningCommands.live.remaining': (v) => `剩余 ${v?.time}`,
  },
  'zh-TW': {
    'runningCommands.live.running': '正在執行',
    'runningCommands.live.waiting': '定時等待',
    'runningCommands.live.remaining': (v) => `剩餘 ${v?.time}`,
  },
  ru: {
    'runningCommands.live.running': 'Выполняется',
    'runningCommands.live.waiting': 'Ожидание',
    'runningCommands.live.remaining': (v) => `Осталось ${v?.time}`,
  },
  ar: {
    'runningCommands.live.running': 'قيد التنفيذ',
    'runningCommands.live.waiting': 'قيد الانتظار',
    'runningCommands.live.remaining': (v) => `المتبقي ${v?.time}`,
  },
  ja: {
    'runningCommands.live.running': '実行中',
    'runningCommands.live.waiting': '待機中',
    'runningCommands.live.remaining': (v) => `${v?.time} 残り`,
  },
} satisfies Record<WebShellLanguage, Messages>;
