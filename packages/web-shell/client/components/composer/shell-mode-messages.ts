/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type ShellModeMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const SHELL_MODE_MESSAGES_EN: Record<string, ShellModeMessage> = {
  'composerAdd.shell.label': 'Run command',
  'composerAdd.shell.exitLabel': 'Exit shell mode',
  'composerAdd.shell.description': 'Run a shell command directly',
  'composerAdd.shell.chipLabel': 'Shell',
  'composerAdd.shell.exitHint': 'Esc / Backspace to exit',
  'composerAdd.shell.cwd': (v) => `Working directory: ${v?.cwd ?? ''}`,
  'composerShell.attachmentsUnsupported':
    'Remove attachments before running a shell command.',
  'composerShell.busy':
    'Wait for the current response to finish before running a shell command.',
};

export const SHELL_MODE_MESSAGES_ZH: Record<string, ShellModeMessage> = {
  'composerAdd.shell.label': '运行命令',
  'composerAdd.shell.exitLabel': '退出命令模式',
  'composerAdd.shell.description': '直接执行终端命令，不调用模型',
  'composerAdd.shell.chipLabel': 'Shell',
  'composerAdd.shell.exitHint': 'Esc / Backspace 退出',
  'composerAdd.shell.cwd': (v) => `工作目录：${v?.cwd ?? ''}`,
  'composerShell.attachmentsUnsupported': '运行 Shell 命令前请先移除附件。',
  'composerShell.busy': '请等待当前回复完成后再运行 Shell 命令。',
};

export const SHELL_MODE_MESSAGES_ZH_TW: Record<string, ShellModeMessage> = {
  'composerAdd.shell.label': '執行命令',
  'composerAdd.shell.exitLabel': '退出命令模式',
  'composerAdd.shell.description': '直接執行終端命令，不呼叫模型',
  'composerAdd.shell.chipLabel': 'Shell',
  'composerAdd.shell.exitHint': 'Esc / Backspace 退出',
  'composerAdd.shell.cwd': (v) => `工作目錄：${v?.cwd ?? ''}`,
  'composerShell.attachmentsUnsupported': '執行 Shell 命令前請先移除附件。',
  'composerShell.busy': '請等待目前回覆完成後再執行 Shell 命令。',
};

export const SHELL_MODE_MESSAGES_RU: Record<string, ShellModeMessage> = {
  'composerAdd.shell.label': 'Выполнить команду',
  'composerAdd.shell.exitLabel': 'Выйти из режима оболочки',
  'composerAdd.shell.description':
    'Запустить команду оболочки напрямую, без вызова модели',
  'composerAdd.shell.chipLabel': 'Оболочка',
  'composerAdd.shell.exitHint': 'Esc / Backspace — выйти',
  'composerAdd.shell.cwd': (v) => `Рабочая папка: ${v?.cwd ?? ''}`,
  'composerShell.attachmentsUnsupported':
    'Уберите вложения перед выполнением shell-команды.',
  'composerShell.busy':
    'Дождитесь завершения текущего ответа перед выполнением shell-команды.',
};

export const SHELL_MODE_MESSAGES_AR: Record<string, ShellModeMessage> = {
  'composerAdd.shell.label': 'تشغيل أمر',
  'composerAdd.shell.exitLabel': 'إنهاء وضع الطرفية',
  'composerAdd.shell.description': 'تشغيل أمر طرفية مباشرة دون استدعاء النموذج',
  'composerAdd.shell.chipLabel': 'طرفية',
  'composerAdd.shell.exitHint': 'Esc / Backspace للخروج',
  'composerAdd.shell.cwd': (v) => `مجلد العمل: ${v?.cwd ?? ''}`,
  'composerShell.attachmentsUnsupported': 'أزل المرفقات قبل تشغيل أمر shell.',
  'composerShell.busy': 'انتظر انتهاء الرد الحالي قبل تشغيل أمر shell.',
};
