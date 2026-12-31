/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Русский перевод для Qwen Code CLI
// Ключ служит одновременно ключом перевода и текстом по умолчанию

const pluralRules = new Intl.PluralRules('ru');

function counted(one, few, many) {
  return ({ count }) => {
    const category = pluralRules.select(Number(count));
    const noun = category === 'one' ? one : category === 'few' ? few : many;
    return `{{count}} ${noun}`;
  };
}

export default {
  'Reads outside the workspace require manual approval in AUTO mode.':
    'В автоматическом режиме чтение за пределами рабочей области требует ручного подтверждения.',
  'Writes outside the workspace require manual approval in AUTO mode.':
    'В автоматическом режиме запись за пределами рабочей области требует ручного подтверждения.',
  'Commands outside the workspace require manual approval in AUTO mode.':
    'В автоматическом режиме выполнение команд за пределами рабочей области требует ручного подтверждения.',
  'Rewriting a commit requires manual approval in AUTO mode.':
    'В автоматическом режиме изменение коммита требует ручного подтверждения.',
  'Auto mode previously blocked this exact action. Review it manually.':
    'Автоматический режим уже блокировал это действие. Проверьте его вручную.',
  'Auto mode reached its consecutive denial limit on this action{{detail}}. Review it manually.':
    'В автоматическом режиме достигнут лимит отказов подряд для этого действия{{detail}}. Проверьте его вручную.',
  'Auto mode reached its session denial limit{{detail}}. Review it manually.':
    'В автоматическом режиме достигнут лимит отказов за сеанс{{detail}}. Проверьте действие вручную.',
  'Auto mode could not classify consecutive actions. Review this action manually.':
    'В автоматическом режиме не удалось классифицировать несколько действий подряд. Проверьте это действие вручную.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.":
    'В автоматическом режиме не удалось классифицировать действие{{detail}}. Проверьте его вручную. Чтобы продолжить без классификатора, рекомендуем перейти в режим по умолчанию.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually.":
    'В автоматическом режиме не удалось классифицировать действие{{detail}}. Проверьте его вручную.',
  'Media upload failed. No video generation request was sent.':
    'Не удалось загрузить медиафайл. Запрос на генерацию видео не отправлен.',
  'Video submission timed out.':
    'Истекло время ожидания отправки запроса на генерацию видео.',
  'Invalid JSON response. Check the Base URL and video protocol.':
    'Недопустимый ответ JSON. Проверьте базовый URL и протокол видео.',
  'Video service quota or balance exhausted. Check your credits and billing.':
    'Исчерпана квота или баланс видеосервиса. Проверьте остаток и счета.',
  'Reopen this session to resume tracking.':
    'Откройте сеанс заново для возобновления отслеживания.',
  'Reopen this session to resume downloading.':
    'Откройте сеанс заново для возобновления загрузки.',
  'Invalid video status response. Check the Base URL and video protocol, then reopen this session to resume.':
    'Неверный ответ о статусе видео. Проверьте базовый URL и протокол видео, затем откройте сеанс заново.',
  'Video task {{taskId}} completed.': 'Видеозадача {{taskId}} завершена.',
  'Video task {{taskId}} partially completed.':
    'Видеозадача {{taskId}} выполнена частично.',
  'Video task {{taskId}} failed.': 'Ошибка видеозадачи {{taskId}}.',
  'Browse files with /artifacts.': 'Откройте файлы командой /artifacts.',
  'Video file': 'Видеофайл',
  'Last frame': 'Последний кадр',
  'No failed video download to retry.':
    'Нет неудачных загрузок видео для повторной попытки.',
  'Video download retry started.': 'Начата повторная загрузка видео.',
  'Could not retry the video download.': 'Не удалось повторить загрузку видео.',
  'No background tasks.': 'Нет фоновых задач.',
  'Background tasks ({{count}} total)': 'Фоновые задачи (всего {{count}})',
  'Tip: focus the Background tasks pill in the footer (use ↓ from an empty composer) and press Enter for the interactive dialog with detail view + live updates.':
    'Подсказка: в пустом поле нажмите ↓, чтобы выбрать фоновые задачи внизу, затем Enter для просмотра подробностей и хода выполнения.',
  videos: 'видео',
  'text to video': 'видео из текста',
  'frames to video': 'видео из кадров',
  'reference to video': 'видео по образцу',
  'video editing': 'монтаж видео',
  'video extension': 'продление видео',
  submitting: 'отправка',
  submission_unknown: 'результат отправки неизвестен',
  queued: 'в очереди',
  running: 'выполняется',
  downloading: 'загрузка',
  download_failed: 'ошибка загрузки',
  publishing: 'публикация',
  partial: 'выполнено частично',
  completed: 'завершено',
  failed: 'ошибка',
  unavailable: 'недоступно',
  paused: 'приостановлено',
  pending: 'ожидание',
  saved: 'сохранено',
  registered: 'зарегистрировано',
  '1 task done': 'Завершена 1 задача',
  '{{count}} tasks done': 'Завершено задач: {{count}}',
  'Video generation failed or was canceled.':
    'Создание видео не удалось или было отменено.',
  'Remote video task is no longer available.':
    'Удалённая видеозадача больше недоступна.',
  'Video saved. Last frame unavailable.':
    'Видео сохранено. Последний кадр недоступен.',
  'Last frame saved. Video unavailable.':
    'Последний кадр сохранён. Видео недоступно.',
  'Some generated files could not be downloaded.':
    'Не удалось загрузить некоторые созданные файлы.',
  'Video task tracking paused. Reopen this session to retry.':
    'Отслеживание приостановлено. Откройте сеанс заново для повторной попытки.',
  'Restore the original video route and credentials to resume.':
    'Для продолжения восстановите исходные настройки видеосервиса и учётные данные.',
  'Restore video service authorization to resume.':
    'Для продолжения восстановите авторизацию видеосервиса.',
  'Status temporarily unavailable. Retrying.':
    'Статус временно недоступен. Повторная попытка.',
  'File saved. Reopen this session to retry artifact registration.':
    'Файл сохранён. Откройте сеанс заново для повторной регистрации артефакта.',
  'Saved output is missing or has changed.':
    'Сохранённый файл отсутствует или изменён.',
  'File saved. Retrying artifact registration.':
    'Файл сохранён. Повторная регистрация артефакта.',
  'Submission unconfirmed. No provider task ID was received. Background tracking is inactive. Do not resubmit before checking the provider.':
    'Отправка не подтверждена. Идентификатор задачи не получен, фоновое отслеживание отключено. Не отправляйте повторно без проверки у поставщика.',
  Usage: 'Расход',
  Account: 'Аккаунт',
  'Subscription plan': 'Тариф',
  'Remaining credits': 'Остаток кредитов',
  'Credits exhausted': 'Кредиты исчерпаны',
  'Estimated weekly reset': 'Ожидаемое обновление',
  'Weekly reset': 'Еженедельное обновление',
  Artifacts: 'Артефакты',
  'Browse files produced across workspace sessions':
    'Просмотреть файлы, созданные в сеансах рабочей области',
  'Current session': 'Текущий сеанс',
  'Previous sessions': 'Предыдущие сеансы',
  '↑↓ Select · Enter Open · Space Preview · Esc Close':
    '↑↓ Выбрать · Enter Открыть · Пробел Просмотр · Esc Закрыть',
  '↑↓ Select · Enter Open · Esc Back': '↑↓ Выбрать · Enter Открыть · Esc Назад',
  'Esc Back': 'Esc Назад',
  'Loading artifacts…': 'Загрузка артефактов…',
  'No matching artifacts': 'Подходящих артефактов нет',
  'No artifacts in this workspace': 'В этой рабочей области нет артефактов',
  'Some sessions could not be read.': 'Не удалось прочитать некоторые сеансы.',
  'Artifacts are unavailable in this workspace.':
    'Артефакты недоступны в этой рабочей области.',
  'File changed or unavailable. Check the original path and file type.':
    'Файл изменён или недоступен. Проверьте исходный путь и тип файла.',
  'Opening files requires a local desktop.':
    'Для открытия файлов нужен локальный рабочий стол.',
  'Could not open this file. Check the path and default application.':
    'Не удалось открыть файл. Проверьте путь и приложение по умолчанию.',
  'PNG preview unavailable. Press Esc, then Enter to open locally.':
    'Предпросмотр PNG недоступен. Нажмите Esc, затем Enter, чтобы открыть файл локально.',
  user: 'пользователь',
  assistant: 'ассистент',
  thinking: 'размышление',
  task: 'задача',
  compaction: 'сжатие',
  info: 'информация',
  warning: 'предупреждение',
  retry: 'повтор',
  'stop-hook': 'хук остановки',
  'away-recap': 'сводка за время отсутствия',
  'user-shell': 'команда пользователя',
  advisor: 'советник',
  'arena-agent': 'агент арены',
  'arena-session': 'сессия арены',
  goal: 'цель',
  'Protected input': 'Защищённый ввод',
  'Focused input. Cursor: {{position}}':
    'Поле ввода в фокусе. Курсор: {{position}}',
  'Unfocused input.': 'Поле ввода не в фокусе.',
  'Focused Prompt: {{value}}': 'Строка запроса в фокусе: {{value}}',
  'Prompt: {{value}}': 'Запрос: {{value}}',
  'Focused Input: {{value}}': 'Ввод в фокусе: {{value}}',
  'Input: {{value}}': 'Ввод: {{value}}',
  'Placeholder: {{value}}': 'Подсказка: {{value}}',
  'Cursor: {{position}}': 'Курсор: {{position}}',
  'Selected {{value}}': 'Выбрано {{value}}',
  'Disabled {{value}}': 'Недоступно {{value}}',
  'Focused Toggle on: {{value}}': 'В фокусе, переключатель включён: {{value}}',
  'Focused Toggle off: {{value}}':
    'В фокусе, переключатель выключен: {{value}}',
  'Toggle on: {{value}}': 'Переключатель включён: {{value}}',
  'Toggle off: {{value}}': 'Переключатель выключен: {{value}}',
  'Conversation cleared.': 'Беседа очищена.',
  '{{role}}: {{value}}': '{{role}}: {{value}}',
  'Revision {{value}}': 'Исправление {{value}}',
  Dialog: 'Диалог',
  'Dialog closed. Focus: prompt.': 'Диалог закрыт. Фокус: строка запроса.',
  'Dialog closed.': 'Диалог закрыт.',
  'Waiting for confirmation': 'Ожидание подтверждения',
  'Working. Escape to cancel.': 'Выполняется. Escape для отмены.',
  'History items {{start}}-{{end}} of {{total}}':
    'История {{start}}-{{end}} из {{total}}.',
  'Worktree: {{value}}': 'Рабочее дерево: {{value}}',
  'Workflow mode: on': 'Режим рабочего процесса: включён',
  'Workflow mode: on (unavailable)':
    'Режим рабочего процесса: включён (недоступен)',
  'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.':
    'Shift+Вверх/Вниз или PageUp/PageDown для чтения; Ctrl+Home/End для первого/последнего.',
  'Generated UI': 'Generated UI',
  'Enable bundled Generated UI in supported local sessions. Restart the owning session to apply changes.':
    'Включает встроенный Generated UI в поддерживаемых локальных сеансах. Перезапустите соответствующий сеанс, чтобы применить изменения.',

  // ============================================================================
  // Справка / Компоненты интерфейса
  // ============================================================================
  // Attachment hints
  '↑ to manage attachments': '↑ управление вложениями',
  '← → select, Delete to remove, ↓ to exit':
    '← → выбрать, Delete удалить, ↓ выйти',
  'Attachments: ': 'Вложения: ',
  'Basics:': 'Основы:',
  'Add context': 'Добавить контекст',
  'Use {{symbol}} to specify files for context (e.g., {{example}}) to target specific files or folders.':
    'Используйте {{symbol}} для добавления файлов в контекст (например, {{example}}) для выбора конкретных файлов или папок).',
  '@': '@',
  '@src/myFile.ts': '@src/myFile.ts',
  'Shell mode': 'Режим терминала',
  'YOLO mode': 'Режим YOLO',
  'Auto mode': 'Автоматический режим',
  'auto_mode.entry_notice':
    'Автоматический режим включен.\n   LLM-классификатор оценивает каждый вызов инструмента — безопасные действия утверждаются автоматически,\n   рискованные блокируются. Выход: Shift+Tab или /approval-mode default.',
  'plan mode': 'Режим планирования',
  'auto-accept edits': 'Режим принятия правок',
  'Accepting edits': 'Принятие правок',
  '(shift + tab to cycle)': '(Shift + Tab для переключения)',
  '(tab to cycle)': '(Tab для переключения)',
  'Execute shell commands via {{symbol}} (e.g., {{example1}}) or use natural language (e.g., {{example2}}).':
    'Выполняйте команды терминала через {{symbol}} (например, {{example1}}) или используйте естественный язык (например, {{example2}}).',
  '!': '!',
  '!npm run start': '!npm run start',
  'Commands:': 'Команды:',
  'shell command': 'команда терминала',
  'Model Context Protocol command (from external servers)':
    'Команда Model Context Protocol (из внешних серверов)',
  'Keyboard Shortcuts:': 'Горячие клавиши:',
  'Toggle this help display': 'Показать/скрыть эту справку',
  'Toggle shell mode': 'Переключить режим оболочки',
  'Open command menu': 'Открыть меню команд',
  'Add file context': 'Добавить файл в контекст',
  'Accept suggestion / Autocomplete': 'Принять подсказку / Автодополнение',
  'Reverse search history': 'Обратный поиск по истории',
  'Press ? again to close': 'Нажмите ? ещё раз, чтобы закрыть',
  'Jump through words in the input': 'Переход по словам во вводе',
  'Close dialogs, cancel requests, or quit application':
    'Закрыть диалоги, отменить запросы или выйти из приложения',
  'New line': 'Новая строка',
  'New line (Alt+Enter works for certain linux distros)':
    'Новая строка (Alt+Enter работает только в некоторых дистрибутивах Linux)',
  'Clear the screen': 'Очистить экран',
  'Open input in external editor': 'Открыть ввод во внешнем редакторе',
  'Send message': 'Отправить сообщение',
  'Initializing...': 'Инициализация...',
  'Connecting to MCP servers... ({{connected}}/{{total}})':
    'Подключение к MCP servers... ({{connected}}/{{total}})',
  'Type your message or @path/to/file': 'Введите сообщение или @путь/к/файлу',
  '? for shortcuts': '? — горячие клавиши',
  'Pasting…': 'Вставка…',
  "Press 'i' for INSERT mode and 'Esc' for NORMAL mode.":
    "Нажмите 'i' для режима ВСТАВКА и 'Esc' для ОБЫЧНОГО режима.",
  'Cancel operation / Clear input (double press)':
    'Отменить операцию / Очистить ввод (двойное нажатие)',
  'Cycle approval modes': 'Переключение режимов подтверждения',
  'Cycle through your prompt history': 'Пролистать историю запросов',
  'For a full list of shortcuts, see {{docPath}}':
    'Полный список горячих клавиш см. в {{docPath}}',
  'docs/keyboard-shortcuts.md': 'docs/keyboard-shortcuts.md',
  'for help on Qwen Code': 'Справка по Qwen Code',
  'show version info': 'Просмотр информации о версии',
  'submit a bug report': 'Отправка отчёта об ошибке',
  Status: 'Статус',

  // Keyboard shortcuts panel descriptions
  'for shell mode': 'режим оболочки',
  'for commands': 'меню команд',
  'for file paths': 'пути к файлам',
  'to clear input': 'очистить ввод',
  'to cycle approvals': 'переключить режим',
  'to quit': 'выход',
  'for newline': 'новая строка',
  'to clear screen': 'очистить экран',
  'to search history': 'поиск в истории',
  'to paste images': 'вставить изображения',
  'for external editor': 'внешний редактор',
  'to expand details': 'развернуть детали',

  // ============================================================================
  // Поля системной информации
  // ============================================================================
  'Qwen Code': 'Qwen Code',
  Runtime: 'Среда выполнения',
  OS: 'ОС',
  Auth: 'Аутентификация',
  Model: 'Модель',
  'Fast Model': 'Быстрая модель',
  Sandbox: 'Песочница',
  'Session ID': 'ID сессии',
  'Base URL': 'Base URL',
  Proxy: 'Прокси',
  'Memory Usage': 'Использование памяти',
  'IDE Client': 'Клиент IDE',

  // ============================================================================
  // Команды - Общие
  // ============================================================================
  'Analyzes the project and creates a tailored QWEN.md file.':
    'Анализ проекта и создание адаптированного файла QWEN.md',
  'List available Qwen Code tools. Usage: /tools [desc]':
    'Просмотр доступных инструментов Qwen Code. Использование: /tools [desc]',
  'Open the skills panel (browse, search, toggle, pick).':
    'Открыть панель навыков (обзор, поиск, вкл/выкл, выбор).',
  'Manage Skills': 'Управление навыками',
  'Skills configuration saved.': 'Конфигурация навыков сохранена.',
  'Skills configuration saved, but refresh failed: {{error}}. Restart to ensure the new state is applied.':
    'Конфигурация навыков сохранена, но обновление не удалось: {{error}}. Перезапустите, чтобы применить новое состояние.',
  'Workspace is untrusted; workspace settings are ignored by the merged config. Run /trust first to persist skills changes here, or edit ~/.qwen/settings.json directly to manage skills at user scope.':
    'Рабочая область не является доверенной; настройки рабочей области игнорируются объединённой конфигурацией. Сначала выполните /trust или отредактируйте ~/.qwen/settings.json напрямую, чтобы управлять навыками на уровне пользователя.',
  'SkillManager not available.': 'SkillManager недоступен.',
  'Loading skills…': 'Загрузка навыков…',
  'Failed to load skills: {{error}}': 'Не удалось загрузить навыки: {{error}}',
  'Failed to save skills configuration: {{error}}':
    'Не удалось сохранить конфигурацию навыков: {{error}}',
  'All available skills are disabled. Edit ~/.qwen/settings.json or .qwen/settings.json (skills.disabled) to re-enable.':
    'Все доступные навыки отключены. Отредактируйте ~/.qwen/settings.json или .qwen/settings.json (skills.disabled), чтобы снова их включить.',
  'Press esc to close.': 'Нажмите Esc, чтобы закрыть.',
  '{{count}} skills · ': '{{count}} навыков · ',
  '{{matched}} / {{total}} skills · ': '{{matched}} / {{total}} навыков · ',
  'Space toggle · Enter pick (fill input) · Esc save & exit · workspace scope':
    'Пробел переключить · Enter выбрать (вставить в ввод) · Esc сохранить и выйти · область рабочей области',
  'Search:': 'Поиск:',
  'type to filter…': 'введите для фильтрации…',
  'No skills are currently available.': 'Сейчас навыков нет.',
  'No skills match the search.': 'Нет навыков, соответствующих поиску.',
  'Locked by settings entries you cannot toggle here:':
    'Заблокированы записями настроек (здесь переключить нельзя):',
  '{{count}} locked not shown':
    'Не показано заблокированных навыков: {{count}}',
  'higher scope': 'более высокий уровень',
  '  {{name}} {{description}}  [locked: {{scope}}]':
    '  {{name}} {{description}}  [заблокировано: {{scope}}]',
  '↑/↓ navigate · backspace edits search':
    '↑/↓ навигация · Backspace редактирует поиск',
  Bundled: 'Встроенный',
  'Available Qwen Code CLI tools:': 'Доступные инструменты Qwen Code CLI:',
  'No tools available': 'Нет доступных инструментов',
  'View or change the approval mode for tool usage':
    'Просмотр или изменение режима подтверждения для использования инструментов',
  'Invalid approval mode "{{arg}}". Valid modes: {{modes}}':
    'Недопустимый режим подтверждения "{{arg}}". Допустимые режимы: {{modes}}',
  'Approval mode set to "{{mode}}"':
    'Режим подтверждения установлен на "{{mode}}"',
  'View or change the language setting':
    'Просмотр или изменение настроек языка',
  'List background tasks (text dump — interactive dialog opens via the footer pill)':
    'Показать фоновые задачи (текстовый вывод; интерактивный диалог открывается через плашку внизу экрана)',
  'Delete a previous session': 'Удалить предыдущую сессию',
  'Run installation and environment diagnostics':
    'Запустить диагностику установки и окружения',
  'Browse dynamic model catalogs and choose which models stay enabled locally':
    'Просмотреть динамические каталоги моделей и выбрать, какие модели оставить включёнными локально',
  'Generate a one-line session recap now':
    'Сейчас создать однострочное резюме сессии',
  'Rename the current conversation. --auto lets the fast model pick a title.':
    'Переименовать текущий разговор. --auto позволит быстрой модели выбрать заголовок.',
  'Rewind conversation to a previous turn':
    'Откатить разговор к предыдущему ходу',
  'Rewind Conversation': 'Перемотка разговора',
  'No user turns to rewind to.': 'Нет пользовательских ходов для перемотки.',
  'Rewind to: ': 'Перемотать к: ',
  'Restore code and conversation': 'Восстановить код и беседу',
  'Restore conversation only': 'Восстановить только беседу',
  'Restore code only': 'Восстановить только код',
  'Never mind': 'Неважно',
  'Computing file changes...': 'Вычисление изменений файлов...',
  'Restoring...': 'Восстановление...',
  'Restored {{count}} file(s).': 'Восстановлено файлов: {{count}}.',
  'Failed to restore files: {{error}}':
    'Не удалось восстановить файлы: {{error}}',
  'Rewind failed: {{error}}': 'Сбой отката: {{error}}',
  'Cannot rewind conversation: no active model client.':
    'Невозможно откатить разговор: нет активного клиента модели.',
  'Code restored, but conversation could not be rewound (no active client).':
    'Код восстановлен, но разговор не удалось откатить (нет активного клиента).',
  'Conversation rewound. Edit your prompt and press Enter to continue.':
    'Разговор откатили. Отредактируйте подсказку и нажмите Enter, чтобы продолжить.',
  'Rewinding does not affect files edited manually or via shell commands.':
    'Откат не затрагивает файлы, отредактированные вручную или с помощью shell-команд.',
  'Cannot rewind to a turn that was compressed. Try a more recent turn.':
    'Не удаётся откатиться к сжатому ходу. Попробуйте более недавний ход.',
  'Cannot rewind the conversation to this turn: it no longer matches the model history (for example, after a retry). Try a more recent turn.':
    'Не удаётся откатить диалог к этому ходу: он больше не соответствует истории модели (например, после повторной попытки). Попробуйте более недавний ход.',
  'Cannot safely restore {{files}}. The files changed or their history is incomplete.':
    'Безопасное восстановление {{files}} невозможно. Файлы изменились или их история неполна.',
  'File restore is unavailable for this turn (no captured file changes, or this turn predates the current session).':
    'Восстановление файлов недоступно для этого хода (нет записанных изменений или ход был до текущей сессии).',
  '(+{{insertions}} -{{deletions}} in {{count}} file)':
    '(+{{insertions}} -{{deletions}} в {{count}} файле)',
  '(+{{insertions}} -{{deletions}} in {{count}} files)':
    '(+{{insertions}} -{{deletions}} в {{count}} файлах)',
  'Failed to restore {{count}} file(s): {{files}}':
    'Не удалось восстановить {{count}} файл(ов): {{files}}',
  'Cannot restore files: this turn was created before file checkpointing was enabled.':
    'Невозможно восстановить файлы: этот ход был создан до включения контрольных точек файлов.',
  'No files needed to be restored.': 'Файлы не нуждались в восстановлении.',
  '↑↓ to navigate · Enter to select · Esc to go back':
    '↑↓ навигация · Enter выбор · Esc назад',
  '↑↓ to navigate · Enter to select · Esc to cancel':
    '↑↓ навигация · Enter выбор · Esc отмена',
  'Enter/Y to confirm · Esc/N to go back': 'Enter/Y подтвердить · Esc/N назад',
  'change the theme': 'Изменение темы',
  'Select Theme': 'Выбор темы',
  Preview: 'Предпросмотр',
  '(Use Enter to select, Tab to configure scope)':
    '(Enter для выбора, Tab для настройки области)',
  '(Use Enter to apply scope, Tab to go back)':
    '(Enter для применения области, Tab для возврата)',
  'Theme configuration unavailable due to NO_COLOR env variable.':
    'Настройка темы недоступна из-за переменной окружения NO_COLOR.',
  'Theme "{{themeName}}" not found.': 'Тема "{{themeName}}" не найдена.',
  'Theme "{{themeName}}" not found in selected scope.':
    'Тема "{{themeName}}" не найдена в выбранной области.',
  'Clear conversation history and free up context':
    'Очистить историю диалога и освободить контекст',
  'Compresses the context by replacing it with a summary.':
    'Сжатие контекста заменой на краткую сводку',
  'open full Qwen Code documentation in your browser':
    'Открытие полной документации Qwen Code в браузере',
  'Configuration not available.': 'Конфигурация недоступна.',
  'Connect an LLM provider': 'Подключить провайдера LLM',
  'Copy the last AI response to clipboard (/copy N for Nth-latest)':
    'Копировать последний ответ ИИ в буфер обмена (/copy N для N-го с конца)',

  // ============================================================================
  // Команды - Агенты
  // ============================================================================
  'Manage subagents for specialized task delegation.':
    'Управление подагентами для делегирования специализированных задач',
  'Manage existing subagents (view, edit, delete).':
    'Управление существующими подагентами (просмотр, правка, удаление)',
  'Create a new subagent with guided setup.':
    'Создание нового подагента с пошаговой настройкой',

  // ============================================================================
  // Агенты - Диалог управления
  // ============================================================================
  Agents: 'Агенты',
  'Choose Action': 'Выберите действие',
  'Edit {{name}}': 'Редактировать {{name}}',
  'Edit Tools: {{name}}': 'Редактировать инструменты: {{name}}',
  'Edit Color: {{name}}': 'Редактировать цвет: {{name}}',
  'Delete {{name}}': 'Удалить {{name}}',
  'Unknown Step': 'Неизвестный шаг',
  'Esc to close': 'Esc для закрытия',
  Transcript: 'Транскрипт',
  'Read {{count}} file': 'Прочитано файлов: {{count}}',
  'Read {{count}} files': 'Прочитано файлов: {{count}}',
  'Reading {{count}} file': 'Чтение файлов: {{count}}',
  'Reading {{count}} files': 'Чтение файлов: {{count}}',
  'Edited {{count}} file': 'Изменено файлов: {{count}}',
  'Edited {{count}} files': 'Изменено файлов: {{count}}',
  'Editing {{count}} file': 'Изменение файлов: {{count}}',
  'Editing {{count}} files': 'Изменение файлов: {{count}}',
  'Wrote {{count}} file': 'Записано файлов: {{count}}',
  'Wrote {{count}} files': 'Записано файлов: {{count}}',
  'Writing {{count}} file': 'Запись файлов: {{count}}',
  'Writing {{count}} files': 'Запись файлов: {{count}}',
  'Searched {{count}} pattern': 'Найдено шаблонов: {{count}}',
  'Searched {{count}} patterns': 'Найдено шаблонов: {{count}}',
  'Searching {{count}} pattern': 'Поиск шаблонов: {{count}}',
  'Searching {{count}} patterns': 'Поиск шаблонов: {{count}}',
  'Listed {{count}} directory': 'Показано каталогов: {{count}}',
  'Listed {{count}} directories': 'Показано каталогов: {{count}}',
  'Listing {{count}} directory': 'Просмотр каталогов: {{count}}',
  'Listing {{count}} directories': 'Просмотр каталогов: {{count}}',
  'Ran {{count}} command': 'Выполнено команд: {{count}}',
  'Ran {{count}} commands': 'Выполнено команд: {{count}}',
  'Running {{count}} command': 'Выполнение команд: {{count}}',
  'Running {{count}} commands': 'Выполнение команд: {{count}}',
  'Ran {{count}} agent': 'Запущено агентов: {{count}}',
  'Ran {{count}} agents': 'Запущено агентов: {{count}}',
  'Running {{count}} agent': 'Запуск агентов: {{count}}',
  'Running {{count}} agents': 'Запуск агентов: {{count}}',
  'Used {{count}} tool': 'Использовано инструментов: {{count}}',
  'Used {{count}} tools': 'Использовано инструментов: {{count}}',
  'Using {{count}} tool': 'Использование инструментов: {{count}}',
  'Using {{count}} tools': 'Использование инструментов: {{count}}',
  'Enter to select, ↑↓ to navigate, Esc to close':
    'Enter для выбора, ↑↓ для навигации, Esc для закрытия',
  'Esc to go back': 'Esc для возврата',
  'Enter to confirm, Esc to cancel': 'Enter для подтверждения, Esc для отмены',
  'Enter to select, ↑↓ to navigate, Esc to go back':
    'Enter для выбора, ↑↓ для навигации, Esc для возврата',
  'Enter to submit, Esc to go back': 'Enter для отправки, Esc для возврата',
  'Invalid step: {{step}}': 'Неверный шаг: {{step}}',
  'No subagents found.': 'Подагенты не найдены.',
  "Use '/agents create' to create your first subagent.":
    "Используйте '/agents create' для создания первого подагента.",
  '(built-in)': '(встроенный)',
  '(overridden by project level agent)':
    '(переопределен агентом уровня проекта)',
  'Project Level ({{path}})': 'Уровень проекта ({{path}})',
  'User Level ({{path}})': 'Уровень пользователя ({{path}})',
  'Built-in Agents': 'Встроенные агенты',
  'Extension Agents': 'Агенты расширений',
  'Using: {{count}} agents': 'Используется: {{count}} агент(ов)',
  'View Agent': 'Просмотреть агента',
  'Edit Agent': 'Редактировать агента',
  'Delete Agent': 'Удалить агента',
  Back: 'Назад',
  'No agent selected': 'Агент не выбран',
  'File Path: ': 'Путь к файлу: ',
  'Tools: ': 'Инструменты: ',
  'Color: ': 'Цвет: ',
  'Description:': 'Описание:',
  'System Prompt:': 'Системный промпт:',
  'Open in editor': 'Открыть в редакторе',
  'Edit tools': 'Редактировать инструменты',
  'Edit color': 'Редактировать цвет',
  '✗ Error:': '✗ Ошибка:',
  'Are you sure you want to delete agent "{{name}}"?':
    'Вы уверены, что хотите удалить агента "{{name}}"?',
  // ============================================================================
  // Агенты - Мастер создания
  // ============================================================================
  'Project Level (.qwen/agents/)': 'Уровень проекта (.qwen/agents/)',
  'User Level (~/.qwen/agents/)': 'Уровень пользователя (~/.qwen/agents/)',
  '✓ Subagent Created Successfully!': '✓ Подагент успешно создан!',
  'Subagent "{{name}}" has been saved to {{level}} level.':
    'Подагент "{{name}}" сохранен на уровне {{level}}.',
  'Name: ': 'Имя: ',
  'Location: ': 'Расположение: ',
  '✗ Error saving subagent:': '✗ Ошибка сохранения подагента:',
  'Warnings:': 'Предупреждения:',
  'Name "{{name}}" already exists at {{level}} level - will overwrite existing subagent':
    'Имя "{{name}}" уже существует на уровне {{level}} - существующий подагент будет перезаписан',
  'Name "{{name}}" exists at user level - project level will take precedence':
    'Имя "{{name}}" существует на уровне пользователя - уровень проекта будет иметь приоритет',
  'Name "{{name}}" exists at project level - existing subagent will take precedence':
    'Имя "{{name}}" существует на уровне проекта - существующий подагент будет иметь приоритет',
  'Description is over {{length}} characters':
    'Описание превышает {{length}} символов',
  'System prompt is over {{length}} characters':
    'Системный промпт превышает {{length}} символов',
  // Агенты - Шаги мастера создания
  'Step {{n}}: Choose Location': 'Шаг {{n}}: Выберите расположение',
  'Step {{n}}: Choose Generation Method': 'Шаг {{n}}: Выберите метод генерации',
  'Generate with Qwen Code (Recommended)':
    'Сгенерировать с помощью Qwen Code (Рекомендуется)',
  'Manual Creation': 'Ручное создание',
  'Describe what this subagent should do and when it should be used. (Be comprehensive for best results)':
    'Опишите, что должен делать этот подагент и когда его следует использовать. (Будьте подробны для лучших результатов)',
  'e.g., Expert code reviewer that reviews code based on best practices...':
    'например, Экспертный ревьювер кода, проверяющий код на соответствие лучшим практикам...',
  'Generating subagent configuration...': 'Генерация конфигурации подагента...',
  'Failed to generate subagent: {{error}}':
    'Не удалось сгенерировать подагента: {{error}}',
  'Step {{n}}: Describe Your Subagent': 'Шаг {{n}}: Опишите подагента',
  'Step {{n}}: Enter Subagent Name': 'Шаг {{n}}: Введите имя подагента',
  'Step {{n}}: Enter System Prompt': 'Шаг {{n}}: Введите системный промпт',
  'Step {{n}}: Enter Description': 'Шаг {{n}}: Введите описание',
  // Агенты - Выбор инструментов
  'Step {{n}}: Select Tools': 'Шаг {{n}}: Выберите инструменты',
  'All Tools (Default)': 'Все инструменты (по умолчанию)',
  'All Tools': 'Все инструменты',
  'Read-only Tools': 'Инструменты только для чтения',
  'Read & Edit Tools': 'Инструменты для чтения и редактирования',
  'Read & Edit & Execution Tools':
    'Инструменты для чтения, редактирования и выполнения',
  'All tools selected, including MCP tools':
    'Все инструменты выбраны, включая MCP tools',
  'Selected tools:': 'Выбранные инструменты:',
  'Read-only tools:': 'Инструменты только для чтения:',
  'Edit tools:': 'Инструменты редактирования:',
  'Execution tools:': 'Инструменты выполнения:',
  'Step {{n}}: Choose Background Color': 'Шаг {{n}}: Выберите цвет фона',
  'Step {{n}}: Confirm and Save': 'Шаг {{n}}: Подтвердите и сохраните',
  // Агенты - Навигация и инструкции
  'Esc to cancel': 'Esc для отмены',
  'Press Enter to save, e to save and edit, Esc to go back':
    'Enter для сохранения, e для сохранения и редактирования, Esc для возврата',
  'Press Enter to continue, {{navigation}}Esc to {{action}}':
    'Enter для продолжения, {{navigation}}Esc для {{action}}',
  cancel: 'отмены',
  'go back': 'возврата',
  '↑↓ to navigate, ': '↑↓ для навигации, ',
  'Enter a clear, unique name for this subagent.':
    'Введите четкое, уникальное имя для этого подагента.',
  'e.g., Code Reviewer': 'например, Ревьювер кода',
  'Name cannot be empty.': 'Имя не может быть пустым.',
  "Write the system prompt that defines this subagent's behavior. Be comprehensive for best results.":
    'Напишите системный промпт, определяющий поведение подагента. Будьте подробны для лучших результатов.',
  'e.g., You are an expert code reviewer...':
    'например, Вы экспертный ревьювер кода...',
  'System prompt cannot be empty.': 'Системный промпт не может быть пустым.',
  'Describe when and how this subagent should be used.':
    'Опишите, когда и как следует использовать этого подагента.',
  'e.g., Reviews code for best practices and potential bugs.':
    'например, Проверяет код на соответствие лучшим практикам и потенциальные ошибки.',
  'Description cannot be empty.': 'Описание не может быть пустым.',
  'Failed to launch editor: {{error}}':
    'Не удалось запустить редактор: {{error}}',
  'Failed to save and edit subagent: {{error}}':
    'Не удалось сохранить и отредактировать подагента: {{error}}',

  // ============================================================================
  // Команды - Общие (продолжение)
  // ============================================================================
  'View and edit Qwen Code settings': 'Просмотр и изменение настроек Qwen Code',
  Settings: 'Настройки',
  'To see changes, Qwen Code must be restarted. Press r to exit and apply changes now.':
    'Для применения изменений необходимо перезапустить Qwen Code. Нажмите r для выхода и применения изменений.',
  // ============================================================================
  // Метки настроек
  // ============================================================================
  'Vim Mode': 'Режим Vim',
  'Attribution: commit': 'Атрибуция: коммит',
  'Terminal Bell Notification': 'Звуковое уведомление терминала',
  'Enable Usage Statistics': 'Включить сбор статистики использования',
  Theme: 'Тема',
  'Preferred Editor': 'Предпочтительный редактор',
  'Auto-connect to IDE': 'Автоподключение к IDE',
  'Debug Keystroke Logging': 'Логирование нажатий клавиш для отладки',
  'Language: UI': 'Язык: интерфейс',
  'Language: Model': 'Язык: модель',
  'Language: Display Translation': 'Язык: перевод отображения',
  'Output Format': 'Формат вывода',
  'Hide Window Title': 'Скрыть заголовок окна',
  'Show Status in Title': 'Показывать статус в заголовке',
  'Hide Tips': 'Скрыть подсказки',
  'Show Tool Call Arguments': 'Показывать аргументы вызовов инструментов',
  'Show Line Numbers in Code': 'Показывать номера строк в коде',
  'Show Citations': 'Показывать цитаты',
  'Custom Witty Phrases': 'Пользовательские остроумные фразы',
  'Show Welcome Back Dialog': 'Показывать диалог приветствия',
  'Enable User Feedback': 'Включить отзывы пользователей',
  'How is Qwen doing this session? (optional)':
    'Как дела у Qwen в этой сессии? (необязательно)',
  Bad: 'Плохо',
  Fine: 'Нормально',
  Good: 'Хорошо',
  Dismiss: 'Отклонить',
  'Screen Reader Mode': 'Режим программы чтения с экрана',
  'Max Session Turns': 'Макс. количество ходов сессии',
  'Skip Next Speaker Check': 'Пропустить проверку следующего говорящего',
  'Skip Startup Context': 'Пропустить начальный контекст',
  'Enable OpenAI Logging': 'Включить логирование OpenAI',
  'OpenAI Logging Directory': 'Директория логов OpenAI',
  Timeout: 'Тайм-аут',
  'Max Retries': 'Макс. количество попыток',
  'Load Memory From Include Directories':
    'Загружать память из включенных директорий',
  'Respect .gitignore': 'Учитывать .gitignore',
  'Respect .qwenignore': 'Учитывать .qwenignore',
  'Enable Recursive File Search': 'Включить рекурсивный поиск файлов',
  'Interactive Shell (PTY)': 'Интерактивный терминал (PTY)',
  'Show Color': 'Показывать цвета',
  'Auto Accept': 'Автоподтверждение',
  'Use Ripgrep': 'Использовать Ripgrep',
  'Use Builtin Ripgrep': 'Использовать встроенный Ripgrep',
  'Tool Output Truncation Threshold': 'Порог обрезки вывода инструментов',
  'Tool Output Truncation Lines': 'Лимит строк вывода инструментов',
  'Folder Trust': 'Доверие к папке',
  'Tool Schema Compliance': 'Соответствие Tool Schema',
  Unset: 'Не задано',
  // Варианты перечислений настроек
  'Auto (detect from system)': 'Авто (определить из системы)',
  'Auto (follow user input)': 'Авто (следовать вводу пользователя)',
  'Auto (detect terminal theme)': 'Авто (определить тему терминала)',
  Auto: 'Авто',
  Text: 'Текст',
  JSON: 'JSON',
  Plan: 'План',
  'Ask permissions': 'Запрашивать разрешения',
  'Auto Edit': 'Авторедактирование',
  YOLO: 'YOLO',
  'toggle vim mode on/off': 'Включение/выключение режима vim',
  'Show model-specific usage statistics.':
    'Показать статистику использования модели.',
  'Show tool-specific usage statistics.':
    'Показать статистику использования инструментов.',
  'Show daily token usage statistics.':
    'Показать дневную статистику использования токенов.',
  'Show monthly token usage statistics.':
    'Показать месячную статистику использования токенов.',
  'Export token usage statistics to CSV or JSON.':
    'Экспортировать статистику использования токенов в CSV или JSON.',
  'No usage data.': 'Нет данных об использовании.',
  '{{label}}: {{tokens}} tokens ({{requests}} requests)':
    '{{label}}: {{tokens}} токенов ({{requests}} запросов)',
  'Daily token usage for {{value}}':
    'Дневное использование токенов за {{value}}',
  'Monthly token usage for {{value}}':
    'Месячное использование токенов за {{value}}',
  'Total: {{tokens}} tokens': 'Всего: {{tokens}} токенов',
  'Requests: {{requests}}': 'Запросы: {{requests}}',
  'Breakdown:': 'Разбивка:',
  'Input: {{tokens}}': 'Ввод: {{tokens}}',
  'Output: {{tokens}}': 'Вывод: {{tokens}}',
  'Cached (included in Input): {{tokens}}': 'Кэш (включён во ввод): {{tokens}}',
  'Thoughts: {{tokens}}': 'Рассуждения: {{tokens}}',
  'By model:': 'По модели:',
  'By auth type:': 'По типу аутентификации:',
  'By model/auth type:': 'По модели/типу аутентификации:',
  'By source:': 'По источнику:',
  'Failed to load token usage stats: {{error}}':
    'Не удалось загрузить статистику использования токенов: {{error}}',
  'Expected --format csv or --format json.':
    'Ожидается --format csv или --format json.',
  'Expected a file path after --output.':
    'После --output ожидается путь к файлу.',
  'Unexpected argument: {{argument}}': 'Неожиданный аргумент: {{argument}}',
  'Usage: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]':
    'Использование: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]',
  'Token usage export path must be within the project working directory.':
    'Путь экспорта использования токенов должен находиться внутри рабочего каталога проекта.',
  'Export target does not exist: {{path}}':
    'Цель экспорта не существует: {{path}}',
  'Cannot resolve export path within the working directory.':
    'Не удалось определить путь экспорта внутри рабочего каталога.',
  'Could not create a temporary export file.':
    'Не удалось создать временный файл экспорта.',
  'Token usage exported to {{format}}: {{path}}':
    'Использование токенов экспортировано в {{format}}: {{path}}',
  'Failed to export token usage stats: {{error}}':
    'Не удалось экспортировать статистику использования токенов: {{error}}',
  'Unclosed quote in arguments.': 'Незакрытая кавычка в аргументах.',
  'Note: generation timing (TTFT/TPS) belongs to generation metrics.':
    'Примечание: время генерации (TTFT/TPS) относится к метрикам генерации.',
  'exit the cli': 'Выход из CLI',
  'Manage workspace directories':
    'Управление директориями рабочего пространства',
  'Add directories to the workspace. Use comma to separate multiple paths':
    'Добавить директории в рабочее пространство. Используйте запятую для разделения путей',
  'Show all directories in the workspace':
    'Показать все директории в рабочем пространстве',
  'set external editor preference':
    'Установка предпочитаемого внешнего редактора',
  'Select Editor': 'Выбрать редактор',
  'Editor Preference': 'Настройка редактора',
  'These editors are currently supported. Please note that some editors cannot be used in sandbox mode.':
    'В настоящее время поддерживаются следующие редакторы. Обратите внимание, что некоторые редакторы нельзя использовать в режиме песочницы.',
  'Your preferred editor is:': 'Ваш предпочитаемый редактор:',
  'Manage extensions': 'Управление расширениями',
  'Manage installed extensions': 'Управлять установленными расширениями',
  'Disable an extension': 'Отключить расширение',
  'Enable an extension': 'Включить расширение',
  'Install an extension from a git repo or local path':
    'Установить расширение из Git-репозитория или локального пути',
  'Uninstall an extension': 'Удалить расширение',
  'No extensions installed.': 'Расширения не установлены.',
  'Extension "{{name}}" not found.': 'Расширение "{{name}}" не найдено.',
  'No extensions to update.': 'Нет расширений для обновления.',
  'Usage: /extensions install <source>':
    'Использование: /extensions install <источник>',
  'Installing extension from "{{source}}"...':
    'Установка расширения из "{{source}}"...',
  'Extension "{{name}}" installed successfully.':
    'Расширение "{{name}}" успешно установлено.',
  'Failed to install extension from "{{source}}": {{error}}':
    'Не удалось установить расширение из "{{source}}": {{error}}',
  'Do you want to continue? [Y/n]: ': 'Хотите продолжить? [Y/n]: ',
  'Do you want to continue?': 'Хотите продолжить?',
  'Installing extension "{{name}}".': 'Установка расширения "{{name}}".',
  '**Extensions may introduce unexpected behavior. Ensure you have investigated the extension source and trust the author.**':
    '**Расширения могут вызывать неожиданное поведение. Убедитесь, что вы изучили источник расширения и доверяете автору.**',
  'This extension will run the following MCP servers:':
    'Это расширение запустит следующие MCP servers:',
  local: 'локальный',
  remote: 'удалённый',
  'This extension will add the following commands: {{commands}}.':
    'Это расширение добавит следующие команды: {{commands}}.',
  'This extension will append info to your QWEN.md context using {{fileName}}':
    'Это расширение добавит информацию в ваш контекст QWEN.md с помощью {{fileName}}',
  'This extension will install the following skills:':
    'Это расширение установит следующие навыки:',
  'This extension will install the following subagents:':
    'Это расширение установит следующие подагенты:',
  'This extension will install the following workflows (JavaScript scripts that can start subagents):':
    'Это расширение установит следующие рабочие процессы (скрипты JavaScript, которые могут запускать подагентов):',
  'These workflow scripts changed since the installed version: {{names}}.':
    'Эти скрипты рабочих процессов изменились по сравнению с установленной версией: {{names}}.',
  'Installation cancelled for "{{name}}".': 'Установка "{{name}}" отменена.',
  'You are installing an extension from {{originSource}}. Some features may not work perfectly with Qwen Code.':
    'Вы устанавливаете расширение от {{originSource}}. Некоторые функции могут работать не идеально с Qwen Code.',
  '--ref and --auto-update are not applicable for marketplace extensions.':
    '--ref и --auto-update неприменимы для расширений из маркетплейса.',
  'Extension "{{name}}" installed successfully and enabled.':
    'Расширение "{{name}}" успешно установлено и включено.',
  'The github URL, local path, or marketplace source (marketplace-url:plugin-name) of the extension to install.':
    'URL GitHub, локальный путь или источник в маркетплейсе (marketplace-url:plugin-name) устанавливаемого расширения.',
  'The git ref to install from.': 'Git-ссылка для установки.',
  'Enable auto-update for this extension.':
    'Включить автообновление для этого расширения.',
  'Enable pre-release versions for this extension.':
    'Включить пре-релизные версии для этого расширения.',
  'Acknowledge the security risks of installing an extension and skip the confirmation prompt.':
    'Подтвердить риски безопасности установки расширения и пропустить запрос подтверждения.',
  'The source argument must be provided.':
    'Необходимо указать аргумент источника.',
  'Extension "{{name}}" successfully uninstalled.':
    'Расширение "{{name}}" успешно удалено.',
  'Uninstalls an extension.': 'Удаляет расширение.',
  'The name or source path of the extension to uninstall.':
    'Имя или путь к источнику удаляемого расширения.',
  'Please include the name of the extension to uninstall as a positional argument.':
    'Пожалуйста, укажите имя удаляемого расширения как позиционный аргумент.',
  'Enables an extension.': 'Включает расширение.',
  'The name of the extension to enable.': 'Имя включаемого расширения.',
  'The scope to enable the extension in. If not set, will be enabled in all scopes.':
    'Область для включения расширения. Если не задана, будет включено во всех областях.',
  'Extension "{{name}}" successfully enabled for scope "{{scope}}".':
    'Расширение "{{name}}" успешно включено для области "{{scope}}".',
  'Extension "{{name}}" successfully enabled in all scopes.':
    'Расширение "{{name}}" успешно включено во всех областях.',
  'Invalid scope: {{scope}}. Please use one of {{scopes}}.':
    'Недопустимая область: {{scope}}. Пожалуйста, используйте одну из {{scopes}}.',
  'Disables an extension.': 'Отключает расширение.',
  'The name of the extension to disable.': 'Имя отключаемого расширения.',
  'The scope to disable the extension in.':
    'Область для отключения расширения.',
  'Extension "{{name}}" successfully disabled for scope "{{scope}}".':
    'Расширение "{{name}}" успешно отключено для области "{{scope}}".',
  'Extension "{{name}}" successfully updated: {{oldVersion}} → {{newVersion}}.':
    'Расширение "{{name}}" успешно обновлено: {{oldVersion}} → {{newVersion}}.',
  'Unable to install extension "{{name}}" due to missing install metadata':
    'Невозможно установить расширение "{{name}}" из-за отсутствия метаданных установки',
  'Extension "{{name}}" is already up to date.':
    'Расширение "{{name}}" уже актуально.',
  'Updates all extensions or a named extension to the latest version.':
    'Обновляет все расширения или указанное расширение до последней версии.',
  'The name of the extension to update.': 'Имя обновляемого расширения.',
  'Update all extensions.': 'Обновить все расширения.',
  'Either an extension name or --all must be provided':
    'Необходимо указать имя расширения или --all',
  'Lists installed extensions.': 'Показывает установленные расширения.',
  'Path:': 'Путь:',
  'Source:': 'Источник:',
  'Type:': 'Тип:',
  'Ref:': 'Ссылка:',
  'Release tag:': 'Тег релиза:',
  'Enabled (User):': 'Включено (Пользователь):',
  'Enabled (Workspace):': 'Включено (Рабочее пространство):',
  'Workspaces:': 'Рабочие пространства:',
  'Include versioned extensions bound only to other workspaces.':
    'Включать версионированные расширения, привязанные только к другим рабочим пространствам.',
  'No extensions active in this workspace. Use --all to see all installed versions.':
    'В этом рабочем пространстве нет активных расширений. Используйте --all, чтобы показать все установленные версии.',
  'Removes unreferenced versioned extensions.':
    'Удаляет неиспользуемые версионированные расширения без ссылок.',
  'Checks the Mod in a local extension and lists what runs in Qwen Code.':
    'Проверяет мод в локальном расширении и показывает, что работает в Qwen Code.',
  'The directory of the extension.': 'Каталог расширения.',
  'Show what would be pruned without modifying disk or store state.':
    'Показать, что будет удалено, без изменения диска и состояния хранилища.',
  'Drop version bindings whose workspace directory no longer exists on disk before pruning.':
    'Перед очисткой удалить привязки версий, каталоги рабочих пространств которых больше не существуют на диске.',
  'No unused extension versions to prune.':
    'Нет неиспользуемых версий расширений для очистки.',
  'Would prune {{count}} stale workspace reference(s).':
    'Будет удалено устаревших ссылок рабочих пространств: {{count}}.',
  'Pruned {{count}} stale workspace reference(s).':
    'Удалено устаревших ссылок рабочих пространств: {{count}}.',
  'Would prune {{name}} ({{slot}}) at {{directory}}':
    'Будет удалено {{name}} ({{slot}}) в {{directory}}',
  'Pruned {{name}} ({{slot}}) at {{directory}}':
    'Удалено {{name}} ({{slot}}) в {{directory}}',
  'Version slot shown by extensions list --all, or "primary" for the global install.':
    'Слот версии из вывода extensions list --all или "primary" для глобальной установки.',
  'Extension "{{name}}" matching slot "{{slot}}" not found.':
    'Расширение «{{name}}» со слотом «{{slot}}» не найдено.',
  'Multiple extensions match "{{name}}" and slot "{{slot}}". Use the extension name.':
    'Несколько расширений соответствуют «{{name}}» и слоту «{{slot}}». Укажите имя расширения.',
  'Install a new version of "{{name}}" with --scope workspace to switch this workspace to it.':
    'Установите новую версию «{{name}}» с --scope workspace, чтобы переключить это рабочее пространство на неё.',
  'Context files:': 'Контекстные файлы:',
  'Skills:': 'Навыки:',
  'Agents:': 'Агенты:',
  'Workflows:': 'Рабочие процессы:',
  'MCP servers:': 'MCP servers:',
  'Link extension failed to install.':
    'Не удалось установить связанное расширение.',
  'Extension "{{name}}" linked successfully and enabled.':
    'Расширение "{{name}}" успешно связано и включено.',
  'Links an extension from a local path. Updates made to the local path will always be reflected.':
    'Связывает расширение из локального пути. Изменения в локальном пути будут всегда отражаться.',
  'The name of the extension to link.': 'Имя связываемого расширения.',
  'Set a specific setting for an extension.':
    'Установить конкретную настройку для расширения.',
  'Name of the extension to configure.': 'Имя настраиваемого расширения.',
  'The setting to configure (name or env var).':
    'Настройка для конфигурирования (имя или переменная окружения).',
  'The scope to set the setting in.': 'Область для установки настройки.',
  'List all settings for an extension.': 'Показать все настройки расширения.',
  'Name of the extension.': 'Имя расширения.',
  'Extension "{{name}}" has no settings to configure.':
    'Расширение "{{name}}" не имеет настроек для конфигурирования.',
  'Settings for "{{name}}":': 'Настройки для "{{name}}":',
  '(workspace)': '(рабочее пространство)',
  '(workspace default)': '(значение по умолчанию рабочего пространства)',
  '(user)': '(пользователь)',
  '[not set]': '[не задано]',
  '[value stored in keychain]': '[значение хранится в связке ключей]',
  'Manage extension settings.': 'Управление настройками расширений.',
  'You need to specify a command (set or list).':
    'Необходимо указать команду (set или list).',
  // ============================================================================
  // Plugin Choice / Marketplace
  // ============================================================================
  'No plugins available in this marketplace.':
    'В этом маркетплейсе нет доступных плагинов.',
  'Select a plugin to install from marketplace "{{name}}":':
    'Выберите плагин для установки из маркетплейса "{{name}}":',
  'Plugin selection cancelled.': 'Выбор плагина отменён.',
  'Select a plugin from "{{name}}"': 'Выберите плагин из "{{name}}"',
  'Use ↑↓ or j/k to navigate, Enter to select, Escape to cancel':
    'Используйте ↑↓ или j/k для навигации, Enter для выбора, Escape для отмены',
  '{{count}} more above': 'ещё {{count}} выше',
  '{{count}} more below': 'ещё {{count}} ниже',
  'manage IDE integration': 'Управление интеграцией с IDE',
  'check status of IDE integration': 'Проверить статус интеграции с IDE',
  'install required IDE companion for {{ideName}}':
    'Установить необходимый компаньон IDE для {{ideName}}',
  'enable IDE integration': 'Включение интеграции с IDE',
  'disable IDE integration': 'Отключение интеграции с IDE',
  'IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks.':
    'Интеграция с IDE не поддерживается в вашем окружении. Для использования этой функции запустите Qwen Code в одной из поддерживаемых IDE: VS Code или форках VS Code.',
  'Set up GitHub Actions': 'Настройка GitHub Actions',
  'Configure terminal keybindings for multiline input (VS Code, Cursor, Windsurf, Trae)':
    'Настройка привязки клавиш терминала для многострочного ввода (VS Code, Cursor, Windsurf, Trae)',
  'Please restart your terminal for the changes to take effect.':
    'Пожалуйста, перезапустите терминал для применения изменений.',
  'Failed to configure terminal: {{error}}':
    'Не удалось настроить терминал: {{error}}',
  'Could not determine {{terminalName}} config path on Windows: APPDATA environment variable is not set.':
    'Не удалось определить путь конфигурации {{terminalName}} в Windows: переменная окружения APPDATA не установлена.',
  '{{terminalName}} keybindings.json exists but is not a valid JSON array. Please fix the file manually or delete it to allow automatic configuration.':
    '{{terminalName}} keybindings.json существует, но не является корректным массивом JSON. Пожалуйста, исправьте файл вручную или удалите его для автоматической настройки.',
  'File: {{file}}': 'Файл: {{file}}',
  'Failed to parse {{terminalName}} keybindings.json. The file contains invalid JSON. Please fix the file manually or delete it to allow automatic configuration.':
    'Не удалось разобрать {{terminalName}} keybindings.json. Файл содержит некорректный JSON. Пожалуйста, исправьте файл вручную или удалите его для автоматической настройки.',
  'Error: {{error}}': 'Ошибка: {{error}}',
  'Shift+Enter binding already exists': 'Привязка Shift+Enter уже существует',
  'Ctrl+Enter binding already exists': 'Привязка Ctrl+Enter уже существует',
  'Existing keybindings detected. Will not modify to avoid conflicts.':
    'Обнаружены существующие привязки клавиш. Не будут изменены во избежание конфликтов.',
  'Please check and modify manually if needed: {{file}}':
    'Пожалуйста, проверьте и измените вручную при необходимости: {{file}}',
  'Added Shift+Enter and Ctrl+Enter keybindings to {{terminalName}}.':
    'Добавлены привязки Shift+Enter и Ctrl+Enter для {{terminalName}}.',
  'Modified: {{file}}': 'Изменено: {{file}}',
  '{{terminalName}} keybindings already configured.':
    'Привязки клавиш {{terminalName}} уже настроены.',
  'Failed to configure {{terminalName}}.':
    'Не удалось настроить {{terminalName}}.',
  'Your terminal is already configured for an optimal experience with multiline input (Shift+Enter and Ctrl+Enter).':
    'Ваш терминал уже настроен для оптимальной работы с многострочным вводом (Shift+Enter и Ctrl+Enter).',
  // ============================================================================
  // Commands - Hooks
  // ============================================================================
  'Manage Qwen Code hooks': 'Управлять хуками Qwen Code',
  'List all configured hooks': 'Показать все настроенные хуки',
  'No hooks were loaded.': 'Ни один хук не был загружен.',
  'skipped (invalid args)': 'пропущен (недопустимый параметр args)',
  // Hooks - Dialog
  Hooks: 'Хуки',
  'A hook stopped the turn: {{reason}}': 'Хук остановил ход: {{reason}}',
  'Loading hooks...': 'Загрузка хуков...',
  'Error loading hooks:': 'Ошибка загрузки хуков:',
  'Press Escape to close': 'Нажмите Escape для закрытия',
  'Press Escape, Ctrl+C, or Ctrl+D to cancel':
    'Нажмите Escape, Ctrl+C или Ctrl+D для отмены',
  'Press Space, Enter, or Escape to dismiss':
    'Нажмите Space, Enter или Escape для закрытия',
  'No hook selected': 'Хук не выбран',
  // Hooks - List Step
  'No hook events found.': 'События хуков не найдены.',
  '{{count}} hook configured': '{{count}} хук настроен',
  '{{count}} hooks configured': '{{count}} хуков настроено',
  'Reopen this menu to reload hook definitions.':
    'Откройте это меню повторно, чтобы перезагрузить определения хуков.',
  'Hook controls and HTTP security settings require a restart.':
    'Изменения параметров управления хуками и настроек безопасности HTTP требуют перезапуска.',
  'Failed to reload hook definitions: {{error}}':
    'Не удалось перезагрузить определения хуков: {{error}}',
  'Enter to select · Esc to cancel': 'Enter для выбора · Esc для отмены',
  // Hooks - Detail Step
  'Exit codes:': 'Коды выхода:',
  'Configured hooks:': 'Настроенные хуки:',
  'No hooks configured for this event.':
    'Для этого события нет настроенных хуков.',
  'To add hooks, edit settings.json directly or ask Qwen.':
    'Чтобы добавить хуки, отредактируйте settings.json напрямую или спросите Qwen.',
  'Enter to select · Esc to go back': 'Enter для выбора · Esc для возврата',
  // Hooks - Config Detail Step
  'Hook details': 'Детали хука',
  'Event:': 'Событие:',
  'Extension:': 'Расширение:',
  'Desc:': 'Описание:',
  'No hook config selected': 'Конфигурация хука не выбрана',
  'To modify or remove this hook, edit settings.json directly or ask Qwen to help.':
    'Чтобы изменить или удалить этот хук, отредактируйте settings.json напрямую или спросите Qwen.',
  // Hooks - Disabled Step
  'Hook Configuration - Disabled': 'Конфигурация хуков - Отключено',
  'All hooks are currently disabled. You have {{count}} that are not running.':
    'Все хуки в данный момент отключены. У вас {{count}} не выполняются.',
  '{{count}} configured hook': '{{count}} настроенный хук',
  '{{count}} configured hooks': '{{count}} настроенных хуков',
  'When hooks are disabled:': 'Когда хуки отключены:',
  'No hook commands will execute': 'Никакие команды хуков не будут выполняться',
  'StatusLine will not be displayed': 'StatusLine не будет отображаться',
  'Tool operations will proceed without hook validation':
    'Операции инструментов будут выполняться без проверки хуков',
  'To re-enable hooks, remove "disableAllHooks" from settings.json or ask Qwen Code.':
    'Чтобы снова включить хуки, удалите "disableAllHooks" из settings.json или спросите Qwen Code.',
  // Hooks - Source
  Project: 'Проект',
  User: 'Пользователь',
  Skill: 'Навык',
  System: 'Система',
  Extension: 'Расширение',
  'Local Settings': 'Локальные настройки',
  'User Settings': 'Пользовательские настройки',
  'System Settings': 'Системные настройки',
  Extensions: 'Расширения',
  'Session (temporary)': 'Сессия (временно)',
  // Hooks - Event Descriptions (short)
  'Before tool execution': 'Перед выполнением инструмента',
  'After tool execution': 'После выполнения инструмента',
  'After tool execution fails': 'При неудачном выполнении инструмента',
  'When notifications are sent': 'При отправке уведомлений',
  'When the user submits a prompt': 'Когда пользователь отправляет промпт',
  'When a slash command expands into a prompt':
    'Когда slash-команда разворачивается в промпт',
  'When a new session is started': 'При запуске новой сессии',
  'Right before Qwen Code concludes its response':
    'Непосредственно перед завершением ответа Qwen Code',
  'When a subagent (Agent tool call) is started':
    'При запуске субагента (вызов инструмента Agent)',
  'Right before a subagent concludes its response':
    'Непосредственно перед завершением ответа субагента',
  'Before conversation compaction': 'Перед сжатием разговора',
  'When a session is ending': 'При завершении сессии',
  'When a permission dialog is displayed': 'При отображении диалога разрешений',
  'When a new todo item is created': 'При создании новой задачи',
  'When a todo item is marked as completed':
    'При отметке задачи как выполненной',
  // Hooks - Event Descriptions (detailed)
  'Input to command is JSON of tool call arguments.':
    'Ввод в команду — это JSON аргументов вызова инструмента.',
  'Input to command is JSON with fields "inputs" (tool call arguments) and "response" (tool call response).':
    'Ввод в команду — это JSON с полями "inputs" (аргументы вызова инструмента) и "response" (ответ вызова инструмента).',
  'Input to command is JSON with tool_name, tool_input, tool_use_id, error, error_type, is_interrupt, and is_timeout.':
    'Ввод в команду — это JSON с tool_name, tool_input, tool_use_id, error, error_type, is_interrupt и is_timeout.',
  'Input to command is JSON with notification message and type.':
    'Ввод в команду — это JSON с сообщением уведомления и типом.',
  'Input to command is JSON with "prompt" (the current model-bound prompt) and optional "submitted_prompt" (the text projection captured at a supported submission boundary).':
    'Ввод команды — JSON с полем "prompt" (текущий промпт, отправляемый модели) и необязательным "submitted_prompt" (текстовая проекция, захваченная на поддерживаемой границе отправки).',
  'Input to command is JSON with command_name, command_args, and expanded prompt text.':
    'Ввод в команду — это JSON с command_name, command_args и развернутым текстом промпта.',
  'Input to command is JSON with session start source.':
    'Ввод в команду — это JSON с источником запуска сессии.',
  'Input to command is JSON with session end reason.':
    'Ввод в команду — это JSON с причиной завершения сессии.',
  'Input to command is JSON with agent_id and agent_type.':
    'Ввод в команду — это JSON с agent_id и agent_type.',
  'Input to command is JSON with agent_id, agent_type, and agent_transcript_path.':
    'Ввод в команду — это JSON с agent_id, agent_type и agent_transcript_path.',
  'Input to command is JSON with compaction details.':
    'Ввод в команду — это JSON с деталями сжатия.',
  'Input to command is JSON with tool_name, tool_input, and tool_use_id. Output JSON with hookSpecificOutput containing decision to allow or deny.':
    'Ввод в команду — это JSON с tool_name, tool_input и tool_use_id. Вывод — JSON с hookSpecificOutput, содержащим решение о разрешении или отказе.',
  'Input to command is JSON with todo_id, todo_content, todo_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    'Ввод в команду — это JSON с todo_id, todo_content, todo_status, all_todos и phase. В validation вывод — JSON с decision (allow/block/deny) и reason. В postWrite block/deny игнорируется.',
  'Input to command is JSON with todo_id, todo_content, previous_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    'Ввод в команду — это JSON с todo_id, todo_content, previous_status, all_todos и phase. В validation вывод — JSON с decision (allow/block/deny) и reason. В postWrite block/deny игнорируется.',
  // Hooks - Exit Code Descriptions
  'stdout/stderr not shown': 'stdout/stderr не отображаются',
  'show stderr to model and continue conversation':
    'показать stderr модели и продолжить разговор',
  'show stderr to user only': 'показать stderr только пользователю',
  'stdout shown in transcript mode (ctrl+o)':
    'stdout отображается в режиме транскрипции (ctrl+o)',
  'show stderr to model immediately': 'показать stderr модели немедленно',
  'show stderr to user only but continue with tool call':
    'показать stderr только пользователю, но продолжить вызов инструмента',
  'block processing, erase original prompt, and show stderr to user only':
    'заблокировать обработку, стереть исходный промпт и показать stderr только пользователю',
  'block expanded prompt submission and show stderr to user only':
    'заблокировать отправку развернутого промпта и показать stderr только пользователю',
  'stdout shown to Qwen': 'stdout показан Qwen',
  'show stderr to user only (blocking errors ignored)':
    'показать stderr только пользователю (блокирующие ошибки игнорируются)',
  'command completes successfully': 'команда успешно завершена',
  'stdout shown to subagent': 'stdout показан субагенту',
  'show stderr to subagent and continue having it run':
    'показать stderr субагенту и продолжить его выполнение',
  'stdout appended as custom compact instructions':
    'stdout добавлен как пользовательские инструкции сжатия',
  'block compaction': 'заблокировать сжатие',
  'show stderr to user only but continue with compaction':
    'показать stderr только пользователю, но продолжить сжатие',
  'use hook decision if provided':
    'использовать решение хука, если предоставлено',
  'allow todo creation': 'разрешить создание задачи',
  'block todo creation and show reason to model':
    'заблокировать создание задачи и показать причину модели',
  'allow todo completion': 'разрешить выполнение задачи',
  'block todo completion and show reason to model':
    'заблокировать выполнение задачи и показать причину модели',
  // Hooks - Messages
  'Config not loaded.': 'Конфигурация не загружена.',
  'Hooks are not enabled. Enable hooks in settings to use this feature.':
    'Хуки не включены. Включите хуки в настройках, чтобы использовать эту функцию.',
  // ============================================================================
  // Commands - Session Export
  // ============================================================================
  'Export current session message history to a file':
    'Экспортировать историю сообщений текущей сессии в файл',
  'Export session to HTML format': 'Экспортировать сессию в формат HTML',
  'Export session to JSON format': 'Экспортировать сессию в формат JSON',
  'Export session to JSONL format (one message per line)':
    'Экспортировать сессию в формат JSONL (одно сообщение на строку)',
  'Export session to markdown format':
    'Экспортировать сессию в формат Markdown',

  // ============================================================================
  // Commands - Insights
  // ============================================================================
  'generate personalized programming insights from your chat history':
    'Создать персонализированные инсайты по программированию на основе истории чата',

  // ============================================================================
  // Commands - Session History
  // ============================================================================
  'Resume a previous session': 'Продолжить предыдущую сессию',
  'Fork the current conversation into a new session':
    'Создать ветку текущего разговора в новой сессии',
  'Spawn a background agent that inherits the full conversation':
    'Запустить фонового агента, который наследует весь разговор',
  'Please provide a directive. Usage: /fork <directive>':
    'Укажите инструкцию. Использование: /fork <инструкция>',
  'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    'Нельзя создать fork, пока выполняется ответ или вызов инструмента. Дождитесь завершения или обработайте ожидающий вызов инструмента.',
  'Cannot fork before the first conversation turn.':
    'Нельзя создать fork до первого сообщения в разговоре.',
  'The agent tool is unavailable; cannot fork.':
    'Инструмент агента недоступен; fork создать нельзя.',
  'Failed to launch fork: {{error}}': 'Не удалось запустить fork: {{error}}',
  'User launched a background fork via /fork: {{directive}}':
    'Пользователь запустил фоновый fork через /fork: {{directive}}',
  'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.':
    'Создан fork в фоновом агенте. Он наследует этот разговор и работает без блокировки — отслеживайте его на панели фоновых задач; он сообщит результат после завершения.',
  'Cannot branch while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    'Нельзя создать ветку, пока выполняется ответ или вызов инструмента. Дождитесь завершения или обработайте ожидающий вызов инструмента.',
  'No conversation to branch.': 'Нет разговора для создания ветки.',
  'Restore a tool call. This will reset the conversation and file history to the state it was in when the tool call was suggested':
    'Восстановить вызов инструмента. Это вернет историю разговора и файлов к состоянию на момент, когда был предложен этот вызов инструмента',
  'Could not detect terminal type. Supported terminals: VS Code, Cursor, Windsurf, and Trae.':
    'Не удалось определить тип терминала. Поддерживаемые терминалы: VS Code, Cursor, Windsurf и Trae.',
  'Terminal "{{terminal}}" is not supported yet.':
    'Терминал "{{terminal}}" еще не поддерживается.',

  // ============================================================================
  // Команды - Язык
  // ============================================================================
  'Invalid language. Available: {{options}}':
    'Недопустимый язык. Доступны: {{options}}',
  'Language subcommands do not accept additional arguments.':
    'Подкоманды языка не принимают дополнительных аргументов.',
  'Current UI language: {{lang}}': 'Текущий язык интерфейса: {{lang}}',
  'Current LLM output language: {{lang}}': 'Текущий язык вывода LLM: {{lang}}',
  'Set UI language': 'Установка языка интерфейса',
  'Set LLM output language': 'Установка языка вывода LLM',
  'Usage: /language ui [{{options}}]':
    'Использование: /language ui [{{options}}]',
  'Usage: /language output <language>':
    'Использование: /language output <language>',
  'Example: /language output 中文': 'Пример: /language output 中文',
  'Example: /language output English': 'Пример: /language output English',
  'Example: /language output 日本語': 'Пример: /language output 日本語',
  'UI language changed to {{lang}}': 'Язык интерфейса изменен на {{lang}}',
  'LLM output language set to {{lang}}':
    'Язык вывода LLM установлен на {{lang}}',
  'Please restart the application for the changes to take effect.':
    'Пожалуйста, перезапустите приложение для применения изменений.',
  'Failed to generate LLM output language rule file: {{error}}':
    'Не удалось создать файл правил языка вывода LLM: {{error}}',
  'Invalid command. Available subcommands:':
    'Неверная команда. Доступные подкоманды:',
  'Available subcommands:': 'Доступные подкоманды:',
  'To request additional UI language packs, please open an issue on GitHub.':
    'Для запроса дополнительных языковых пакетов интерфейса, пожалуйста, создайте обращение на GitHub.',
  'Available options:': 'Доступные варианты:',
  'Set UI language to {{name}}': 'Установить язык интерфейса на {{name}}',

  // ============================================================================
  // Команды - Режим подтверждения
  // ============================================================================
  'Tool Approval Mode': 'Режим подтверждения инструментов',
  'Analyze only, do not modify files or execute commands':
    'Только анализ, без изменения файлов или выполнения команд',
  'Require approval for file edits or shell commands':
    'Требуется подтверждение для редактирования файлов или команд терминала',
  'Automatically approve file edits':
    'Автоматически подтверждать изменения файлов',
  'Use classifier to automatically approve safe tool calls':
    'Использовать классификатор для автоматического подтверждения безопасных вызовов инструментов',
  'Automatically approve all tools':
    'Автоматически подтверждать все инструменты',
  'Workspace approval mode exists and takes priority. User-level change will have no effect.':
    'Режим подтверждения рабочего пространства существует и имеет приоритет. Изменение на уровне пользователя не будет иметь эффекта.',
  'Apply To': 'Применить к',
  'Workspace Settings': 'Настройки рабочего пространства',
  'Open auto-memory folder': 'Открыть папку автопамяти',
  'Auto-memory: {{status}}': 'Автопамять: {{status}}',
  'Auto-dream: {{status}} · {{lastDream}} · /dream to run':
    'Автоконсолидация: {{status}} · {{lastDream}} · /dream для запуска',
  'Auto-skill: {{status}}': 'Автонавык: {{status}}',
  never: 'никогда',
  on: 'вкл',
  off: 'выкл',
  'Remove matching entries from managed auto-memory.':
    'Удалить совпадающие записи из управляемой автопамяти.',
  'Usage: /forget <memory text to remove>':
    'Использование: /forget <текст воспоминания для удаления>',
  'No managed auto-memory entries matched: {{query}}':
    'Не найдено совпадающих записей автопамяти: {{query}}',
  'Bind a GitHub pull request to this session':
    'Привязать pull request GitHub к этой сессии',
  'Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Использование: /pr [номер | url | ~номер | unbind <номер | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'No PRs bound to this session.': 'К этой сессии не привязан ни один PR.',
  'Bound PRs: {{list}}': 'Привязанные PR: {{list}}',
  'Invalid PR reference. Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Недопустимая ссылка на PR. Использование: /pr [номер | url | ~номер | unbind <номер | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.':
    'Не удалось определить PR #{{number}} через gh. Укажите полный URL PR.',
  'Bound PR #{{number}} to this session: {{url}}':
    'PR #{{number}} привязан к этой сессии: {{url}}',
  'PR #{{number}} is already bound to this session: {{url}}':
    'PR #{{number}} уже привязан к этой сессии: {{url}}',
  'Failed to bind PR #{{number}}.': 'Не удалось привязать PR #{{number}}.',
  'Failed to bind PR #{{number}}: {{message}}':
    'Не удалось привязать PR #{{number}}: {{message}}',
  'Unbound PR #{{number}} from this session: {{url}}':
    'PR #{{number}} отвязан от этой сессии: {{url}}',
  'PR #{{number}} is not bound to this session.':
    'PR #{{number}} не привязан к этой сессии.',
  'PR #{{number}} is bound to a different URL on this session: {{url}}':
    'PR #{{number}} привязан к другому URL в этой сессии: {{url}}',
  'Failed to unbind PR #{{number}}: {{message}}':
    'Не удалось отвязать PR #{{number}}: {{message}}',
  'Could not read the PR bindings for this session.':
    'Не удалось прочитать привязки PR этой сессии.',
  'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.':
    'GitHub CLI (gh) недоступен или превысил время ожидания. Укажите полный URL PR для привязки без него.',
  'Consolidate managed auto-memory topic files.':
    'Консолидировать файлы тем управляемой автопамяти.',
  'Could not retrieve tool registry.':
    'Не удалось получить реестр инструментов.',
  "Successfully authenticated and refreshed tools for '{{name}}'.":
    "Успешно авторизовано и обновлены инструменты для '{{name}}'.",
  "Re-discovering tools from '{{name}}'...":
    "Повторное обнаружение инструментов от '{{name}}'...",
  "Discovered {{count}} tool(s) from '{{name}}'.":
    "Обнаружено {{count}} инструмент(ов) от '{{name}}'.",
  'Authentication complete. Returning to server details...':
    'Аутентификация завершена. Возврат к деталям сервера...',
  'Authentication successful.': 'Аутентификация успешна.',
  // =========================================================
  // Команды - Резюме
  // ============================================================================
  'Generate a project summary and save it to .qwen/PROJECT_SUMMARY.md':
    'Сгенерировать сводку проекта и сохранить её в .qwen/PROJECT_SUMMARY.md',
  'No chat client available to generate summary.':
    'Нет доступного чат-клиента для генерации сводки.',
  'Already generating summary, wait for previous request to complete':
    'Генерация сводки уже выполняется, дождитесь завершения предыдущего запроса',
  'No conversation found to summarize.':
    'Не найдено диалогов для создания сводки.',
  'Summary path already exists and is not a generated summary: {{path}}':
    'Путь сводки уже существует и не является сгенерированной сводкой: {{path}}',
  'Summary path must be within the project root.':
    'Путь сводки должен находиться в корне проекта.',
  'Summary path resolves to an existing directory: {{path}}':
    'Путь сводки указывает на существующий каталог: {{path}}',
  'Summary path ends with a separator but is an existing file: {{path}}':
    'Путь сводки заканчивается разделителем, но является существующим файлом: {{path}}',
  'Failed to generate project context summary: {{error}}':
    'Не удалось сгенерировать сводку контекста проекта: {{error}}',
  'Saved project summary to {{filePathForDisplay}}.':
    'Сводка проекта сохранена в {{filePathForDisplay}}',
  'Saving project summary...': 'Сохранение сводки проекта...',
  'Generating project summary...': 'Генерация сводки проекта...',
  'Processing summary...': 'Обработка сводки...',
  'Project summary generated and saved successfully!':
    'Сводка проекта успешно создана и сохранена!',
  'Saved to: {{filePath}}': 'Сохранено в: {{filePath}}',
  'Stopped because': 'Остановлено, потому что',
  'Failed to generate summary - no text content received from LLM response':
    'Не удалось сгенерировать сводку - не получен текстовый контент из ответа LLM',

  // ============================================================================
  // Команды - Модель
  // ============================================================================
  'Switch the model for this session (--fast for suggestion model, [model-id] to switch immediately).':
    'Переключение модели для этой сессии (--fast для модели подсказок)',
  'Set a lighter model for prompt suggestions and speculative execution':
    'Установить облегчённую модель для подсказок и спекулятивного выполнения',
  'Content generator configuration not available.':
    'Конфигурация генератора содержимого недоступна.',
  'Authentication type not available.': 'Тип авторизации недоступен.',
  'No models available for the current authentication type ({{authType}}).':
    'Нет доступных моделей для текущего типа авторизации ({{authType}}).',
  // Needs translation

  // ============================================================================
  // Команды - Очистка
  // ============================================================================
  'Starting a new session, resetting chat, and clearing terminal.':
    'Начало новой сессии, сброс чата и очистка терминала.',
  'Starting a new session and clearing.': 'Начало новой сессии и очистка.',

  // ============================================================================
  // Команды - Сжатие
  // ============================================================================
  'Already compressing, wait for previous request to complete':
    'Уже выполняется сжатие, дождитесь завершения предыдущего запроса',
  'Failed to compress chat history.': 'Не удалось сжать историю чата.',
  'Failed to compress chat history: {{error}}':
    'Не удалось сжать историю чата: {{error}}',
  'Compressing chat history': 'Сжатие истории чата',
  'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.':
    'История чата сжата с {{originalTokens}} до {{newTokens}} токенов.',
  'Compression was not beneficial for this history size.':
    'Сжатие не было полезным для этого размера истории.',
  'Chat history compression did not reduce size. This may indicate issues with the compression prompt.':
    'Сжатие истории чата не уменьшило размер. Это может указывать на проблемы с промптом сжатия.',
  'Could not compress chat history due to a token counting error.':
    'Не удалось сжать историю чата из-за ошибки подсчета токенов.',
  'Could not compress chat history because the compression summary was empty.':
    'Не удалось сжать историю чата, потому что сводка сжатия была пустой.',
  'Could not compress chat history because the compression summary was truncated.':
    'Не удалось сжать историю чата, потому что сводка сжатия была усечена.',
  'Could not compress chat history due to an API error.':
    'Не удалось сжать историю чата из-за ошибки API.',
  'Could not compress chat history due to an API error: {{detail}}.':
    'Не удалось сжать историю чата из-за ошибки API: {{detail}}.',
  'Could not compress chat history because it is too large for the context window.':
    'Не удалось сжать историю чата: она слишком велика для контекстного окна.',
  // ============================================================================
  // Команды - Директория
  // ============================================================================
  'Configuration is not available.': 'Конфигурация недоступна.',
  'Please provide at least one path to add.':
    'Пожалуйста, укажите хотя бы один путь для добавления.',
  'The /directory add command is not supported in restrictive sandbox profiles. Please use --include-directories when starting the session instead.':
    'Команда /directory add не поддерживается в ограничительных профилях песочницы. Пожалуйста, используйте --include-directories при запуске сессии.',
  "Error adding '{{path}}': {{error}}":
    "Ошибка при добавлении '{{path}}': {{error}}",
  'Successfully added QWEN.md files from the following directories if there are:\n- {{directories}}':
    'Успешно добавлены файлы QWEN.md из следующих директорий (если они есть):\n- {{directories}}',
  'Error refreshing memory: {{error}}':
    'Ошибка при обновлении памяти: {{error}}',
  'Successfully added directories:\n- {{directories}}':
    'Успешно добавлены директории:\n- {{directories}}',
  'Current workspace directories:\n{{directories}}':
    'Текущие директории рабочего пространства:\n{{directories}}',

  // ============================================================================
  // Команды - Документация
  // ============================================================================
  'Please open the following URL in your browser to view the documentation:\n{{url}}':
    'Пожалуйста, откройте следующий URL в браузере для просмотра документации:\n{{url}}',
  'Opening documentation in your browser: {{url}}':
    'Открытие документации в браузере: {{url}}',

  // ============================================================================
  // Диалоги - Подтверждение инструментов
  // ============================================================================
  'Do you want to proceed?': 'Вы хотите продолжить?',
  'Yes, allow once': 'Да, разрешить один раз',
  'Allow always': 'Всегда разрешать',
  Yes: 'Да',
  No: 'Нет',
  'No (esc)': 'Нет (esc)',
  // MCP Management - Core translations
  Disable: 'Отключить',
  Enable: 'Включить',
  Authenticate: 'Аутентификация',
  'Re-authenticate': 'Повторная аутентификация',
  'Clear Authentication': 'Очистить аутентификацию',
  disabled: 'отключен',
  enabled: 'включен',
  'disabled (bare mode)': 'отключен (минимальный режим)',
  'disabled (safe mode)': 'отключен (безопасный режим)',
  'disabled (disableAllHooks)': 'отключен (disableAllHooks)',
  'disabled (not approved)': 'отключен (не одобрен)',
  'disabled (rejected)': 'отключен (отклонён)',
  'disabled (folder not trusted)': 'отключен (папка не доверенная)',
  'disabled (persistently disabled in settings)':
    'отключен (постоянно отключен в настройках)',
  'disabled (turned off for this session)': 'отключен (выключен в этой сессии)',
  'disabled (auto-muted after repeated failures)':
    'отключен (автозаглушение после повторных сбоев)',
  'Server:': 'Сервер:',
  Reconnect: 'Переподключить',
  'View tools': 'Просмотреть инструменты',
  'Error:': 'Ошибка:',
  tool: 'инструмент',
  connected: 'подключен',
  connecting: 'подключение',
  disconnected: 'отключен',
  error: 'ошибка',
  // Invalid tool related translations
  '{{count}} invalid tools': '{{count}} недействительных инструментов',
  invalid: 'недействительный',
  'invalid: {{reason}}': 'недействительно: {{reason}}',
  'missing name': 'отсутствует имя',
  'missing description': 'отсутствует описание',
  '(unnamed)': '(без имени)',
  'Warning: This tool cannot be called by the LLM':
    'Предупреждение: Этот инструмент не может быть вызван LLM',
  Reason: 'Причина',
  'Tools must have both name and description to be used by the LLM.':
    'Инструменты должны иметь как имя, так и описание, чтобы использоваться LLM.',
  'Modify in progress:': 'Идет изменение:',
  'Save and close external editor to continue':
    'Сохраните и закройте внешний редактор для продолжения',
  'Apply this change?': 'Применить это изменение?',
  'Yes, allow always': 'Да, всегда разрешать',
  'Modify with external editor': 'Изменить во внешнем редакторе',
  'No, suggest changes (esc)': 'Нет, предложить изменения (esc)',
  "Allow execution of: '{{command}}'?": "Разрешить выполнение: '{{command}}'?",
  'Always allow in this project': 'Всегда разрешать в этом проекте',
  'Always allow {{action}} in this project':
    'Всегда разрешать {{action}} в этом проекте',
  'Always allow for this user': 'Всегда разрешать для этого пользователя',
  'Always allow {{action}} for this user':
    'Всегда разрешать {{action}} для этого пользователя',
  'Yes, restore previous mode ({{mode}})':
    'Да, восстановить предыдущий режим ({{mode}})',
  'Yes, and auto-accept edits': 'Да, и автоматически принимать правки',
  'Yes, and manually approve edits': 'Да, и вручную подтверждать правки',
  'No, keep planning (esc)': 'Нет, продолжить планирование (esc)',
  'URLs to fetch:': 'URL для загрузки:',
  'MCP Server: {{server}}': 'MCP Server: {{server}}',
  'Tool: {{tool}}': 'Инструмент: {{tool}}',
  'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?':
    'Разрешить выполнение MCP tool "{{tool}}" с MCP server "{{server}}"?',
  // ============================================================================
  // Диалоги - Подтверждение оболочки
  // ============================================================================
  'Shell Command Execution': 'Выполнение команды терминала',
  'A custom command wants to run the following shell commands:':
    'Пользовательская команда хочет выполнить следующие команды терминала:',
  // ============================================================================
  // Диалоги - Приветствие при возвращении
  // ============================================================================
  'Current Plan:': 'Текущий план:',
  'Progress: {{done}}/{{total}} tasks completed':
    'Прогресс: {{done}}/{{total}} задач выполнено',
  ', {{inProgress}} in progress': ', {{inProgress}} в процессе',
  'Pending Tasks:': 'Ожидающие задачи:',
  'What would you like to do?': 'Что вы хотите сделать?',
  'Choose how to proceed with your session:':
    'Выберите, как продолжить сессию:',
  'Start new chat session': 'Начать новую сессию чата',
  'Continue previous conversation': 'Продолжить предыдущий диалог',
  'Welcome back! (Last updated: {{timeAgo}})':
    'С возвращением! (Последнее обновление: {{timeAgo}})',
  'Overall Goal:': 'Общая цель:',
  'Connect a Provider': 'Подключить провайдера',
  'You must connect a provider to proceed. Press Ctrl+C again to exit.':
    'Необходимо подключить провайдера для продолжения. Нажмите Ctrl+C снова для выхода.',
  'Terms of Services and Privacy Notice':
    'Условия обслуживания и уведомление о конфиденциальности',
  'Qwen OAuth': 'Qwen OAuth',
  'Discontinued — switch to Coding Plan or API Key':
    'Прекращено — переключитесь на Coding Plan или API Key',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select Coding Plan or API Key instead.':
    'Бесплатный уровень Qwen OAuth прекращён 2026-04-15. Выберите Coding Plan или API Key.',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.':
    'Бесплатный уровень Qwen OAuth был прекращен 2026-04-15. Пожалуйста, выберите модель от другого провайдера или выполните /auth для переключения.',
  '\n⚠ Qwen OAuth free tier was discontinued on 2026-04-15. Please select another option.\n':
    '\n⚠ Бесплатный уровень Qwen OAuth прекращён 2026-04-15. Выберите другую опцию.\n',
  'Paid \u00B7 Up to 6,000 requests/5 hrs \u00B7 All Alibaba Cloud Coding Plan Models':
    'Платно \u00B7 До 6 000 запросов/5 часов \u00B7 Все модели Alibaba Cloud Coding Plan',
  'Alibaba Cloud Coding Plan': 'Alibaba Cloud Coding Plan',
  'Bring your own API key': 'Используйте свой API Key',
  'Browser-based authentication with third-party providers (e.g. OpenRouter, ModelScope)':
    'Браузерная аутентификация с использованием сторонних провайдеров (например, OpenRouter, ModelScope)',
  'Authentication is enforced to be {{enforcedType}}, but you are currently using {{currentType}}.':
    'Авторизация должна быть {{enforcedType}}, но вы сейчас используете {{currentType}}.',
  'Qwen OAuth Authentication': 'Авторизация Qwen OAuth',
  'Please visit this URL to authorize:':
    'Пожалуйста, посетите этот URL для авторизации:',
  'Waiting for authorization': 'Ожидание авторизации',
  'Time remaining:': 'Осталось времени:',
  'Qwen OAuth Authentication Timeout': 'Тайм-аут авторизации Qwen OAuth',
  'OAuth token expired (over {{seconds}} seconds). Please select authentication method again.':
    'Токен OAuth истек (более {{seconds}} секунд). Пожалуйста, выберите метод авторизации снова.',
  'Press any key to return to authentication type selection.':
    'Нажмите любую клавишу для возврата к выбору типа авторизации.',
  'Waiting for Qwen OAuth authentication...':
    'Ожидание авторизации Qwen OAuth...',
  'Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the {{envKeyHint}} environment variable.':
    'Отсутствует API Key для аутентификации, совместимой с OpenAI. Укажите settings.security.auth.apiKey или переменную окружения {{envKeyHint}}.',
  '{{envKeyHint}} environment variable not found. Please set it in your .env file or environment variables.':
    'Переменная окружения {{envKeyHint}} не найдена. Укажите её в файле .env или среди системных переменных.',
  '{{envKeyHint}} environment variable not found (or set settings.security.auth.apiKey). Please set it in your .env file or environment variables.':
    'Переменная окружения {{envKeyHint}} не найдена (или установите settings.security.auth.apiKey). Укажите её в файле .env или среди системных переменных.',
  'Missing API key for OpenAI-compatible auth. Set the {{envKeyHint}} environment variable.':
    'Отсутствует API Key для аутентификации, совместимой с OpenAI. Установите переменную окружения {{envKeyHint}}.',
  'Anthropic provider missing required baseUrl in modelProviders[].baseUrl.':
    'У провайдера Anthropic отсутствует обязательный baseUrl в modelProviders[].baseUrl.',
  'ANTHROPIC_BASE_URL environment variable not found.':
    'Переменная окружения ANTHROPIC_BASE_URL не найдена.',
  'Invalid auth method selected.': 'Выбран недопустимый метод авторизации.',
  'Failed to authenticate. Message: {{message}}':
    'Не удалось авторизоваться. Сообщение: {{message}}',
  'Authenticated successfully with {{authType}} credentials.':
    'Успешно авторизовано с учетными данными {{authType}}.',
  'Invalid QWEN_DEFAULT_AUTH_TYPE value: "{{value}}". Valid values are: {{validValues}}':
    'Неверное значение QWEN_DEFAULT_AUTH_TYPE: "{{value}}". Допустимые значения: {{validValues}}',
  // ============================================================================
  // Диалоги - Модель
  // ============================================================================
  'Select Model': 'Выбрать модель',
  'API Key': 'API Key',
  '(default)': '(по умолчанию)',
  '(not set)': '(не задано)',
  Modality: 'Модальность',
  'Context Window': 'Контекстное окно',
  text: 'текст',
  'text-only': 'только текст',
  image: 'изображение',
  pdf: 'PDF',
  audio: 'аудио',
  video: 'видео',
  'not set': 'не задано',
  none: 'нет',
  unknown: 'неизвестно',
  // ============================================================================
  // Диалоги - Разрешения
  // ============================================================================
  'Manage folder trust settings': 'Управление настройками доверия к папкам',
  'Manage permission rules': 'Управление permission rules',
  Allow: 'Разрешить',
  Ask: 'Спросить',
  Deny: 'Запретить',
  Workspace: 'Рабочая область',
  "Qwen Code won't ask before using allowed tools.":
    'Qwen Code не будет спрашивать перед использованием разрешённых инструментов.',
  'Qwen Code will ask before using these tools.':
    'Qwen Code спросит перед использованием этих инструментов.',
  'Qwen Code is not allowed to use denied tools.':
    'Qwen Code не может использовать запрещённые инструменты.',
  'Manage trusted directories for this workspace.':
    'Управление доверенными каталогами для этой рабочей области.',
  'Any use of the {{tool}} tool': 'Любое использование инструмента {{tool}}',
  "{{tool}} commands matching '{{pattern}}'":
    "Команды {{tool}}, соответствующие '{{pattern}}'",
  'From user settings': 'Из пользовательских настроек',
  'From project settings': 'Из настроек проекта',
  'From session': 'Из сессии',
  'Project settings': 'Настройки проекта',
  'Checked in at .qwen/settings.json': 'Зафиксировано в .qwen/settings.json',
  'User settings': 'Пользовательские настройки',
  'Saved in at ~/.qwen/settings.json': 'Сохранено в ~/.qwen/settings.json',
  'Add a new rule…': 'Добавить новое правило…',
  'Add {{type}} permission rule': 'Добавить {{type}} permission rule',
  'Permission rules are a tool name, optionally followed by a specifier in parentheses.':
    'permission rules — это имя инструмента, за которым может следовать спецификатор в скобках.',
  'e.g.,': 'напр.',
  or: 'или',
  'Enter permission rule…': 'Введите permission rule…',
  'Enter to submit · Esc to cancel': 'Enter для отправки · Esc для отмены',
  'Where should this rule be saved?': 'Где сохранить это правило?',
  'Enter to confirm · Esc to cancel':
    'Enter для подтверждения · Esc для отмены',
  'Delete {{type}} rule?': 'Удалить правило {{type}}?',
  'Are you sure you want to delete this permission rule?':
    'Вы уверены, что хотите удалить это permission rule?',
  'Permissions:': 'Разрешения:',
  '(←/→ or tab to cycle)': '(←/→ или Tab для переключения)',
  'Press ↑↓ to navigate · Enter to select · Type to search · Esc to cancel':
    '↑↓ навигация · Enter выбор · Ввод для поиска · Esc отмена',
  'Search…': 'Поиск…',
  // Workspace directory management
  'Add directory…': 'Добавить каталог…',
  'Add directory to workspace': 'Добавить каталог в рабочую область',
  'Qwen Code can read files in the workspace, and make edits when auto-accept edits is on.':
    'Qwen Code может читать файлы в рабочей области и вносить правки, когда автоприём правок включён.',
  'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.':
    'Qwen Code сможет читать файлы в этом каталоге и вносить правки, когда автоприём правок включён.',
  'Enter the path to the directory:': 'Введите путь к каталогу:',
  'Enter directory path…': 'Введите путь к каталогу…',
  'Tab to complete · Enter to add · Esc to cancel':
    'Tab для завершения · Enter для добавления · Esc для отмены',
  'Remove directory?': 'Удалить каталог?',
  'Are you sure you want to remove this directory from the workspace?':
    'Вы уверены, что хотите удалить этот каталог из рабочей области?',
  '  (Original working directory)': '  (Исходный рабочий каталог)',
  '  (from settings)': '  (из настроек)',
  'Directory does not exist.': 'Каталог не существует.',
  'Path is not a directory.': 'Путь не является каталогом.',
  'This directory is already in the workspace.':
    'Этот каталог уже есть в рабочей области.',
  'Already covered by existing directory: {{dir}}':
    'Уже охвачен существующим каталогом: {{dir}}',

  // ============================================================================
  // Строка состояния
  // ============================================================================
  'Using:': 'Используется:',
  '{{count}} open file': '{{count}} открытый файл',
  '{{count}} open files': '{{count}} открытых файла(ов)',
  '(ctrl+g to view)': '(ctrl+g для просмотра)',
  '{{count}} {{name}} file': '{{count}} файл {{name}}',
  '{{count}} {{name}} files': '{{count}} файла(ов) {{name}}',
  '{{count}} MCP server': '{{count}} MCP-сервер',
  '{{count}} MCP servers': counted('MCP-сервер', 'MCP-сервера', 'MCP-серверов'),
  '{{count}} Blocked': '{{count}} заблокирован(о)',
  '(ctrl+t to view)': '(ctrl+t для просмотра)',
  '(ctrl+t to toggle)': '(ctrl+t для переключения)',
  'Press Ctrl+C again to exit.': 'Нажмите Ctrl+C снова для выхода.',
  'Press Ctrl+D again to exit.': 'Нажмите Ctrl+D снова для выхода.',
  'Press Esc again to clear.': 'Нажмите Esc снова для очистки.',
  'Press ↑ to edit queued messages':
    'Нажмите ↑ для редактирования сообщений в очереди',

  // ============================================================================
  // Статус MCP
  // ============================================================================
  'No MCP servers configured.': 'MCP servers не настроены.',
  '◌ MCP servers are starting up ({{count}} initializing)...':
    '◌ MCP servers запускаются ({{count}} инициализируется)...',
  'Note: First startup may take longer. Tool availability will update automatically.':
    'Примечание: Первый запуск может занять больше времени. Доступность инструментов обновится автоматически.',
  'Configured MCP servers:': 'Настроенные MCP servers:',
  Ready: 'Готов',
  'Starting... (first startup may take longer)':
    'Запуск... (первый запуск может занять больше времени)',
  Disconnected: 'Отключен',
  '{{count}} tool': '{{count}} инструмент',
  '{{count}} tools': '{{count}} инструмента(ов)',
  '{{count}} prompt': '{{count}} промпт',
  '{{count}} prompts': '{{count}} промпта(ов)',
  '(from {{extensionName}})': '(от {{extensionName}})',
  OAuth: 'OAuth',
  'OAuth expired': 'OAuth истек',
  'OAuth not authenticated': 'OAuth не авторизован',
  'tools and prompts will appear when ready':
    'инструменты и промпты появятся, когда будут готовы',
  '{{count}} tools cached': '{{count}} инструмента(ов) в кэше',
  'Tools:': 'Инструменты:',
  'Parameters:': 'Параметры:',
  'Prompts:': 'Промпты:',
  'Resources:': 'Ресурсы:',
  Blocked: 'Заблокировано',
  '★ Tips:': '★ Подсказки:',
  Use: 'Используйте',
  'to show server and tool descriptions':
    'для показа описаний сервера и инструментов',
  'to show tool parameter schemas': 'для показа tool parameter schemas',
  'to hide descriptions': 'для скрытия описаний',
  'to authenticate with OAuth-enabled servers':
    'для авторизации на серверах с поддержкой OAuth',
  Press: 'Нажмите',
  'to toggle tool descriptions on/off':
    'для переключения описаний инструментов',
  "Starting OAuth authentication for MCP server '{{name}}'...":
    "Начало авторизации OAuth для MCP server '{{name}}'...",
  // ============================================================================
  // Подсказки при запуске
  // ============================================================================

  // ============================================================================
  // Экран выхода / Статистика
  // ============================================================================
  'Agent powering down. Goodbye!': 'Агент завершает работу. До свидания!',
  'To continue this session, run': 'Для продолжения этой сессии, выполните',
  'Interaction Summary': 'Сводка взаимодействия',
  'Session ID:': 'ID сессии:',
  'Tool Calls:': 'Вызовы инструментов:',
  'Success Rate:': 'Процент успеха:',
  'User Agreement:': 'Согласие пользователя:',
  reviewed: 'проверено',
  'Code Changes:': 'Изменения кода:',
  Performance: 'Производительность',
  'Generation Metrics': 'Метрики генерации',
  'Latest Request': 'Последний запрос',
  'Generation Time': 'Время генерации',
  'Average TTFT': 'Среднее TTFT',
  'Session TPS': 'TPS сеанса',
  'Wall Time:': 'Общее время:',
  'Agent Active:': 'Активность агента:',
  'API Time:': 'Время API:',
  'Tool Time:': 'Время инструментов:',
  'Session Stats': 'Статистика сессии',
  'Model Usage': 'Использование модели',
  Reqs: 'Запросов',
  'Input Tokens': 'Входных токенов',
  'Output Tokens': 'Выходных токенов',
  'Output (incl. Reasoning)': 'Вывод (с рассуждением)',
  'Savings Highlight:': 'Экономия:',
  'of input tokens were served from the cache, reducing costs.':
    'входных токенов обслужено из кэша, снижая затраты.',
  'Tip: For a full token breakdown, run `/stats model`.':
    'Подсказка: Для полной разбивки токенов выполните `/stats model`.',
  'Model Stats For Nerds': 'Статистика модели для гиков',
  'Tool Stats For Nerds': 'Статистика инструментов для гиков',
  Metric: 'Метрика',
  API: 'API',
  Requests: 'Запросы',
  Errors: 'Ошибки',
  'Avg Latency': 'Средняя задержка',
  Tokens: 'Токены',
  Total: 'Всего',
  Prompt: 'Промпт',
  Cached: 'Кэшировано',
  Thoughts: 'Размышления',
  Output: 'Вывод',
  'No API calls have been made in this session.':
    'В этой сессии не было вызовов API.',
  'Tool Name': 'Имя инструмента',
  Calls: 'Вызовы',
  'Success Rate': 'Процент успеха',
  'Avg Duration': 'Средняя длительность',
  'User Decision Summary': 'Сводка решений пользователя',
  'Total Reviewed Suggestions:': 'Всего проверено предложений:',
  ' » Accepted:': ' » Принято:',
  ' » Rejected:': ' » Отклонено:',
  ' » Modified:': ' » Изменено:',
  ' Overall Agreement Rate:': ' Общий процент согласия:',
  'No tool calls have been made in this session.':
    'В этой сессии не было вызовов инструментов.',
  'Session start time is unavailable, cannot calculate stats.':
    'Время начала сессии недоступно, невозможно рассчитать статистику.',
  Activity: 'Активность',
  Efficiency: 'Эффективность',
  Today: 'Сегодня',
  'Token Trend': 'Тренд токенов',
  'Cache Hit Rate': 'Попадание в кэш',
  'Tool Success': 'Успех инструментов',
  'Tool Leaderboard': 'Рейтинг инструментов',
  Time: 'Время',
  Success: 'Успех',
  Cache: 'Кэш',
  Latency: 'Задержка',
  'Code Impact': 'Изменения кода',
  net: 'нетто',
  streak: 'серия',
  best: 'рекорд',

  // ============================================================================
  // Command Format Migration
  // ============================================================================
  'Command Format Migration': 'Миграция формата команд',
  'Found {{count}} TOML command file:': 'Найден {{count}} файл команд TOML:',
  'Found {{count}} TOML command files:':
    'Найдено {{count}} файлов команд TOML:',
  'Current tasks': 'Текущие задачи',
  'Background tasks': 'Фоновые задачи',
  'No tasks currently running': 'Нет запущенных задач',
  'No entry to show.': 'Нет записи для отображения.',
  'needs approval': 'требует подтверждения',
  'Large workflow': 'Большой workflow',
  'Large workflow: {{agents}} agents scheduled (warning threshold {{cap}}).':
    'Большой workflow: запланировано агентов: {{agents}} (порог предупреждения {{cap}}).',
  'Large workflow: ~{{tokens}} output tokens projected (warning threshold {{cap}}).':
    'Большой workflow: ожидается ~{{tokens}} выходных токенов (порог предупреждения {{cap}}).',
  'rejected — edit config to re-approve':
    'отклонено — измените конфигурацию для повторного подтверждения',
  'Background agent needs approval': 'Фоновый агент требует подтверждения',
  'Approve or deny the request above': 'Подтвердите или отклоните запрос выше',
  'from nested agent': 'от вложенного агента',
  'Requested by {{agent}}': 'Запрос от {{agent}}',
  '"{{agent}}" needs your approval. Send or clear your input to answer.':
    '"{{agent}}" ожидает вашего одобрения. Отправьте или очистите ввод, чтобы ответить.',
  Running: 'Выполняется',
  Pausing: 'Приостанавливается',
  Paused: 'Приостановлено',
  'Pause is cooperative; in-flight work may finish before the workflow is paused. An agent call waiting on a tool approval keeps the run in this state and still counts against the active-time limit until the approval is answered.':
    'Приостановка кооперативная; выполняемая работа может завершиться до того, как рабочий процесс будет приостановлен. Вызов агента, ожидающий одобрения инструмента, удерживает запуск в этом состоянии и продолжает учитываться в лимите активного времени, пока одобрение не будет обработано.',
  'Paused: no new agents will start; script code between agent calls keeps running. Press p to resume. /clear, /branch, and switching sessions cancel paused runs.':
    'Приостановлено: новые агенты не будут запускаться; код скрипта между вызовами агентов продолжает выполняться. Нажмите p, чтобы возобновить. /clear, /branch и переключение сессий отменяют приостановленные запуски.',
  'Pause/resume was rejected; the workflow state changed. Try again.':
    'Приостановка/возобновление отклонены; состояние рабочего процесса изменилось. Повторите попытку.',
  'Tip: use `/workflows p <runId>` or Background tasks + p to cooperatively pause/resume; use `/workflows <runId>` for details.':
    'Подсказка: используйте `/workflows p <runId>` или «Фоновые задачи» + p для кооперативной приостановки/возобновления; используйте `/workflows <runId>` для подробностей.',
  Completed: 'Завершено',
  Failed: 'Ошибка',
  Stopped: 'Остановлено',
  Shell: 'Оболочка',
  Monitor: 'Монитор',
  Command: 'Команда',
  Dream: 'Dream',
  '[dream] memory consolidation': '[dream] консолидация памяти',
  '[dream] memory consolidation (reviewing {{count}} session)':
    '[dream] консолидация памяти (проверка {{count}} сессии)',
  '[dream] memory consolidation (reviewing {{count}} sessions)':
    '[dream] консолидация памяти (проверка {{count}} сессий)',
  '... and {{count}} more': '... и ещё {{count}}',
  'The TOML format is deprecated. Would you like to migrate them to Markdown format?':
    'Формат TOML устарел. Хотите перенести их в формат Markdown?',
  '(Backups will be created and original files will be preserved)':
    '(Будут созданы резервные копии, исходные файлы будут сохранены)',

  // ============================================================================
  // Loading Phrases
  // ============================================================================
  'Waiting for user confirmation...':
    'Ожидание подтверждения от пользователя...',
  // ============================================================================

  // ============================================================================
  // Loading Phrases
  // ============================================================================

  // ============================================================================
  // Extension Settings Input
  // ============================================================================
  'Enter value...': 'Введите значение...',
  'Enter sensitive value...': 'Введите секретное значение...',
  'Press Enter to submit, Escape to cancel':
    'Нажмите Enter для отправки, Escape для отмены',

  // ============================================================================
  // Command Migration Tool
  // ============================================================================
  'Markdown file already exists: {{filename}}':
    'Markdown-файл уже существует: {{filename}}',
  'TOML Command Format Deprecation Notice':
    'Уведомление об устаревании формата TOML',
  'Found {{count}} command file(s) in TOML format:':
    'Найдено {{count}} файл(ов) команд в формате TOML:',
  'The TOML format for commands is being deprecated in favor of Markdown format.':
    'Формат TOML для команд устаревает в пользу формата Markdown.',
  'Markdown format is more readable and easier to edit.':
    'Формат Markdown более читаемый и простой для редактирования.',
  'You can migrate these files automatically using:':
    'Вы можете автоматически мигрировать эти файлы с помощью:',
  'Or manually convert each file:': 'Или вручную конвертировать каждый файл:',
  'TOML: prompt = "..." / description = "..."':
    'TOML: prompt = "..." / description = "..."',
  'Markdown: YAML frontmatter + content':
    'Markdown: YAML frontmatter + содержимое',
  'The migration tool will:': 'Инструмент миграции:',
  'Convert TOML files to Markdown': 'Конвертирует TOML-файлы в Markdown',
  'Create backups of original files': 'Создаёт резервные копии исходных файлов',
  'Preserve all command functionality': 'Сохраняет всю функциональность команд',
  'TOML format will continue to work for now, but migration is recommended.':
    'Формат TOML пока продолжит работать, но миграция рекомендуется.',

  // ============================================================================
  // Extensions - Explore Command
  // ============================================================================
  'Open extensions page in your browser':
    'Открыть страницу расширений в браузере',
  'Unknown extensions source: {{source}}.':
    'Неизвестный источник расширений: {{source}}.',
  'Would open extensions page in your browser: {{url}} (skipped in test environment)':
    'Страница расширений была бы открыта в браузере: {{url}} (пропущено в тестовой среде)',
  'View available extensions at {{url}}':
    'Посмотреть доступные расширения на {{url}}',
  'Opening extensions page in your browser: {{url}}':
    'Открываем страницу расширений в браузере: {{url}}',
  'Failed to open browser. Check out the extensions gallery at {{url}}':
    'Не удалось открыть браузер. Посетите галерею расширений по адресу {{url}}',
  'Use /compress when the conversation gets long to summarize history and free up context.':
    'Используйте /compress, когда разговор становится длинным, чтобы подвести итог и освободить контекст.',
  'Start a fresh idea with /clear or /new; the previous session stays available in history.':
    'Начните новую идею с /clear или /new; предыдущая сессия останется в истории.',
  'Use /bug to submit issues to the maintainers when something goes off.':
    'Используйте /bug, чтобы сообщить о проблемах разработчикам.',
  'Switch auth type quickly with /auth.':
    'Быстро переключите тип аутентификации с помощью /auth.',
  'You can run any shell commands from Qwen Code using ! (e.g. !ls).':
    'Вы можете выполнять любые shell-команды в Qwen Code с помощью ! (например, !ls).',
  'Type / to open the command popup; Tab autocompletes slash commands and saved prompts.':
    'Введите /, чтобы открыть меню команд; Tab автодополняет слэш-команды и сохранённые промпты.',
  'You can resume a previous conversation by running qwen --continue or qwen --resume.':
    'Вы можете продолжить предыдущий разговор, запустив qwen --continue или qwen --resume.',
  'You can switch permission mode quickly with Shift+Tab or /approval-mode.':
    'Вы можете быстро переключать режим разрешений с помощью Shift+Tab или /approval-mode.',
  'You can switch permission mode quickly with Tab or /approval-mode.':
    'Вы можете быстро переключать режим разрешений с помощью Tab или /approval-mode.',
  'Try /insight to generate personalized insights from your chat history.':
    'Попробуйте /insight, чтобы получить персонализированные выводы из истории чатов.',
  'Add a QWEN.md file to give Qwen Code persistent project context.':
    'Добавьте файл QWEN.md, чтобы предоставить Qwen Code постоянный контекст проекта.',
  'Use /btw to ask a quick side question without disrupting the conversation.':
    'Используйте /btw, чтобы задать короткий побочный вопрос, не прерывая основной разговор.',
  'Context is almost full! Run /compress now or start /new to continue.':
    'Контекст почти заполнен! Выполните /compress сейчас или начните /new, чтобы продолжить.',
  'Context is getting full. Use /compress to free up space.':
    'Контекст заполняется. Используйте /compress, чтобы освободить место.',
  'Long conversation? /compress summarizes history to free context.':
    'Долгий разговор? /compress подведёт итог истории, чтобы освободить контекст.',

  // ============================================================================
  // Custom API Key Configuration
  // ============================================================================
  'You can configure your API key and models in settings.json':
    'Вы можете настроить API Key и модели в settings.json',
  'Refer to the documentation for setup instructions':
    'Инструкции по настройке см. в документации',

  // ============================================================================
  // Coding Plan Authentication
  // ============================================================================
  'API key cannot be empty.': 'API Key не может быть пустым.',
  'You can get your Coding Plan API key here':
    'Вы можете получить API Key Coding Plan здесь',
  'Failed to update Coding Plan configuration: {{message}}':
    'Не удалось обновить конфигурацию Coding Plan: {{message}}',

  // ============================================================================
  // Auth Dialog - View Titles and Labels
  // ============================================================================
  'Coding Plan': 'Coding Plan',
  Custom: 'Пользовательский',
  'Select Region for Coding Plan': 'Выберите регион Coding Plan',
  'Choose based on where your account is registered':
    'Выберите в зависимости от места регистрации вашего аккаунта',
  'Enter Coding Plan API Key': 'Введите API Key Coding Plan',

  // ============================================================================
  // Coding Plan International Updates
  // ============================================================================
  'New model configurations are available for {{region}}. Update now?':
    'Доступны новые конфигурации моделей для {{region}}. Обновить сейчас?',
  '{{region}} configuration updated successfully. Model switched to "{{model}}".':
    'Конфигурация {{region}} успешно обновлена. Модель переключена на "{{model}}".',
  // ============================================================================
  // Context Usage Component
  // ============================================================================
  'Context Usage': 'Использование контекста',
  '% used': '% использовано',
  '% context used': '% контекста использовано',
  'Context exceeds limit! Use /compress or /clear to reduce.':
    'Контекст превышает лимит! Используйте /compress или /clear для уменьшения.',
  'No API response yet. Send a message to see actual usage.':
    'Пока нет ответа от API. Отправьте сообщение, чтобы увидеть фактическое использование.',
  'Estimated usage, including the conversation':
    'Оценка использования с учётом беседы',
  'No provider usage yet. These are local estimates, including the conversation.':
    'Данных об использовании от провайдера пока нет. Это локальные оценки с учётом беседы.',
  'Estimated pre-conversation overhead':
    'Оценочные накладные расходы перед беседой',
  'Context window': 'Контекстное окно',
  tokens: 'токенов',
  Used: 'Использовано',
  Free: 'Свободно',
  'Autocompact buffer': 'Буфер автоупаковки',
  'Usage by category': 'Использование по категориям',
  'System prompt': 'Системная подсказка',
  'Built-in tools': 'Встроенные инструменты',
  'MCP tools': 'MCP tools',
  'Instruction files': 'Файлы инструкций',
  'Auto memory': 'Автопамять',
  'Memory files': 'Файлы памяти',
  Skills: 'Навыки',
  Messages: 'Сообщения',
  'Startup context': 'Стартовый контекст',
  Unattributed: 'Не распределено',
  'Cached prefix': 'Кэшированный префикс',
  'Run /context detail for per-item breakdown.':
    'Выполните /context detail для детализации по элементам.',
  active: 'активно',
  'body loaded': 'содержимое загружено',
  memory: 'память',
  'Server Detail': 'Детали сервера',
  'Tool Detail': 'Детали инструмента',
  'Loading...': 'Загрузка...',
  'Unknown step': 'Неизвестный шаг',
  'Esc to back': 'Esc для возврата',
  '↑↓ to navigate · Enter to select · Esc to close':
    '↑↓ навигация · Enter выбрать · Esc закрыть',
  '↑↓ to navigate · Enter to select · Esc to back':
    '↑↓ навигация · Enter выбрать · Esc назад',
  '↑↓ to navigate · Enter to confirm · Esc to back':
    '↑↓ навигация · Enter подтвердить · Esc назад',
  'User Settings (global)': 'Настройки пользователя (глобальные)',
  'Workspace Settings (project-specific)':
    'Настройки рабочего пространства (проектные)',
  'Disable server:': 'Отключить сервер:',
  'Select where to add the server to the exclude list:':
    'Выберите, где добавить сервер в список исключений:',
  'Press Enter to confirm, Esc to cancel':
    'Enter для подтверждения, Esc для отмены',
  'Status:': 'Статус:',
  'Key:': 'Ключ:',
  'Mute:': 'Отключение:',
  'Health:': 'Состояние:',
  'Command:': 'Команда:',
  'Working Directory:': 'Рабочий каталог:',
  'No server selected': 'Сервер не выбран',

  // MCP Server List
  'User MCPs': 'MCP пользователя',
  'Project MCPs': 'MCP проекта',
  'Extension MCPs': 'MCP расширений',
  server: 'сервер',
  servers: 'серверов',
  'Add MCP servers to your settings to get started.':
    'Добавьте MCP servers в настройки, чтобы начать.',
  'Run qwen --debug to see error logs':
    'Запустите qwen --debug для просмотра журналов ошибок',

  // MCP OAuth Authentication
  'OAuth Authentication': 'OAuth-аутентификация',
  'Authenticating... Please complete the login in your browser.':
    'Аутентификация... Пожалуйста, завершите вход в браузере.',
  // MCP Tool List
  'No tools available for this server.':
    'Для этого сервера нет доступных инструментов.',
  destructive: 'деструктивный',
  'read-only': 'только чтение',
  'open-world': 'открытый мир',
  idempotent: 'идемпотентный',
  'Tools for {{serverName}}': 'Инструменты для {{serverName}}',
  '{{current}}/{{total}}': '{{current}}/{{total}}',

  // MCP Tool Detail
  required: 'обязательный',
  Parameters: 'Параметры',
  'No tool selected': 'Инструмент не выбран',
  Server: 'Сервер',
  '{{region}} configuration updated successfully.':
    'Конфигурация {{region}} успешно обновлена.',
  'Authenticated successfully with {{region}}. API key and model configs saved to settings.json.':
    'Успешная аутентификация с {{region}}. API Key и конфигурации моделей сохранены в settings.json.',
  'Tip: Use /model to switch between available Coding Plan models.':
    'Совет: Используйте /model для переключения между доступными моделями Coding Plan.',
  'Type something...': 'Введите что-то...',
  Submit: 'Отправить',
  'Submit answers': 'Отправить ответы',
  Cancel: 'Отмена',
  'Your answers:': 'Ваши ответы:',
  '(not answered)': '(не отвечено)',
  '(Recommended)': '(Рекомендуется)',
  'Ready to submit your answers?': 'Готовы отправить свои ответы?',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select':
    '↑/↓: Навигация | ←/→: Переключение вкладок | Enter: Выбор',
  '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Навигация | ←/→: Переключение вкладок | Space: Переключить | Enter: Подтвердить | Esc: Отмена',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel':
    '↑/↓: Навигация | ←/→: Переключение вкладок | Enter: Выбор | Esc: Отмена',
  '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Навигация | Space: Переключить | Enter: Подтвердить | Esc: Отмена',
  '↑/↓: Navigate | Enter: Select | Esc: Cancel':
    '↑/↓: Навигация | Enter: Выбор | Esc: Отмена',
  'Authenticate using Qwen OAuth': 'Аутентификация через Qwen OAuth',
  'Authenticate using Alibaba Cloud Coding Plan':
    'Аутентификация через Alibaba Cloud Coding Plan',
  'Region for Coding Plan (china/global)':
    'Регион для Coding Plan (china/global)',
  'API key for Coding Plan': 'API Key для Coding Plan',
  'Show current authentication status':
    'Показать текущий статус аутентификации',
  'Authentication completed successfully.': 'Аутентификация успешно завершена.',
  'Starting Qwen OAuth authentication...':
    'Запуск аутентификации Qwen OAuth...',
  'Successfully authenticated with Qwen OAuth.':
    'Успешная аутентификация через Qwen OAuth.',
  'Failed to authenticate with Qwen OAuth: {{error}}':
    'Ошибка аутентификации через Qwen OAuth: {{error}}',
  'Processing Alibaba Cloud Coding Plan authentication...':
    'Обработка аутентификации Alibaba Cloud Coding Plan...',
  'Successfully authenticated with Alibaba Cloud Coding Plan.':
    'Успешная аутентификация через Alibaba Cloud Coding Plan.',
  'Failed to authenticate with Coding Plan: {{error}}':
    'Ошибка аутентификации через Coding Plan: {{error}}',
  '阿里云百炼 (aliyun.com)': '阿里云百炼 (aliyun.com)',
  Global: 'Глобальный',
  'Alibaba Cloud (alibabacloud.com)': 'Alibaba Cloud (alibabacloud.com)',
  'Select region for Coding Plan:': 'Выберите регион для Coding Plan:',
  'Enter your Coding Plan API key: ': 'Введите ваш API Key Coding Plan: ',
  'Select authentication method:': 'Выберите метод аутентификации:',
  '\n=== Authentication Status ===\n': '\n=== Статус аутентификации ===\n',
  '⚠  No authentication method configured.\n':
    '⚠  Метод аутентификации не настроен.\n',
  'Run one of the following commands to get started:\n':
    'Выполните одну из следующих команд для начала:\n',
  '  qwen auth qwen-oauth     - Authenticate with Qwen OAuth (discontinued)':
    '  qwen auth qwen-oauth     - Аутентификация через Qwen OAuth (прекращено)',
  'Or simply run:': 'Или просто выполните:',
  '  qwen auth                - Interactive authentication setup\n':
    '  qwen auth                - Интерактивная настройка аутентификации\n',
  '✓ Authentication Method: Qwen OAuth': '✓ Метод аутентификации: Qwen OAuth',
  '  Type: Free tier (discontinued 2026-04-15)':
    '  Тип: Бесплатный уровень (прекращено 2026-04-15)',
  '  Limit: No longer available': '  Лимит: Больше не доступен',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan, OpenRouter, Fireworks AI, or another provider.':
    'Бесплатный уровень Qwen OAuth прекращён 2026-04-15. Выполните /auth для переключения на Coding Plan, OpenRouter, Fireworks AI или другого провайдера.',
  '✓ Authentication Method: Alibaba Cloud Coding Plan':
    '✓ Метод аутентификации: Alibaba Cloud Coding Plan',
  'Global - Alibaba Cloud': 'Глобальный - Alibaba Cloud',
  '  Region: {{region}}': '  Регион: {{region}}',
  '  Current Model: {{model}}': '  Текущая модель: {{model}}',
  '  Config Version: {{version}}': '  Версия конфигурации: {{version}}',
  '  Status: API key configured\n': '  Статус: API Key настроен\n',
  '⚠  Authentication Method: Alibaba Cloud Coding Plan (Incomplete)':
    '⚠  Метод аутентификации: Alibaba Cloud Coding Plan (Не завершён)',
  '  Issue: API key not found in environment or settings\n':
    '  Проблема: API Key не найден в окружении или настройках\n',
  '  Run `qwen auth coding-plan` to re-configure.\n':
    '  Выполните `qwen auth coding-plan` для повторной настройки.\n',
  '✓ Authentication Method: {{type}}': '✓ Метод аутентификации: {{type}}',
  '  Status: Configured\n': '  Статус: Настроено\n',
  'Failed to check authentication status: {{error}}':
    'Не удалось проверить статус аутентификации: {{error}}',
  'Select an option:': 'Выберите вариант:',
  'Raw mode not available. Please run in an interactive terminal.':
    'Raw-режим недоступен. Пожалуйста, запустите в интерактивном терминале.',
  '(Use ↑ ↓ arrows to navigate, Enter to select, Ctrl+C to exit)\n':
    '(↑ ↓ стрелки для навигации, Enter для выбора, Ctrl+C для выхода)\n',
  'Switch to plan mode or exit plan mode':
    'Переключиться в режим плана или выйти из режима плана',
  'Set the reasoning effort for the current model.':
    'Настроить глубину рассуждений текущей модели.',
  'The current model does not expose reasoning effort tiers.':
    'Текущая модель не поддерживает выбор глубины рассуждений.',
  'Exited plan mode. Previous approval mode restored.':
    'Режим плана завершён. Предыдущий режим утверждения восстановлен.',
  'Enabled plan mode. The agent will analyze and plan without executing tools.':
    'Режим плана включён. Агент будет анализировать и планировать без выполнения инструментов.',
  'Already in plan mode. Use "/plan exit" to exit plan mode.':
    'Уже в режиме плана. Используйте "/plan exit" для выхода из режима плана.',
  'Not in plan mode. Use "/plan" to enter plan mode first.':
    'Не в режиме плана. Сначала используйте "/plan" для входа в режим плана.',
  "Set up Qwen Code's status line UI":
    'Настроить интерфейс строки состояния Qwen Code',

  // === Core: added from PR #3328 ===
  'Open the memory manager.': 'Открыть менеджер памяти.',
  'Save a durable memory to the memory system.':
    'Сохранить долгосрочную память в системе памяти.',
  Tools: 'Инструменты',
  prompts: 'Подсказки',
  tools: 'инструменты',
  'Open MCP management dialog': 'Открыть диалог управления MCP',
  'Manage MCP servers': 'Управление MCP servers',
  'Manage extension settings': 'Управление настройками расширения',
  'Manage Extensions': 'Управление расширениями',
  'Extension Details': 'Сведения о расширении',
  'View Extension': 'Просмотреть расширение',
  'Update Extension': 'Обновить расширение',
  'Disable Extension': 'Отключить расширение',
  'Enable Extension': 'Включить расширение',
  'Uninstall Extension': 'Удалить расширение',
  'Select Scope': 'Выбрать область',
  'User Scope': 'Область пользователя',
  'Workspace Scope': 'Область рабочего пространства',
  'No extensions found.': 'Расширения не найдены.',
  'Are you sure you want to uninstall extension "{{name}}"?':
    'Вы уверены, что хотите удалить расширение "{{name}}"?',
  'This action cannot be undone.': 'Это действие нельзя отменить.',
  'Extension "{{name}}" updated successfully.':
    'Расширение "{{name}}" успешно обновлено.',
  'Name:': 'Имя:',
  'MCP Servers:': 'MCP Servers:',
  'Settings:': 'Настройки:',
  'View Details': 'Просмотреть сведения',
  'Update failed:': 'Ошибка обновления:',
  'Updating {{name}}...': 'Обновление {{name}}...',
  'Update complete!': 'Обновление завершено!',
  'User (global)': 'Пользователь (глобально)',
  'Workspace (project-specific)': 'Рабочее пространство (для проекта)',
  'Disable "{{name}}" - Select Scope': 'Отключить "{{name}}" - выбрать область',
  'Enable "{{name}}" - Select Scope': 'Включить "{{name}}" - выбрать область',
  'No extension selected': 'Расширение не выбрано',
  '{{count}} extensions installed': 'Установлено расширений: {{count}}',
  'up to date': 'актуально',
  'update available': 'доступно обновление',
  'checking...': 'проверка...',
  'not updatable': 'обновление недоступно',
  'Ask a quick side question without affecting the main conversation':
    'Задать быстрый побочный вопрос, не затрагивая основной разговор',
  'Get a second opinion on the current conversation from a reviewer model':
    'Получить второе мнение о текущем разговоре от модели-рецензента',
  'Consulting advisor...': 'Консультация с советником...',
  'Advisor review failed: {{error}}': 'Ошибка обзора советника: {{error}}',
  'No conversation context available for /advisor':
    'Нет контекста разговора, доступного для /advisor',
  'No conversation context available for /btw':
    'Нет контекста разговора, доступного для /btw',
  'Focus too long (max {{max}} chars)':
    'Фокус слишком длинный (макс. {{max}} символов)',
  'Another operation is in progress, wait for it to complete before running /advisor':
    'Выполняется другая операция, дождитесь её завершения перед запуском /advisor',
  'No response received.': 'Ответ не получен.',
  'No model configured.': 'Модель не настроена.',
  'Manage Arena sessions': 'Управлять сессиями Arena',
  'Start an Arena session with multiple models competing on the same task':
    'Запустить сессию Arena, где несколько моделей соревнуются на одной и той же задаче',
  'Stop the current Arena session': 'Остановить текущую сессию Arena',
  'Show the current Arena session status':
    'Показать статус текущей сессии Arena',
  'Select a model result and merge its diff into the current workspace':
    'Выбрать результат модели и объединить его diff с текущим рабочим пространством',
  'No running Arena session found.': 'Запущенная сессия Arena не найдена.',
  'No Arena session found. Start one with /arena start.':
    'Сессия Arena не найдена. Запустите её с помощью /arena start.',
  'Arena session is still running. Wait for it to complete or use /arena stop first.':
    'Сессия Arena всё ещё выполняется. Дождитесь её завершения или сначала используйте /arena stop.',
  'No successful agent results to select from. All agents failed or were cancelled.':
    'Нет успешных результатов агентов для выбора. Все агенты завершились с ошибкой или были отменены.',
  'Use /arena stop to end the session.':
    'Используйте /arena stop для завершения сессии.',
  'No idle agent found matching "{{name}}".':
    'Не найден свободный агент, соответствующий "{{name}}".',
  'Failed to apply changes from {{label}}: {{error}}':
    'Не удалось применить изменения от {{label}}: {{error}}',
  'Applied changes from {{label}} to workspace. Arena session complete.':
    'Изменения от {{label}} применены к рабочему пространству. Сессия Arena завершена.',
  'Discard all Arena results and clean up worktrees?':
    'Отменить все результаты Arena и очистить рабочие деревья?',
  'Arena results discarded. All worktrees cleaned up.':
    'Результаты Arena отменены. Все рабочие деревья очищены.',
  'Arena is not supported in non-interactive mode. Use interactive mode to start an Arena session.':
    'Arena не поддерживается в неинтерактивном режиме. Используйте интерактивный режим для запуска сессии Arena.',
  'Arena is not supported in non-interactive mode. Use interactive mode to stop an Arena session.':
    'Arena не поддерживается в неинтерактивном режиме. Используйте интерактивный режим для остановки сессии Arena.',
  'Arena is not supported in non-interactive mode.':
    'Arena не поддерживается в неинтерактивном режиме.',
  'An Arena session exists. Use /arena stop or /arena select to end it before starting a new one.':
    'Сессия Arena уже существует. Используйте /arena stop или /arena select для её завершения перед запуском новой.',
  'Usage: /arena start --models model1,model2 <task>':
    'Использование: /arena start --models model1,model2 <задача>',
  'Models to compete (required, at least 2)':
    'Модели для соревнования (обязательно, минимум 2)',
  'Format: authType:modelId or just modelId':
    'Формат: authType:modelId или просто modelId',
  'Arena requires at least 2 models. Use --models model1,model2 to specify.':
    'Arena требует минимум 2 модели. Используйте --models model1,model2 для указания.',
  'Arena started with {{count}} agents on task: "{{task}}"\nModels:\n{{modelList}}':
    'Arena запущена с {{count}} агентами на задаче: "{{task}}"\nМодели:\n{{modelList}}',
  'Arena panes are running in tmux. Attach with: `{{command}}`':
    'Панели Arena запущены в tmux. Подключитесь с помощью: `{{command}}`',
  '[{{label}}] failed: {{error}}': '[{{label}}] ошибка: {{error}}',
  'Loading suggestions...': 'Загрузка предложений...',
  'Show context window usage breakdown. Use "/context detail" for per-item breakdown.':
    'Показать разбивку использования окна контекста. Используйте "/context detail" для детализации по элементам.',
  'Save the context window for the current model.':
    'Сохранить размер окна контекста для текущей модели.',
  'Show per-item context usage breakdown.':
    'Показать разбивку использования контекста по элементам.',

  // === Missing key backfill ===
  'Updating...': 'Обновление...',
  Unknown: 'Неизвестно',
  Error: 'Ошибка',
  'Version:': 'Версия:',
  "Use '/extensions install' to install your first extension.":
    "Используйте '/extensions install', чтобы установить первое расширение.",
  'Value:': 'Значение:',
  'Press c to copy the authorization URL to your clipboard.':
    'Нажмите c, чтобы скопировать URL авторизации в буфер обмена.',
  'Copy request sent to your terminal. If paste is empty, copy the URL above manually.':
    'Запрос копирования отправлен в терминал. Если вставка пуста, скопируйте URL выше вручную.',
  'Cannot write to terminal — copy the URL above manually.':
    'Не удалось записать в терминал — скопируйте URL выше вручную.',
  'Tips:': 'Советы:',
  'Retrying in {{seconds}} seconds… (attempt {{attempt}}/{{maxRetries}})':
    'Повтор через {{seconds}} секунд… (попытка {{attempt}}/{{maxRetries}})',
  'Press Ctrl+Y to retry': 'Нажмите Ctrl+Y, чтобы повторить',
  'No failed request to retry.': 'Нет неудачного запроса для повтора.',
  'to retry last request': 'чтобы повторить последний запрос',
  'Invalid API key. Coding Plan API keys start with "sk-sp-". Please check.':
    'Недействительный API Key. Coding Plan API Keys начинаются с "sk-sp-". Проверьте.',
  'Invalid API key. Pay-as-you-go keys start with "sk-" or "sk-ws-". Token Plan keys ("sk-sp-") need the Token Plan entry instead.':
    'Недействительный API Key. Ключи с оплатой по использованию начинаются с "sk-" или "sk-ws-". Для ключей Token Plan ("sk-sp-") используйте запись Token Plan.',
  'Invalid API key. Token Plan API keys start with "sk-sp-". Generate one from the Token Plan console, or use the Standard API Key entry for a pay-as-you-go key.':
    'Недействительный API Key. Token Plan API Keys начинаются с "sk-sp-". Создайте ключ в консоли Token Plan или используйте запись Standard API Key для ключа с оплатой по использованию.',
  'Lock release warning': 'Предупреждение о снятии блокировки',
  'Metadata write warning': 'Предупреждение о записи метаданных',
  "Subsequent dreams may be skipped as locked until the next session's staleness sweep cleans the file.":
    'Последующие dream-запуски могут пропускаться как заблокированные, пока следующая очистка устаревших сессий не удалит файл.',
  "The scheduler gate did not see this dream's timestamp; the next dream cycle may re-fire sooner than usual.":
    'Планировщик не увидел временную метку этого dream-запуска; следующий цикл dream может запуститься раньше обычного.',
  // === History collapse/expand commands ===
  'Set history to collapse by default when resuming a session':
    'При возобновлении сессии сворачивать историю по умолчанию',
  'Set history to expand by default when resuming a session':
    'При возобновлении сессии разворачивать историю по умолчанию',
  'Expand the currently collapsed history transcript':
    'Развернуть свёрнутую сейчас историю',
  'Control history display preferences and visibility':
    'Управление отображением и видимостью истории',
  'History will be collapsed by default for future resumed sessions.':
    'В будущих возобновлённых сессиях история будет свёрнута по умолчанию.',
  'History will be expanded by default for future resumed sessions.':
    'В будущих возобновлённых сессиях история будет развёрнута по умолчанию.',
  'History is already expanded in this session.':
    'История в этой сессии уже развёрнута.',
  'Usage: /history collapse-on-resume|expand-on-resume|expand-now':
    'Использование: /history collapse-on-resume|expand-on-resume|expand-now',
  'History collapsed: {{n}} messages hidden. Use /history expand-now to show.':
    'История свёрнута: {{n}} сообщений скрыто. Используйте /history expand-now для отображения.',

  // === Same-as-English optimization ===
  ' (not in model registry)': ' (не в реестре моделей)',
  'start server': 'запустить сервер',
  '中国 (China)': 'Китай',
  '中国 (China) - 阿里云百炼': 'Китай - 阿里云百炼',

  // Stats Dashboard — Category 2
  'Activity Heatmap': 'Карта активности',
  Less: 'Меньше',
  More: 'Больше',
  Sessions: 'Сессии',
  Duration: 'Длительность',
  Projects: 'Проекты',
  'Loading stats...': 'Загрузка статистики...',
  '(no data)': '(нет данных)',
  d: 'д',
  h: 'ч',
  m: 'м',
  Input: 'Ввод',
  Models: 'Модели',
  'All time': 'За всё время',
  'Last 7 days': 'Последние 7 дней',
  'Last 30 days': 'Последние 30 дней',
  'Show usage statistics dashboard.':
    'Показать панель статистики использования.',

  // Stats Dashboard — keyboard hints (not translated)
  'tab \xB7 esc': 'tab \xB7 esc',
  'tab \xB7 r dates \xB7 \u2190\u2192 month \xB7 esc':
    'tab \xB7 r dates \xB7 \u2190\u2192 month \xB7 esc',
  'tab \xB7 r dates \xB7 esc': 'tab \xB7 r dates \xB7 esc',

  // Stats Dashboard — missing labels
  'API Requests': 'API-запросы',
  'Tool Calls': 'Вызовы инструментов',
  'Success rate': 'Успешность',
  'Code Changes': 'Изменения кода',
  Tool: 'Инструмент',
  reqs: 'запр.',
  in: 'вх.',
  out: 'вых.',
  'In/Out': 'Вх/Вых',
  // Update command
  'Exact-version updates require a standalone installation. Install version {{version}} manually using your installation method.':
    'Обновление до указанной версии требует автономной установки. Установите версию {{version}} вручную, используя текущий способ установки.',
  'Check for Qwen Code updates and install if available':
    'Проверить обновления Qwen Code и установить при наличии',
  'Qwen Code update available! {{current}} → {{latest}}':
    'Доступно обновление Qwen Code! {{current}} → {{latest}}',
  'A new version of Qwen Code is available! {{current}} → {{latest}}':
    'Доступна новая версия Qwen Code! {{current}} → {{latest}}',
  'Qwen Code {{version}} is up to date!': 'Qwen Code {{version}} актуален!',
  'Failed to check for updates ({{reason}}). Please check your network or registry configuration.':
    'Не удалось проверить обновления ({{reason}}). Проверьте сеть или настройки registry.',
  'Update check skipped ({{reason}}) — run /update to retry.':
    'Проверка обновлений пропущена ({{reason}}) — выполните /update для повторной попытки.',
  'registry did not respond within {{seconds}}s':
    'registry не ответил за {{seconds}} с',
  'registry unreachable': 'registry недоступен',
  'registry error': 'ошибка registry',
  'Unable to check for updates: {{reason}}':
    'Невозможно проверить обновления: {{reason}}',
  'Update successful! The new version will be used on your next run.':
    'Обновление успешно! Новая версия будет использована при следующем запуске.',
  'An update is already in progress. Restart Qwen Code when it finishes.':
    'Обновление уже выполняется. После его завершения перезапустите Qwen Code.',
  'Update downloaded. It will be applied after you exit this session.':
    'Обновление загружено. Оно будет применено после выхода из этого сеанса.',
  'Update failed: {{error}}': 'Ошибка обновления: {{error}}',
  'Downloading update...': 'Загрузка обновления...',
  'Update successful! Please restart Qwen Code to use the new version. Switching model providers before restarting may not work correctly.':
    'Обновление успешно! Перезапустите Qwen Code, чтобы использовать новую версию. Переключение поставщиков моделей до перезапуска может работать некорректно.',
  'Automatic update failed. Please try updating manually.':
    'Автоматическое обновление не удалось. Попробуйте обновить вручную.',
  'Automatic update failed: {{error}}. Re-run the installer to update manually.':
    'Автоматическое обновление не удалось: {{error}}. Повторно запустите установщик, чтобы обновить вручную.',
  'Running from a local git clone. Please update with "git pull".':
    'Запущено из локального клона Git. Обновите с помощью "git pull".',
  'Running via npx, update not applicable.':
    'Запущено через npx, обновление неприменимо.',
  'Running via pnpx, update not applicable.':
    'Запущено через pnpx, обновление неприменимо.',
  'Running via bunx, update not applicable.':
    'Запущено через bunx, обновление неприменимо.',
  'Installed via Homebrew. Please update with "brew upgrade".':
    'Установлено через Homebrew. Обновите с помощью "brew upgrade".',
  "Locally installed. Please update via your project's package.json.":
    'Установлено локально. Обновите через package.json вашего проекта.',
  'Update requires sudo. Please run:':
    'Для обновления требуется sudo. Выполните:',
  'Standalone install detected. Attempting to automatically update now...':
    'Обнаружена автономная установка. Выполняется попытка автоматического обновления...',
  'Standalone install detected. Please rerun the standalone installer to update:':
    'Обнаружена автономная установка. Повторно запустите автономный установщик для обновления:',
  'Run the following to update:': 'Выполните следующую команду для обновления:',
  'Unable to auto-update this standalone installation. Please reinstall from:':
    'Невозможно автоматически обновить эту автономную установку. Переустановите с:',
  'Manual update required. Please reinstall Qwen Code.':
    'Требуется ручное обновление. Переустановите Qwen Code.',
  'This session uses the custom sandbox image {{image}}. Update that image and restart Qwen Code.':
    'В этом сеансе используется пользовательский образ песочницы {{image}}. Обновите образ и перезапустите Qwen Code.',
  'Update Qwen Code on the host, then restart the sandbox.':
    'Обновите Qwen Code на хосте, затем перезапустите песочницу.',
  'The update will be installed after you exit this session.':
    'Обновление будет установлено после выхода из этого сеанса.',
  'Run /update to install the update on the host.':
    'Запустите /update, чтобы установить обновление на хосте.',
  'Run /update to install the update.':
    'Запустите /update, чтобы установить обновление.',

  // ============================================================================
  // reload-plugins command
  // ============================================================================
  '{{count}} extension': '{{count}} расширение',
  '{{count}} extensions': counted('расширение', 'расширения', 'расширений'),
  '{{count}} command': '{{count}} команда',
  '{{count}} commands': counted('команда', 'команды', 'команд'),
  '{{count}} skill': '{{count}} навык',
  '{{count}} skills': counted('навык', 'навыка', 'навыков'),
  '{{count}} agent': '{{count}} агент',
  '{{count}} agents': counted('агент', 'агента', 'агентов'),
  '{{count}} workflow': '{{count}} рабочий процесс',
  '{{count}} workflows': counted(
    'рабочий процесс',
    'рабочих процесса',
    'рабочих процессов',
  ),
  '{{count}} hook': '{{count}} хук',
  '{{count}} hooks': counted('хук', 'хука', 'хуков'),
  '{{count}} extension MCP server': '{{count}} MCP-сервер расширения',
  '{{count}} extension MCP servers': counted(
    'MCP-сервер расширения',
    'MCP-сервера расширения',
    'MCP-серверов расширения',
  ),
  '{{count}} extension LSP server': '{{count}} LSP-сервер расширения',
  '{{count}} extension LSP servers': counted(
    'LSP-сервер расширения',
    'LSP-сервера расширения',
    'LSP-серверов расширения',
  ),
  'Reload extension changes from disk':
    'Перезагрузить изменения расширений с диска',
  'Reloaded extensions: {{summary}}': 'Перезагружены расширения: {{summary}}',
  'Reload failed: {{message}}': 'Перезагрузка не удалась: {{message}}',
  'Reload failed.': 'Перезагрузка не удалась.',
  'Extensions changed on disk. Run /reload-plugins to apply updates.':
    'Расширения на диске изменились. Выполните /reload-plugins, чтобы применить обновления.',
  'Failed to refresh extension content: {{message}}. Run /reload-plugins to apply updates.':
    'Не удалось обновить содержимое расширений: {{message}}. Выполните /reload-plugins, чтобы применить обновления.',
  'Failed to refresh extension content. Run /reload-plugins to apply updates.':
    'Не удалось обновить содержимое расширений. Выполните /reload-plugins, чтобы применить обновления.',
  'Extension reload did not complete. Run /reload-plugins to try again.':
    'Перезагрузка расширений не завершилась. Выполните /reload-plugins, чтобы повторить попытку.',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then start a new session to resume recording. See the debug log for details.':
    'Запись сеанса остановлена после ошибки записи. Новые сообщения затронутого сеанса не будут сохранены. Проверьте свободное место и разрешения, затем начните новый сеанс, чтобы возобновить запись. Подробности см. в журнале отладки.',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then run `/clear` to start a new recorded session. See the debug log for details.':
    'Запись сеанса остановлена после ошибки записи. Новые сообщения затронутого сеанса не будут сохранены. Проверьте свободное место и разрешения, затем выполните `/clear`, чтобы начать новый записываемый сеанс. Подробности см. в журнале отладки.',

  // ==========================================================================
  // Auto-skill curator (/curator command)
  // ==========================================================================
  'Maintain project auto-skills based on recent use.':
    'Управление автоматическими навыками проекта с учетом недавнего использования.',
  'Show project auto-skill lifecycle status.':
    'Показать состояние жизненного цикла автоматических навыков проекта.',
  'Run project auto-skill lifecycle maintenance.':
    'Запустить обслуживание жизненного цикла автоматических навыков проекта.',
  'Restore an archived project auto-skill.':
    'Восстановить архивированный автоматический навык проекта.',
  'Auto-skill curator': 'Куратор автоматических навыков',
  'Last run: {{time}}': 'Последний запуск: {{time}}',
  'Active: {{count}}': 'Активные: {{count}}',
  'Stale: {{count}}': 'Устаревшие: {{count}}',
  'Archived: {{count}}': 'Архивированные: {{count}}',
  'Stale skills:': 'Устаревшие навыки:',
  'Pinned skills:': 'Закрепленные навыки:',
  'Archived skills:': 'Архивированные навыки:',
  'Dry run complete.': 'Пробный запуск завершен.',
  'Curator run complete.': 'Запуск куратора завершен.',
  'Checked: {{count}}': 'Проверено: {{count}}',
  'First observed: {{count}}': 'Обнаружено впервые: {{count}}',
  'Marked stale: {{count}}': 'Отмечено как устаревшие: {{count}}',
  'Reactivated: {{count}}': 'Повторно активировано: {{count}}',
  'Skipped archive collisions: {{count}}':
    'Пропущено конфликтов архивирования: {{count}}',
  'Archive candidates:': 'Кандидаты на архивирование:',
  'Skipped archive collisions:': 'Пропущенные конфликты архивирования:',
  'Skipped rename errors: {{count}}':
    'Пропущено ошибок переименования: {{count}}',
  'Skipped rename errors:': 'Пропущенные ошибки переименования:',
  '{{verb}}: {{count}}': '{{verb}}: {{count}}',
  'Would archive': 'Будет архивировано',
  Archived: 'Архивировано',
  'Failed to read auto-skill curator status: {{message}}':
    'Не удалось прочитать состояние куратора автоматических навыков: {{message}}',
  'Usage: /curator run [--dry-run]': 'Использование: /curator run [--dry-run]',
  'Failed to run auto-skill curator: {{message}}':
    'Не удалось запустить куратор автоматических навыков: {{message}}',
  'Usage: /curator restore <directory>':
    'Использование: /curator restore <каталог>',
  'Restored auto-skill: {{name}}':
    'Автоматический навык восстановлен: {{name}}',
  'Failed to restore auto-skill: {{message}}':
    'Не удалось восстановить автоматический навык: {{message}}',
  'Exclude an auto-skill from automatic maintenance.':
    'Исключить автоматический навык из автоматического обслуживания.',
  'Return a pinned auto-skill to automatic maintenance.':
    'Вернуть закрепленный автоматический навык в автоматическое обслуживание.',
  'Usage: /curator pin <directory>': 'Использование: /curator pin <каталог>',
  'Usage: /curator unpin <directory>':
    'Использование: /curator unpin <каталог>',
  'Pinned auto-skill: {{name}}': 'Автоматический навык закреплен: {{name}}',
  'Unpinned auto-skill: {{name}}': 'Автоматический навык откреплен: {{name}}',
  'Failed to update auto-skill pin: {{message}}':
    'Не удалось изменить закрепление автоматического навыка: {{message}}',
  'Auto-skill curator changes are disabled in safe mode.':
    'Изменения куратора автоматических навыков отключены в безопасном режиме.',
  'Auto-skill curator changes are only available in trusted workspaces. Trust this folder via `/trust` and try again.':
    'Изменения куратора автоматических навыков доступны только в доверенных рабочих пространствах. Сделайте эту папку доверенной с помощью `/trust` и повторите попытку.',
  'Kept model as {{model}}': 'Оставлена модель {{model}}',

  "You've used up your weekly credits.{{reset}} You can wait or run /upgrade to get more credits.":
    'Недельные кредиты израсходованы.{{reset}} Можно подождать или выполнить /upgrade, чтобы получить больше кредитов.',
  "You've used up your weekly credits.{{reset}} Please try again after the reset.":
    'Недельные кредиты израсходованы.{{reset}} Повторите попытку после обновления лимита.',
  "You've used up your credits.{{reset}} Please try again after the reset.":
    'Кредиты израсходованы.{{reset}} Повторите попытку после обновления лимита.',
  ' Your credits are expected to reset in {{time}}.':
    ' Кредиты должны обновиться через {{time}}.',
  '{{days}} and {{hours}}': '{{days}} и {{hours}}',
  '1 day': '1 день',
  '{{count}} days': counted('день', 'дня', 'дней'),
  '1 hour': '1 час',
  '{{count}} hours': counted('час', 'часа', 'часов'),
  Retry: 'Повторить',
  'Connecting…': 'Подключение…',
  'Loading models from provider…': 'Загрузка моделей провайдера…',
  'Could not list models. Enter model IDs manually.':
    'Не удалось получить список моделей. Введите идентификаторы моделей вручную.',
  'Recommended models · provider list unavailable, showing built-ins':
    'Рекомендуемые модели · список провайдера недоступен, показаны встроенные',
  'Cannot disable an extension-provided MCP server here.':
    'Здесь нельзя отключить MCP-сервер, предоставленный расширением.',
  'Cleared authentication for "{{name}}".':
    'Аутентификация для «{{name}}» очищена.',
  'MCP "{{name}}" disabled for all projects.':
    'MCP «{{name}}» отключён для всех проектов.',
  'Enable extension "{{name}}" to manage this MCP server.':
    'Включите расширение «{{name}}», чтобы управлять этим MCP-сервером.',
  'Extension-provided MCP servers cannot be favorited.':
    'MCP-серверы, предоставленные расширением, нельзя добавить в избранное.',
  'User level': 'Уровень пользователя',
  'Project level': 'Уровень проекта',
  'Clipboard text exceeds the {{limit}} MiB limit. Try pasting less text.':
    'Текст в буфере обмена превышает лимит в {{limit}} МиБ. Попробуйте вставить меньше текста.',
  'Clipboard image paste is unavailable because the native clipboard module could not be loaded. Reinstall Qwen Code or use the npm installation method.':
    'Вставка изображения из буфера обмена недоступна: не удалось загрузить нативный модуль буфера. Переустановите Qwen Code или используйте установку через npm.',
  'Clipboard image paste is unavailable: no supported clipboard tool was reached. On Linux, install `wl-clipboard` (Wayland) or `xclip` (X11), or set DISPLAY/WAYLAND_DISPLAY if running headless.':
    'Вставка изображения из буфера обмена недоступна: не найдена поддерживаемая утилита. В Linux установите `wl-clipboard` (Wayland) или `xclip` (X11) либо задайте DISPLAY/WAYLAND_DISPLAY в среде без дисплея.',
  ' · {{marketplace}} (Tab to clear)': ' · {{marketplace}} (Tab — сбросить)',
  '"{{name}}" {{state}}.': '«{{name}}» {{state}}.',
  '(Tab / ←→ to switch)': '(Tab / ←→ — переключить)',
  '+ Add new marketplace': '+ Добавить маркетплейс',
  '+ Install a new extension': '+ Установить новое расширение',
  Actions: 'Действия',
  'Add Marketplace': 'Добавить маркетплейс',
  'Add a marketplace in the Sources tab to discover extensions.':
    'Добавьте маркетплейс на вкладке «Источники», чтобы находить расширения.',
  'Add new': 'Добавить',
  'Add to Favorites': 'Добавить в избранное',
  'Added "{{name}}" to favorites.': '«{{name}}» добавлено в избранное.',
  'Added marketplace "{{name}}".': 'Маркетплейс «{{name}}» добавлен.',
  'Adding...': 'Добавление...',
  'Back to extension list': 'Назад к списку расширений',
  'Browse extensions ({{count}})': 'Обзор расширений ({{count}})',
  'By: {{a}}': 'Автор: {{a}}',
  'Change scope': 'Изменить область',
  'Change scope for "{{name}}":': 'Изменить область для «{{name}}»:',
  'Changing scope...': 'Изменение области...',
  'Uninstalling "{{name}}"...': 'Удаление «{{name}}»...',
  'Update available for "{{name}}".': 'Для «{{name}}» доступно обновление.',
  '"{{name}}" is already up to date.': '«{{name}}» уже актуально.',
  'Checking "{{name}}" for updates...': 'Проверка обновлений для «{{name}}»...',
  '"{{name}}" does not support update checks.':
    '«{{name}}» не поддерживает проверку обновлений.',
  '"{{name}}" cannot be update-checked (Claude marketplace plugins update by reinstalling).':
    '«{{name}}» нельзя проверить на обновления (плагины маркетплейса Claude обновляются переустановкой).',
  'Failed to check "{{name}}" for updates.':
    'Не удалось проверить обновления для «{{name}}».',
  'Claude plugin marketplace': 'Маркетплейс плагинов Claude',
  Commands: 'Команды',
  'Components:': 'Компоненты:',
  'Mod:': 'Мод:',
  'not running: {{reason}}': 'не работает: {{reason}}',
  'Skipped:': 'Пропуск:',
  'hooks for {{events}}': 'хуки для {{events}}',
  'Failures:': 'Сбои:',
  '{{count}} in this session, last: {{failure}}':
    '{{count}} в этом сеансе, последний: {{failure}}',
  'another Mod was disabled or removed; restart to run the rest':
    'другой мод отключён или удалён; перезапустите, чтобы работали остальные',
  'Could not load this marketplace.': 'Не удалось загрузить этот маркетплейс.',
  'Current: {{scope}}': 'Текущая: {{scope}}',
  Disabled: 'Отключено',
  Discover: 'Обзор',
  'Disabling "{{name}}"...': 'Отключение «{{name}}»...',
  'Disabling MCP "{{name}}"...': 'Отключение MCP «{{name}}»...',
  'Discover extensions': 'Найти расширения',
  'Discovering extensions...': 'Поиск расширений...',
  'Enabling "{{name}}"...': 'Включение «{{name}}»...',
  'Enabling MCP "{{name}}"...': 'Включение MCP «{{name}}»...',
  'Enter extension source:': 'Укажите источник расширения:',
  'Enter marketplace source (Claude format):':
    'Укажите источник маркетплейса (формат Claude):',
  'Examples:': 'Примеры:',
  'Extension details': 'Сведения о расширении',
  'Extension v{{version}}': 'Расширение v{{version}}',
  'Extensions are not available in this environment.':
    'Расширения недоступны в этой среде.',
  'Failed to open {{url}}': 'Не удалось открыть {{url}}',
  Favorites: 'Избранное',
  'Global (User Scope)': 'Глобально (область пользователя)',
  'Install Extension': 'Установить расширение',
  'Install for the current workspace (project scope)':
    'Установить для текущей рабочей области (область проекта)',
  'Install for you (user scope)': 'Установить для вас (область пользователя)',
  'Install {{count}} extension(s) to which scope?':
    'В какую область установить расширения ({{count}})?',
  Installed: 'Установлено',
  'Installed extension "{{name}}".': 'Установлено расширение «{{name}}».',
  'Installed extensions ({{count}}):': 'Установленные расширения ({{count}}):',
  'Installed {{count}} extension(s).': 'Установлено расширений: {{count}}.',
  '{{name}}: installed, but the scope rollback failed — it may be disabled at all scopes; re-enable it from the Installed tab.':
    '{{name}}: установлено, но откат области не удался — расширение может быть отключено во всех областях; включите его снова на вкладке «Установлено».',
  'Could not change scope, and the rollback also failed — "{{name}}" may be disabled at all scopes. Re-enable it from the Installed tab. ({{error}})':
    'Не удалось изменить область, откат тоже не удался — «{{name}}» может быть отключено во всех областях. Включите его снова на вкладке «Установлено». ({{error}})',
  'Installed {{ok}}, failed {{fail}}: {{detail}}':
    'Установлено {{ok}}, ошибок {{fail}}: {{detail}}',
  'Installing...': 'Установка...',
  'Last updated: {{date}}': 'Последнее обновление: {{date}}',
  MCP: 'MCP',
  'MCP "{{name}}" {{state}}.': 'MCP «{{name}}» {{state}}.',
  'MCP servers': 'MCP-серверы',
  'Mark for Update': 'Отметить для обновления',
  Marketplaces: 'Маркетплейсы',
  'No extensions discovered.': 'Расширения не найдены.',
  'No extensions match your search.': 'Нет расширений, соответствующих поиску.',
  'No extensions or marketplaces added yet.':
    'Пока не добавлены ни расширения, ни маркетплейсы.',
  'No homepage available.': 'Домашняя страница недоступна.',
  'No installable extensions selected.': 'Не выбраны расширения для установки.',
  'No plugins or MCP servers installed.':
    'Плагины и MCP-серверы не установлены.',
  None: 'Нет',
  'Note: Uninstall permanently removes this extension.':
    'Примечание: удаление безвозвратно убирает это расширение.',
  'Open homepage': 'Открыть домашнюю страницу',
  'Project (Workspace)': 'Проект (рабочая область)',
  'Refreshed {{count}} extension(s).': 'Обновлено расширений: {{count}}.',
  'Remove from Favorites': 'Убрать из избранного',
  'Remove marketplace': 'Удалить маркетплейс',
  'Remove marketplace "{{name}}"?': 'Удалить маркетплейс «{{name}}»?',
  'Removed "{{name}}" from favorites.': '«{{name}}» убрано из избранного.',
  'Removed marketplace "{{name}}".': 'Маркетплейс «{{name}}» удалён.',
  'Scope:': 'Область:',
  'Set "{{name}}" scope to {{scope}}.':
    'Область «{{name}}» установлена: {{scope}}.',
  Sources: 'Источники',
  'Type to search · Space to toggle · Enter to view · Ctrl+R refresh · Esc to go back':
    'Ввод — поиск · Пробел — переключить · Enter — открыть · Ctrl+R — обновить · Esc — назад',
  Uninstall: 'Удалить',
  'Uninstalled "{{name}}".': '«{{name}}» удалено.',
  'Update Now': 'Обновить сейчас',
  'Update marketplace': 'Обновить маркетплейс',
  'Update marketplace (last updated {{date}})':
    'Обновить маркетплейс (последнее обновление {{date}})',
  'Could not update marketplace "{{name}}".':
    'Не удалось обновить маркетплейс «{{name}}».',
  'Updated "{{name}}".': '«{{name}}» обновлено.',
  'Updated marketplace "{{name}}".': 'Маркетплейс «{{name}}» обновлён.',
  'Use the Discover tab to find and install plugins.':
    'Используйте вкладку «Обзор», чтобы находить и устанавливать плагины.',
  'Version: {{v}}': 'Версия: {{v}}',
  'Will install:': 'Будет установлено:',
  'Would open: {{url}}': 'Откроется: {{url}}',
  'Y/Enter to confirm · N/Esc to cancel':
    'Y/Enter — подтвердить · N/Esc — отмена',
  'Press R to retry · Esc to go back': 'R — повторить · Esc — назад',
  'Enter to select · R refresh · Esc to go back':
    'Enter — выбрать · R — обновить · Esc — назад',
  'from {{marketplace}}': 'из {{marketplace}}',
  installed: 'установлено',
  '{{count}} Agents': '{{count}} агентов',
  '{{count}} Workflows': '{{count}} рабочих процессов',
  '{{count}} Commands': '{{count}} команд',
  '{{count}} MCP': '{{count}} MCP',
  '{{count}} Skills': '{{count}} навыков',
  '{{count}} available extensions': '{{count}} доступных расширений',
  '↑ more above': '↑ ещё выше',
  '↑↓ navigate · Enter open · d remove marketplace · Esc close':
    '↑↓ — навигация · Enter — открыть · d — удалить маркетплейс · Esc — закрыть',
  '↑↓ navigate · Enter select · Esc close':
    '↑↓ — навигация · Enter — выбрать · Esc — закрыть',
  '↑↓ navigate · Enter select · d remove marketplace · Esc close':
    '↑↓ — навигация · Enter — выбрать · d — удалить маркетплейс · Esc — закрыть',
  '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close':
    '↑↓ — навигация · Пробел — вкл/выкл · f — избранное · Enter — сведения · Esc — закрыть',
  '↓ more below': '↓ ещё ниже',
  '⚠ Make sure you trust an extension before installing, updating, or using it. We cannot verify what MCP servers, files, or other software an extension includes, or that it works as intended. See the extension homepage for more information.':
    '⚠ Устанавливайте, обновляйте и используйте только те расширения, которым доверяете. Мы не можем проверить, какие MCP-серверы, файлы или другое ПО входит в расширение и работает ли оно как заявлено. Подробности — на домашней странице расширения.',
  'toolDisplayName.Exec': 'Выполнение кода',
  'toolDisplayName.Edit': 'Правка',
  'toolDisplayName.WriteFile': 'Запись файла',
  'toolDisplayName.ReadFile': 'Чтение файла',
  'toolDisplayName.ZoomImage': 'Масштаб изображения',
  'toolDisplayName.Grep': 'Grep',
  'toolDisplayName.GetContextRemaining': 'Проверка оставшегося контекста',
  'toolDisplayName.Glob': 'Glob',
  'toolDisplayName.Shell': 'Запуск команды',
  'toolDisplayName.Shell Command': 'Команда Shell',
  'toolDisplayName.TodoList': 'Список задач',
  'toolDisplayName.Goal': 'Цель',
  'toolDisplayName.UpdateGoal': 'Обновить цель',
  'toolDisplayName.ProposeGoal': 'Предложить цель',
  'toolDisplayName.SaveMemory': 'Сохранить память',
  'toolDisplayName.ManageMemory': 'Управление памятью',
  'toolDisplayName.SearchMemory': 'Поиск в памяти',
  'toolDisplayName.Agent': 'Agent',
  'toolDisplayName.Advisor': 'Советник',
  'toolDisplayName.Artifact': 'Артефакт',
  'toolDisplayName.RecordArtifact': 'Записать артефакт',
  'toolDisplayName.RecordSource': 'Записать источник',
  'toolDisplayName.ReportFindings': 'Сообщить о находках',
  'toolDisplayName.DisplayImage': 'Показать изображение',
  'toolDisplayName.PruneToolResult': 'Сократить результат инструмента',
  'toolDisplayName.Skill': 'Навык',
  'toolDisplayName.EnterPlanMode': 'Войти в режим планирования',
  'toolDisplayName.ExitPlanMode': 'Выйти из режима планирования',
  'toolDisplayName.WebFetch': 'Загрузка из сети',
  'toolDisplayName.WebSearch': 'Поиск в сети',
  'toolDisplayName.ListFiles': 'Список файлов',
  'toolDisplayName.Lsp': 'LSP',
  'toolDisplayName.AskUserQuestion': 'Вопрос пользователю',
  'toolDisplayName.AskUserQuestionAsync': 'Асинхронный вопрос пользователю',
  'toolDisplayName.WaitForUserInput': 'Дождаться ответа пользователя',
  'toolDisplayName.CronCreate': 'Создать расписание',
  'toolDisplayName.CronList': 'Список расписаний',
  'toolDisplayName.CronDelete': 'Удалить расписание',
  'toolDisplayName.AutofixPr': 'Автоисправление PR',
  'toolDisplayName.LoopWakeup': 'Пробуждение цикла',
  'toolDisplayName.CreateSubSession': 'Создать подсессию',
  'toolDisplayName.ListSubSessions': 'Список подсессий',
  'toolDisplayName.WaitSubSessions': 'Дождаться подсессий',
  'toolDisplayName.ListAgents': 'Список Agent',
  'toolDisplayName.TaskCreate': 'Создать задачу',
  'toolDisplayName.TaskUpdate': 'Обновить задачу',
  'toolDisplayName.TaskList': 'Список задач команды',
  'toolDisplayName.TaskStop': 'Остановить задачу',
  'toolDisplayName.TeamCreate': 'Создать команду',
  'toolDisplayName.TeamDelete': 'Удалить команду',
  'toolDisplayName.TeamPlanApproval': 'Утверждение плана команды',
  'toolDisplayName.SendMessage': 'Отправить сообщение',
  'toolDisplayName.RequestShutdown': 'Запросить завершение',
  'toolDisplayName.StructuredOutput': 'Структурированный вывод',
  'toolDisplayName.Monitor': 'Мониторинг',
  'toolDisplayName.NotebookEdit': 'Правка Notebook',
  'toolDisplayName.ToolSearch': 'Поиск инструментов',
  'toolDisplayName.ToolCall': 'Вызов инструмента',
  'toolDisplayName.EnterWorktree': 'Войти в Worktree',
  'toolDisplayName.ExitWorktree': 'Выйти из Worktree',
  'toolDisplayName.Workflow': 'Рабочий процесс',
  'toolDisplayName.ReadMcpResource': 'Чтение ресурса MCP',
  'toolDisplayName.McpEvents': 'Просмотр событий MCP',
  'toolDisplayName.SubscribeMcpEvent': 'Подписка на событие MCP',
  'toolDisplayName.VideoGen': 'Генерация видео',
  'toolDisplayName.ImageGen': 'Генерация изображения',
  'toolDisplayName.DownsampleImage': 'Понизить разрешение изображения',
  'toolDisplayName.DownscaleVideo': 'Понизить разрешение видео',
  'toolDisplayName.DownsampleAudio': 'Понизить частоту аудио',
  'toolDisplayName.ExtractKeyframes': 'Извлечь ключевые кадры',
  'toolDisplayName.ExtractAudio': 'Извлечь аудиодорожку',
  'toolDisplayName.ClipVideo': 'Обрезать видео',
  'toolDisplayName.ClipImage': 'Обрезать изображение',
  'toolDisplayName.ClipAudio': 'Обрезать аудио',
  'toolDisplayName.CaptionImage': 'Описание изображения',
  'toolDisplayName.CaptionAudio': 'Описание аудио',
  'toolDisplayName.OcrImage': 'Распознать текст на изображении',
  'toolDisplayName.UnderstandVideoSegments': 'Понять сегменты видео',
  'toolDisplayName.ConvertImage': 'Преобразовать изображение',
  'toolDisplayName.TranscribeAudio': 'Транскрибировать аудио',
  'toolDisplayName.RecallMediaMemory': 'Вспомнить медиапамять',
  '[fixed-only: runs via media policies, not the model]':
    '[только политики: запускается политиками медиа, не моделью]',
  'show paths for current session files and logs':
    'показать пути к файлам и журналам текущей сессии',
  'Move this session to a new working directory':
    'Переместить эту сессию в новый рабочий каталог',
  'Wait for background agents to finish or stop them in /tasks before changing directories.':
    'Дождитесь завершения фоновых агентов или остановите их в /tasks, прежде чем менять каталог.',
  'Fast context compression without AI. Strips old tool outputs and thinking parts.':
    'Быстрое сжатие контекста без ИИ. Удаляет старые выводы инструментов и фрагменты рассуждений.',
  'Copy to clipboard: reply, code (by lang), LaTeX, or Mermaid. N = Nth-latest message, index = block number':
    'Копировать в буфер: ответ, код (по языку), LaTeX или Mermaid. N — N-е с конца сообщение, index — номер блока',
  'Show working-tree change stats versus HEAD':
    'Показать статистику изменений рабочего дерева относительно HEAD',
  'Could not determine current working directory.':
    'Не удалось определить текущий рабочий каталог.',
  'Failed to compute git diff stats':
    'Не удалось вычислить статистику git diff',
  'No diff available. Either this is not a git repository, HEAD is missing, or a merge/rebase/cherry-pick/revert is in progress.':
    'Diff недоступен. Это не git-репозиторий, отсутствует HEAD, либо выполняется merge/rebase/cherry-pick/revert.',
  'Clean working tree — no changes against HEAD.':
    'Рабочее дерево чистое — нет изменений относительно HEAD.',
  '{{count}} file changed, +{{added}} / -{{removed}}':
    '{{count}} файл изменён, +{{added}} / -{{removed}}',
  '{{count}} files changed, +{{added}} / -{{removed}}':
    '{{count}} файлов изменено, +{{added}} / -{{removed}}',
  '{{count}} file changed': '{{count}} файл изменён',
  '{{count}} files changed': '{{count}} файлов изменено',
  '…and {{hidden}} more (showing first {{shown}})':
    '…и ещё {{hidden}} (показаны первые {{shown}})',
  '(binary)': '(двоичный)',
  '(binary, new)': '(двоичный, новый)',
  '(new)': '(новый)',
  '(new, partial)': '(новый, частично)',
  '(deleted)': '(удалён)',
  '(binary, deleted)': '(двоичный, удалён)',
  'Create a reusable skill from a knowledge source (file, URL, conversation, or text).':
    'Создать переиспользуемый навык из источника знаний (файл, URL, разговор или текст).',
  'The current model or provider does not support native video input for /learn. Switch to a video-capable model on an OpenAI-compatible provider and try again.':
    'Текущая модель или провайдер не поддерживают нативный ввод видео для /learn. Переключитесь на модель с поддержкой видео у OpenAI-совместимого провайдера и повторите попытку.',
  'YouTube page URLs cannot be sent as native video input. Download the video into your workspace and pass the local video file path to /learn.':
    'URL страниц YouTube нельзя отправить как нативный видеоввод. Скачайте видео в рабочую область и передайте локальный путь к файлу в /learn.',
  'The local video could not be attached for /learn.':
    'Не удалось прикрепить локальное видео для /learn.',
  'Tool Mode': 'Режим вызова инструментов',
  'Call tools directly, run each exec in a fresh JavaScript sandbox, or keep JavaScript bindings across exec calls in the main session. Safe and bare modes use direct tools.':
    'Вызывайте инструменты напрямую, запускайте каждый exec в новой песочнице JavaScript или сохраняйте переменные JavaScript между вызовами exec в основном сеансе. В безопасном и минимальном режимах инструменты вызываются напрямую.',
  Direct: 'Прямой вызов',
  'Code Mode': 'Режим кода',
  'Persistent REPL': 'REPL с сохранением состояния',
  'Mods (Experimental)': 'Mods (экспериментально)',
  'Enable experimental Mods from enabled extensions in trusted local terminal, headless and ACP sessions. Restart required.':
    'Включает экспериментальные Mods из включённых расширений в доверенном локальном терминале, сессиях без интерфейса и ACP. Требуется перезапуск.',
  'Show skill-specific usage statistics.':
    'Показать статистику использования по навыкам.',
  'The scope to install the extension in: "user" (global, default) or "project" (current workspace only).':
    'Область установки расширения: "user" (глобально, по умолчанию) или "project" (только текущая рабочая область).',
  'Extension "{{name}}" installed successfully and enabled for the current workspace.':
    'Расширение «{{name}}» успешно установлено и включено для текущей рабочей области.',
  'Marketplace "{{name}}" not found.': 'Маркетплейс «{{name}}» не найден.',
  'No marketplace sources added yet.':
    'Источники маркетплейсов ещё не добавлены.',
  'No marketplaces added yet.': 'Маркетплейсы ещё не добавлены.',
  'Adds a marketplace source (Claude format).':
    'Добавляет источник маркетплейса (формат Claude).',
  'The marketplace source to add: owner/repo (GitHub), a git or https URL, or a local path.':
    'Источник маркетплейса: owner/repo (GitHub), git- или https-URL либо локальный путь.',
  'Removes a marketplace source.': 'Удаляет источник маркетплейса.',
  'The name of the marketplace to remove.': 'Имя удаляемого маркетплейса.',
  'Lists configured marketplace sources.':
    'Показывает настроенные источники маркетплейсов.',
  'Re-fetches a marketplace source and its plugin listing.':
    'Повторно загружает источник маркетплейса и список плагинов.',
  'The name of the marketplace to update.': 'Имя обновляемого маркетплейса.',
  'Manage marketplace sources for discovering extensions.':
    'Управление источниками маркетплейсов для поиска расширений.',
  'You need at least one command before continuing.':
    'Чтобы продолжить, нужна хотя бы одна команда.',
  '--registry is only applicable for npm extensions.':
    '--registry применим только к npm-расширениям.',
  'Custom npm registry URL (only for npm extensions).':
    'URL пользовательского npm-реестра (только для npm-расширений).',
  '--ref is not applicable for npm extensions. Use @version suffix instead (e.g. @scope/package@1.2.0).':
    '--ref неприменим к npm-расширениям. Используйте суффикс @version (например, @scope/package@1.2.0).',
  'Installs an extension from a git repository URL, local path, scoped npm package (@scope/name), or claude marketplace (marketplace-url:plugin-name).':
    'Устанавливает расширение из URL git-репозитория, локального пути, npm-пакета с областью (@scope/name) или маркетплейса Claude (marketplace-url:plugin-name).',
  Description: 'Описание',
  'Delete Session': 'Удалить сессию',
  'List installed extensions': 'Показать установленные расширения',
  'Safe mode is on, so no hooks run in this session.':
    'Включён безопасный режим, поэтому хуки в этой сессии не выполняются.',
  'Bare mode is on, so no hooks run in this session.':
    'Включён минимальный режим, поэтому хуки в этой сессии не выполняются.',
  'All hooks are disabled by the disableAllHooks setting.':
    'Все хуки отключены настройкой disableAllHooks.',
  'Timeout:': 'Тайм-аут:',
  'Status message:': 'Сообщение о статусе:',
  'Condition:': 'Условие:',
  'Options:': 'Параметры:',
  'Skill:': 'Навык:',
  'runs in background': 'выполняется в фоне',
  'runs once': 'выполняется один раз',
  sequential: 'последовательно',
  'the background agent could not be started.':
    'не удалось запустить фонового агента.',
  'Import MCP servers from Claude configs':
    'Импортировать MCP-серверы из конфигураций Claude',
  'View resources': 'Показать ресурсы',
  resource: 'ресурс',
  resources: 'ресурсов',
  'needs authentication': 'требуется аутентификация',
  'No resources available for this server.':
    'У этого сервера нет доступных ресурсов.',
  'Resources for {{serverName}}': 'Ресурсы {{serverName}}',
  'No resource selected': 'Ресурс не выбран',
  'Resource Detail': 'Сведения о ресурсе',
  'URI:': 'URI:',
  'MIME Type:': 'Тип MIME:',
  'Size:': 'Размер:',
  '{{count}} bytes': '{{count}} байт',
  'Reference in chat': 'Сослаться в чате',
  'MCP server': 'MCP-сервер',
  'MCP resource server': 'MCP-сервер ресурсов',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, [model-id] to switch immediately).':
    'Переключить модель этой сессии (--fast — модель подсказок, --voice — модель голосовой транскрипции, [model-id] — переключить сразу).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    'Переключить модель этой сессии (--fast — модель подсказок, --voice — модель голосовой транскрипции, --vision — модель визуального моста, --project — сохранить в настройках проекта, --global — сохранить в пользовательских настройках, [model-id] — переключить сразу или [model-id] [prompt] — одноразовый запрос на другой модели; встроенный запрос отправляется как есть, без раскрытия @file).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --compaction for chat compression model, --image for the image generation model, --video for the video generation model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    'Переключить модель этой сессии (--fast — модель подсказок, --voice — модель голосовой транскрипции, --vision — модель визуального моста, --compaction — модель сжатия чата, --image — модель генерации изображений, --video — модель генерации видео, --project — сохранить в настройках проекта, --global — сохранить в пользовательских настройках, [model-id] — переключить сразу или [model-id] [prompt] — одноразовый запрос на другой модели; встроенный запрос отправляется как есть, без раскрытия @file).',
  "Inline one-shot override isn't supported in this mode — run '/model {{model}}' first, then send your prompt.":
    'В этом режиме одноразовое встроенное переключение недоступно — сначала выполните «/model {{model}}», затем отправьте запрос.',
  "Inline one-shot override can't switch providers. '{{model}}' belongs to a different provider — run '/model {{model}}' first, then send your prompt.":
    'Одноразовое встроенное переключение не меняет провайдера. «{{model}}» относится к другому провайдеру — сначала выполните «/model {{model}}», затем отправьте запрос.',
  "⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.":
    '⚠ «{{model}}» не является известной моделью с поддержкой изображений; визуальный мост может не обработать картинки.',
  'Toggle voice dictation input': 'Переключить голосовой ввод',
  'Set the model for voice transcription':
    'Задать модель голосовой транскрипции',
  'Set the image-capable model used to transcribe images for a text-only main model':
    'Задать модель с поддержкой изображений для расшифровки картинок при текстовой основной модели',
  'Set the model used to generate images':
    'Задать модель генерации изображений',
  'Set the model used for chat compression (auto-compaction)':
    'Задать модель сжатия чата (автосжатие)',
  'Persist the model selection to the project settings (workspace scope)':
    'Сохранить выбор модели в настройках проекта (область рабочей области)',
  'Persist the model selection to the user settings (global scope)':
    'Сохранить выбор модели в пользовательских настройках (глобальная область)',
  'Select Fast Model': 'Выбрать быструю модель',
  'Select Vision Model': 'Выбрать модель зрения',
  'Video API': 'API видео',
  'Video Model': 'Видеомодель',
  'Select Video Model': 'Выбрать видеомодель',
  'Selected video model is unavailable.': 'Выбранная видеомодель недоступна.',
  'Set the model used to generate videos': 'Задать модель для генерации видео',
  'Choose a unique video route with /model --video. Set videoOnly, videoProtocol, an HTTPS baseUrl and envKey in modelProviders.':
    'Задайте videoOnly, videoProtocol, HTTPS baseUrl и envKey в modelProviders и выберите уникальный маршрут через /model --video.',
  'Select Image Model': 'Выбрать модель изображений',
  'Select Compaction Model': 'Выбрать модель сжатия',
  'Select Voice Model': 'Выбрать голосовую модель',
  'Vision Model': 'Модель зрения',
  'Image Model': 'Модель изображений',
  'Compaction Model': 'Модель сжатия',
  'Compaction model override cleared': 'Переопределение модели сжатия снято',
  'Current compaction model: {{compactionModel}}\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.':
    'Текущая модель сжатия: {{compactionModel}}\nИспользуйте «/model --compaction <model-id>», чтобы задать модель сжатия, или «/model --compaction clear», чтобы снять переопределение.',
  'not set (falls back to the main model)':
    'не задана (используется основная модель)',
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --compaction without a model to choose from configured models.':
    'Настройте модели в settings.modelProviders и задайте нужные переменные окружения. В интерактивном режиме выполните /auth, чтобы настроить или сменить провайдера, либо /model --compaction без модели, чтобы выбрать из уже настроенных.',
  'Voice Model': 'Голосовая модель',
  'No voice detected. Please start speaking':
    'Речь не обнаружена. Пожалуйста, начните говорить.',
  'Selected compaction model is unavailable.':
    'Выбранная модель сжатия недоступна.',
  'Selected voice model is unavailable.':
    'Выбранная голосовая модель недоступна.',
  'Selected image model is unavailable.':
    'Выбранная модель изображений недоступна.',
  "Voice model '{{model}}' is configured more than once. Remove duplicate model ids before selecting it for voice transcription.":
    'Голосовая модель «{{model}}» настроена несколько раз. Удалите дубликаты идентификаторов, прежде чем выбирать её для транскрипции.',
  'Voice dictation: {{status}} (mode: {{mode}}, {{modelText}}).':
    'Голосовой ввод: {{status}} (режим: {{mode}}, {{modelText}}).',
  'model: {{voiceModel}}': 'модель: {{voiceModel}}',
  'no voice model selected': 'голосовая модель не выбрана',
  'Voice dictation disabled.': 'Голосовой ввод отключён.',
  'Usage: /voice [hold|tap|off|status]':
    'Использование: /voice [hold|tap|off|status]',
  'No voice model selected. Run /model --voice to choose one before enabling voice dictation.':
    'Голосовая модель не выбрана. Выполните /model --voice, чтобы выбрать её перед включением голосового ввода.',
  'Voice dictation enabled (tap mode). Tap Space at an empty prompt to start, tap again or pause to stop and submit, using {{voiceModel}}.':
    'Голосовой ввод включён (режим нажатия). Нажмите Пробел в пустой строке, чтобы начать; нажмите ещё раз или сделайте паузу, чтобы остановить и отправить. Используется {{voiceModel}}.',
  'Voice dictation enabled (hold mode). Hold Space at an empty prompt to dictate with {{voiceModel}}.':
    'Голосовой ввод включён (режим удержания). Удерживайте Пробел в пустой строке, чтобы диктовать с {{voiceModel}}.',
  'No models are configured.': 'Модели не настроены.',
  'Configured models: {{models}}.': 'Настроенные модели: {{models}}.',
  'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.':
    'Задайте уникальный идентификатор модели в settings.modelProviders или выполните /model --voice, чтобы выбрать доступную модель.',
  "Voice model '{{modelName}}' is not configured.":
    'Голосовая модель «{{modelName}}» не настроена.',
  "Voice model '{{modelName}}' cannot be used for transcription.":
    'Голосовую модель «{{modelName}}» нельзя использовать для транскрипции.',
  "Voice model '{{modelName}}' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.":
    'Голосовую модель «{{modelName}}» нельзя использовать для транскрипции. Настройте OpenAI-совместимую модель с baseUrl в settings.modelProviders.',
  'Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.':
    'Настройте OpenAI-совместимую модель с baseUrl в settings.modelProviders.',
  'Microphone access is denied. Enable it for your terminal in System Settings → Privacy & Security → Microphone, then restart voice dictation.':
    'Доступ к микрофону запрещён. Разрешите его для терминала в «Системные настройки → Конфиденциальность и безопасность → Микрофон», затем снова запустите голосовой ввод.',
  'Voice dictation is not supported on {{platform}}.':
    'Голосовой ввод не поддерживается на {{platform}}.',
  'Voice dictation needs microphone access, which is unavailable in this WSL session. Use WSLg/PulseAudio, or run Qwen Code on a host with a microphone.':
    'Голосовому вводу нужен доступ к микрофону, который недоступен в этой сессии WSL. Используйте WSLg/PulseAudio или запустите Qwen Code на хосте с микрофоном.',
  'Voice dictation needs microphone access. macOS will ask the first time you record — approve it, then start again. Your first recording may be empty while the dialog is open.':
    'Голосовому вводу нужен доступ к микрофону. macOS запросит разрешение при первой записи — подтвердите его и начните снова. Пока открыт диалог, первая запись может быть пустой.',
  'Voice: recording': 'Голос: запись',
  'Voice: transcribing': 'Голос: транскрипция',
  'Voice: refining': 'Голос: уточнение',
  'listening…': 'слушаю…',
  'transcribing…': 'транскрипция…',
  'refining…': 'уточнение…',
  'For teams · Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    'Для команд · Платно · До 6 000 запросов / 5 ч · Все модели Alibaba Cloud Coding Plan',
  'For individual developers · Pay per model call · 5-hour/weekly quotas':
    'Для индивидуальных разработчиков · Оплата за вызов модели · Квоты на 5 часов / неделю',
  Subscribe: 'Подписаться',
  'Paid subscription plans from Alibaba Cloud ModelStudio':
    'Платные подписки Alibaba Cloud ModelStudio',
  'Select Subscription Plan': 'Выберите тарифный план',
  'Alibaba Cloud Token Plan': 'Alibaba Cloud Token Plan',
  'Pay-as-you-go tokens · Configure ModelStudio standard API key':
    'Оплата токенов по факту · Настройте стандартный API Key ModelStudio',
  'For individuals · Pay-as-you-go tokens · Dedicated Token Plan endpoint':
    'Для частных лиц · Оплата токенов по факту · Отдельная конечная точка Token Plan',
  'For teams/companies · Credits deducted by token usage · Dedicated API key and base URL':
    'Для команд и компаний · Кредиты списываются по расходу токенов · Отдельные API Key и base URL',
  'Token Plan documentation': 'Документация Token Plan',
  'Qwen Subscription': 'Qwen Subscription',
  'Qwen Account with Subscription': 'Аккаунт Qwen с подпиской',
  'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai':
    'Разблокируйте Qwen Code + Agent с тарифом Plus/Pro на chat.qwen.ai',
  'Opening chat.qwen.ai in your browser… Sign in there to connect Qwen Code.':
    'Открываю chat.qwen.ai в браузере… Войдите там, чтобы подключить Qwen Code.',
  "If the browser didn't open, visit:":
    'Если браузер не открылся, перейдите по адресу:',
  'Waiting for sign-in…': 'Ожидание входа…',
  'c to copy link · Esc to cancel': 'c — скопировать ссылку · Esc — отмена',
  'Authentication timed out. Please try again or select a different authentication method.':
    'Время аутентификации истекло. Повторите попытку или выберите другой способ входа.',
  'Signed in as {{email}}': 'Вы вошли как {{email}}',
  'Signed in successfully · {{email}}': 'Вход выполнен · {{email}}',
  'Current plan: Qwen {{plan}}. Qwen Code is ready.':
    'Текущий тариф: Qwen {{plan}}. Qwen Code готов.',
  'Model: {{model}}. Run /upgrade to upgrade your plan, /usage to view usage, /model to switch models, or /effort to change reasoning effort.':
    'Модель: {{model}}. Выполните /upgrade, чтобы сменить тариф, /usage — посмотреть использование, /model — переключить модели, /effort — изменить глубину рассуждений.',
  'Common commands: /usage   /upgrade   /model   /effort   /status   /logout':
    'Частые команды: /usage   /upgrade   /model   /effort   /status   /logout',
  'Signed in as {{email}} (Qwen {{plan}})':
    'Вы вошли как {{email}} (Qwen {{plan}})',
  'Qwen {{plan}} is active · usage is included with your plan':
    'Qwen {{plan}} активен · использование входит в тариф',
  'Model: {{model}}': 'Модель: {{model}}',
  'Qwen Code is included with Qwen Plus and Pro':
    'Qwen Code входит в Qwen Plus и Pro',
  "You're signed in with a {{plan}} account, which doesn't include Qwen Code. Choose Plus or Pro in your browser; this terminal continues automatically after you subscribe.":
    'Вы вошли в аккаунт {{plan}}, в который не входит Qwen Code. Выберите Plus или Pro в браузере; этот терминал продолжит работу автоматически после подписки.',
  'Waiting for your subscription to become active…':
    'Ожидание активации подписки…',
  'Your Qwen session has expired. Run /auth to sign in again.':
    'Сессия Qwen истекла. Выполните /auth, чтобы войти снова.',
  'Your login credentials are no longer valid. Run /auth to sign in again.':
    'Учётные данные больше недействительны. Выполните /auth, чтобы войти снова.',
  'Checking your subscription…': 'Проверка подписки…',
  'Retry Connection': 'Повторить подключение',
  'View Plans': 'Посмотреть тарифы',
  'Opens the Qwen Code plans page in your browser':
    'Открывает страницу тарифов Qwen Code в браузере',
  'Switch Provider': 'Сменить провайдера',
  'Use another account': 'Использовать другой аккаунт',
  'Choose another model provider': 'Выбрать другого провайдера модели',
  'Sign out': 'Выйти',
  'Enter to select, ↑↓ to navigate · Esc to close':
    'Enter — выбрать, ↑↓ — навигация · Esc — закрыть',
  ' (this project)': ' (этот проект)',
  ' (global)': ' (глобально)',
  'Current voice model: {{voiceModel}}\nUse "/model --voice <model-id>" to set voice model.':
    'Текущая голосовая модель: {{voiceModel}}\nИспользуйте «/model --voice <model-id>», чтобы задать голосовую модель.',
  'Current vision model: {{visionModel}}\nUse "/model --vision <model-id>" to set the vision bridge model.':
    'Текущая модель зрения: {{visionModel}}\nИспользуйте «/model --vision <model-id>», чтобы задать модель визуального моста.',
  'Set the vision bridge timeout in seconds (use with --vision)':
    'Задать тайм-аут визуального моста в секундах (используется с --vision)',
  '--timeout can only be used with --vision.':
    '--timeout можно использовать только с --vision.',
  'Invalid --timeout value "{{value}}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.':
    'Недопустимое значение --timeout "{{value}}". Используйте положительное целое число секунд, например 60, 60s или 90000ms.',
  'Vision bridge timeout: {{timeout}}':
    'Тайм-аут визуального моста: {{timeout}}',
  'Saved vision bridge timeout {{timeout}}{{scope}}. A higher-priority setting keeps the effective timeout at {{effectiveTimeout}}.':
    'Сохранён тайм-аут визуального моста {{timeout}}{{scope}}. Настройка с более высоким приоритетом оставляет действующий тайм-аут {{effectiveTimeout}}.',
  'Vision bridge timeout: {{timeout}}\nUse "/model --vision --timeout <seconds>" to change it.':
    'Тайм-аут визуального моста: {{timeout}}\nИспользуйте «/model --vision --timeout <секунды>», чтобы изменить его.',
  '{{timeout}} (default)': '{{timeout}} (по умолчанию)',
  'Current image model: {{imageModel}}\nUse "/model --image <model-id>" to set the image generation model.':
    'Текущая модель изображений: {{imageModel}}\nИспользуйте «/model --image <model-id>», чтобы задать модель генерации изображений.',
  "Voice model '{{modelName}}' is ambiguous. Configure a unique model id before using /model --voice.":
    'Голосовая модель «{{modelName}}» неоднозначна. Задайте уникальный идентификатор модели перед использованием /model --voice.',
  "Image model '{{modelName}}' matches multiple configured endpoints. Run /model --image without an argument and choose the exact endpoint.":
    'Модель изображений «{{modelName}}» совпадает с несколькими настроенными конечными точками. Выполните /model --image без аргумента и выберите нужную.',
  "Image model '{{modelName}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    'Модель изображений «{{modelName}}» должна объявить действительный HTTPS baseUrl и переменную окружения с учётными данными.',
  "'{{model}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    '«{{model}}» должна объявить действительный HTTPS baseUrl и переменную окружения с учётными данными.',
  'Ctrl+Q to queue · ↑ to edit queued messages':
    'Ctrl+Q — в очередь · ↑ — править сообщения в очереди',
  'Enter to steer · Ctrl+Q to queue': 'Enter — направить · Ctrl+Q — в очередь',
  '{{count}} queued': '{{count}} в очереди',
  'Queue message for the next turn':
    'Поставить сообщение в очередь на следующий ход',
  '{{count}} session': '{{count}} сессия',
  '{{count}} sessions': '{{count}} сессий',
  '{{count}} topic': '{{count}} тема',
  '{{count}} topics': '{{count}} тем',
  '{{count}} tokens': '{{count}} токенов',
  '{{count}} tool call': '{{count}} вызов инструмента',
  '{{count}} tool calls': '{{count}} вызовов инструментов',
  '{{count}} event': '{{count}} событие',
  '{{count}} events': '{{count}} событий',
  '{{count}} dropped': '{{count}} отброшено',
  'pid {{pid}}': 'pid {{pid}}',
  'exit {{exitCode}}': 'код выхода {{exitCode}}',
  'Sessions reviewing': 'Сессии на проверке',
  Progress: 'Прогресс',
  'Resume blocked': 'Возобновление заблокировано',
  'Working dir': 'Рабочий каталог',
  'Output file': 'Файл вывода',
  'Topics touched ({{count}})': 'Затронутые темы ({{count}})',
  '{{count}} more': 'ещё {{count}}',
  'to queue for the next turn': 'поставить в очередь на следующий ход',
  'You can get your Token Plan API key here':
    'API Key Token Plan можно получить здесь',
  'API key is stored in settings.env. You can migrate it to a .env file for better security.':
    'API Key хранится в settings.env. Для большей безопасности его можно перенести в файл .env.',
  'New model configurations are available for Alibaba Cloud Coding Plan. Update now?':
    'Для Alibaba Cloud Coding Plan доступны новые конфигурации моделей. Обновить сейчас?',
  'Coding Plan configuration updated successfully. New models are now available.':
    'Конфигурация Coding Plan успешно обновлена. Новые модели уже доступны.',
  'Coding Plan API key not found. Please re-authenticate with Coding Plan.':
    'API Key Coding Plan не найден. Повторите аутентификацию через Coding Plan.',
  QwenCloud: 'QwenCloud',
  'QwenCloud · Access Method': 'QwenCloud · способ доступа',
  'Official recommended setup: Token Plan or Standard API Key':
    'Рекомендуемая официальная настройка: Token Plan или стандартный API Key',
  'Pay-as-you-go · Connect with an existing platform API key':
    'Оплата по факту · Подключение с существующим API Key платформы',
  'Subscription with a monthly Credit quota · Dedicated endpoint (Personal and Team editions)':
    'Подписка с ежемесячной квотой кредитов · Отдельная конечная точка (персональная и командная редакции)',
  'China — 千问AI平台': 'Китай — 千问AI平台',
  'International — QwenCloud': 'Международный — QwenCloud',
  Platform: 'Платформа',
  'Enter Token Plan API Key': 'Введите API Key Token Plan',
  'Get or set any setting by dot-path key':
    'Получить или задать любую настройку по ключу с точечной нотацией',
  'Invalid boolean value: "{{value}}". Use "true" or "false".':
    'Недопустимое булево значение: «{{value}}». Используйте "true" или "false".',
  'Cannot toggle a number setting. Provide a value: key=<number>.':
    'Числовую настройку нельзя переключать. Укажите значение: key=<number>.',
  'Invalid number value: "{{value}}".':
    'Недопустимое числовое значение: «{{value}}».',
  'Cannot toggle a string setting. Provide a value: key=<value>.':
    'Строковую настройку нельзя переключать. Укажите значение: key=<value>.',
  'Cannot toggle an enum setting. Provide one of: {{options}}.':
    'Настройку-перечисление нельзя переключать. Укажите одно из: {{options}}.',
  'Invalid enum value: "{{value}}". Valid values: {{options}}.':
    'Недопустимое значение перечисления: «{{value}}». Допустимые значения: {{options}}.',
  'Setting "{{type}}" type cannot be set via /config. Edit settings.json directly.':
    'Настройку типа «{{type}}» нельзя задать через /config. Отредактируйте settings.json напрямую.',
  'Unsupported setting type: "{{type}}".':
    'Неподдерживаемый тип настройки: «{{type}}».',
  'Available settings:': 'Доступные настройки:',
  'Unknown setting key: "{{key}}". Did you mean "{{suggestion}}"?':
    'Неизвестный ключ настройки: «{{key}}». Возможно, имелось в виду «{{suggestion}}»?',
  'Unknown setting key: "{{key}}".': 'Неизвестный ключ настройки: «{{key}}».',
  'Failed to set "{{key}}": {{error}}':
    'Не удалось задать «{{key}}»: {{error}}',
  'Set {{key}} = {{value}}': 'Задано {{key}} = {{value}}',
  '(This setting requires a restart to take effect.)':
    '(Чтобы настройка вступила в силу, нужен перезапуск.)',
  '(Security-sensitive setting — verify you are not exposing credentials.)':
    '(Настройка, связанная с безопасностью — убедитесь, что не раскрываете учётные данные.)',
  'Setting tools.approvalMode to "yolo" is blocked via /config for security reasons. Edit settings.json directly if you understand the risks.':
    'Установка tools.approvalMode в "yolo" через /config заблокирована из соображений безопасности. Если понимаете риски, отредактируйте settings.json напрямую.',
  '(empty)': '(пусто)',
  'Choose the output style that shapes how responses are written ({{styles}}, or a custom style name).':
    'Выберите стиль вывода, который определяет форму ответов ({{styles}} или имя пользовательского стиля).',
  'It is saved but does not apply while this workspace is untrusted.':
    'Сохранено, но не применяется, пока эта рабочая область не является доверенной.',
  'Set or control a session goal': 'Задать или изменить цель сессии',
  'Show current process memory diagnostics':
    'Показать диагностику памяти текущего процесса',
  'Record a CPU profile for Chrome DevTools analysis':
    'Записать CPU-профиль для анализа в Chrome DevTools',
  'Roll back a standalone update to the previous version':
    'Откатить автономное обновление к предыдущей версии',
  'Rollback is not available in ACP mode.': 'Откат недоступен в режиме ACP.',
  'Rollback is only available for standalone installations.':
    'Откат доступен только для автономных установок.',
  'Rollback successful. Restart your terminal to use the previous version.':
    'Откат выполнен. Перезапустите терминал, чтобы использовать предыдущую версию.',
  'Rollback failed:': 'Откат не удался:',
  'Rollback on Windows requires manual intervention. Rename qwen-code.old to qwen-code in your installation directory.':
    'В Windows откат нужно выполнить вручную. Переименуйте qwen-code.old в qwen-code в каталоге установки.',
  'Configure the Advisor model': 'Настроить модель Advisor',
  'Disable Advisor': 'Отключить Advisor',
  'Select Advisor Model': 'Выбрать модель Advisor',
  'Advisor disabled': 'Advisor отключён',
  'Advisor set to {{model}}': 'Advisor установлен на {{model}}',
  'Selected Advisor model is unavailable.':
    'Выбранная модель Advisor недоступна.',
  'Advisor configuration is unavailable.': 'Конфигурация Advisor недоступна.',
  'No compression needed.': 'Сжатие не требуется.',
  'Context tokens (prompt / auto / hard): {{prompt}} / {{auto}} / {{hard}}':
    'Токены контекста (ввод / автосжатие / жёсткий лимит): {{prompt}} / {{auto}} / {{hard}}',
  'Session duration: {{duration}}': 'Длительность сессии: {{duration}}',
  'Prompts: {{count}}': 'Запросы: {{count}}',
  'API requests: {{count}}': 'Запросы API: {{count}}',
  'Tokens — prompt: {{prompt}}, output: {{output}}':
    'Токены — ввод: {{prompt}}, вывод: {{output}}',
  'Tool calls: {{total}} ({{success}} ok, {{fail}} fail)':
    'Вызовы инструментов: {{total}} (успешно {{success}}, ошибок {{fail}})',
  'Files: +{{added}} / -{{removed}} lines':
    'Файлы: +{{added}} / -{{removed}} строк',
  prompt: 'ввод',
  output: 'вывод',
  cached: 'кэш',
  'Estimated cost: ${{cost}}': 'Ориентировочная стоимость: ${{cost}}',
  'No model usage data yet.': 'Пока нет данных об использовании моделей.',
  'No tool usage data yet.': 'Пока нет данных об использовании инструментов.',
  'N/A': 'N/A',
  days: 'дней',
  'Tool calls': 'Вызовы инструментов',
  'Code changes': 'Изменения кода',
  Name: 'Имя',
  '↑ tabs · r to cycle dates · esc to close':
    '↑ вкладки · r — переключить даты · esc — закрыть',
  Cost: 'Стоимость',
  Session: 'Сессия',
  'Failed to load stats. Press r to retry.':
    'Не удалось загрузить статистику. Нажмите r, чтобы повторить.',
  '⚠️ History gap: earlier conversation was lost before this point (storage interruption) and could not be recovered.':
    '⚠️ Пробел в истории: предыдущий разговор был потерян до этой точки (сбой хранилища) и не удалось восстановить.',
  'Precondition check': 'Проверка предусловия',
  'Precondition not met — this scheduled run was skipped.':
    'Предусловие не выполнено — этот запланированный запуск пропущен.',
  'The precondition check was cancelled — this scheduled run was skipped.':
    'Проверка предусловия отменена — этот запланированный запуск пропущен.',
  'The precondition check was interrupted — this scheduled run was skipped.':
    'Проверка предусловия прервана — этот запланированный запуск пропущен.',
  'The precondition check failed — this scheduled run was skipped.':
    'Проверка предусловия не удалась — этот запланированный запуск пропущен.',
  'Running this scheduled task in a new session: {{link}}':
    'Запланированная задача запускается в новой сессии: {{link}}',
  'This scheduled run could not be started: {{error}}':
    'Не удалось запустить это запланированное выполнение: {{error}}',
  'Review messages held from other Qwen Code sessions (accept | deny), and manage trusted controllers (controllers | revoke)':
    'Просмотреть сообщения из других сессий Qwen Code (accept | deny) и управлять доверенными контроллерами (controllers | revoke)',
  'Create a git commit with an AI-drafted message':
    'Создать git-коммит с сообщением, составленным ИИ',
  'Could not request an authorization link. Please try signing in again.':
    'Не удалось запросить ссылку авторизации. Попробуйте войти снова.',
  'Could not complete authorization. Please try signing in again.':
    'Не удалось завершить авторизацию. Попробуйте войти снова.',
  'Could not read or save Qwen credentials. Check local file permissions and disk space.':
    'Не удалось прочитать или сохранить учётные данные Qwen. Проверьте права на локальные файлы и свободное место на диске.',
  'Could not refresh your Qwen session. Please try again.':
    'Не удалось обновить сессию Qwen. Повторите попытку.',
  'You are signed out locally, but the remote session could not be revoked.':
    'Локальный выход выполнен, но удалённую сессию отозвать не удалось.',
  'Could not remove local Qwen credentials. Check local file permissions.':
    'Не удалось удалить локальные учётные данные Qwen. Проверьте права на локальные файлы.',
  'Authorization or access was denied.': 'Авторизация или доступ отклонены.',
  'Too many requests. Please try again later.':
    'Слишком много запросов. Повторите попытку позже.',
  'The network request failed or timed out.':
    'Сетевой запрос не удался или истекло время ожидания.',
  'The service returned an invalid response.':
    'Служба вернула некорректный ответ.',
  'Model: {{model}} · Run /usage to see your plan usage':
    'Модель: {{model}} · Выполните /usage, чтобы посмотреть использование тарифа',
  'Type your request, or /usage': 'Введите запрос или /usage',
  'Try:': 'Попробуйте:',
  'Open Qwen subscription plans': 'Открыть тарифы подписки Qwen',
  'Could not open your browser. Visit {{url}}':
    'Не удалось открыть браузер. Перейдите по адресу {{url}}',
  'Qwen subscription plans: {{url}}': 'Тарифы подписки Qwen: {{url}}',
  'Sign out of your Qwen account': 'Выйти из аккаунта Qwen',
  'This connection does not require /logout. Use /auth to switch model providers.':
    'Для этого подключения /logout не нужен. Чтобы сменить провайдера модели, используйте /auth.',
  'This command is only available with Qwen Subscription login. Use /auth to sign in to Qwen Subscription.':
    'Эта команда доступна только при входе через Qwen Subscription. Выполните /auth, чтобы войти в Qwen Subscription.',
  'Wait for the current response to finish before signing out.':
    'Дождитесь завершения текущего ответа, прежде чем выходить.',
  'You are signed out, but the saved authentication selection could not be cleared.':
    'Выход выполнен, но сохранённый выбор способа аутентификации очистить не удалось.',
  'Signed out of Qwen. Use /auth to sign in with another account.':
    'Вы вышли из Qwen. Используйте /auth, чтобы войти в другой аккаунт.',
  'Tip: Run /usage to see your plan usage.':
    'Подсказка: выполните /usage, чтобы посмотреть использование тарифа.',
  'Copied to clipboard': 'Скопировано в буфер обмена',
  'Copy failed': 'Не удалось скопировать',
  '(API error: {{error}})': '(ошибка API: {{error}})',
  'API error': 'Ошибка API',
  '{{reason}} · retrying in {{seconds}}s · attempt {{attempt}}/{{max}}':
    '{{reason}} · повтор через {{seconds}} с · попытка {{attempt}}/{{max}}',
  '←/→ browse earlier answers': '←/→ листать предыдущие ответы',
  'c copy': 'c копировать',
  'x clear history': 'x очистить историю',
  'Tip: Use /btw to ask a quick side question without interrupting the current work':
    'Подсказка: используйте /btw, чтобы задать короткий побочный вопрос, не прерывая текущую работу',
  '(The model tried to call {{tool}} instead of answering directly. Try rephrasing or ask in the main conversation.)':
    '(Модель попыталась вызвать {{tool}} вместо прямого ответа. Переформулируйте вопрос или задайте его в основном разговоре.)',
  // ============================================================================
  // Goal budget stop-reason
  // ============================================================================
  'goal.reason.token_budget':
    'Цель исчерпала автономный бюджет токенов ({{count}} {{unit}}). Возобновите цель, чтобы выдать ещё одно окно бюджета, или снимите её.',
  'goal.reason.turn_budget':
    'Цель исчерпала бюджет ходов ({{count}} {{unit}}). Возобновите цель, чтобы выдать ещё одно окно ходов, или снимите её.',
  'goal.reason.time_budget':
    'Цель исчерпала бюджет активного времени ({{count}} {{unit}}). Возобновите цель, чтобы выдать ещё одно окно времени, или снимите её.',
  'goal.reason.unit.token.one': 'токен',
  'goal.reason.unit.token.few': 'токена',
  'goal.reason.unit.token.many': 'токенов',
  'goal.reason.unit.turn.one': 'ход',
  'goal.reason.unit.turn.few': 'хода',
  'goal.reason.unit.turn.many': 'ходов',
  'goal.reason.unit.minute.one': 'минута',
  'goal.reason.unit.minute.few': 'минуты',
  'goal.reason.unit.minute.many': 'минут',
  'goal.reason.unit.second.one': 'секунда',
  'goal.reason.unit.second.few': 'секунды',
  'goal.reason.unit.second.many': 'секунд',
  'Usage: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]':
    'Использование: /hooks [list | doctor | disable <цель|--broken|--all> | enable <цель|--all> | remove <цель> [--scope <область>]]',
  'There is no active hook system to reload. Changes to hook settings take effect after restarting this session.':
    'Нет активной системы hooks для перезагрузки. Изменения настроек hooks вступят в силу после перезапуска этой сессии.',
  'The all-hooks switch is saved, but its value is read when a session is initialized; restart this session to apply it.':
    'Переключатель всех hooks сохранён, но его значение читается при инициализации сессии; перезапустите эту сессию, чтобы применить его.',
  'Settings could not be read; the previous hooks are still active.':
    'Не удалось прочитать настройки; предыдущие hooks остаются активными.',
  'System settings could not be read ({{paths}}); hooks from them are unchanged, and other hook edits were applied.':
    'Не удалось прочитать системные настройки ({{paths}}); их hooks остались без изменений, а остальные правки hooks применены.',
  'Settings written to {{scope}} could not be reloaded.':
    'Настройки, записанные в {{scope}}, не удалось перезагрузить.',
  'Workspace settings are not active here; use --scope user.':
    'Настройки рабочей области здесь не активны; используйте --scope user.',
  'No {{event}} hooks are configured in {{scope}} settings.':
    'В настройках {{scope}} не настроены hooks {{event}}.',
  'The {{event}} definition no longer exists.':
    'Определение {{event}} больше не существует.',
  'Already disabled in user settings: {{key}}.':
    'Уже отключено в пользовательских настройках: {{key}}.',
  'All {{count}} broken hook(s) are already disabled in user settings.':
    'Все {{count}} неисправных hooks уже отключены в пользовательских настройках.',
  'No matching entry for {{key}} was found in hooks.disabled.':
    'В hooks.disabled не найдено подходящей записи для {{key}}.',
  'Kept the name entry {{name}} in hooks.disabled: another hook still uses it.':
    'Запись имени {{name}} в hooks.disabled сохранена: другой hook всё ещё её использует.',
  'The same hook is still defined in system settings and keeps running; that file is administrator-owned.':
    'Тот же hook по-прежнему определён в системных настройках и продолжает выполняться; этот файл принадлежит администратору.',
  'Remove: /hooks remove {{target}}': 'Удалить: /hooks remove {{target}}',
  'Per-hook switches persist settings; they do not guarantee an immediate live-session change.':
    'Переключатели отдельных хуков сохраняют настройки; они не гарантируют немедленного изменения в активной сессии.',
  'A target is required.': 'Требуется цель.',
  'System hooks live in an administrator-owned settings file and cannot be removed here.':
    'Системные хуки находятся в файле настроек, принадлежащем администратору, и не могут быть удалены здесь.',
  'The full key matches multiple hook definitions in this scope. Remove by a unique hook name or edit settings.json.':
    'Полный ключ соответствует нескольким определениям хуков в этой области. Удалите по уникальному имени хука или отредактируйте settings.json.',
  'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.':
    'Полный ключ соответствует разным определениям хуков в разных областях. Укажите --scope user или --scope workspace либо удалите по уникальному имени хука.',
  'Removed {{key}} from {{scope}} settings.':
    '{{key}} удалён из настроек {{scope}}.',
  '"{{target}}" matches more than one hook: {{candidates}}':
    '"{{target}}" соответствует нескольким хукам: {{candidates}}',
  'No hook matches "{{target}}".': 'Ни один хук не соответствует "{{target}}".',
  'Hooks health: {{total}} configured, {{broken}} broken, {{warning}} warning(s).':
    'Состояние хуков: настроено {{total}}, сломано {{broken}}, предупреждений {{warning}}.',
  'No hook problems found.': 'Проблем с хуками не найдено.',
  'Disable: /hooks disable {{key}}': 'Отключить: /hooks disable {{key}}',
  'Disable every broken hook: /hooks disable --broken':
    'Отключить все сломанные хуки: /hooks disable --broken',
  'No broken hooks found.': 'Сломанных хуков не найдено.',
  'Disabled {{count}} broken hook(s) in user settings.':
    'Отключено сломанных хуков в пользовательских настройках: {{count}}.',
  'A target is required, or use --broken or --all.':
    'Требуется цель, либо используйте --broken или --all.',
  'Added {{key}} to hooks.disabled in user settings.':
    '{{key}} добавлен в hooks.disabled в пользовательских настройках.',
  'disableAllHooks set to false in user settings.':
    'disableAllHooks установлен в false в пользовательских настройках.',
  'Another scope overrides disableAllHooks with false.':
    'Другая область переопределяет disableAllHooks как false.',
  'disableAllHooks set to true in user settings.':
    'disableAllHooks установлен в true в пользовательских настройках.',
  'Another scope still sets disableAllHooks: true.':
    'Другая область всё ещё задаёт disableAllHooks: true.',
  'A target is required, or use --all.':
    'Требуется цель, либо используйте --all.',
  'Still disabled by hooks.disabled in: {{scopes}}.':
    'Всё ещё отключён через hooks.disabled в: {{scopes}}.',
  'Failed to update hooks: {{error}}': 'Не удалось обновить хуки: {{error}}',
  'Hook definitions reloaded.': 'Определения хуков перезагружены.',
  'Hooks were saved, but reloading failed: {{error}}':
    'Хуки сохранены, но перезагрузка не удалась: {{error}}',
  'Session hooks cannot be toggled: they are registered for this session only.':
    'Хуки сеанса нельзя переключить: они зарегистрированы только для этого сеанса.',
  'Hook enabled in {{scopes}} settings.':
    'Хук включён в настройках {{scopes}}.',
  'Hook disabled in {{scopes}} settings.':
    'Хук отключён в настройках {{scopes}}.',
  'Changed hooks.disabled in {{scopes}} settings.':
    'hooks.disabled изменён в настройках {{scopes}}.',
  'All hooks are disabled by disableAllHooks.':
    'Все хуки отключены переключателем disableAllHooks.',
  'Workspace is untrusted: its hooks are listed but do not run.':
    'Рабочая область не доверенная: её хуки перечислены, но не выполняются.',
  'All hooks are still disabled by disableAllHooks: true.':
    'Все хуки по-прежнему отключены через disableAllHooks: true.',
  'Failed to toggle hook: {{error}}': 'Не удалось переключить хук: {{error}}',
  'disabled (hooks.disabled)': 'отключено (hooks.disabled)',
  'disabled (enabled: false)': 'отключено (enabled: false)',
  'Project hook settings are not available in this session.':
    'Настройки хуков проекта недоступны в этой сессии.',
  'This hook is disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Этот хук отключён через "enabled": false в определении расширения; отредактируйте файл хуков расширения, чтобы включить его снова.',
  'This hook is disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Этот хук отключён через "enabled": false в своём определении; отредактируйте settings.json, чтобы включить его снова.',
  'Still disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'По-прежнему отключён через "enabled": false в определении расширения; отредактируйте файл хуков расширения, чтобы включить его снова.',
  'Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'По-прежнему отключён через "enabled": false в своём определении; отредактируйте settings.json, чтобы включить его снова.',
  'Space or d to toggle · Enter to select · Esc to go back':
    'Пробел или d — переключить · Enter — выбрать · Esc — назад',
  'Press Space or d to toggle this hook.':
    'Нажмите пробел или d, чтобы переключить этот хук.',
  'Space or d to toggle · Esc to go back':
    'Пробел или d — переключить · Esc — назад',
  'To add or modify hooks, edit settings.json directly or ask Qwen Code.':
    'Чтобы добавить или изменить хуки, отредактируйте settings.json напрямую или спросите Qwen Code.',
  'Memories are advisory context, not enforced rules. Use /permissions for rules that must be enforced.':
    'Записи памяти — это рекомендательный контекст, а не обязательные правила. Для правил, которые должны строго соблюдаться, используйте /permissions.',
  'advisory context only; use /permissions for enforced rules':
    'только рекомендательный контекст; для обязательных правил используйте /permissions',
  'PR dependency set: {{delivery}} → {{upstream}}':
    'Зависимость PR установлена: {{delivery}} → {{upstream}}',
  'PR dependency cleared: {{delivery}}': 'Зависимость PR очищена: {{delivery}}',
  'PR dependencies are supported only for GitHub HTTPS pull request URLs.':
    'Зависимости PR поддерживаются только для HTTPS URL pull request GitHub.',
  'A PR cannot depend on itself.': 'PR не может зависеть от самой себя.',
  'Cannot set a dependency on a review or verify PR.':
    'Нельзя установить зависимость для PR на ревью или проверке.',
  'Multiple bindings match PR #{{number}}; cannot choose a dependency target.':
    'Нескольким привязкам соответствует PR #{{number}}; нельзя выбрать цель зависимости.',
  'Failed to update PR dependency: {{message}}':
    'Не удалось обновить зависимость PR: {{message}}',
  'PR dependency conflict. Refresh with /pr before retrying.':
    'Конфликт зависимостей PR. Обновите список с помощью /pr и повторите попытку.',
  'Failed to update PR dependency.': 'Не удалось обновить зависимость PR.',
};
