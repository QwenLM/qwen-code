import { ruPlural } from './utils/plural.js';

export const RU_PART5: Record<
  string,
  string | ((vars?: Record<string, string | number>) => string)
> = {
  'goal.status.blocked': 'Заблокирована',
  'goal.status.usage_limited': 'Лимит исчерпан',
  'goal.status.complete': 'Выполнена',
  'goal.activity.idle': 'Ожидание',
  'goal.activity.running': 'Работает',
  'goal.activity.verifying': 'Проверка',
  'goal.edit': 'Изменить цель',
  'goal.pause': 'Поставить на паузу',
  'goal.resume': 'Продолжить',
  'goal.turn': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'ход', 'хода', 'ходов')}`,
  'goal.turnLabel': (v) => `ход ${v?.count ?? 0}`,
  'goal.turns': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'ход', 'хода', 'ходов')}`,
  'goal.turnsOfBudget': (v) =>
    `${v?.count ?? 0} / ${v?.budget ?? 0} ${ruPlural(v?.budget, 'ход', 'хода', 'ходов')}`,
  'goal.activeOfBudget': (v) => `${v?.used ?? ''} / ${v?.budget ?? ''}`,
  'goal.tokens': (v) =>
    `${v?.used ?? 0} ${ruPlural(v?.used, 'токен', 'токена', 'токенов')}`,
  'goal.tokensOfBudget': (v) =>
    `${v?.used ?? 0} / ${v?.budget ?? 0} ${ruPlural(v?.budget, 'токен', 'токена', 'токенов')}`,
  'goals.title': 'Цели',
  'goals.subtitle':
    'Цель удерживает сессию в работе, пока условие не выполнено. Здесь видны только загруженные сейчас сессии — цель двигается, пока её сессия работает.',
  'goals.loading': 'Загрузка целей…',
  'goals.count': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'активная цель', 'активные цели', 'активных целей')}`,
  'goals.empty': 'Нет активных целей. Задайте: /goal <условие>.',
  'goals.refresh': 'Обновить',
  'goals.new': 'Новая цель',
  'goals.workspace': 'Рабочая область',
  'goals.newHint':
    'Цель запускается в новой сессии и работает, пока условие не выполняется. Жёсткий лимит по числу ходов или времени задаётся в чате: /config model.goalMaxTurns=20 или /config model.goalMaxActiveMinutes=30 (применяется после перезапуска демона, к целям, созданным позже).',
  'goals.condition': 'Условие',
  'goals.conditionPlaceholder':
    'напр. `npm test` завершается с кодом 0 и `npm run lint` без предупреждений (вставить вывод); не менять тестовые файлы; как указание модели — остановиться как blocked после 20 ходов',
  'goals.cancel': 'Отмена',
  'goals.create': 'Задать цель',
  'goals.creating': 'Запуск…',
  'goals.saving': 'Сохранение…',
  'goals.save': 'Сохранить',
  'goals.edit': 'Изменить цель',
  'goals.objective': 'Целевое условие',
  'goals.clear': 'Снять цель',
  'goals.clearConfirm': (v) => `Снять цель "${v?.condition ?? ''}"?`,
  'goals.running': 'Работает',
  'goals.idle': 'Ожидание',
  'goals.dropped': (v) =>
    `не удалось связаться с ${v?.count ?? 0} ${ruPlural(v?.count, 'сессией', 'сессиями', 'сессиями')} — цели, которые они выполняли, отсутствуют в этом списке.`,
  'goals.workspacesSkipped': (v) =>
    `Не показано: ${v?.count ?? 0} ${ruPlural(v?.count, 'рабочая область', 'рабочие области', 'рабочих областей')} (нет доверия или удалённый доступ).`,
  'goals.notYetEvaluated': 'ещё не оценено',
  'goals.openSessionHint': 'Открыть сессию этой цели',
  'goals.viewAll': 'Все цели',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'goals.filterAll': 'Все',
        'goals.filterActive': 'В работе',
        'goals.attention': 'Требуют внимания',
        'goals.search': 'Поиск целей или сессий',
        'goals.allWorkspaces': 'Все рабочие области',
        'goals.sort': 'Сортировка целей',
        'goals.newest': 'Сначала новые',
        'goals.budgetSort': 'По доле расхода бюджета',
        'goals.reset': 'Сбросить фильтры',
        'goals.noMatches': 'Нет целей, соответствующих фильтрам.',
        'goals.confirmClear':
          'Снять цель? Автономное продолжение остановится, переписка сохранится.',
        'goals.confirmRenew':
          'Возобновление разрешит новый бюджет автономного выполнения.',
        'goals.renew': 'Разрешить и продолжить',
        'goals.details': 'Сведения о цели',
        'goals.blockedHint':
          'Откройте сессию и устраните препятствие перед продолжением.',
        'goals.limitedHint': 'Перед повтором проверьте причину в сессии.',
        'goals.error.goalChanged':
          'Цель изменилась. Проверьте её и повторите попытку.',
      }),
  'goals.budget.turns': 'Ходы',
  'goals.budget.tokens': 'Токены',
  'goals.budget.time': 'Активное время',
  'goals.error.emptyCondition': 'Введите условие для цели.',
  'goals.error.clearKeyword': (v) =>
    `"${v?.word ?? ''}" снимает цель, а не задаёт её. Опишите условие, к которому нужно работать.`,
  'goals.error.createFailed': 'Не удалось запустить цель',
  'goals.error.workspaceUnavailable':
    'Выбранная рабочая область недоступна или не пользуется доверием.',
  'goals.error.saveFailed': 'Не удалось сохранить цель',
  'goals.error.goalUnavailable': 'Цель больше недоступна.',
  'goals.error.requiresObjective': (v) =>
    `/goal ${v?.keyword ?? 'set'} требует целевого условия.`,
  'goals.error.invalidCommand': 'Некорректная команда /goal',
  'goals.error.goalsUnavailable': 'Панель целей недоступна в этом интерфейсе.',
  'goals.error.attachmentsUnsupported': 'Уберите вложения перед /goal.',
  'goals.error.editFailed': 'Не удалось изменить цель',
  'goals.error.pauseFailed': 'Не удалось поставить цель на паузу',
  'goals.error.resumeFailed': 'Не удалось продолжить цель',
  'goals.error.clearFailed': 'Не удалось снять цель',
  'goals.error.controlBusy':
    'Другое управление целью ещё выполняется. Повторите, когда оно завершится.',
  'memory.add': 'Добавить',
  'memory.add.desc': 'Записать постоянную память',
  'memory.autoDream': (v) =>
    `Автоупорядочивание: ${v?.status ?? 'неизвестно'} · ${v?.lastDream ?? 'никогда'} · /dream — запустить`,
  'memory.autoDreamUnsupported':
    'Настройки автоупорядочивания пока недоступны в web-shell.',
  'memory.autoFolder': 'Открыть папку автопамяти',
  'memory.autoMemory': (v) => `Автопамять: ${v?.status ?? 'неизвестно'}`,
  'memory.autoMemoryUnsupported':
    'Настройки автопамяти пока недоступны в web-shell.',
  'memory.autoSkill': (v) => `Автонавык: ${v?.status ?? 'неизвестно'}`,
  'memory.autoSkillUnsupported':
    'Настройки автонавыка пока недоступны в web-shell.',
  'memory.chooseScope': 'Выберите, куда сохранить память',
  'memory.closed': 'Панель памяти закрыта.',
  'memory.contentEmpty': 'Содержимое памяти пусто.',
  'memory.file': 'Файл памяти',
  'memory.fileOpen': 'Файл памяти открыт.',
  'memory.fileTruncated':
    'Полный текст файла памяти недоступен. Редактирование отключено.',
  'memory.files': 'Файлы памяти',
  'memory.footer': 'Enter — подтвердить · Esc — отмена',
  'memory.footer.back': 'Esc — назад',
  'memory.global': 'Пользователь',
  'memory.global.desc': 'Сохраняется в глобальный файл памяти пользователя',
  'memory.globalReadUnsupported':
    'Глобальная память находится вне привязанной рабочей области, поэтому текущий API чтения файлов демона не может открыть её содержимое.',
  'memory.loading': 'Загрузка памяти...',
  'memory.loadingFile': 'Загрузка файла памяти...',
  'memory.lastDream': '5 часов назад',
  'memory.menu': 'Память',
  'memory.never': 'никогда',
  'memory.noFiles': 'Файлы памяти не найдены.',
  'memory.on': 'вкл.',
  'memory.openFolderUnsupported':
    'Открытие папки автопамяти пока недоступно в web-shell.',
  'memory.placeholder': (v) => `Введите содержимое: ${v?.scope ?? 'память'}...`,
  'memory.project': 'Рабочая область',
  'memory.project.desc': 'Сохраняется в файл памяти этой рабочей области',
  'memory.refresh': 'Обновить',
  'memory.refresh.desc': 'Перезагрузить сведения о файлах памяти',
  'memory.refreshed': 'Память обновлена.',
  'memory.save': 'Сохранить память',
  'memory.savedIn': (v) => `Сохранено в ${v?.path ?? ''}`,
  'memory.saved': (v) =>
    `${v?.scope ?? 'Память'} сохранена: ${v?.bytes ?? 0} ${ruPlural(v?.bytes, 'байт', 'байта', 'байтов')} -> ${v?.path ?? ''}`,
  'memory.saving': 'Сохранение...',
  'memory.show': 'Показать',
  'memory.show.desc': 'Показать настроенные файлы памяти',
  'memory.status': 'Файлы памяти рабочей области и пользователя',
  'memory.unknown': 'неизвестно',
  'memory.write': 'Введите содержимое памяти',
  'mode.auto': 'Auto',
  'mode.auto.desc':
    'Безопасные вызовы инструментов одобряются автоматически, а рискованные блокируются или требуют подтверждения',
  'mode.auto.notice':
    'Режим Auto включён. Безопасные вызовы инструментов одобряются автоматически, а рискованные блокируются или отправляются на подтверждение. Выход: Shift+Tab или /approval-mode default.',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'autoApproval.title': 'Одобрение Auto',
        'autoApproval.result.reviewing': 'Проверка',
        'autoApproval.result.approved': 'Одобрено',
        'autoApproval.result.blocked': 'Заблокировано',
        'autoApproval.result.fallback': 'Передано на ручное подтверждение',
        'autoApproval.result.cancelled': 'Отменено',
        'autoApproval.sourceLabel': 'Источник',
        'autoApproval.source.policy': 'Политика',
        'autoApproval.source.allow-rule': 'Правило разрешения',
        'autoApproval.source.classifier': 'Автоматическая проверка',
        'autoApproval.source.fallback': 'Ручное подтверждение',
        'autoApproval.source.fast-path:shell': 'Быстрый путь для команд',
        'autoApproval.source.fast-path:non-shell':
          'Быстрый путь в рабочей области',
        'autoApproval.source.blocked:destructive-command':
          'Защита от разрушительных команд',
        'autoApproval.reasonLabel': 'Причина',
        'autoApproval.reason.classifier_blocked': 'Заблокировано проверкой',
        'autoApproval.reason.destructive_command': 'Разрушительная команда',
        'autoApproval.reason.safety_check': 'Проверка безопасности',
        'autoApproval.reason.ask_rule': 'Правило подтверждения',
        'autoApproval.reason.plan_mode_floor': 'Требование режима плана',
        'autoApproval.reason.org_ask_ceiling': 'Политика организации',
        'autoApproval.reason.classifier_unavailable': 'Проверка недоступна',
        'autoApproval.reason.external_write': 'Запись вне рабочей области',
        'autoApproval.reason.external_read': 'Чтение вне рабочей области',
        'autoApproval.reason.external_directory': 'Каталог вне рабочей области',
        'autoApproval.reason.classifier_blocked_retry':
          'Повтор ранее заблокированного действия',
        'autoApproval.reason.consecutive_block':
          'Лимит последовательных блокировок',
        'autoApproval.reason.consecutive_unavailable':
          'Лимит последовательных сбоев проверки',
        'autoApproval.reason.total_denial': 'Лимит отказов за сессию',
        'autoApproval.stage.fast': 'Быстрый этап',
        'autoApproval.stage.thinking': 'Этап рассуждения',
        'autoApproval.stage.main': 'Основная модель',
        'autoApproval.stageStatus.running': 'Выполняется',
        'autoApproval.stageStatus.completed': 'Завершено',
        'autoApproval.stageStatus.unavailable': 'Недоступно',
        'autoApproval.stageStatus.cancelled': 'Отменено',
        'autoApproval.duration': 'Длительность',
        'autoApproval.stageDuration': 'Длительность этапа',
        'autoApproval.model': 'Модель',
        'autoApproval.inputTokens': 'Входные токены',
        'autoApproval.outputTokens': 'Выходные токены',
        'autoApproval.totalTokens': 'Всего токенов',
      }),
  'mode.footer': '(Enter — выбрать, Esc — отмена)',
  'mode.name.plan': 'plan',
  'mode.name.default': 'default',
  'mode.name.auto-edit': 'auto-edit',
  'mode.name.auto': 'Auto',
  'mode.name.yolo': 'yolo',
  'plan.toggle.on': 'Сначала составить план',
  'plan.toggle.off': (v) =>
    `Планирование; после одобрения выполнить в режиме ${v?.mode}. Нажмите, чтобы выйти из планирования.`,
  'toolName.exit_plan_mode': 'Подтверждение выполнения плана',
  'plan.result.started': (v) =>
    `Выполнение началось в [дочерней сессии ${v?.id}](${v?.href}). Текущая сессия остаётся в режиме планирования.`,
  'plan.result.unconfirmed': (v) =>
    `Не удалось подтвердить запуск дочерней сессии (${v?.reason}). Текущая сессия остаётся в режиме планирования. Прежде чем снова запрашивать одобрение, проверьте, не запущена ли уже дочерняя сессия.`,
  'approval.option.executePlan': (v) => `Одобрить и выполнить · ${v?.mode}`,
  'approval.option.executeHere': (v) => `Выполнить здесь · ${v?.mode}`,
  'approval.option.executeHereShort': 'Выполнить здесь',
  'approval.planSubSessionFailed':
    'Не удалось подтвердить запуск дочерней сессии. Перед повторной попыткой проверьте результат инструмента.',
  'approval.option.executeInSubSession': (v) =>
    `Выполнить в новой дочерней сессии (только план) · ${v?.mode}`,
  'approval.option.executeInSubSessionShort': 'В новой дочерней сессии',
  'approval.plan.hereDescription':
    'Сохранить контекст планирования и выйти из режима плана здесь',
  'approval.plan.subSessionDescription':
    'Передать только план; текущая сессия останется в режиме плана',
  'approval.plan.chooseDestination': 'Выбор места выполнения',
  'approval.plan.chooseMode': 'Режим одобрения выполнения',
  'approval.plan.chooseModel': 'Модель и глубина рассуждения',
  'approval.plan.switchedToSubSession':
    'Переключено на новую дочернюю сессию, чтобы не менять модель текущей.',
  'approval.plan.resetModel': 'Сбросить',
  'approval.plan.noReasoning': 'Не поддерживается',
  'mode.label.plan': 'План',
  'mode.label.default': 'Запрашивать одобрение',
  'mode.label.auto-edit': 'Автоправка',
  'mode.label.auto': 'Auto',
  'mode.label.yolo': 'Полный доступ',
  'mode.listLabel.plan': 'План (plan)',
  'mode.listLabel.default': 'Запрашивать одобрение (default)',
  'mode.listLabel.auto-edit': 'Автоправка (auto-edit)',
  'mode.listLabel.auto': 'Auto (автоматическое одобрение)',
  'mode.listLabel.yolo': 'Полный доступ (yolo)',
  'mode.desc.plan': 'Только анализ, без изменения файлов и выполнения команд',
  'mode.desc.default':
    'Спрашивать перед командами, правками файлов и доступом к внешним ресурсам',
  'mode.desc.auto-edit':
    'Автоматически одобрять правки файлов и спрашивать перед командами и другими чувствительными действиями',
  'mode.desc.auto':
    'Автоматически оценивать риск инструмента, выполнять безопасные действия и подтверждать рискованные',
  'mode.desc.yolo':
    'Автоматически одобрять все вызовы инструментов в доверенных контекстах',
  'mode.select': 'Режим одобрения',
  'mode.changePending':
    'Смена режима или подтверждение плана ещё выполняется. Повторите, когда оно завершится.',
  'mode.autoApproved': (v) =>
    v?.tool
      ? `Автоодобрено: ${v.tool}`
      : 'Ожидающий вызов инструмента автоматически одобрен при смене режима.',
  'mode.auto-edit': 'Автопринятие правок',
  'mode.auto-edit.desc':
    'Автоматически одобрять операции чтения и записи файлов',
  'mode.default': 'Режим по умолчанию',
  'mode.default.desc': 'Спрашивать перед каждым вызовом инструмента',
  'mode.plan': 'Режим плана',
  'mode.plan.desc': 'Анализировать и планировать без запуска инструментов',
  'mode.unknown': 'неизвестный режим',
  'mode.yolo': 'Режим YOLO',
  'mode.yolo.desc': 'Автоматически одобрять все операции',
  'plan.title': 'План',
  'model.contextWindow': 'Окно контекста',
  'model.contextWindow.unknown': '(неизвестно)',
  'model.current': (v) => `текущая: ${v?.model ?? 'неизвестно'}`,
  'model.modality': 'Модальность',
  'model.modality.text': 'текст',
  'model.modality.textOnly': 'только текст',
  'model.modality.image': 'изображение',
  'model.modality.pdf': 'pdf',
  'model.modality.audio': 'аудио',
  'model.modality.video': 'видео',
  'model.baseUrl': 'Base URL',
  'model.apiKey': 'API Key',
  'model.default': '(по умолчанию)',
  'model.notSet': '(не задано)',
  'model.footer': 'Enter — выбрать, ↑↓ — навигация, Esc — закрыть',
  'model.searchHint': 'Нажмите / для поиска',
  'model.fastHint': 'для подсказок и побочных задач',
  'model.refresh': 'Обновить модели',
  'model.refreshing': 'Обновление моделей…',
  'model.refreshFailed': (v) => `Не удалось обновить модели: ${v?.error ?? ''}`,
  'model.noMatch': (v) => `Нет модели по запросу "${v?.query ?? ''}"`,
  'model.unavailable':
    'Модели недоступны; будет использована модель демона по умолчанию.',
  'model.none': 'Нет доступных моделей',
  'model.select': 'Выбрать модель',
  'model.manage': 'Управление моделями',
  'model.favorites': 'Избранное',
  'model.recent': 'Недавние',
  'model.pin': 'Добавить в избранное',
  'model.unpin': 'Удалить из избранного',
  'model.section': 'Модель',
  'model.alias': 'Локальный псевдоним',
  'model.samples': 'Мало данных',
  'model.success': 'Успех',
  'model.ttft': (v) => `Среднее TTFT ${v?.['ms']} мс`,
  'model.search': 'Поиск моделей',
  'reasoning.options': 'Параметры',
  'reasoning.thinking': 'Размышление',
  'reasoning.thinkingOff': 'Размышление выкл.',
  'reasoning.effort': 'Усилие',
  'reasoning.effort.none': 'Выкл.',
  'reasoning.effort.default': 'Вкл.',
  'reasoning.effort.low': 'Низкое',
  'reasoning.effort.medium': 'Среднее',
  'reasoning.effort.high': 'Высокое',
  'reasoning.effort.xhigh': 'Очень высокое',
  'reasoning.effort.max': 'Максимум',
  'reasoning.updateFailed': 'Не удалось обновить параметры размышления',
  'model.setFast': 'Задать быструю модель',
  'model.setVoice': 'Задать голосовую модель',
  'auth.purpose.label': 'Назначение модели',
  'auth.purpose.chat': 'Диалог',
  'auth.purpose.chatHint':
    'Использовать этого провайдера для диалога. Текущая модель сохраняется, если она есть в конфигурации.',
  'auth.purpose.video': 'Генерация видео',
  'auth.purpose.videoHint':
    'Выберите протокол видео, поддерживаемый этим HTTPS-адресом.',
  'auth.videoProtocol': 'Протокол видео',
  'auth.videoBaseUrl.dashscope-video':
    'Укажите базовый URL API, например https://example.com/api/v1. Путь video-synthesis добавится автоматически.',
  'auth.videoBaseUrl.openai-videos':
    'Укажите базовый URL API, например https://example.com/v1, без /videos.',
  'model.setVideo': 'Выбрать видеомодель',
  'auth.purpose.image': 'Генерация изображений',
  'auth.purpose.voice': 'Голосовая транскрипция',
  'auth.purpose.realtime': 'Живой голос',
  'auth.purpose.imageHint':
    'Используйте HTTPS-эндпоинт генерации изображений, совместимый с DashScope или MiniMax, без query и fragment. Добавление этой модели сохраняет модель диалога.',
  'auth.purpose.voiceHint':
    'Используйте OpenAI Chat Completions с qwen3-asr-flash, qwen3-asr-flash-realtime, fun-asr-realtime или paraformer-realtime. Добавление этой модели сохраняет модель диалога.',
  'model.setAdvisor': 'Задать модель-советника',
  'model.setImage': 'Задать модель изображений',
  'model.useMain': 'Использовать основную модель',
  'model.disabled': 'Отключено',
  'model.setVision': 'Задать модель зрения',
  'model.setVisionTimeout': 'Задать тайм-аут визуального моста',
  'model.invalidOption': (v) =>
    `Недопустимый параметр /model «${v?.option ?? ''}».`,
  'model.invalidVisionTimeout': (v) =>
    `Недопустимое значение --timeout "${v?.value ?? ''}". Укажите целое положительное число секунд, например 60, 60s или 90000ms.`,
  'model.switch': 'Сменить модель',
  'model.unknown': 'неизвестно',
  'resume.current': 'текущая',
  'resume.activePrompt': 'активный запрос',
  'resume.filter': 'Фильтр',
  'resume.noMatch': (v) => `Нет сессии по запросу "${v?.query ?? ''}"`,
  'resume.none': 'Нет сессий для возобновления',
  'resume.pressSearch': 'Нажмите / для поиска',
  'resume.search': 'Поиск',
  'resume.title': 'Возобновить сессию',
  'parallelAgents.title': 'Параллельные агенты',
  'parallelAgents.done': (v) => `${v?.done ?? 0}/${v?.total ?? 0} готово`,
  'parallelAgents.failed': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'ошибка', 'ошибки', 'ошибок')}`,
  'skills.actions': 'Действия навыка',
  'skills.disable': 'Отключить',
  'skills.disableInWorkspace': 'Отключить в этой рабочей области',
  'skills.disabled': 'Навык отключён.',
  'skills.enable': 'Включить',
  'skills.enabled': 'Навык включён.',
  'skills.install.action': 'Загрузить',
  'skills.install.description':
    'Установить навык с GitHub, из локальной папки или ZIP-архива.',
  'skills.install.archiveHelp': (v) =>
    `ZIP: сжатый ${v?.compressed ?? ''} MiB, распакованный ${v?.expanded ?? ''} MiB, ${v?.entries ?? ''} ${ruPlural(v?.entries, 'элемент', 'элемента', 'элементов')}; корневой SKILL.md до ${v?.manifest ?? ''} MiB. Установка продолжается после завершения загрузки.`,
  'skills.install.legacyHelp': 'Всего до 64 MiB, 32 MiB на файл и 2000 файлов.',
  'skills.install.legacyZipHelp':
    'ZIP до 7,864,071 байт; 64 MiB после распаковки, 32 MiB на файл и 2000 файлов.',
  'skills.install.error.archiveTooLarge': (v) =>
    `ZIP-архив превышает лимит сжатого размера ${v?.limit ?? ''} MiB.`,
  'skills.install.error.archivePackageTooLarge':
    'Архив превышает 200 MiB после распаковки либо корневой SKILL.md превышает 32 MiB.',
  'skills.install.error.archiveEntries':
    'В архиве слишком много ZIP-элементов (макс. 4096, включая папки и игнорируемые метаданные).',
  'skills.install.error.zipUpgrade':
    'Этот демон принимает ZIP-файлы до 7,864,071 байт. Обновите демон, чтобы загружать архивы большего размера.',
  'skills.install.checkingResult': 'Проверка результата установки…',
  'skills.install.stillRunning':
    'Установка ещё выполняется. Проверьте результат снова; архив повторно загружаться не будет.',
  'skills.install.resultUnknown':
    'Результат установки не подтверждён. Проверьте снова; это не означает, что установка не удалась.',
  'skills.install.notCommitted': 'Этот архив не был установлен.',
  'skills.install.recoveryRequired':
    'Требуется восстановление установки. Сохраните указанные ниже пути восстановления.',
  'skills.install.checkResult': 'Проверить результат',
  'skills.install.stopChecking': 'Остановить проверку',
  'skills.install.stoppedChecking':
    'Проверка остановлена. Это не отменяет и не откатывает установку. Убедитесь в результате, прежде чем загружать снова.',
  'skills.install.cancelRequest': 'Отменить установку',
  'skills.install.activationWarning': (v) =>
    `Установлено, но активация в среде выполнения не удалась: ${v?.detail ?? ''}`,
  'skills.install.error.authentication':
    'Для загрузки навыков требуется аутентификация.',
  'skills.install.error.folderRequired': 'Введите путь к папке.',
  'skills.install.error.githubRequired': 'Введите URL GitHub SKILL.md.',
  'skills.install.error.invalidName':
    'Введите имя вроде my-skill только из ASCII-букв, цифр, точек, подчёркиваний или дефисов.',
  'skills.install.error.manifestMissing':
    'В корне пакета должен быть файл SKILL.md.',
  'skills.install.error.invalidPackage':
    'Исправьте указанный файл или структуру пакета, затем загрузите навык снова.',
  'skills.install.error.frontmatter':
    'Поставьте открывающие --- в первую строку SKILL.md (уберите пустые строки в начале) и добавьте закрывающие --- после полей YAML.',
  'skills.install.error.invalidManifest':
    'Откройте SKILL.md, исправьте указанное выше поле и загрузите навык снова.',
  'skills.install.error.nameMismatch':
    'Имя навыка должно совпадать с name в SKILL.md. Затем загрузите навык снова.',
  'skills.install.error.unsafePath':
    'Используйте обычный каталог навыка и файлы вместо символических ссылок и проверьте указанный путь установки.',
  'skills.install.error.packageTooLarge':
    'Навык превышает лимит установщика: 32 MiB на файл или 64 MiB всего.',
  'skills.install.error.tooManyFiles':
    'В пакете навыка слишком много файлов (макс. 2000).',
  'skills.install.error.zipTooLarge':
    'ZIP-файл не должен превышать 7,864,071 байт.',
  'skills.install.error.invalidFolder':
    'Введите допустимую локальную папку навыка.',
  'skills.install.error.githubFailed':
    'Не удалось скачать навык с GitHub. Проверьте URL или аутентификацию и повторите.',
  'skills.install.error.invalidScope':
    'Выберите установку в рабочую область или глобально.',
  'skills.install.error.invalidSource':
    'Демон не распознаёт этот источник загрузки. Перезапустите обновлённый демон и повторите.',
  'skills.install.error.notFound': 'Запрошенный навык не найден.',
  'skills.install.error.nameRequired': 'Введите имя навыка.',
  'skills.install.error.untrusted':
    'Сначала доверьтесь этой рабочей области, затем загружайте навыки.',
  'skills.install.failed': 'Не удалось загрузить навык.',
  'skills.install.folder': 'Локальная папка',
  'skills.install.folderPath': 'Путь к папке',
  'skills.install.githubUrl': 'URL SKILL.md',
  'skills.install.name': 'Имя навыка',
  'skills.install.scope': 'Куда установить',
  'skills.install.scope.global': 'Глобально',
  'skills.install.scope.workspace': 'Рабочая область',
  'skills.install.selectZip': 'Выберите ZIP-архив.',
  'skills.install.title': 'Загрузить навык',
  'skills.install.succeeded': (v) =>
    `Навык "${v?.name ?? ''}" успешно установлен.`,
  'skills.install.zipSelected': (v) => `Выбрано: ${v?.name ?? ''}`,
  'skills.delete.action': 'Удалить навык',
  'skills.delete.description': (v) =>
    `Удалить "${v?.name ?? ''}" с диска? Это нельзя отменить.`,
  'skills.delete.failed': 'Не удалось удалить навык.',
  'skills.delete.succeeded': (v) => `Навык "${v?.name ?? ''}" успешно удалён.`,
  'skills.delete.title': 'Удалить навык?',
  'skills.empty': 'Нет доступных навыков.',
  'skills.count': (v) =>
    [
      `${v?.count ?? 0} ${ruPlural(v?.count, 'навык', 'навыка', 'навыков')}`,
      ...(v?.enabled ? [`включено: ${v.enabled}`] : []),
      ...(v?.disabled ? [`отключено: ${v.disabled}`] : []),
    ].join(', '),
  'skills.details': 'Сведения о навыке',
  'skills.extension': 'Расширение',
  'skills.filter.all': 'Все',
  'skills.filter.bundled': 'Встроенные',
  'skills.filter.extension': 'Расширения',
  'skills.filter.label': 'Фильтровать навыки по источнику',
  'skills.filter.project': 'Настройки рабочей области',
  'skills.filter.status.all': 'Все',
  'skills.filter.status.disabled': 'Отключённые',
  'skills.filter.status.enabled': 'Включённые',
  'skills.filter.status.label': 'Фильтровать навыки по статусу',
  'skills.filter.user': 'Глобальные настройки',
  'skills.hint': 'Подсказка',
  'skills.invocation': 'Вызов',
  'skills.level': 'Область',
  'skills.level.bundled': 'Встроенный',
  'skills.level.extension': 'Расширение',
  'skills.level.project': 'Проект',
  'skills.level.user': 'Глобальный',
  'skills.loading': 'Загрузка навыков...',
  'skills.manualReference': 'Ручная ссылка',
  'skills.manualReferenceHint':
    'Модель не может обнаружить этот навык автоматически. Укажите его вручную.',
  'skills.model': 'Модель',
  'skills.modelAccess': 'Доступ модели',
  'skills.modelAccess.disabled': 'Модель не может вызывать',
  'skills.modelAccess.enabled': 'Модель может вызывать',
  'skills.modelInvocable': 'Модель',
  'skills.noDescription': 'Нет описания',
  'skills.noMatches': 'Нет подходящих навыков.',
  'skills.notToggleable': 'Этот навык нельзя включить или отключить.',
  'skills.run': 'Сослаться на навык',
  'skills.search': 'Поиск навыков…',
  'skills.settingUpdated': 'Настройка рабочей области обновлена.',
  'skills.settingUpdatedAvailabilityUnchanged':
    'Настройка рабочей области обновлена. Фактическая доступность навыка не изменилась.',
  'skills.settingUnchanged':
    'У навыка уже запрошенная настройка рабочей области; ничего не изменено.',
  'skills.status': 'Статус',
  'skills.status.disabled': 'отключён',
  'skills.status.enabled': 'включён',
  'skills.toggleFailed': 'Не удалось обновить навык.',
  'skills.error.inactiveExtension':
    'Этот навык принадлежит неактивному расширению. Сначала включите расширение.',
  'skills.toggleUnsupported':
    'Подключённый демон не поддерживает включение и отключение навыков.',
  'skills.title': 'Навыки',
  'plugins.backToChat': 'Назад к диалогу',
  'plugins.extensions': 'Расширения',
  'plugins.agents': 'Агенты',
  'plugins.mcp': 'MCP',
  'plugins.sections': 'Разделы плагинов',
  'plugins.skills': 'Навыки',
  'plugins.title': 'Плагины',
  'plugins.tools': 'Инструменты',
  'stats.accepted': 'Принято:',
  'stats.agreementRate': 'Общая доля согласий:',
  'stats.api': 'API',
  'stats.apiTime': 'Время API',
  'stats.avgDuration': 'Средняя длительность',
  'stats.avgLatency': 'Средняя задержка',
  'stats.cached': 'Кэш',
  'stats.cacheDesc': 'входных токенов отданы из кэша, что снижает стоимость.',
  'stats.calls': 'Вызовы',
  'stats.codeChanges': 'Изменения кода',
  'stats.decisionSummary': 'Сводка решений пользователя',
  'stats.duration': 'Длительность',
  'stats.errors': 'Ошибки',
  'stats.inputTokens': 'Входные токены',
  'stats.metric': 'Метрика',
  'stats.modelStats': 'Статистика модели',
  'stats.modelTip': 'Подсказка: полную разбивку токенов даёт /stats model.',
  'stats.modelUsage': 'Использование модели',
  'stats.modified': 'Изменено:',
  'stats.noApiCalls': 'В этой сессии ещё не было вызовов API.',
  'stats.noToolCalls': 'В этой сессии ещё не было вызовов инструментов.',
  'stats.outputTokens': 'Выходные токены',
  'stats.overview': 'Обзор сессии',
  'stats.performance': 'Производительность',
  'stats.prompts': 'Запросы',
  'stats.rejected': 'Отклонено:',
  'stats.reqs': 'Запр.',
  'stats.requests': 'Запросы',
  'stats.savingsHighlight': 'Экономия:',
  'stats.successRate': 'Доля успеха',
  'stats.thoughts': 'Размышления',
  'stats.title': 'Статистика сессии',
  'stats.tokens': 'Токены',
  'stats.toolCalls': 'Вызовы инструментов',
  'stats.toolName': 'Имя инструмента',
  'stats.toolStats': 'Статистика инструментов',
  'stats.toolTime': 'Время инструментов',
  'stats.total': 'Всего',
  'stats.totalReviewed': 'Всего просмотренных предложений:',
  'stats.unavailable': 'Расход для этой сессии недоступен.',
  'contextUsage.refresh': 'Обновить',
  'contextUsage.remaining': 'Осталось',
  'contextUsage.advanced': 'Дополнительно · расход по категориям',
  'contextUsage.snapshot': 'Снимок',
  'contextUsage.viewCurrent': 'Показать текущий контекст',
  'contextUsage.compress': 'Сжать контекст',
  'contextUsage.compressing': 'Сжатие…',
  'contextUsage.compressed': 'Сжатие завершено. Расход контекста обновлён.',
  'contextUsage.compressedUnknown':
    'Сжатие завершено. Расход контекста обновлён.',
  'managed.compression.unconfirmed':
    'Сжатие не подтверждено. Проверьте его статус, прежде чем продолжать.',
  'managed.compression.recoveryBlocked': 'Сжатие ожидает восстановления.',
  'managed.compression.confirm': 'Проверить статус сжатия',
  'managed.compression.storage':
    'Не удалось сохранить запрос на сжатие. Сжатие не запущено.',
  'managed.compression.storageUpdate':
    'Не удалось сохранить последний статус сжатия. Проверьте его снова после обновления.',
  'managed.compression.conflict':
    'Контекст изменился. Просмотрите актуальное состояние и повторите.',
  'managed.compression.busy':
    'Сессия занята. Дождитесь простоя, прежде чем сжимать.',
  'contextUsage.compressCancelled':
    'Отмена запрошена. Обновите, чтобы проверить текущий расход.',
  'contextUsage.compressInterrupted':
    'Во время сжатия изменилось соединение. Обновите, чтобы проверить текущий расход.',
  'contextUsage.compressFailed': 'Сжатие не удалось. Можно повторить.',
  'contextUsage.previewTruncated':
    'Файл большой; в предпросмотре показано только начало.',
  'contextUsage.compressRefreshFailed':
    'Сжатие завершено, но расход не удалось обновить. Нажмите «Обновить», чтобы повторить.',
  'contextUsage.compressUnavailable':
    'Нужна простаивающая подключённая сессия с правом сжимать контекст.',
  'contextCompression.result': (v) =>
    `Контекст сжат · ${v?.from ?? ''} → ${v?.to ?? ''} ${ruPlural(String(v?.to ?? '').replace(/^~/, ''), 'токен', 'токена', 'токенов')}`,
  'contextCompression.instructionsTruncated': (v) =>
    `Инструкции сжатия усечены до ${v?.max ?? ''} ${ruPlural(v?.max, 'символа', 'символов', 'символов')}.`,
  'contextCompression.noop': 'Сжатие не требуется.',
  'timelineDivider.model': (v) => `Модель · ${v?.to ?? ''}`,
  'timelineDivider.modelTransition': (v) =>
    `Модель · ${v?.from ?? ''} → ${v?.to ?? ''}`,
  'timelineDivider.modelPending': (v) =>
    `Переключение модели · ${v?.to ?? ''}…`,
  'timelineDivider.modelPendingTransition': (v) =>
    `Переключение модели · ${v?.from ?? ''} → ${v?.to ?? ''}…`,
  'timelineDivider.thinkingEffort': (v) =>
    `Уровень размышления · ${v?.to ?? ''}`,
  'timelineDivider.thinkingEffortTransition': (v) =>
    `Уровень размышления · ${v?.from ?? ''} → ${v?.to ?? ''}`,
  'timelineDivider.thinkingEffortPending': (v) =>
    `Изменение уровня размышления · ${v?.to ?? ''}…`,
  'timelineDivider.thinkingEffortPendingTransition': (v) =>
    `Изменение уровня размышления · ${v?.from ?? ''} → ${v?.to ?? ''}…`,
  'contextUsage.retry': 'Повторить',
  'contextUsage.loadError': 'Не удалось загрузить расход контекста.',
  'contextUsage.previousReading':
    'Не удалось обновить. Показано предыдущее значение.',
  'contextUsage.unavailable': 'Расход контекста недоступен для этой сессии.',
  'contextUsage.unknown': 'Расход контекста для этой сессии ещё не измерялся.',
  'trajectory.title': 'Траектория',
  'trajectory.description': 'Время и токены',
  'trajectory.turn': (v) => `Ход ${v?.index ?? 0}`,
  'trajectory.turnPartial': (v) => `Ход ${v?.index ?? 0} (продолжение)`,
  'trajectory.turnSummary': (v) =>
    `${v?.requests ?? 0} ${ruPlural(v?.requests, 'запрос', 'запроса', 'запросов')} · ${v?.tools ?? 0} ${ruPlural(v?.tools, 'инструмент', 'инструмента', 'инструментов')} · основная модель всего ${v?.duration ?? ''}`,
  'trajectory.turnSummaryNoRequests': (v) =>
    `— · ${v?.tools ?? 0} ${ruPlural(v?.tools, 'инструмент', 'инструмента', 'инструментов')} · основная модель всего ${v?.duration ?? ''}`,
  'trajectory.request': 'Запрос модели',
  'trajectory.requestFailed': 'Запрос не выполнен',
  'trajectory.toolFailed': 'Инструмент не выполнен',
  'trajectory.ttft': (v) => `Первый токен ${v?.duration ?? ''}`,
  'trajectory.subagentRollup': (v) =>
    `субагент ${v?.requests ?? 0} ${ruPlural(v?.requests, 'запрос', 'запроса', 'запросов')} · ${v?.tools ?? 0} ${ruPlural(v?.tools, 'инструмент', 'инструмента', 'инструментов')} · ${v?.duration ?? ''}`,
  'trajectory.badge.user': 'вы',
  'trajectory.badge.message': 'ответ',
  'trajectory.badge.thought': 'мысль',
  'trajectory.badge.tool': 'инструмент',
  'trajectory.badge.subagent': 'суб',
  'trajectory.badge.shell': 'shell',
  'trajectory.badge.permission': 'вопрос',
  'trajectory.badge.status': 'заметка',
  'trajectory.badge.cancelled': 'стоп',
  'trajectory.badge.other': 'другое',
  'trajectory.cancelled': 'Ход отменён',
  'trajectory.overview.label': (v) =>
    `Лента: ${v?.spans ?? 0} ${ruPlural(v?.spans, 'запись с таймингом', 'записи с таймингом', 'записей с таймингом')}, активность ${v?.busy ?? ''}`,
  'trajectory.overview.busy': (v) => `${v?.duration ?? ''} активно`,
  'trajectory.range.status': (v) =>
    `Видимые записи ${v?.shown ?? 0} / записи окна ${v?.total ?? 0} (включая контекст)`,
  'trajectory.collapsed': (v) =>
    `свёрнуто ${v?.count ?? 0} ${ruPlural(v?.count, 'запись', 'записи', 'записей')}`,
  'trajectory.expand': (v) => `Развернуть ${v?.name ?? ''}`,
  'trajectory.collapse': (v) => `Свернуть ${v?.name ?? ''}`,
  'trajectory.parentUnresolved': 'Родительский вызов не найден',
  'trajectory.contextRow': 'Контекст',
  'trajectory.inspector.hiddenByCollapse': 'Группа с этой записью свёрнута.',
  'trajectory.reveal': 'Развернуть и найти',
  'trajectory.range.clear': 'Сбросить выбор времени',
  'trajectory.range.empty':
    'В выбранном интервале не выполнялись запросы или инструменты.',
  'trajectory.mode.clock': 'Реальное время, включая простой',
  'trajectory.clock.window': (v) =>
    `${v?.elapsed ?? ''} прошло, ${v?.active ?? ''} активно`,
  'trajectory.clock.label': (v) =>
    `Лента: ${v?.spans ?? 0} ${ruPlural(v?.spans, 'запись с таймингом', 'записи с таймингом', 'записей с таймингом')} за ${v?.elapsed ?? ''}, активность ${v?.active ?? ''}`,
  'trajectory.clock.status': 'Показано реальное время, включая простой',
  'trajectory.active.status': 'Показано только активное время',
  'trajectory.zoom.in': 'Приблизить',
  'trajectory.zoom.out': 'Отдалить',
  'trajectory.zoom.reset': 'Показать весь прогон',
  'trajectory.zoom.window': (v) => `${v?.to ?? ''} из ${v?.busy ?? ''}`,
  'trajectory.zoom.aria': (v) => `, масштаб ${v?.from ?? ''}–${v?.to ?? ''}`,
  'trajectory.zoom.status': (v) =>
    `Показано ${v?.from ?? ''}–${v?.to ?? ''} из ${v?.busy ?? ''}`,
  'trajectory.range.aria': (v) => `, выбрано ${v?.from ?? ''}–${v?.to ?? ''}`,
  'trajectory.metric.elapsed.help':
    'Прошедший интервал: от самой ранней записанной точки старта до самого позднего конца, включая паузы; только отрисованные записи.',
  'trajectory.metric.active.help':
    'Активное покрытие: время, когда выполнялся хотя бы один записанный запрос или инструмент. Параллельное время считается один раз.',
  'trajectory.metric.main.help':
    'Сумма основной модели: сумма длительностей запросов модели основной сессии без запросов субагентов и инструментов. Неудачные попытки могут учитываться.',
  'trajectory.metric.missing.help':
    'Неотрисованные запросы и инструменты остаются в списке. Тире — нет записи; ноль — измеренный ноль.',
  'trajectory.unplotted': (v) =>
    `Не на графике: ${v?.starts ?? 0} без начала · ${v?.timing ?? 0} без длительности`,
  'trajectory.noStart':
    'Записанные длительности без времени старта, полосы построить нельзя.',
  'trajectory.refreshStale':
    'Обновление не удалось; показана последняя успешная выборка',
  'trajectory.historyGap':
    'История могла измениться за время отключения. Обновите последнее окно.',
  'trajectory.lifecycleIncomplete':
    'Сведения о жизненном цикле могут быть неполными или за пределами лимита хранения.',
  'trajectory.inspector.title': 'Сведения о записи',
  'trajectory.inspector.close': 'Закрыть сведения',
  'trajectory.inspector.selectRecord': 'Выберите запись для просмотра.',
  'trajectory.inspector.stale':
    'Окно записей изменилось. Выберите запись снова.',
  'trajectory.inspector.hiddenByRange': 'Эта запись вне выбранного времени.',
  'trajectory.inspector.model': 'Модель',
  'trajectory.inspector.status': 'Статус',
  'trajectory.inspector.permissionTitle': 'Заголовок',
  'trajectory.inspector.permissionPending': 'ожидание',
  'trajectory.inspector.executionId': 'ID выполнения',
  'trajectory.inspector.responseId': 'ID ответа',
  'trajectory.inspector.promptId': 'ID запроса',
  'trajectory.inspector.subagent': 'Субагент',
  'trajectory.inspector.parentCall': 'ID родительского вызова',
  'trajectory.inspector.duration': 'Длительность',
  'trajectory.inspector.start': 'Записанное начало',
  'trajectory.inspector.end': 'Вычисленный конец',
  'trajectory.inspector.ttft': 'Первый токен',
  'trajectory.inspector.invalidTtft':
    'Записанное время до первого токена противоречиво',
  'trajectory.inspector.tool': 'Инструмент',
  'trajectory.inspector.callId': 'ID вызова',
  'trajectory.inspector.kind': 'Тип',
  'trajectory.inspector.images': 'Типы изображений',
  'trajectory.inspector.files': 'Файлы',
  'trajectory.inspector.resourceLinks': 'Ссылки на ресурсы',
  'trajectory.inspector.command': 'Команда',
  'trajectory.inspector.reason': 'Причина',
  'trajectory.inspector.truncated': 'Содержимое усечено',
  'trajectory.inspector.formatFailed':
    'Не удалось отформатировать записанное поле',
  'trajectory.inspector.expand': 'Показать ещё',
  'trajectory.inspector.copied': 'Скопировано',
  'trajectory.inspector.copyFailed': 'Не удалось скопировать содержимое',
  'trajectory.mode.group': 'Шкала времени',
  'trajectory.mode.active': 'Активное время, простой убран',
  'trajectory.mode.active.short': 'Активное время',
  'trajectory.mode.clock.short': 'Реальное время',
  'trajectory.legend.ttft': 'Основная: ожидание первого токена',
  'trajectory.legend.after': 'После первого токена',
  'trajectory.legend.error': 'Сбой',
  'trajectory.overview.lane.requests': 'Запросы модели',
  'trajectory.overview.lane.tools': 'Вызовы инструментов',
  'trajectory.overview.lane.subagents': 'Запросы субагентов',
  'status.contextUsed': (v) => `${v?.pct ?? '0.0'}% контекста использовано`,
  'status.disconnected': 'Нет соединения',
  'stream.cancel': 'esc — отмена',
  'stream.cancelArmed': 'Нажмите Esc ещё раз, чтобы остановить',
  'stream.retryNow': 'Повторить сейчас',
  'stream.retryStatus': (v) =>
    `Повтор ${v?.attempt ?? 0}/${v?.maxRetries ?? 0} · ${v?.remaining ?? '0s'}`,
  'stream.retryStatusTitle': (v) =>
    `Повторная попытка ${v?.attempt ?? 0} из ${v?.maxRetries ?? 0} через ${v?.remaining ?? '0s'}`,
  'stream.duration': (v) => {
    const hours = Number(v?.hours ?? 0);
    const minutes = Number(v?.minutes ?? 0);
    const seconds = Number(v?.seconds ?? 0);
    const parts: string[] = [];
    if (hours > 0) parts.push(`${hours} ч`);
    if (minutes > 0) parts.push(`${minutes} мин`);
    if (seconds > 0) parts.push(`${seconds} с`);
    return parts.length > 0 ? parts.join(' ') : '0 с';
  },
  'stream.tokens': (v) => `${v?.count ?? 0} ток`,
  'stream.tokensEstimate':
    'Приблизительная оценка выходных токенов по символам потока; включает аргументы инструментов и расход субагентов.',
  'theme.current': (v) => `текущая: ${v?.theme ?? ''}`,
  'theme.auto': 'Авто',
  'theme.dark': 'Тёмная',
  'theme.dark.desc': 'Тёмная тема в стиле терминала.',
  'theme.light': 'Светлая',
  'theme.light.desc': 'Светлая тема в стиле терминала.',
  'theme.title': 'Тема',
  'todo.allDone': 'Все задачи выполнены',
  'todo.collapse': 'Свернуть список задач',
  'todo.completedAbove': (v) =>
    `✓ ${v?.count ?? 0} ${ruPlural(v?.count, 'выполнена', 'выполнены', 'выполнено')}`,
  'todo.detail.api': 'API',
  'todo.detail.cached': 'Кэш',
  'todo.detail.end': 'Конец',
  'todo.detail.hide': 'Скрыть сведения о задаче',
  'todo.detail.input': 'Вход',
  'todo.detail.noResources':
    'Расход токенов и времени для этой задачи не зафиксирован.',
  'todo.detail.output': 'Выход',
  'todo.detail.sectionSpent': 'Затраченное время',
  'todo.detail.sectionTime': 'Время',
  'todo.detail.sectionTokens': 'Токены',
  'todo.detail.show': 'Показать сведения о задаче',
  'todo.detail.start': 'Начало',
  'todo.detail.tool': 'Инструмент',
  'todo.expand': 'Развернуть список задач',
  'todo.more': (v) =>
    `... ещё ${v?.count ?? 0} ${ruPlural(v?.count, 'задача', 'задачи', 'задач')}`,
  'todo.moreAbove': (v) => `... ещё ${v?.count ?? 0} ранее`,
  'todo.showLess': 'Показать меньше',
  'todo.stepProgress': (v) => `Шаг ${v?.current ?? 0} / ${v?.total ?? 0}`,
  'todo.stepFraction': (v) => `${v?.current ?? 0} / ${v?.total ?? 0}`,
  'todo.title': 'Текущие задачи',
  'planExecution.dialogTitle': 'План и задачи',
  'planExecution.title': 'Выполнение плана',
  'planExecution.overview': 'Обзор воркфлоу',
  'planExecution.overallProgress': 'Общий прогресс',
  'planExecution.stepsCompleted': 'Шаги выполнены',
  'planExecution.activeAgents': 'Активные агенты',
  'planExecution.needsAttention': 'Требует внимания',
  'planExecution.stepDetails': 'Сведения о шаге',
  'planExecution.subagents': 'Субагенты',
  'planExecution.noSubagents': 'К этому шагу ещё не привязан агент.',
  'planExecution.openDetails': 'Открыть сведения о субагенте',
  'planExecution.currentActivity': 'Текущая активность:',
  'planExecution.toolCalls': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'вызов инструмента', 'вызова инструмента', 'вызовов инструмента')}`,
  'planExecution.tokens': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'токен', 'токена', 'токенов')}`,
  'planExecution.view': 'Показать выполнение плана',
  'planExecution.dependsOn': 'Зависит от:',
  'planExecution.unblocks': 'Разблокирует:',
  'planExecution.unassigned': 'Неназначенные выполнения',
  'planExecution.attention': 'Требует внимания',
  'planExecution.agentCount': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'агент', 'агента', 'агентов')}`,
  'planExecution.status.running': 'Выполняется',
  'planExecution.status.paused': 'Пауза',
  'planExecution.status.completed': 'Завершено',
  'planExecution.status.blocked': 'Заблокировано',
  'planExecution.status.in_progress': 'В работе',
  'planExecution.status.ready': 'Готово',
  'planExecution.edgesHidden': (v) =>
    `Слишком много зависимостей для отрисовки (${v?.count ?? 0}). Вместо этого у каждого шага указано, от чего он зависит.`,
  'workflow.chatTitle': 'Чат',
  'workflow.title': 'Воркфлоу',
  'workflow.inspector.summary': 'Прогресс воркфлоу',
  'workflow.inspector.selectedStep': 'Выбранный шаг',
  'workflow.inspector.allSteps': 'Шаги',
  'workflow.inspector.recentActivity': 'Недавняя активность агента',
  'workflow.inspector.expandGraph': 'Развернуть граф зависимостей',
  'workflow.inspector.graphCanvas': 'Граф зависимостей',
  'workflow.inspector.canvasHint':
    'Выберите узел графа, чтобы здесь увидеть зависимости и запуски агента.',
  'workflow.inspector.activeAgents': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'активный агент', 'активных агента', 'активных агентов')}`,
  'workflow.inspector.attentionCount': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'требует внимания', 'требуют внимания', 'требуют внимания')}`,
  'workflow.planReview.title': 'План и рецензия',
  'workflow.planReview.question':
    'Подтвердить план и начать совместную работу?',
  'workflow.planReview.confirm': 'Подтвердить и начать',
  'workflow.planReview.continuePlanning': 'Продолжить планирование',
  'workflow.empty.title': 'В этой сессии ещё нет структурированного воркфлоу',
  'workflow.empty.copy':
    'Вернитесь в чат, откройте «План и рецензия» и запросите Todos со стабильными ID и зависимостями.',
  'workflow.empty.action': 'Вернуться в чат и создать план',
  'workflow.tabs.attention': 'Требует внимания',
  'workflow.connection.connected': 'Демон подключён',
  'workflow.connection.reconnecting': 'Демон переподключается',
  'workflow.session.defaultTitle': 'Воркфлоу текущей сессии',
  'workflow.session.workspace': 'рабочая область',
  'workflow.dependencies.upstream': 'Зависит от',
  'workflow.dependencies.none': 'Нет',
  'workflow.dependencies.unblocks': 'Разблокирует',
  'workflow.dependencies.noDownstream': 'Нет последующих шагов',
  'workflow.activity.empty': 'С Todo ещё не связаны запуски агента.',
  'workflow.activity.showAll': (v) =>
    `Показать все ${v?.count ?? 0} ${ruPlural(v?.count, 'запуск', 'запуска', 'запусков')}`,
  'workflow.deliverables.title': 'Результаты сессии',
  'workflow.deliverables.none': 'Артефакты ещё не опубликованы',
  'workflow.status.running': 'Выполняется',
  'workflow.status.paused': 'Пауза',
  'workflow.status.completed': 'Завершено',
  'workflow.status.failed': 'Сбой',
  'workflow.status.cancelled': 'Отменено',
  'workflow.task.completed': 'Завершено',
  'workflow.task.attention': 'Требует внимания',
  'workflow.task.running': 'Совместная работа выполняется',
  'workflow.task.waitingExecution': 'Ожидает выполнения',
  'planExecution.locateCurrent': 'Найти текущий шаг',
  'status.mode': 'Режим одобрения',
  'chat.scrollToBottom': 'Прокрутить вниз',
  'chatHeader.toggleEnvironment': 'Переключить сведения об окружении',
  'chatHeader.backToParentSession': (v) =>
    `Вернуться к родительской сессии: ${v?.['name'] ?? ''}`,
  'chatHeader.toggleRightPanel': 'Переключить правую панель',
  'chatHeader.openScheduledTasks': (v) =>
    `${ruPlural(v?.count, 'Задача', 'Задачи', 'Задач')} по расписанию (${v?.count ?? 0})`,
  'chatHeader.scheduledTasksPaused': (v) =>
    `${ruPlural(v?.count, 'Задача', 'Задачи', 'Задач')} по расписанию (${v?.count ?? 0}, приостановлено)`,
  'environment.scheduledTasks': 'Задачи по расписанию',
  'environment.scheduledTasks.scopeDurable': 'Постоянная',
  'environment.scheduledTasks.scopeSession': 'Только текущая сессия',
  'environment.scheduledTasks.scopeWakeup': 'Пробуждение цикла',
  'environment.scheduledTasks.statusActive': 'Активна',
  'environment.scheduledTasks.statusPaused': 'Приостановлена',
  'environment.scheduledTasks.nextRun': (v) => `Через ${v?.when ?? ''}`,
  'scheduledTasks.durableHistoricalSnapshot':
    'Это постоянная задача по расписанию. Показан снимок при создании: текущее состояние недоступно.',
  'environment.scheduledTasks.stop': 'Остановить',
  'environment.scheduledTasks.viewAll': 'Управление всеми',
  'environment.title': 'Окружение',
  'environment.changes': 'Изменения',
  'environment.changeCount': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'изменение', 'изменения', 'изменений')}`,
  'environment.clean': 'Чисто',
  'environment.workspace': 'Рабочая область',
  'environment.branch': 'Ветка',
  'environment.history': 'История коммитов',
  'environment.agents': 'Субагенты',
  'environment.unnamedAgent': (v) => `Агент (${v?.index ?? 0})`,
  'environment.subSessions': 'Подсессии',
  'workflow.open': 'Открыть воркфлоу агента',
  'workflow.mainAgent': 'Основной агент',
  'workflow.empty': 'В этом воркфлоу нет субагентов',
  'workflow.loadFailed': 'Не удалось загрузить воркфлоу агента',
  'environment.unavailable': 'Недоступно',
  'sources.title': 'Источники',
  'sources.count': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'источник', 'источника', 'источников')}`,
  'sources.currentTurn': 'Источники этого хода',
  'sources.add': 'Добавить источник',
  'sources.empty': 'Добавьте файлы или ссылки для справки.',
  'sources.explanation':
    'Добавление ссылки не отправляет её содержимое ассистенту.',
  'sources.remove': 'Удалить источник',
  'sources.open': 'Открыть источник',
  'sources.viewAll': 'Показать все',
  'sources.type': 'Тип ссылки',
  'sources.workspaceFile': 'Файл рабочей области',
  'sources.link': 'Ссылка',
  'sources.location': 'Путь или ссылка',
  'sources.name': 'Заголовок (необязательно)',
  'sources.description': 'Описание (необязательно)',
  'sources.registrationFailed':
    'Сообщение отправлено; некоторые сведения об источниках не удалось сохранить',
  'sources.attachmentsLoadFailed': (v) =>
    `Не удалось загрузить файлы: ${v?.error ?? 'Неизвестная ошибка'}`,
  'sources.openOriginal': 'Открыть оригинал',
  'sources.openSession': 'Открыть сессию',
  'sources.displayOnly': 'Только просмотр',
  'sources.details': 'Сведения об источнике',
  'sources.unavailable': 'Эта ссылка больше недоступна в этой рабочей области.',
  'environment.attachments': 'Вложения',
  'environment.artifacts': 'Артефакты',
  'environment.artifactsEmpty':
    'Артефакты, созданные в этой сессии, появятся здесь.',
  'rightPanel.attachmentLoadFailed': (v) =>
    `Не удалось загрузить вложение: ${v?.error ?? 'Неизвестная ошибка'}`,
  'rightPanel.savedContentUnavailable':
    'Сохранённое содержимое панели недоступно',
  'rightPanel.restoreFailed': (v) =>
    `Не удалось восстановить панель: ${v?.error ?? 'Неизвестная ошибка'}`,
  'userMessage.showMore': 'Показать ещё',
  'userMessage.showLess': 'Свернуть',
  'userMessage.automatic.title': 'Автоматическое срабатывание',
  'userMessage.retrySend': 'Отправить снова',
  'userMessage.retryUncertain':
    'Возможно, не доставлено — нажмите, чтобы отправить снова',
  'userMessage.deliveryUncertain':
    'Сообщение могло не дойти. Нажмите ! слева, чтобы отправить снова.',
  'userMessage.edit': 'Изменить сообщение',
  'message.moreActions': 'Другие действия с сообщением',
  'userMessage.editSubmit': 'Отправить',
  'userMessage.editSending': 'Отправка…',
  'userMessage.editBusy':
    'Дождитесь окончания текущего хода, прежде чем редактировать.',
  'userMessage.editStale':
    'Сообщение изменилось. Откройте редактор снова и повторите.',
  'userMessage.editAttachmentUnavailable':
    'Вложение недоступно. Сообщение не было откачено.',
  'userMessage.editSyncFailed':
    'Не удалось подтвердить откат. Правка сохранена, пока ожидается синхронизация.',
  'userMessage.editFailed': (v) =>
    `Не удалось повторно отправить изменённое сообщение: ${v?.reason ?? ''}`,
  'turn.processed': 'Обработано',
  'turn.processing': 'Обработка',
  'turn.collapse': 'Свернуть шаги',
  'turn.expand': 'Развернуть шаги',
  'turn.cached': 'кэш',
  'turn.executionSteps': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'шаг', 'шага', 'шагов')}`,
  'turn.toolCalls': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'вызов инструмента', 'вызова инструмента', 'вызовов инструмента')}`,
  'turn.thinkingCount': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'размышление', 'размышления', 'размышлений')}`,
  'turn.stopped': 'Вы отменили этот запрос',
  'turn.stoppedAfter': (v) =>
    `Вы отменили этот запрос спустя ${v?.duration ?? '0s'}`,
  'turn.stoppedNeutral': 'Запрос остановлен',
  'turn.stoppedNeutralAfter': (v) =>
    `Запрос остановлен спустя ${v?.duration ?? '0s'}`,
  'turn.stoppedPermissionTimeout':
    'Истекло время ожидания подтверждения; запрос остановлен',
  'turn.stoppedPermissionTimeoutAfter': (v) =>
    `Истекло время ожидания подтверждения; запрос остановлен спустя ${v?.duration ?? '0s'}`,
  'turn.stoppedQuestionTimeout':
    'Истекло время ожидания ответа; запрос остановлен',
  'turn.stoppedQuestionTimeoutAfter': (v) =>
    `Истекло время ожидания ответа; запрос остановлен спустя ${v?.duration ?? '0s'}`,
  'message.renderError': 'Это сообщение не удалось показать.',
  'tasks.title': 'Фоновые задачи',
};
