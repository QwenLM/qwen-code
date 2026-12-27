/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Interactive-only copy for assistant read-aloud (TTS) controls and settings.
 * `vite.lib.config.ts` resolves this module to `messages.transcript-stub.ts`
 * in `--mode transcript` so exported HTML documents carry none of these keys.
 */

type ReadAloudMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const READ_ALOUD_MESSAGES_EN: Record<string, ReadAloudMessage> = {
  'readAloud.play': 'Read aloud',
  'readAloud.stop': 'Stop reading',
  'readAloud.error.unsupported': 'Read aloud is not supported in this browser.',
  'readAloud.error.noLocalVoice':
    'No local/offline voice is available on this device. Install an OS voice or turn off local-only voices in Settings.',
  'readAloud.error.emptyText': 'Nothing readable in this message.',
  'readAloud.error.synthesisFailed': 'Unable to play speech right now.',
  'readAloud.settings.title': 'Read aloud',
  'readAloud.settings.description':
    'Speak assistant responses aloud using browser or OS text-to-speech.',
  'readAloud.settings.saved': 'Saved for this browser site only.',
  'readAloud.settings.localOnly': 'Local / offline voices only',
  'readAloud.settings.localOnlyHint':
    'Keep text on this device by using only local system voices.',
  'readAloud.settings.voice': 'Voice',
  'readAloud.settings.voiceAuto': 'Auto (match message language)',
  'readAloud.settings.voiceRemoteTag': 'online',
  'readAloud.settings.rate': 'Speed',
  'readAloud.settings.statusLocalCount': (v) =>
    `${v?.count ?? 0} local voices available.`,
  'readAloud.settings.statusLocalOne': '1 local voice available.',
  'readAloud.settings.statusNoLocal':
    'No local voices detected on this device.',
  'readAloud.settings.statusUnavailable':
    'Speech synthesis is not available in this browser.',
  'readAloud.settings.temporary': 'Preference applies to this session only.',
};
export const READ_ALOUD_MESSAGES_JA: Record<string, ReadAloudMessage> = {
  'readAloud.play': '読み上げ',
  'readAloud.stop': '読み上げを停止',
  'readAloud.error.unsupported': 'このブラウザは読み上げに対応していません。',
  'readAloud.error.noLocalVoice':
    'このデバイスではローカル/オフライン音声を利用できません。OS の音声をインストールするか、設定でローカル音声のみをオフにしてください。',
  'readAloud.error.emptyText': 'このメッセージには読み取れる内容がありません。',
  'readAloud.error.synthesisFailed': '現在、音声を再生できません。',
  'readAloud.settings.title': '読み上げ',
  'readAloud.settings.description':
    'ブラウザまたは OS のテキスト読み上げ機能を使って、アシスタントの応答を音声で読み上げます。',
  'readAloud.settings.saved': 'このブラウザサイトのみに保存されました。',
  'readAloud.settings.localOnly': 'ローカル / オフラインの音声のみ',
  'readAloud.settings.localOnlyHint':
    'ローカルのシステム音声のみを使用し、テキストをこのデバイス内に保持します。',
  'readAloud.settings.voice': '音声',
  'readAloud.settings.voiceAuto': '自動 (メッセージの言語に合わせる)',
  'readAloud.settings.voiceRemoteTag': 'オンライン',
  'readAloud.settings.rate': '速度',
  'readAloud.settings.statusLocalCount': (v) =>
    `${v?.count ?? 0} 件のローカル音声が利用可能です。`,
  'readAloud.settings.statusLocalOne': 'ローカル音声が 1 件利用可能です。',
  'readAloud.settings.statusNoLocal':
    'このデバイスでローカル音声は検出されませんでした。',
  'readAloud.settings.statusUnavailable':
    'このブラウザでは音声合成を利用できません。',
  'readAloud.settings.temporary':
    'この設定はこのセッションにのみ適用されます。',
};

export const READ_ALOUD_MESSAGES_ZH: Record<string, ReadAloudMessage> = {
  'readAloud.play': '朗读',
  'readAloud.stop': '停止朗读',
  'readAloud.error.unsupported': '当前浏览器不支持语音朗读。',
  'readAloud.error.noLocalVoice':
    '当前设备未检测到本地/离线语音。请安装系统语音，或在设置中关闭“仅使用本地/离线语音”。',
  'readAloud.error.emptyText': '该消息没有可朗读的文本内容。',
  'readAloud.error.synthesisFailed': '暂时无法播放语音朗读。',
  'readAloud.settings.title': '语音朗读',
  'readAloud.settings.description':
    '使用浏览器或系统自带的文字转语音朗读助手回复。',
  'readAloud.settings.saved': '设置仅保存在当前浏览器站点。',
  'readAloud.settings.localOnly': '仅使用本地/离线语音',
  'readAloud.settings.localOnlyHint':
    '仅调用设备本地语音合成，不将回复文本上传至云端。',
  'readAloud.settings.voice': '语音',
  'readAloud.settings.voiceAuto': '自动（匹配消息语言）',
  'readAloud.settings.voiceRemoteTag': '在线',
  'readAloud.settings.rate': '语速',
  'readAloud.settings.statusLocalCount': (v) =>
    `检测到 ${v?.count ?? 0} 个本地语音。`,
  'readAloud.settings.statusLocalOne': '检测到 1 个本地语音。',
  'readAloud.settings.statusNoLocal': '当前设备未检测到本地语音。',
  'readAloud.settings.statusUnavailable': '当前浏览器不支持语音合成。',
  'readAloud.settings.temporary': '设置仅在当前页面有效。',
};

