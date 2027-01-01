/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../i18n-language';

export const terminalAi = {
  en: {
    'terminal.ai.target': 'To terminal',
    'terminal.ai.current': 'Current',
    'terminal.ai.new': 'New terminal',
    'terminal.ai.fill': 'Fill without Enter',
    'terminal.ai.check':
      'Check the shell prompt first. Use one line without control characters.',
    'terminal.ai.add': 'Add to chat',
    'terminal.ai.ask': 'Ask AI',
    'terminal.ai.prompt': 'Analyze this terminal output:',
    'terminal.ai.warning': 'Check for secrets before sharing.',
    'terminal.ai.clip': 'Chat excerpt limited to 4096 UTF-16 code units.',
    'terminal.ai.blocked': 'Switch to a message draft first.',
    'terminal.ai.blockedPrefix':
      'The draft starts with /, ! or ！ — remove the leading symbol to append the excerpt.',
    'terminal.ai.blockedUnavailable':
      'The chat draft is not available right now.',
  },
  'zh-CN': {
    'terminal.ai.target': '送到终端',
    'terminal.ai.current': '当前',
    'terminal.ai.new': '新建终端',
    'terminal.ai.fill': '填入，不回车',
    'terminal.ai.check': '请先确认 Shell 提示符。仅限不含控制字符的单行。',
    'terminal.ai.add': '添加到对话',
    'terminal.ai.ask': '让 AI 分析',
    'terminal.ai.prompt': '请分析以下终端输出：',
    'terminal.ai.warning': '分享前请检查敏感信息。',
    'terminal.ai.clip': '对话摘录仅取前 4096 个 UTF-16 码元。',
    'terminal.ai.blocked': '请先切换到消息草稿。',
    'terminal.ai.blockedPrefix':
      '草稿以 /、! 或 ！ 开头——请删除开头的符号后再追加摘录。',
    'terminal.ai.blockedUnavailable': '当前无法使用对话草稿。',
  },
  'zh-TW': {
    'terminal.ai.target': '送到終端機',
    'terminal.ai.current': '目前',
    'terminal.ai.new': '新增終端機',
    'terminal.ai.fill': '填入，不換行',
    'terminal.ai.check': '請先確認 Shell 提示字元。僅限不含控制字元的單行。',
    'terminal.ai.add': '加入對話',
    'terminal.ai.ask': '請 AI 分析',
    'terminal.ai.prompt': '請分析以下終端輸出：',
    'terminal.ai.warning': '分享前請檢查敏感資訊。',
    'terminal.ai.clip': '對話摘錄僅取前 4096 個 UTF-16 碼元。',
    'terminal.ai.blocked': '請先切換至訊息草稿。',
    'terminal.ai.blockedPrefix':
      '草稿以 /、! 或 ！ 開頭——請刪除開頭符號後再附加摘錄。',
    'terminal.ai.blockedUnavailable': '目前無法使用對話草稿。',
  },
  ja: {
    'terminal.ai.target': '端末へ',
    'terminal.ai.current': '現在',
    'terminal.ai.new': '新規端末',
    'terminal.ai.fill': '改行せず入力',
    'terminal.ai.check':
      'プロンプトを確認してください。制御文字なしの 1 行のみ。',
    'terminal.ai.add': 'チャットに追加',
    'terminal.ai.ask': 'AI に分析を依頼',
    'terminal.ai.prompt': '次の端末出力を分析してください：',
    'terminal.ai.warning': '共有前に機密情報を確認してください。',
    'terminal.ai.clip': 'チャットには先頭 4096 UTF-16 コード単位のみ。',
    'terminal.ai.blocked': 'メッセージの下書きに切り替えてください。',
    'terminal.ai.blockedPrefix':
      '下書きが /、!、！ で始まっています。先頭の記号を削除してから抜粋を追加してください。',
    'terminal.ai.blockedUnavailable': '現在チャットの下書きを利用できません。',
  },
  ru: {
    'terminal.ai.target': 'В терминал',
    'terminal.ai.current': 'Текущий',
    'terminal.ai.new': 'Новый терминал',
    'terminal.ai.fill': 'Вставить без Enter',
    'terminal.ai.check':
      'Проверьте приглашение оболочки. Одна строка без управляющих символов.',
    'terminal.ai.add': 'Добавить в чат',
    'terminal.ai.ask': 'Спросить ИИ',
    'terminal.ai.prompt': 'Проанализируй вывод терминала:',
    'terminal.ai.warning': 'Проверьте наличие секретных данных.',
    'terminal.ai.clip': 'В чат попадут первые 4096 кодовых единиц UTF-16.',
    'terminal.ai.blocked': 'Переключитесь на черновик сообщения.',
    'terminal.ai.blockedPrefix':
      'Черновик начинается с /, ! или ！ — удалите первый символ, чтобы добавить фрагмент.',
    'terminal.ai.blockedUnavailable': 'Черновик чата сейчас недоступен.',
  },
  ar: {
    'terminal.ai.target': 'إلى الطرفية',
    'terminal.ai.current': 'الحالية',
    'terminal.ai.new': 'طرفية جديدة',
    'terminal.ai.fill': 'إدراج دون Enter',
    'terminal.ai.check': 'تحقق من محث الصدفة. سطر واحد دون أحرف تحكم.',
    'terminal.ai.add': 'إضافة إلى المحادثة',
    'terminal.ai.ask': 'تحليل بالذكاء الاصطناعي',
    'terminal.ai.prompt': 'حلل مخرجات الطرفية التالية:',
    'terminal.ai.warning': 'تحقق من البيانات الحساسة قبل المشاركة.',
    'terminal.ai.clip': 'تقتصر المحادثة على أول 4096 وحدة UTF-16.',
    'terminal.ai.blocked': 'انتقل إلى مسودة رسالة أولاً.',
    'terminal.ai.blockedPrefix':
      'تبدأ المسودة بـ / أو ! أو ！ — احذف الرمز الأول لإضافة المقتطف.',
    'terminal.ai.blockedUnavailable': 'مسودة المحادثة غير متاحة الآن.',
  },
} satisfies Record<WebShellLanguage, Record<string, string>>;
