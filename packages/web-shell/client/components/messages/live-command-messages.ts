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
    'runningCommands.live.lines': (v) =>
      `${v?.count ?? 0} line${v?.count === 1 ? '' : 's'}`,
    'runningCommands.live.more': (v) => `+${v?.count ?? 0} more`,
  },
  'zh-CN': {
    'runningCommands.live.running': '正在执行',
    'runningCommands.live.waiting': '等待中',
    'runningCommands.live.remaining': (v) => `剩余 ${v?.time}`,
    'runningCommands.live.lines': (v) => `${v?.count ?? 0} 行`,
    'runningCommands.live.more': (v) => `还有 ${v?.count ?? 0} 条`,
  },
  'zh-TW': {
    'runningCommands.live.running': '正在執行',
    'runningCommands.live.waiting': '等待中',
    'runningCommands.live.remaining': (v) => `剩餘 ${v?.time}`,
    'runningCommands.live.lines': (v) => `${v?.count ?? 0} 行`,
    'runningCommands.live.more': (v) => `還有 ${v?.count ?? 0} 條`,
  },
  ru: {
    'runningCommands.live.running': 'Выполняется',
    'runningCommands.live.waiting': 'Ожидание',
    'runningCommands.live.remaining': (v) => `Осталось ${v?.time}`,
    'runningCommands.live.lines': (v) => `${v?.count ?? 0} строк`,
    'runningCommands.live.more': (v) => `Ещё ${v?.count ?? 0}`,
  },
  ar: {
    'runningCommands.live.running': 'قيد التنفيذ',
    'runningCommands.live.waiting': 'قيد الانتظار',
    'runningCommands.live.remaining': (v) => `المتبقي ${v?.time}`,
    'runningCommands.live.lines': (v) => `${v?.count ?? 0} أسطر`,
    'runningCommands.live.more': (v) => `+${v?.count ?? 0} أخرى`,
  },
} satisfies Record<WebShellLanguage, Messages>;