export const READ_ALOUD_MESSAGES_ZH_TW: Record<string, ReadAloudMessage> = {
  'readAloud.play': '朗讀',
  'readAloud.stop': '停止朗讀',
  'readAloud.error.unsupported': '目前瀏覽器不支援語音朗讀。',
  'readAloud.error.noLocalVoice':
    '目前裝置未偵測到本機/離線語音。請安裝系統語音，或在設定中關閉「僅使用本機/離線語音」。',
  'readAloud.error.emptyText': '這則訊息沒有可朗讀的文字內容。',
  'readAloud.error.synthesisFailed': '暫時無法播放語音朗讀。',
  'readAloud.settings.title': '語音朗讀',
  'readAloud.settings.description':
    '使用瀏覽器或系統內建的文字轉語音朗讀助手回覆。',
  'readAloud.settings.saved': '設定僅儲存在目前瀏覽器站點。',
  'readAloud.settings.localOnly': '僅使用本機/離線語音',
  'readAloud.settings.localOnlyHint':
    '僅呼叫裝置本機語音合成，不將回覆文字上傳至雲端。',
  'readAloud.settings.voice': '語音',
  'readAloud.settings.voiceAuto': '自動（符合訊息語言）',
  'readAloud.settings.voiceRemoteTag': '線上',
  'readAloud.settings.rate': '語速',
  'readAloud.settings.statusLocalCount': (v) =>
    `偵測到 ${v?.count ?? 0} 個本機語音。`,
  'readAloud.settings.statusLocalOne': '偵測到 1 個本機語音。',
  'readAloud.settings.statusNoLocal': '目前裝置未偵測到本機語音。',
  'readAloud.settings.statusUnavailable': '目前瀏覽器不支援語音合成。',
  'readAloud.settings.temporary': '設定僅在目前頁面有效。',
};

export const READ_ALOUD_MESSAGES_RU: Record<string, ReadAloudMessage> = {
  'readAloud.play': 'Прочитать вслух',
  'readAloud.stop': 'Остановить чтение',
  'readAloud.error.unsupported':
    'Чтение вслух не поддерживается в этом браузере.',
  'readAloud.error.noLocalVoice':
    'На устройстве нет локальных/офлайн голосов. Установите системный голос или отключите режим только локальных голосов в настройках.',
  'readAloud.error.emptyText': 'В этом сообщении нет текста для чтения.',
  'readAloud.error.synthesisFailed': 'Не удалось воспроизвести речь.',
  'readAloud.settings.title': 'Чтение вслух',
  'readAloud.settings.description':
    'Озвучивание ответов ассистента с помощью синтеза речи браузера или ОС.',
  'readAloud.settings.saved': 'Сохраняется только для этого сайта в браузере.',
  'readAloud.settings.localOnly': 'Только локальные/офлайн голоса',
  'readAloud.settings.localOnlyHint':
    'Текст остаётся на устройстве — используются только локальные системные голоса.',
  'readAloud.settings.voice': 'Голос',
  'readAloud.settings.voiceAuto': 'Авто (по языку сообщения)',
  'readAloud.settings.voiceRemoteTag': 'онлайн',
  'readAloud.settings.rate': 'Скорость',
  'readAloud.settings.statusLocalCount': (v) =>
    `Доступно локальных голосов: ${v?.count ?? 0}.`,
  'readAloud.settings.statusLocalOne': 'Доступен 1 локальный голос.',
  'readAloud.settings.statusNoLocal':
    'На этом устройстве не найдено локальных голосов.',
  'readAloud.settings.statusUnavailable':
    'Синтез речи недоступен в этом браузере.',
  'readAloud.settings.temporary': 'Настройка действует только в этой сессии.',
};

export const READ_ALOUD_MESSAGES_AR: Record<string, ReadAloudMessage> = {
  'readAloud.play': 'قراءة بصوت عالٍ',
  'readAloud.stop': 'إيقاف القراءة',
  'readAloud.error.unsupported': 'القراءة بصوت عالٍ غير مدعومة في هذا المتصفح.',
  'readAloud.error.noLocalVoice':
    'لا يتوفر صوت محلي/دون اتصال على هذا الجهاز. ثبّت صوتًا من النظام أو أوقف خيار الأصوات المحلية فقط في الإعدادات.',
  'readAloud.error.emptyText': 'لا يوجد نص قابل للقراءة في هذه الرسالة.',
  'readAloud.error.synthesisFailed': 'تعذر تشغيل الصوت حاليًا.',
  'readAloud.settings.title': 'القراءة بصوت عالٍ',
  'readAloud.settings.description':
    'نطق ردود المساعد باستخدام تحويل النص إلى كلام في المتصفح أو النظام.',
  'readAloud.settings.saved': 'يُحفظ لهذا الموقع في المتصفح فقط.',
  'readAloud.settings.localOnly': 'أصوات محلية / دون اتصال فقط',
  'readAloud.settings.localOnlyHint':
    'يبقى النص على جهازك باستخدام الأصوات المحلية للنظام فقط.',
  'readAloud.settings.voice': 'الصوت',
  'readAloud.settings.voiceAuto': 'تلقائي (مطابقة لغة الرسالة)',
  'readAloud.settings.voiceRemoteTag': 'عبر الإنترنت',
  'readAloud.settings.rate': 'السرعة',
  'readAloud.settings.statusLocalCount': (v) =>
    `يتوفر ${v?.count ?? 0} من الأصوات المحلية.`,
  'readAloud.settings.statusLocalOne': 'يتوفر صوت محلي واحد.',
  'readAloud.settings.statusNoLocal':
    'لم يتم العثور على أصوات محلية على هذا الجهاز.',
  'readAloud.settings.statusUnavailable':
    'تحويل النص إلى كلام غير متاح في هذا المتصفح.',
  'readAloud.settings.temporary': 'يسري الإعداد لهذه الجلسة فقط.',
};
