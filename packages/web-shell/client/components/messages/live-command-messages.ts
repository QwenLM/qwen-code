/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Messages, WebShellLanguage } from '../../i18n.js';

export const LIVE_COMMAND_MESSAGES = {
  en: {
    'runningCommands.live.tests': 'Tests',
    'runningCommands.live.currentTest': 'Current test',
    'runningCommands.live.failed': (v) => `${v?.count} failed`,
    'runningCommands.live.packages': 'Packages built',
    'runningCommands.live.running': 'Running',
    'runningCommands.live.waiting': 'Waiting',
    'runningCommands.live.remaining': (v) => `${v?.time} left in wait`,
    'runningCommands.live.background': 'Session background',
    'runningCommands.live.outputAge': (v) => `Last output ${v?.time} ago`,
  },
  'zh-CN': {
    'runningCommands.live.tests': '测试',
    'runningCommands.live.currentTest': '当前测试',
    'runningCommands.live.failed': (v) => `${v?.count} 项失败`,
    'runningCommands.live.packages': '已构建包数',
    'runningCommands.live.running': '正在执行',
    'runningCommands.live.waiting': '定时等待',
    'runningCommands.live.remaining': (v) => `本轮等待剩余 ${v?.time}`,
    'runningCommands.live.background': '本会话后台',
    'runningCommands.live.outputAge': (v) => `最近输出 ${v?.time}前`,
  },
  'zh-TW': {
    'runningCommands.live.tests': '測試',
    'runningCommands.live.currentTest': '目前測試',
    'runningCommands.live.failed': (v) => `${v?.count} 項失敗`,
    'runningCommands.live.packages': '已建置套件數',
    'runningCommands.live.running': '正在執行',
    'runningCommands.live.waiting': '定時等待',
    'runningCommands.live.remaining': (v) => `本輪等待剩餘 ${v?.time}`,
    'runningCommands.live.background': '本工作階段背景',
    'runningCommands.live.outputAge': (v) => `最近輸出 ${v?.time}前`,
  },
  ru: {
    'runningCommands.live.tests': 'Тесты',
    'runningCommands.live.currentTest': 'Текущий тест',
    'runningCommands.live.failed': (v) => `Ошибок: ${v?.count}`,
    'runningCommands.live.packages': 'Собрано пакетов',
    'runningCommands.live.running': 'Выполняется',
    'runningCommands.live.waiting': 'Ожидание',
    'runningCommands.live.remaining': (v) => `Осталось ${v?.time} ожидания`,
    'runningCommands.live.background': 'В фоне сеанса',
    'runningCommands.live.outputAge': (v) => `Вывод ${v?.time} назад`,
  },
  ar: {
    'runningCommands.live.tests': 'الاختبارات',
    'runningCommands.live.currentTest': 'الاختبار الحالي',
    'runningCommands.live.failed': (v) => `عدد الإخفاقات: ${v?.count}`,
    'runningCommands.live.packages': 'الحزم المبنية',
    'runningCommands.live.running': 'قيد التنفيذ',
    'runningCommands.live.waiting': 'قيد الانتظار',
    'runningCommands.live.remaining': (v) => `المتبقي ${v?.time} للانتظار`,
    'runningCommands.live.background': 'خلفية الجلسة',
    'runningCommands.live.outputAge': (v) => `آخر إخراج منذ ${v?.time}`,
  },
  ja: {
    'runningCommands.live.tests': 'テスト',
    'runningCommands.live.currentTest': '現在のテスト',
    'runningCommands.live.failed': (v) => `${v?.count} 件失敗`,
    'runningCommands.live.packages': 'ビルド済みパッケージ',
    'runningCommands.live.running': '実行中',
    'runningCommands.live.waiting': '待機中',
    'runningCommands.live.remaining': (v) => `待機残り ${v?.time}`,
    'runningCommands.live.background': 'セッションのバックグラウンド',
    'runningCommands.live.outputAge': (v) => `最終出力 ${v?.time}前`,
  },
} satisfies Record<WebShellLanguage, Messages>;
